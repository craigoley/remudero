import { threadName } from "./thread-names.js";
import { execFileSync } from "node:child_process";
import { ghExec, ghExecFile, ghTextAsync } from "./github-transport.js";
import { DEFAULT_GH_CALL_TIMEOUT_MS, configureGithubInstallationBudget, createNonBlockingGhCallPacer, githubInstallationBudget, parseGhRateLimitHeaders, splitGhHeaderBlock, type GhRateLimitReading } from "./github-transport.js";
import { installationBudgetForThread, type InstallationBudgetThreadInput } from "./github-installation-budget.js";
import { systemClock } from "./clock.js";
import type { WarmRefreshOutcome, WarmRefreshTelemetry } from "./github-refresh-pacer.js";
// W1-T2440: runPrewarmWorker loads this module twice; isMainThread/workerData gate off-loop reads.
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
// Use default-export property access at call time: named bindings defeat spies (W1-T115; docs/forensics/status.md).
import fs from "node:fs";
import { readFileSync as nodeReadFileSync } from "node:fs";
import { gunzipSync as nodeGunzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { createLedgerRotationMemo, ledgerRotationDigests, readLedgerUnionRecordsMemoized, readLedgerUnionRecordsSync, type LedgerGrepFsDeps, type LedgerRotationHook, type LedgerRotationMemo, type LedgerRotationMemoPass } from "./ledger-union.js";
import { enterKeptRead } from "./kept-reads.js";
import { keptLiveLedgerRows } from "./live-ledger-tail.js";
import { PLAN_ONLY_REVIEW_MARKER_STEP } from "./ledger-carry.js";
import { MOVED_FROM_VALUE, type DependencyMergeEvidence, type Plan, type Task, type TaskStatus } from "./plan.js";
import type { PlanShardRecord } from "./plan-reconcile.js";
import { planDestinationRepository, type PlanDestinationRepository } from "./plan-destination.js";
import { readOpsCatalogSnapshotAsync, type OpsCatalogApi, type OpsCatalogBoundRefusal, type OpsCatalogBoundsIo, type OpsCatalogOutcome,
  type OpsCatalogRefusalStage } from "./ops-catalog-source.js";
import { findTaskInCatalogs } from "./task-lookup.js";
import { defaultIsPidAlive } from "./drain-lock.js";
import { NEEDS_HUMAN_LABEL } from "./poll-interval.js";
import { escalationIssueRepositories, issueUrlRepository } from "./escalate.js";
import { EXTERNAL_DATA_VERDICT } from "./block-reason.js";
import { isHolderStale } from "./fs-race-safe.js";
import { isTestRunner } from "./live-write-guard.js";
import { boardRefreshRollup, instanceBoardSnapshotCache, type BoardSnapshotCache } from "./board-snapshot-cache.js";
import type { ChangedFileEvidence, ChangedFilesCache } from "./changed-files-cache.js";
import type { WorkerState } from "./worker.js";
import {
  type BoardIssueRest,
  boardPrsRestArgs,
  type BoardFetchHalf,
  type BoardPrRest,
  combinedStatusRestArgs,
  createGhCallPacer,
  fetchBoardPrsRest,
  type BoardFetchResult,
  fetchLabelledIssuesRest,
  type GhCallPacer,
  mapRestPr,
  paceGhEntry,
  prStateFromRest,
  type RestPullRow,
  singlePrRestArgs,
} from "./open-prs-rest.js";
import { isInPlanScope } from "./plan-architect.js";
import { isDeclaredBranchGuard } from "./branch-reaper.js";
import { activeCategorizedRefusal, categorizedRefusalRejoin, type CategorizedRefusalRejoin } from "./refusal-amendment.js";
import { preDispatchContractRevision } from "./dispatch-repair.js";
import { refusedBuildInRows, type RefusedBuildContract } from "./refused-build-head.js";
import { DEFAULT_LIVENESS_BOUND_MS, infrastructureRefusal, lifetimeInfrastructureRefusal, provenOrphanRunIds, runErrorRunRows, streakRefusal } from "./non-worker-verdict.js";
import { startWorker } from "./child-entry-argv.js";
import { hostWorktreeGit } from "./worktree-git.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { prNumberFromSquashSubject, revertRestored, revertedMergesFromLog, type MainHistoryRecord, type RevertedMerge } from "./reverted-merges.js";
import { taskIdFromRunBranch } from "./untasked-review.js";

/** Host-private inputs for one status pass. Only the finite outcome is enumerable. */
export interface CatalogStatusContext {
  outcome: OpsCatalogOutcome | "off" | "invalid_cross_catalog_dependency";
  plan: Plan;
  inFlightMovedIds: ReadonlySet<string>;
  opsPlan?: Plan;
  destination?: PlanDestinationRepository;
  commit?: string;
  /** W1-T16904: why the ops read refused, when it did: the stage it stopped at and the derived bound, if one refused. */
  refusal?: { stage?: OpsCatalogRefusalStage; bound?: OpsCatalogBoundRefusal };
}
function statusCatalogContext(outcome: CatalogStatusContext["outcome"], plan: Plan,
  opsPlan?: Plan, destination?: PlanDestinationRepository, commit?: string,
  inFlightMovedIds: ReadonlySet<string> = new Set(), refusal?: CatalogStatusContext["refusal"]): CatalogStatusContext {
  return Object.freeze(Object.defineProperties({ outcome }, {
    plan: { value: plan }, opsPlan: { value: opsPlan }, destination: { value: destination }, commit: { value: commit },
    inFlightMovedIds: { value: inFlightMovedIds }, refusal: { value: refusal },
  })) as CatalogStatusContext;
}

/** Pin one catalog snapshot; canonical lookups still check mutable refs without caching freshness. */
export async function readCatalogStatusContext(publicPlan: Plan, stateDir: string,
  api?: OpsCatalogApi, bounds?: OpsCatalogBoundsIo): Promise<CatalogStatusContext> {
  const destination = planDestinationRepository(stateDir);
  if (destination.outcome === "off") return statusCatalogContext("off", publicPlan);
  if (destination.outcome === "unreadable") return statusCatalogContext("unreadable", publicPlan);
  const snapshot = await readOpsCatalogSnapshotAsync({ repository: `${destination.owner}/${destination.repo}` }, api,
    bounds ? { bounds } : {});
  if (snapshot.outcome !== "ok" || !snapshot.plan || !snapshot.binding) {
    return statusCatalogContext(snapshot.outcome === "ok" ? "unreadable" : snapshot.outcome, publicPlan,
      undefined, undefined, undefined, undefined, { stage: snapshot.refusalStage, bound: snapshot.bound });
  }
  const ops = snapshot.plan;
  // W1-T14827: the mover's ops copy names its public record (moved_from) under the same shard file until the public
  // removal lands. That id is read once, as the ops copy; any other id both catalogs hold is still a duplicate.
  const shared = ops.tasks.filter(task => publicPlan.byId.has(task.id));
  if (shared.some(task => !isInFlightCatalogMove(publicPlan.byId.get(task.id)!, task))) return statusCatalogContext("duplicate_task_id", publicPlan);
  const inFlight = new Set(shared.map(task => task.id));
  const publicView = shared.length === 0 ? publicPlan : viewWithout(publicPlan, inFlight);
  const snapshotTasks = [...publicView.tasks, ...ops.tasks], snapshotById = new Map(snapshotTasks.map(task => [task.id, task]));
  if (publicView.tasks.some(task => task.depends_on.some(id => ops.byId.has(id))) ||
      ops.tasks.some(task => task.depends_on.some(id => !snapshotById.has(id)))) {
    return statusCatalogContext("invalid_cross_catalog_dependency", publicPlan);
  }
  const tasks: Task[] = [];
  for (const source of snapshotTasks) {
    const expectedCatalog = publicView.byId.has(source.id) ? "public" : "ops";
    const found = await findTaskInCatalogs(source.id, { byId: publicView.byId, stateDir, api, opsSnapshot: snapshot });
    if (found.outcome !== "found" || found.catalog !== expectedCatalog) return statusCatalogContext("unreadable", publicPlan);
    if (expectedCatalog === "ops" && found.commit !== snapshot.binding.commit) return statusCatalogContext("ref_moved", publicPlan);
    tasks.push(found.task);
  }
  const plan: Plan = { tasks, byId: new Map(tasks.map(task => [task.id, task])) };
  // The mover needs both copies' bytes to stay fixed until the public removal lands.
  const opsTasks = tasks.filter(task => !publicView.byId.has(task.id) && !inFlight.has(task.id));
  const resolvedOps: Plan = { tasks: opsTasks, byId: new Map(opsTasks.map(task => [task.id, task])) };
  return statusCatalogContext("ok", plan, resolvedOps, destination, snapshot.binding.commit, inFlight);
}

export function catalogStatusReconcileRow(task: Task): { taskId: string; text: string } {
  return { taskId: task.id, text: `- id: ${task.id}\n  status: ${task.status}\n${task.retirement ? "  retirement: retained\n" : ""}` };
}

interface CatalogReconcileRows {
  shards: readonly (Omit<PlanShardRecord, "path"> & { readonly path?: string })[];
  requeue?: readonly Omit<PlanShardRecord, "path">[];
  isCreditedMerged: (taskId: string) => boolean | undefined;
}

/** Replace moving public rows with read-only ops rows and discard any public requeue for those ids. */
export function protectInFlightCatalogMoves(input: CatalogReconcileRows, plan: Plan,
  inFlightMovedIds: ReadonlySet<string>): CatalogReconcileRows {
  if (inFlightMovedIds.size === 0) return input;
  const movingOpsRows = plan.tasks.filter(task => inFlightMovedIds.has(task.id)).map(catalogStatusReconcileRow);
  return {
    ...input,
    shards: [...input.shards.filter(row => !inFlightMovedIds.has(row.taskId)), ...movingOpsRows],
    requeue: input.requeue?.filter(row => !inFlightMovedIds.has(row.taskId)),
    isCreditedMerged: id => inFlightMovedIds.has(id) ? undefined : input.isCreditedMerged(id),
  };
}

/** A shard's file name, or undefined for a record not read from a `tasks.d/` shard (the monolith, a hand-built task). */
function shardFileName(sourcePath: string | undefined): string | undefined {
  const parts = sourcePath?.split("/") ?? [];
  return parts.length >= 2 && parts[parts.length - 2] === "tasks.d" ? parts[parts.length - 1] : undefined;
}

/** W1-T14827: an ops copy the mover wrote for `publicTask`: moved_from names the public repository's commit (the ops
 *  gate's shape) and the copy sits under the public record's shard file name. */
export function isInFlightCatalogMove(publicTask: Task, opsTask: Task): boolean {
  const file = shardFileName(opsTask.sourcePath);
  return opsTask.moved_from !== undefined && MOVED_FROM_VALUE.test(opsTask.moved_from) &&
    file !== undefined && file === shardFileName(publicTask.sourcePath);
}

function viewWithout(plan: Plan, ids: ReadonlySet<string>): Plan {
  const tasks = plan.tasks.filter(task => !ids.has(task.id));
  return { tasks, byId: new Map(tasks.map(task => [task.id, task])) };
}

/** GitHub-derived merge-state, cached in state/status.json; YAML status is decorative.
 * Precedence (MASTER-PLAN v2.1): correction.provenance, pr.opened, pr:, manual.completed,
 * anchored Remudero-Task trailer. First merged credit wins; check all rungs before open claims
 * (W1-T116). Order prevents W1-T1's 149x storm/W1-T20c false credits; docs/forensics/status.md. */

/** Absent evidence (`none`) differs from failed reads (`throttled`): W1-T119/W1-T1029/W1-T116. */
export type StatusSource =
  | "ledger"
  | "pr-field"
  | "manual-completion"
  | "trailer"
  | "head-branch"
  | "correction"
  | "none"
  | "throttled";

/** Failed-read classification (W1-T119; overflow uses error `code`, W1-T181). Unknown means unavailable.
 *  `not_yet_collected` marks a cold cache, not a transport failure (W1-T3925). */
export type GhFailureReason = "rate_limit" | "auth" | "transport" | "buffer_overflow" | "unknown" | "not_yet_collected";

/** W1-T2219: distinguish not-attempted/in-flight from a confirmed-clean read beyond the failure pair. */
export type GhReadState = "not_attempted" | "in_flight" | "ok" | "failed";

/** Check ENOBUFS before stderr: Node kills overflowing children before stderr exists (2026-07-20 outage). */
export function classifyGhFailure(
  status: number | null | undefined,
  stderr: string | null | undefined,
  code?: string | null,
): GhFailureReason {
  if (code === "ENOBUFS") return "buffer_overflow";
  // Timeout also has empty stderr; ETIMEDOUT is transport failure (W1-T181).
  if (code === "ETIMEDOUT") return "transport";
  const text = String(stderr ?? "");
  if (/rate limit|quota|secondary rate limit/i.test(text)) return "rate_limit";
  if (/bad credentials|authentication|not logged in|gh auth login|401 unauthorized|unauthorized/i.test(text)) return "auth";
  if (/getaddrinfo|econnrefused|econnreset|etimedout|enotfound|could not resolve host|network is unreachable|dial tcp|timeout/i.test(text)) {
    return "transport";
  }
  return "unknown";
}

/** True iff `err` classifies as `rate_limit` (W1-T468) — the one place that decision is made. */
export function isGhRateLimitError(err: unknown): boolean {
  const e = err as NodeJS.ErrnoException & { status?: number | null; stderr?: string | Buffer };
  return classifyGhFailure(e?.status, e?.stderr != null ? String(e.stderr) : undefined, e?.code) === "rate_limit";
}

/** Bound synchronous gh calls within the poll interval; degrade on timeout to avoid daemon hangs.
 * Unbounded sweep: 10:57-11:54, docs/forensics/status.md. */
export const GH_CALL_TIMEOUT_MS = DEFAULT_GH_CALL_TIMEOUT_MS;

/** A single GitHub API page can fail transiently while the rest of a board walk is healthy. */
const BOARD_GH_SERVER_RETRY_ATTEMPTS = 3;
const BOARD_GH_SERVER_RETRY_DELAY_MS = 250;

function isTransientGhServerFailure(err: unknown): boolean {
  const e = err as { message?: unknown; stderr?: unknown } | null;
  const detail = `${String(e?.stderr ?? "")}\n${String(e?.message ?? "")}`;
  return /\bHTTP\s+(?:500|502|503|504)\b/i.test(detail);
}

/** Retry only an individual, idempotent board API page; persistent errors still reach the gateway catch. */
function runBoardApiRead<T>(read: () => T, sleepSync?: (ms: number) => void): T {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return read();
    } catch (err) {
      if (!isTransientGhServerFailure(err) || attempt + 1 >= BOARD_GH_SERVER_RETRY_ATTEMPTS) throw err;
      sleepSync?.(BOARD_GH_SERVER_RETRY_DELAY_MS * (attempt + 1));
    }
  }
}

/** A PR's identity + GitHub merge state, as seen by the {@link GitHub} gateway. */
export interface PrRef {
  number: number;
  url: string;
  /** GitHub PR state: "MERGED" | "OPEN" | "CLOSED". */
  state: string;
  mergedAt?: string;
  /** The PR's title (W1-T184) — a DECORATION, never a precedence input; omitted ⇒ the bare number and url. */
  title?: string;
  /** W1-T256: same list fetch; rung (c2) rechecks ownership. Omitted means unowned. */
  headRefName?: string;
  /** The exact current head commit, same board fetch (W1-T2727). Omitted means unknown, never an exact match. */
  headRefOid?: string;
  /** The PR's raw body text (W1-T2392), riding the SAME batched fetch. Omitted ⇒ title alone. */
  body?: string;
  /** W1-T18934: `body` lacks part of the text, so a marker missing from it proves nothing. */
  bodyCut?: true;
  /** W1-T15170: the author login off the SAME batched fetch (REST `user.login`). Omitted means unread, never human. */
  authorLogin?: string;
}

/** Ledger phases, each mapping to a run-task.ts step (MASTER-PLAN §7/§9, W1-T155). */
export type Phase = "recon" | "implement" | "review" | "fix-rung";

/** Bounded worker description; excludes raw prompts, tool arguments and output. */
export type WorkerRole = "recon" | "implementer" | "reviewer" | "fixer" | "triage" | "retro" | "unknown";
export type WorkerActivityKind = "working" | "tool-executing" | "message";
export interface WorkerTelemetry {
  /** Proven by this task's current run start, never inferred from task id or a later event. */
  runId?: string;
  role?: WorkerRole;
  provider?: string;
  requestedModel?: string;
  servedModel?: string;
  currentTool?: string;
  currentToolReason?: string;
  currentToolStartedAt?: string;
  lastTool?: {
    name: string;
    durationMs: number;
    completedAt: string;
    outcome?: "success" | "error";
  };
  lastEventAt?: string;
  lastEventKind?: WorkerActivityKind;
  /** Measured dispatch-start to first stream event; not queue duration. */
  firstSignalAt?: string;
  firstSignalLatencyMs?: number;
}

/** One task's projected merge-state, derived from GitHub (never from yaml). */
export interface StatusProjection {
  taskId: string;
  /** W1-T2392: merged src/ PR names this uncredited task in prose. Warning, never block; {@link uncreditedBuildWarning}. */
  uncreditedBuild?: UncreditedBuildWarning;
  /** W1-T2397 — AN OPEN, UNMERGED BUILD ON ANOTHER BRANCH. A REPORT ONLY: see {@link openSiblingBuild}. */
  openSiblingBuild?: OpenSiblingBuild;
  /** Keep TaskStatus closed for reconstructOrphan/OpenAPI; sparse fields refine it (W1-T155). */
  status: TaskStatus;
  /** The single fact dependency-gating cares about: has this task landed? */
  merged: boolean;
  /** Which precedence source resolved it (or `none`). */
  source: StatusSource;
  prNumber?: number;
  prUrl?: string;
  prState?: string;
  /** W1-T16706: the merged rebuild this credit comes from; the PR fields above are that task's. */
  rebuiltBy?: string;
  /** LEGIBILITY (P16 / W1-T69): trailer hits REJECTED by rung (c), with reasons, so a false trailer is VISIBLE. */
  rejected_candidates?: Array<{ pr: string; reason: string }>;
  /** W1-T155: current phase; fresh `run.start` resets to `recon`, preventing earlier-run leakage. */
  phase?: Phase;
  /** ISO-8601 timestamp of the in-flight run's `run.start` ledger line. Present iff `phase` is. */
  startedAt?: string;
  /** Milliseconds since `startedAt`, as of THIS derivation (`deps.now()`) — re-derived fresh, never cached. */
  elapsedMs?: number;
  /** W1-T944: current `worker.state` from the phase scan; absent until emitted, renders "state unknown". */
  workerState?: WorkerState;
  /** `ts` of the row that moved the run INTO its current `workerState`. Present ONLY while that state is quiet. */
  workerStateSince?: string;
  /** Structured worker telemetry from the bounded `worker.activity` ledger rows. Present only
   *  while the current run is in flight, just like `phase` and `workerState`. */
  workerTelemetry?: WorkerTelemetry;
  /** W1-T1240: open-PR-only liveness, without heartbeat/lock, means "NOT EVIDENCED", never "dead".
   *  Trap: W1-T314 showed `running, 10h25m, $27.75` ten hours after refusal. */
  processUnevidenced?: true;
  /** W1-T2970: operator's reason for subtracting this pairing's credit; absent when no override applied. */
  creditOverride?: { reason: string; pr: number };
  /** W1-T14302: a later commit on main reverted this pairing's squash merge; absent when no revert applied. */
  revertedCredit?: { pr: number; revertSha: string; revertPr?: number };
  /** An OPEN escalation no LATER `run.start` has superseded. Omitted, not `false`, once superseded or merged. */
  needsHuman?: true;
  /** An independent-failure block, derived from `dispatch.blocked_independent` and cleared by a later dispatch. */
  independentFailureBlocked?: true;
  /** When the clock alone may lift that block; absent once only new evidence can. */
  independentFailureRetryAtMs?: number;
  /** W1-T17685: why no merge lifts that block: two PR opens in a row were refused on the same proof, so only a change to
   *  the task's record can. */
  independentFailureHold?: "identical-refusal";
  categorizedRefusalRejoin?: CategorizedRefusalRejoin;
  /** W1-T7533: a `failed`/`no_pr` latch released because its evidence changed and its back-off elapsed. */
  independentBlockRelease?: IndependentBlockRelease;
  /** The escalation issue's own URL (W1-T182), so NEEDS ME renders a direct link rather than soliciting one. */
  escalationIssueUrl?: string;
  /** The escalation's one-line ask (W1-T182) — the live issue's title, off the same batched gateway. */
  escalationTitle?: string;
  /** W1-T182: unconfirmed issue state keeps the row; opposite W1-T181's merged-count fail-closed direction. */
  escalationUnverified?: true;
  /** W1-T159: age human need from `escalation.issue_opened`'s `ts`, never the run's `startedAt`. */
  escalationOpenedAt?: string;
  /** The current OPEN PR already has auto-merge armed, observed via the SAME batched fetch (W1-T155). */
  armedAwaitingMerge?: true;
  /** W1-T119: failed read (`source: "throttled"`), not absent evidence. Dispatch must not act. */
  indeterminate?: true;
  /** The CLASSIFIED reason behind an `indeterminate` projection (W1-T119) — throttle, auth-expiry or outage. */
  unavailableReason?: GhFailureReason;
  /** MONOTONIC UNDER DARKNESS (W1-T179): carry precedence through failed reads; stamp the first failure
   *  until success clears it. The 12:24->12:58 fail-open regressed credited tasks to queued. */
  githubUnobservableSince?: string;
  /** LIVENESS BOUND (W1-T179): DISPATCHED with no terminal verdict, and neither an open PR nor activity within
   *  the bound backs it up — a crashed worker's stale trace. Why: the W1-T1 27h21m spin-loop fixture */
  orphaned?: true;
  /** W1-T485: own proof shipped under another task's trailer; observation leaves merged/status/source untouched. */
  supersededBy?: SupersessionEvidence;
  /** W1-T507: unmerged `verify: human` excludes machine dispatch; {@link deriveStatus} sets it for all callers.
   *  Using `needsHuman` instead would render an affordance with nothing to click. */
  verifyHumanPending?: true;
  /** W1-T951 DELIVERABLE B: this MERGED task's credit rests on EXACTLY ONE path, one of them a branch ref
   *  GitHub deletes on merge. Why: 18 ids were credited by head-branch alone */
  singlePathCredit?: true;
}

/** Injectable GitHub queries for deriveStatus's precedence sources. */
export interface GitHub {
  /** Resolve a PR by number or url within the gateway's repo. null if absent. */
  prByRef(ref: string | number): PrRef | null;
  /** Find a MERGED PR whose body contains `Remudero-Task: <taskId>`. null if none. */
  findMergedByTrailer(taskId: string): PrRef | null;
  /** W1-T441: all anchored matches, newest-first; null=failure, []=miss. First-only let CLOSE duplicates
   *  displace implementations (16/496 ids had multiple PRs; docs/forensics/status.md). */
  findMergedByTrailerAll?(taskId: string): PrRef[] | null;
  /** W1-T256: corroborate empty {@link findMergedByTrailer} by run-prefix head, rechecking ownership.
   *  Body-index exit-0 empty is indeterminate; one miss caused four redispatches. null on failure, [] on miss. */
  findMergedByHeadBranch?(taskId: string): PrRef[] | null;
  /** W1-T257: one merged list, matched client-side on STRUCTURED head refs, never body index; null=failure. */
  listMergedHeadBranches?(): PrRef[] | null;
  /** Prose index for the exact batch returned by listMergedHeadBranches. */
  mergedProseIndex?(rows: readonly PrRef[]): Map<string, UncreditedBuildWarning[]> | undefined;
  /** W1-T3763: snapshot lookup, exact body trailer then commit fallback; null=unreadable, absent=per-task.
   *  Never re-enter the board index: expiry mid-projectPlan restarts its 15-second cache read. */
  mergedTrailerLookup?(): ((taskId: string) => PrRef | null) | null;
  /** W1-T377: open twin of {@link listMergedHeadBranches}; sees PRs whose ledger `pr.opened` never landed.
   *  null on failure, never []; trap: a run rebuilt its own work, docs/forensics/status.md. */
  listOpenHeadBranches?(): PrRef[] | null;
  /** The PR's head branch name, or undefined when unresolvable. Backs rung (c)'s ownership-assert (P16). */
  headRefName(prUrl: string): string | undefined;
  /** The PR's raw body text, or undefined when unresolvable. Backs rung (c)'s anchored-trailer verify (P16). */
  prBody(prUrl: string): string | undefined;
  /** W1-T2387: same memoized index; preserve creditsByAnchoredTrailer's exact lines/run-id grammar, fail closed. */
  creditedByCommitTrailer?(taskId: string, prUrl: string): boolean;
  /** W1-T14302: the standing revert of this PR's squash merge on the local main; undefined when none or unreadable. */
  revertedMergePr?(prNumber: number): RevertedMerge | undefined;
  /** Changed paths of a squash merge in the gateway's local origin/main. Missing means unknown. */
  localMergedPaths?(prNumber: number): readonly string[] | undefined;
  /** W1-T413: changed paths for rung (c)'s plan-only refusal. undefined means unavailable, not no files:
   *  retain today's answer; absent heads cannot add credit, but withdrawing credit redispatches finished work. */
  changedFiles?(prUrl: string, snapshotPr?: Pick<PrRef, "state" | "headRefOid">): string[] | undefined;
  /** Qualified merged-head evidence, or named unknown; this read never schedules GitHub work. */
  changedFileEvidence?(prUrl: string): ChangedFileEvidence;
  /** Repository + immutable evidence; cold reads use only bounded changed-files cache, never synchronous REST. */
  implementationCreditEvidence?(prUrl: string): { repository: string; evidence: ChangedFileEvidence };
  /** Is auto-merge already armed on this PR? OPTIONAL (W1-T155); omitted ⇒ fail-soft "not armed". */
  autoMergeArmed?(prUrl: string): boolean;
  /** W1-T154: fetch at boot to spare the request path a cold read; omitted=no-op. */
  warm?(): void;
  /** W1-T4771: serve calls once; never shell gh on the caller thread thereafter. Background refresh serves
   *  held facts stale, missing facts not-yet-collected. Daemon/CLI never call this. */
  serveOffLoop?(): void;
  /** W1-T4771: age of OLDEST held PR fact in ms, undefined if none; expose staleness to callers. */
  factsAgeMs?(): number | undefined;
  /** OPTIONAL (W1-T4771): whether a held PR fact is past its TTL, so a caller never labels an overdue fact fresh. */
  factsStale?(): boolean;
  /** OPTIONAL: whether `warm()` walks on a worker thread, so a background refresh can never block the caller. */
  warmsOffLoop?(): boolean;
  /** OPTIONAL: the last settled warm walk's cost and quota reading, for the keep-warm pacer (github-refresh-pacer.ts). */
  warmTelemetry?(): WarmRefreshTelemetry;
  seedBoardSnapshot?(cache: BoardSnapshotCache): void;
  /** W1-T18811: hand back the held PR and issue rows; the next read loads the instance snapshot and asks GitHub for
   *  what changed. Does nothing where no instance snapshot could give the rows back. */
  releaseHeldRows?(): void;
  /** W1-T119: failed differs from successful-empty, so defer. W1-T2219: sticky last completed verdict;
   *  never fetch here (asking used to perform the read). */
  readFailed?(): boolean;
  /** The CLASSIFIED reason the most recent failed read failed (W1-T119); consulted only after `readFailed()`,
   *  absent ⇒ `"unknown"`. NEVER FORCES A FETCH. Scoped to the PR channel; the issue channel has its own. */
  readFailureReason?(): GhFailureReason | undefined;
  /** W1-T2219: GhReadState supplements the failure pair without fetching. */
  readState?(): GhReadState;
  /** W1-T415: successful but partial ({@link BOARD_MAX_PAGES}); distinct from W1-T119 failure.
   *  Truncation only omits rows: defer in `readFailed()`'s arm, never before credit. */
  readTruncated?(): boolean;
  readBoardCoverage?(): { openTruncated: boolean; closedFloor?: string };
  /** R-24: clear only prior failure verdicts and their halves (failed fetches stamp empty halves, W1-T181).
   *  Keep delta caches. docs/audits/recon-2026-09-05.md; cold-walk cost: docs/forensics/status.md. */
  resetFailureFlags?(): void;
  /** W1-T182: live issue state/title. Omitted/null cannot confirm closure: keep `needsHuman`, unverified.
   *  Fail-soft direction is inverted relative to other optional methods. */
  issueByUrl?(url: string): { state: string; title?: string } | null;
  /** Genuine issueByUrl failure; independent of PR-channel outages. */
  issueReadFailed?(): boolean;
  /** W1-T2219: classified reason for last issue-fetch failure; absent="unknown". */
  issueReadFailureReason?(): GhFailureReason | undefined;
  /** W1-T914: current-head remudero-review status from combined-status (open-prs-rest.ts/lib/review.ts).
   * Distinct outcomes: status; "none"=successful absence; "not-applicable"=MERGED/CLOSED, no call
   * (W1-T2235); undefined=untrusted read. Never render an outage as "none". */
  reviewState?(prUrl: string): "success" | "failure" | "pending" | "none" | "not-applicable" | undefined;
}

/** Reader for the append-only ledger; injectable for tests. */
export type LedgerReader = (path: string) => Array<Record<string, unknown>>;

export interface DeriveDeps {
  /** Absolute path to state/ledger.ndjson (source (a)). */
  ledgerPath: string;
  /** GitHub gateway scoped to the task's repo. */
  github: GitHub;
  /** Ledger reader; defaults to reading + parsing NDJSON from disk. */
  readLedger?: LedgerReader;
  /** W1-T3067: PR -> merge paths, built once/pass from git log origin/main --name-only for plan-only DIFF
   *  refusal; avoids ~1,400 changedFiles requests/pass after removing ownsOwnRunBranch's shortcut.
   *  ABSENT/EMPTY = NO OPINION, never "not a filing": missing entries fall back to github.changedFiles;
   *  failed git reads must never uncredit the plan. */
  mergedPathsByPr?: ReadonlyMap<number, readonly string[]>;
  /** R-23/W1-T187: projectPlan builds one shared LedgerIndex; missing/different-array indexes fall back
   *  to scanning (identity-checked). Indexing must change cost, never derived results. */
  ledgerIndex?: LedgerIndex;
  /** TEST-ONLY (R-23): skip projectPlan's index to prove indexed/unindexed equality through production. */
  unindexedForEquivalenceTest?: true;
  /** W1-T155: elapsedMs clock, default Date.now; inject to assert elapsed time without sleeping. */
  now?: () => number;
  /** MONOTONIC UNDER DARKNESS (W1-T179): last good projection, consulted only after read failure with no
   *  fresh rung, preventing credit -> queued regression; omitted=pre-W1-T179 behavior. */
  previousProjection?: (taskId: string) => StatusProjection | undefined;
  /** Opt-in projectPlan reuse only with proven unchanged inputs; undefined=derive. Wrong reuse stales
   *  the board. 2026-09-15: 1,792 tasks cost 1.44s/3s poll; 1 changed in 3s, 2 in 60s, 17 in 20m. */
  reuseProjection?: (task: Task, inputs: DeriveDeps) => StatusProjection | undefined;
  /** Close the read scope opened by reuseProjection after a fresh task projection. */
  afterProjectTask?: (task: Task, projection: StatusProjection) => void;
  /** W1-T257: rung (c2) lookup in projectPlan's shared batch; []=confirmed miss, null=batch failure,
   *  retry per-task then defer on failure (W1-T119). Trap: five 07-23 GraphQL exhaustions. */
  mergedHeadBranches?: (taskId: string) => PrRef[] | null;
  /** W1-T3763: projectPlan's pinned exact trailer lookup; null=failed read, fail closed without reopening
   *  the gateway. Omission preserves standalone/non-batched direct lookup. */
  mergedTrailerLookup?: (taskId: string) => PrRef | null;
  /** W1-T377: open twin for rung (c3), including PRs missing from ledger; undefined=per-task fallback,
   *  null=skip/defer (W1-T119), never invent an absence. */
  openHeadBranches?: (taskId: string) => PrRef[] | null;
  /** W1-T3144/W1-T4465: observe projectPlan's complete open batch; undefined=failed, omitted=unused.
   *  Full PrRef[] lets admission classify ownership from the SAME snapshot without a second fetch. */
  observeOpenPrCount?: (openPrs: readonly PrRef[] | undefined) => void;
  /** W1-T14644: told once per pass where its time went (see {@link ProjectPlanPhases}); omitted means no phase is clocked. */
  observePhases?: (phases: ProjectPlanPhases) => void;
  /** W1-T14644: the phase clock, in milliseconds; `performance.now()` by default, injectable so a test can drive it. */
  phaseClock?: () => number;
  /** LIVENESS BOUND (W1-T179): tolerated ledger silence for unresolved dispatches absent an open PR; injectable. */
  livenessBoundMs?: number;
  /** W1-T2392: id -> prose-naming merged PRs, built once from projectPlan's existing list (W1-T257 counts
   *  fetches; never add a second). Absent=no warning. */
  proseNamedTaskIds?: Map<string, UncreditedBuildWarning[]>;
  /** INFLIGHT-LOCK ANCHOR: third disjunct beside hasOpenPr/recentActivity; absent=skip. Live runs can fall
   *  silent (96/664 exceeded bound); dying processes may write no terminal. Locks can outlive finally-only
   *  release, so NEVER trust alone: pair with isPidAlive (no src/ signal handlers). */
  inflightHolder?: (taskId: string) => { pid: number; host?: string; startedAt?: string } | null;
  /** Default defaultIsPidAlive; isHolderStale also checks reuse (W1-T368: recycled pid kept dead holder live).
   *  Evidence of liveness, never proof or a replacement for the other disjuncts. */
  isPidAlive?: (pid: number) => boolean;
  /** Process-start-time probe for the holder's `startedAt` comparison, forwarded to
   *  {@link isHolderStale}. Injectable so a test can assert the pid-reuse arm without a real wrap. */
  getProcessStartTime?: (pid: number) => number | null;
  /** W1-T485: opt-in search per UNMERGED task; omitted=no work on 250ms console hot path.
   *  See buildGitLogSupersessionSearch. */
  supersessionSearch?: SupersessionSearch;
  /** W1-T951: injectable store location, defaultCreditStorePath; permits sharing across ledger directories. */
  creditStorePath?: string;
  /** A whole-plan consumer that already owns its task scope can suppress the independent
   *  taskless-escalation projection. Omitted preserves the normal board projection. */
  skipTasklessEscalations?: boolean;
  /** A consumer that never reads `uncreditedBuild` skips its per-PR changed-files reads — each one a blocking
   *  GitHub read on the caller's thread (measured: the daemon credit rung, 62-140 s per cold pass). */
  skipUncreditedBuildWarning?: boolean;
  /** W1-T2970 — path to the credit override record. Defaults to {@link defaultCreditOverridePath}
   *  off `ledgerPath`, so no caller must supply it for the rung to be live. */
  creditOverridePath?: string;
  /** W1-T2970 — test seam: read the override record's text. Production reads the real file. */
  readCreditOverrideFile?: () => string;
  /** W1-T14302: whether a later task restored a reverted pairing. projectPlan sets it from its plan; absent, no
   *  revert takes credit back, so a caller without the whole plan keeps today's answer. */
  revertRestoration?: (revertedTaskId: string, revert: RevertedMerge) => boolean;
  /** Override rows shared once/projectPlan pass; absent=load per derivation, as standalone deriveStatus does. */
  creditOverrideRows?: () => readonly CreditOverrideRow[];
  /** Reader for the durable credit store; defaults to {@link loadCreditStore}. Injectable so a test
   *  can hand a canned store directly and prove the resolution never touches `deps.github`. */
  readCreditStore?: () => CreditStore;
  /** Default saveCreditStore: persist newly found credit to spare later GitHub reads; projectPlan batches saves. */
  writeCreditStore?: (store: CreditStore) => void;
}

/** W1-T2895: board.ts re-exports BoardDeps here to avoid board -> status-board -> task-card -> board.
 * SWC/depcruise counts type edges; task-card already imports status for projectPlan/readLedgerLines. */
export interface BoardDeps extends DeriveDeps {
  plan: Plan;
}

/** Default LIVENESS BOUND (W1-T179, 30 minutes): a dispatched task with no terminal verdict and no newer ledger
 *  line is no longer trusted as "running" absent an open PR. The W1-T1 spin-loop (27h21m) blows past it by two
 *  orders of magnitude, while a slow poll cadence sits inside it. */
export { DEFAULT_LIVENESS_BOUND_MS };

/** W1-T115: readLedgerLines gets only existsSync/readFileSync; no write/copy capability, even in fakes. */
export interface LedgerFsDeps {
  existsSync: (path: string) => boolean;
  readFileSync: (path: string, encoding: "utf8") => string;
}

// Access fs properties at call time; capturing bindings defeats spies even through this indirection.
const realLedgerFs: LedgerFsDeps = {
  existsSync: (path) => fs.existsSync(path),
  readFileSync: (path, encoding) => fs.readFileSync(path, encoding),
};

function statusLedgerUnionFsDeps(
  ledgerFs: LedgerFsDeps,
  opts: {
    readdirSync?: (dir: string) => string[];
    gunzipSync?: (buf: Buffer) => Buffer;
    readFileBuffer?: (p: string) => Buffer;
  },
): LedgerGrepFsDeps | undefined {
  if (!opts.readdirSync && !opts.gunzipSync && !opts.readFileBuffer && ledgerFs === realLedgerFs) return undefined;
  return {
    readdirSync: opts.readdirSync ?? ((dir) => fs.readdirSync(dir)),
    existsSync: (path) => ledgerFs.existsSync(path),
    readFileSync: opts.readFileBuffer ?? ((path) => nodeReadFileSync(path)),
    gunzipSync: opts.gunzipSync ?? ((buf) => nodeGunzipSync(buf)),
  };
}

// W1-T951 decision (i): persist in derivePrPrecedence; all projection.merged consumers pass through
// deriveStatus/projectPlan, covering both credit rungs without run-task.ts changes (W1-T471).

/** One path's persisted merge credit for a task — see {@link CreditStore}. */
export interface CreditStoreEntry {
  source: "trailer" | "head-branch";
  prUrl: string;
  prNumber: number;
  prState: string;
}

/** Backfill writer receipt, NOT a third credit source: deriveStatus uses trailer/head-branch only.
 * Retain PR provenance for audits after the correction rotates beyond the bounded ledger reader. */
export interface CreditBackfillReceipt {
  source: "sweep.credit_backfill";
  prUrl: string;
  prNumber: number;
}

/** A subtract-only quarantine tied to the exact PR proved plan-only. Marks survive replacement
 *  credits: a source may recover, but the quarantined PR must never recover through any source. */
export interface DurableCreditInvalidation {
  prUrl: string;
  prNumber: number;
  /** Always `"durable-credit-plan-only"` today — see {@link invalidateDurableCredit}'s call site. */
  reason: string;
}

/** One task's durable merge-evidence paths plus independent backfill-writer bookkeeping. */
export type CreditStoreTaskRecord = Partial<Record<CreditStoreEntry["source"], CreditStoreEntry>> & {
  backfillReceipt?: CreditBackfillReceipt;
  /** Legacy source-keyed marks plus later PR-url-keyed marks. Every value quarantines its PR
   *  across both credit sources, including when no merged-path evidence is available. */
  invalidated?: Record<string, DurableCreditInvalidation>;
  /** W1-T5551: the operator correction a projection last read live, kept past the ledger row's rotation. */
  correction?: { prUrl: string; prNumber?: number };
};

/** DELIVERABLE A: GitHub-independent credit by task then source; O(1) single/dual-path lookup. */
export type CreditStore = Record<string, CreditStoreTaskRecord>;

/** Injectable credit-store fs; defaults access fs properties at call time so spies observe real calls. */
export interface CreditStoreFsDeps {
  existsSync: (path: string) => boolean;
  readFileSync: (path: string, encoding: "utf8") => string;
  mkdirSync: (path: string) => void;
  writeFileSync: (path: string, data: string) => void;
  renameSync: (from: string, to: string) => void;
}

const realCreditStoreFs: CreditStoreFsDeps = {
  existsSync: (path) => fs.existsSync(path),
  readFileSync: (path, encoding) => fs.readFileSync(path, encoding),
  mkdirSync: (path) => fs.mkdirSync(path, { recursive: true }),
  writeFileSync: (path, data) => fs.writeFileSync(path, data),
  renameSync: (from, to) => fs.renameSync(from, to),
};

/** Ledger sibling by default; inject creditStorePath only to share a store across callers. */
export function defaultCreditStorePath(ledgerPath: string): string {
  return `${dirname(ledgerPath)}/merge-credit.json`;
}

// W1-T2970: reviewable credit overrides replace unreasoned edits to merged PR bodies/history.
// INVARIANT — SUBTRACT ONLY: only remove-credit is legal; refuse grants by name (Law 5).

/** One operator ruling that a (task, pull request) credit pairing does not stand. */
export interface CreditOverrideRow {
  task: string;
  pr: number;
  /** The ONLY legal action — see the subtract-only invariant above. */
  action: "remove-credit";
  /** Why. A ruling with no reason is the unreviewable shape this record replaces. */
  reason: string;
  /** LAW 5: the author class rides the record. An override is an operator ruling, never a machine's. */
  author_class: "operator";
}

/** Rows that survived, and every row refused WITH ITS REASON. */
export interface CreditOverrideLoad {
  rows: CreditOverrideRow[];
  refused: Array<{ reason: string; raw: unknown }>;
}

/** Optional observation of the existing read; ordinary accelerator consumers retain their permissive contract. */
export type CreditReadState = { state: "present" } | { state: "missing" | "unavailable" | "unreadable" | "corrupt"; reason: string };

/** Derive <root>/plan/credit-overrides.yaml from ledgerPath for all callers; keep corrections in reviewed plan/. */
export function defaultCreditOverridePath(ledgerPath: string): string {
  return `${dirname(dirname(ledgerPath))}/plan/credit-overrides.yaml`;
}

/** W1-T14302: the override record of the checkout whose plan a projection projects. */
export function planCreditOverridePath(checkoutRoot: string): string {
  let planDir: string;
  try {
    planDir = resolveRepoLayout(checkoutRoot).planDir;
  } catch (error) {
    // A malformed layout override keeps the house plan directory; the override read itself never throws.
    void error;
    planDir = join(checkoutRoot, "plan");
  }
  return join(planDir, "credit-overrides.yaml");
}

/** Parse the override record. NEVER throws: any read or parse failure yields no rows, which is the
 *  status quo. A structurally valid row that is not a `remove-credit` ruling is REFUSED by name. */
export function loadCreditOverrides(readFile: () => string, observe?: (state: CreditReadState) => void): CreditOverrideLoad {
  let text: string;
  try {
    text = readFile();
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException)?.code === "ENOENT";
    observe?.({ state: missing ? "missing" : "unreadable", reason: missing ? "optional credit overrides file absent" : "credit overrides unreadable" });
    return { rows: [], refused: [] };
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch {
    observe?.({ state: "corrupt", reason: "credit overrides corrupt: invalid YAML" });
    return { rows: [], refused: [] }; // unreadable or unparseable — fail toward the status quo
  }
  if (!Array.isArray(parsed)) {
    observe?.({ state: "corrupt", reason: "credit overrides malformed: expected an array" });
    return { rows: [], refused: [] };
  }

  const rows: CreditOverrideRow[] = [];
  const refused: Array<{ reason: string; raw: unknown }> = [];
  for (const raw of parsed) {
    const r = raw as Partial<CreditOverrideRow>;
    if (r?.action !== "remove-credit") {
      refused.push({ raw, reason: `action must be "remove-credit" — this record may only SUBTRACT credit, never grant it (saw ${JSON.stringify(r?.action ?? null)})` });
      continue;
    }
    if (typeof r.task !== "string" || !r.task) {
      refused.push({ raw, reason: "task must be a task id" });
      continue;
    }
    if (typeof r.pr !== "number") {
      refused.push({ raw, reason: "pr must be the pull request NUMBER — the pairing is the key, not the task alone" });
      continue;
    }
    if (typeof r.reason !== "string" || !r.reason.trim()) {
      refused.push({ raw, reason: "reason is required — an unreasoned ruling is the shape this record replaces" });
      continue;
    }
    if (r.author_class !== "operator") {
      refused.push({ raw, reason: "author_class must be operator — un-crediting is a person's ruling (Law 5)" });
      continue;
    }
    rows.push({ task: r.task, pr: r.pr, action: "remove-credit", reason: r.reason, author_class: "operator" });
  }
  observe?.({ state: "present" });
  return { rows, refused };
}

/** The row refusing THIS pairing, if any. Per PAIRING and never per task: a task may legitimately
 *  be credited by a different pull request than the one being corrected. */
export function creditOverrideFor(
  rows: readonly CreditOverrideRow[],
  taskId: string,
  prNumber: number | undefined,
): CreditOverrideRow | undefined {
  if (prNumber === undefined) return undefined;
  return rows.find((r) => r.task === taskId && r.pr === prNumber);
}

/** Reads the durable store — `{}` on a missing OR corrupt file, never a throw. The store is an ACCELERATOR, not
 *  the sole route to a credit, so a read failure degrades to "nothing durable yet". */
export function loadCreditStore(path: string, fsDeps: CreditStoreFsDeps = realCreditStoreFs, observe?: (state: CreditReadState) => void): CreditStore {
  if (!fsDeps.existsSync(path)) {
    // existsSync(false) cannot distinguish physical absence from inaccessible ancestors.
    observe?.({ state: "unavailable", reason: "merge credit store missing or inaccessible" });
    return {};
  }
  let text: string;
  try {
    text = fsDeps.readFileSync(path, "utf8");
  } catch {
    observe?.({ state: "unreadable", reason: "native merge credit store unreadable" });
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!creditObject(parsed)) {
      observe?.({ state: "corrupt", reason: "native merge credit store malformed: expected an object" });
      return {};
    }
    observe?.({ state: "present" });
    return parsed as CreditStore;
  } catch {
    observe?.({ state: "corrupt", reason: "native merge credit store corrupt: invalid JSON" });
    return {};
  }
}

function creditObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function creditPrProblem(value: Record<string, unknown>, repository: string): string | undefined {
  if (!Number.isSafeInteger(value.prNumber) || (value.prNumber as number) <= 0) return "malformed PR number";
  const match = typeof value.prUrl === "string" && /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/.exec(value.prUrl);
  if (!match) return "invalid canonical GitHub PR URL: scheme, host, userinfo, query, hash or path suffix";
  if (match[1]!.toLowerCase() !== repository.toLowerCase()) return "credit repository mismatch";
  if (Number(match[2]) !== value.prNumber) return "PR number and URL mismatch";
  return undefined;
}

/** Positive native-store evidence only. No IO, new authority, correction/backfill credit, or observed-unmerged claim. */
export function durableDependencyCredit(
  store: CreditStore, taskId: string, repository: string, overrides: readonly CreditOverrideRow[],
): Exclude<DependencyMergeEvidence, { state: "unmerged" }> {
  const unknown = (reason: string): { state: "unknown"; reason: string } => ({ state: "unknown", reason });
  const record: unknown = Object.hasOwn(store, taskId) ? store[taskId] : undefined;
  if (record === undefined) return unknown("native dependency credit absent");
  if (!creditObject(record)) return unknown("malformed native dependency credit record");
  const invalidated = record.invalidated;
  if (invalidated !== undefined && (!creditObject(invalidated) || Object.entries(invalidated).some(([key, mark]) =>
    !creditObject(mark) || creditPrProblem(mark, repository) !== undefined || typeof mark.reason !== "string" || !mark.reason.trim() ||
    key !== "trailer" && key !== "head-branch" && key !== mark.prUrl))) return unknown("malformed credit invalidation/quarantine metadata");
  const quarantined = quarantinedCreditUrls(record as CreditStoreTaskRecord);
  const quarantinedNumbers = new Set(Object.values((record as CreditStoreTaskRecord).invalidated ?? {}).map(mark => mark.prNumber));
  const reasons: string[] = [];
  for (const source of ["trailer", "head-branch"] as const) {
    const entry = record[source];
    if (entry === undefined) continue;
    if (!creditObject(entry) || entry.source !== source) { reasons.push("malformed credit entry or invalid source slot"); continue; }
    if (entry.prState !== "MERGED") { reasons.push("invalid non-MERGED PR state"); continue; }
    const problem = creditPrProblem(entry, repository);
    if (problem) { reasons.push(problem); continue; }
    if (quarantined.has(entry.prUrl as string) || quarantinedNumbers.has(entry.prNumber as number)) { reasons.push("credit quarantined/invalidated as plan-only"); continue; }
    if (creditOverrideFor(overrides, taskId, entry.prNumber as number)) { reasons.push("credit removed by subtract-only override"); continue; }
    return { state: "merged" };
  }
  return unknown(reasons.join("; ") || "native dependency credit absent");
}

/** Writes the durable store beside an existing ledger directory, atomically — temp file plus rename, the SAME pattern the status.json write uses, so
 *  a reader mid-write never sees a torn store. BEST-EFFORT: a write failure is swallowed, the projection that
 *  found this credit being already correct. */
export function saveCreditStore(path: string, store: CreditStore, fsDeps: CreditStoreFsDeps = realCreditStoreFs): void {
  try {
    if (!fsDeps.existsSync(dirname(path))) return;
    const tmpPath = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    fsDeps.writeFileSync(tmpPath, JSON.stringify(store, null, 2) + "\n");
    fsDeps.renameSync(tmpPath, path);
  } catch {
    // best-effort — see doc comment above.
  }
}

/** The `writeCreditStore` every serve-side projectPlan caller passes (W1-T5058): a credit serve finds is a
 *  read-time projection only. The daemon runs projectPlan with the default writer and owns the store. */
export const SERVE_KEEPS_CREDITS_IN_MEMORY = (_store: CreditStore): void => {};

function quarantinedCreditUrls(record: CreditStoreTaskRecord | undefined): Set<string> {
  return new Set(Object.values(record?.invalidated ?? {}).map((mark) => mark.prUrl));
}

/** Immutably records eligible credit, replacing only a quarantined entry in an occupied slot. */
export function recordCredit(store: CreditStore, taskId: string, entry: CreditStoreEntry): CreditStore {
  const existing = store[taskId] ?? {};
  const quarantined = quarantinedCreditUrls(existing);
  const current = existing[entry.source];
  if (quarantined.has(entry.prUrl) || (current && !quarantined.has(current.prUrl))) return store;
  return { ...store, [taskId]: { ...existing, [entry.source]: entry } };
}

/** Records `prUrl` as `taskId`'s durable correction credit, handing back the SAME store when it already holds it. */
export function recordCorrectionCredit(store: CreditStore, taskId: string, prUrl: string): CreditStore {
  const existing = store[taskId] ?? {};
  if (existing.correction?.prUrl === prUrl) return store;
  return { ...store, [taskId]: { ...existing, correction: { prUrl, prNumber: prNumberFromRef(prUrl) } } };
}

/** Adds a PR quarantine without removing entries or earlier marks. The first mark keeps its
 *  legacy source key; subsequent PRs use their URL, preserving every audit reason durably. */
export function invalidateDurableCredit(
  store: CreditStore,
  taskId: string,
  source: CreditStoreEntry["source"],
  invalidation: DurableCreditInvalidation,
): CreditStore {
  const existing = store[taskId] ?? {};
  if (quarantinedCreditUrls(existing).has(invalidation.prUrl)) return store;
  const key = existing.invalidated?.[source] ? invalidation.prUrl : source;
  return { ...store, [taskId]: { ...existing, invalidated: { ...existing.invalidated, [key]: invalidation } } };
}

/** Whether the backfill writer has durably recorded a successful append for this task. Kept
 * separate from the two credit paths so ordinary durable merge evidence cannot suppress the first
 * legitimate ledger correction. */
export function hasCreditBackfillReceipt(store: CreditStore, taskId: string): boolean {
  return store[taskId]?.backfillReceipt !== undefined;
}

/** Immutably records one successful backfill append. Idempotent by task id, matching
 * {@link readMergeCreditedTaskIds}; the first appended PR remains as audit provenance. */
export function recordCreditBackfillReceipt(
  store: CreditStore,
  taskId: string,
  receipt: CreditBackfillReceipt,
): CreditStore {
  const existing = store[taskId] ?? {};
  if (existing.backfillReceipt) return store;
  return { ...store, [taskId]: { ...existing, backfillReceipt: receipt } };
}

/** DELIVERABLE A's enumeration (design (ii)): every id with a head-branch entry and NO trailer entry — the
 *  population measured as fragile, credited by a ref GitHub deletes on merge. Sorted for a stable diff. */
export function branchOnlyCreditedIds(store: CreditStore): string[] {
  return Object.keys(store)
    .filter((id) => {
      const paths = store[id];
      return !!paths["head-branch"] && !paths.trailer;
    })
    .sort();
}

/** DELIVERABLE B: every id credited by EXACTLY ONE of the two paths. The defect is not that single-path credit
 *  exists but that it is indistinguishable from double-path credit until the single path disappears. */
export function singlePathCreditedIds(store: CreditStore): string[] {
  return Object.keys(store)
    .filter((id) => Number(!!store[id].trailer) + Number(!!store[id]["head-branch"]) === 1)
    .sort();
}

/** Per-task twin of {@link singlePathCreditedIds}, without scanning the whole store. */
export function isSinglePathCredited(store: CreditStore, taskId: string): boolean {
  const paths = store[taskId];
  return !!paths && Number(!!paths.trailer) + Number(!!paths["head-branch"]) === 1;
}

/** {@link readLedgerLines}' return type: a plain array for every existing consumer, PLUS a `torn` count as a
 *  NON-ENUMERABLE own property (W1-T206) — non-enumerable so `assert.deepEqual` against a plain array literal
 *  keeps working, exactly like a real array's own `.length`. The rows are read-only: the daemon's readers share them. */
export type LedgerLines = Array<Readonly<Record<string, unknown>>> & {
  /** Count of unparseable/torn lines dropped THIS read (0 when every line parsed clean). */
  readonly torn: number;
  /**
   * Whether the ledger FILE existed for this read. `false` is the ONLY thing distinguishing "there is no ledger
   * at this path" from "the ledger is there and has nothing to say" — both return an empty array (the same
   * defect `torn` was added for, W1-T206). NOT SET BY AN INJECTED READER, so `undefined` reads as "did not
   * report presence", never "absent". Why: a dead daemon and an absent ledger both read `daemonLive: undefined`
   */
  readonly present: boolean;
};

/** Attach {@link LedgerLines}' non-enumerable read metadata. Both properties describe THIS read, never the
 *  file's contents — hence riding the returned array rather than a wrapper no existing call site could take. */
function withReadMeta(out: Array<Record<string, unknown>>, torn: number, present: boolean): LedgerLines {
  Object.defineProperty(out, "torn", { value: torn, enumerable: false, configurable: true });
  Object.defineProperty(out, "present", { value: present, enumerable: false, configurable: true });
  return out as LedgerLines;
}

/** PRIMARY CONTROL: how far back {@link readLedgerUnionBounded} reads, as rotations stamped within this long of
 *  the newest. It replaced a 24-FILE cap, which covered about a week only because every rotation re-copied the
 *  same week-long retained core (adjacent archives shared 99.3% of rows, 2026-09-23); archives holding only new
 *  rows would shrink 24 files to about an hour. A week is what those 24 files held: their oldest row was 6-8
 *  days back. */
export const STATUS_BOARD_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** BACKSTOP, AND A FLOOR RATHER THAN A CAP: the newest this-many rotations are read even when stamped before
 *  {@link STATUS_BOARD_WINDOW_MS}. It only ever ADDS files, so it cannot shrink what the window covers; it
 *  binds only on a host that rotates slowly, where 24 files reach back months (this Mac: last cycle 3 weeks
 *  before its newest rotation) and a week alone would blank a board the old cap filled. */
export const STATUS_BOARD_MIN_ROTATIONS = 24;

/**
 * Every task id the ledger has EVER recorded merge credit for, across all three ledger forms, newest-first,
 * stopping as soon as every candidate resolves. NO FILE CAP: a credit it misses re-credits the task, and a
 * count of archives says nothing about how far back they reach. WHY THIS EXISTS: asking the same question of the live file
 * alone assumes registering a credit step stops rotation dropping it. THAT BELIEF IS FALSE — registration stops
 * a step being shed COMPLETELY and says nothing about the per-step row cap, so older credit leaves the live
 * file, the task is re-credited, and the fresh row evicts another. Why: docs/forensics/status.md
 */
export function readMergeCreditedTaskIds(
  path: string,
  opts: {
    /** Stop as soon as every one of these has been resolved. Omitted ⇒ read the whole union. */
    candidates?: Iterable<string>;
    /** Opt-in cap on rotations opened; omitted ⇒ none. Only a cap can make `budgetExhausted` true. */
    maxRotations?: number;
    /** The LIVE half only, so a caller with an injected reader keeps controlling the live file while rotations
     *  still come from the real corpus — ONE code path, not a legacy branch beside a new one. */
    readLive?: (path: string) => Iterable<Record<string, unknown>>;
    ledgerFs?: LedgerFsDeps;
    readdirSync?: (dir: string) => string[];
    gunzipSync?: (buf: Buffer) => Buffer;
    readFileBuffer?: (p: string) => Buffer;
    /** Where a rotation's credit rows come from; omitted ⇒ this process's memo, which is empty in a fresh one. */
    rotationRecords?: LedgerRotationHook;
  } = {},
): { credited: Set<string>; filesRead: number; complete: boolean; budgetExhausted: boolean } {
  const credited = new Set<string>();
  const wanted = new Set(opts.candidates ?? []);
  // O(1) per line: decrement a counter rather than re-testing the whole candidate set — a bounded read is only
  // cheap if the stop test is cheap too.
  let outstanding = wanted.size;
  const take = (line: Record<string, unknown>): void => {
    if (!isMergeCreditLine(line)) return;
    const id = line.task_id;
    if (typeof id !== "string" || credited.has(id)) return;
    credited.add(id);
    if (wanted.has(id)) outstanding -= 1;
  };
  const done = (): boolean => wanted.size > 0 && outstanding <= 0;

  const cap = opts.maxRotations;
  const ledgerFs = opts.ledgerFs ?? realLedgerFs;
  // ledger-read-intent: live — this function's own seed, extended with rotations below.
  const live = opts.readLive ? opts.readLive(path) : readLedgerLines(path, ledgerFs);
  const fsDeps = statusLedgerUnionFsDeps(ledgerFs, opts);
  // A rotation is written once, so its credit rows are parsed once and answered from a memo; an unmemoized
  // or changed rotation is parsed inline, exactly as before. Each open PR's resequence check
  // (buildOpenPrViews) used to re-parse the whole corpus per PR. Its own memo, not the async scan's: a
  // memo this warmed would let that scan skip the load that gives the event loop its turn.
  const pass = syncCreditScanMemo.pass({ parseMissing: true });
  const read = readLedgerUnionRecordsSync(
    dirname(path),
    {
      liveFirst: true,
      order: "newest-first",
      maxRotations: cap,
      dedupe: false,
      // Only a line naming a verdict can be a credit, so every other line skips its parse and is never held.
      pattern: /verdict/,
      readLiveRecords: () => live,
      onRecord: take,
      satisfied: done,
      rotationRecords: opts.rotationRecords ?? pass.rotationRecords,
    },
    fsDeps,
  );
  // Pruning keeps only the rotations this pass touched, so prune only after a walk that touched every
  // listed rotation: never after an early stop or a cap, and never over an injected directory listing.
  if (opts.rotationRecords === undefined && fsDeps === undefined && !done() && (cap === undefined || read.archiveCount <= cap)) pass.complete();
  // `complete: false` means candidates are unresolved: new merges nothing has credited yet, or ids a cap hid.
  const complete = wanted.size === 0 ? true : outstanding <= 0;
  // W1-T3019: `budgetExhausted` separates "a CAP hid files we never opened" (absence UNPROVEN) from "the
  // CORPUS ran out" (every file opened, absence PROVEN). With no cap nothing is hidden, so it is false.
  const hidden = cap !== undefined && read.archiveCount > cap;
  return { credited, filesRead: read.filesRead, complete, budgetExhausted: !complete && hidden };
}

/** W1-T10048: the async credit scan's memo keeps a durable digest per rotation, so a restarted daemon's first pass
 *  reads kilobytes of digests instead of decompressing every archive (about 309 MB per boot, OBSERVED 2026-10-17). */
export function createCreditScanMemo(): LedgerRotationMemo {
  return createLedgerRotationMemo((rows) => rows.filter(isMergeCreditLine), {
    pattern: /verdict/, holder: "status.credit-scan", durableDigest: { reducerVersion: "1" },
  });
}
/** The same digests for a {@link readMergeCreditedTaskIds} in a fresh process, whose memo is empty: each reader fills
 *  them for the other. */
export function creditScanDigests(stateDir: string): LedgerRotationHook {
  return ledgerRotationDigests(stateDir, (rows) => rows.filter(isMergeCreditLine),
    { holder: "status.credit-scan", reducerVersion: "1", rawPattern: /verdict/ }).rotationRecords;
}
const creditScanMemo = createCreditScanMemo();
const syncCreditScanMemo = createLedgerRotationMemo((rows) => rows.filter(isMergeCreditLine), { pattern: /verdict/ });

export async function readMergeCreditedTaskIdsAsync(
  path: string,
  opts: {
    candidates?: Iterable<string>;
    readLive?: (path: string) => Iterable<Record<string, unknown>>;
    /** W1-T10048: the rotation memo; a fresh one stands in for a restarted process. */
    memo?: LedgerRotationMemo;
  } = {},
): Promise<{
  credited: Set<string>; filesRead: number; complete: boolean; budgetExhausted: boolean;
  digestHits: number; digestMisses: number; rotationsLoaded: number;
}> {
  const credited = new Set<string>();
  const wanted = new Set(opts.candidates ?? []);
  let outstanding = wanted.size;
  const take = (line: Record<string, unknown>): void => {
    if (!isMergeCreditLine(line)) return;
    const id = line.task_id;
    if (typeof id !== "string" || credited.has(id)) return;
    credited.add(id);
    if (wanted.has(id)) outstanding -= 1;
  };
  // ledger-read-intent: live — this function's own seed, extended with rotations below.
  const live = opts.readLive ? opts.readLive(path) : readLedgerLines(path);
  const memo = opts.memo ?? creditScanMemo;
  const before = memo.retention();
  let rotationsLoaded = 0;
  const counted: LedgerRotationMemo = {
    ...memo,
    load: (entries) => {
      rotationsLoaded += entries.length;
      return memo.load(entries);
    },
  };
  const read = await readLedgerUnionRecordsMemoized(dirname(path), counted, {
    liveFirst: true, order: "newest-first", dedupe: false, pattern: /verdict/,
    readLiveRecords: () => live, onRecord: take, satisfied: () => wanted.size > 0 && outstanding <= 0,
  });
  const after = memo.retention();
  const complete = wanted.size === 0 ? true : outstanding <= 0;
  return {
    credited, filesRead: read.filesRead, complete, budgetExhausted: false,
    digestHits: (after.digestHits ?? 0) - (before.digestHits ?? 0),
    digestMisses: (after.digestMisses ?? 0) - (before.digestMisses ?? 0),
    rotationsLoaded,
  };
}

/** The ledger union a RENDERING surface needs: the live file plus dated rotations, NEWEST FIRST, stopping at
 *  `satisfied` or the end of {@link STATUS_BOARD_WINDOW_MS}. IT RETURNS EVERY LINE UNFILTERED, since the board matches
 *  some steps BY PREFIX. Why: `daemon.summary` had 0 live rows against 524 in rotations, so `rmd status`
 *  reported "no cycle recorded" on a host with 524 cycles */
export function readLedgerUnionBounded(
  path: string,
  opts: {
    satisfied?: (stepsSeen: ReadonlySet<string>) => boolean;
    /** How far back to read; defaults to {@link STATUS_BOARD_WINDOW_MS}. */
    windowMs?: number;
    /** Receives the raw text of every torn row, live or rotated, that `.torn` counts. */
    onTorn?: (raw: string) => void;
    ledgerFs?: LedgerFsDeps;
    readdirSync?: (dir: string) => string[];
    gunzipSync?: (buf: Buffer) => Buffer;
    readFileBuffer?: (p: string) => Buffer;
    /** A memoizing rotation reader, e.g. {@link createLedgerRotationMemo}'s pass; omitted ⇒ every rotation is parsed. */
    rotationRecords?: LedgerRotationHook;
    /** W1-T9981: parses only the raw lines this accepts, live and rotated alike; omitted, every line is parsed. */
    keep?: (line: string) => boolean;
    /** W1-T19031: receives each archive whose read failed; the answer keeps the rows of the others, as without it. */
    onUnreadArchive?: (path: string) => void;
  } = {},
): LedgerLines {
  const ledgerFs = opts.ledgerFs ?? realLedgerFs;
  // ledger-read-intent: live — this function's own seed, extended with rotations below.
  const live = readLedgerLines(path, ledgerFs, opts.onTorn, opts.keep);
  const read = readLedgerUnionRecordsSync(
    dirname(path),
    {
      liveFirst: true,
      order: "newest-first",
      rotationWindowMs: opts.windowMs ?? STATUS_BOARD_WINDOW_MS,
      minRotations: STATUS_BOARD_MIN_ROTATIONS,
      // W1-T4820: every rotation that carries the retained core, and every row the live file shares with its
      // archives, is one event read two or more times (1,042,796 rows, 676,741 distinct, 2026-09-29).
      readLiveRecords: () => live,
      satisfied: opts.satisfied,
      rotationRecords: opts.rotationRecords,
      onTorn: opts.onTorn,
      keep: opts.keep,
    },
    statusLedgerUnionFsDeps(ledgerFs, opts),
  );
  for (const archive of read.unread) opts.onUnreadArchive?.(archive);
  return withReadMeta(read.rows, (live.torn ?? 0) + read.torn, live.present);
}

/** The ledger step `selector-shadow-gardener.ts` writes when it cannot file a miss (its `SELECTOR_SHADOW_EDGE_UNREPLAYABLE_STEP`). */
export const SELECTOR_SHADOW_UNREPLAYABLE_LEDGER_STEP = "selector-shadow.edge_unreplayable";

/** What the status read model says about selector-shadow misses left unfiled: how many rows sit in the window and the
 *  reason on the newest. */
export interface SelectorShadowUnreplayable { count: number; newestReason: string }

/** READ-ONLY: names the `selector-shadow.edge_unreplayable` rows inside {@link STATUS_BOARD_WINDOW_MS}, so an operator
 *  sees why a miss was not filed. It files nothing, escalates nothing and writes no ledger row. `undefined` when no row
 *  sits in the window. `opts.rows` is an already-read union (newest first) the caller shares; omitted, the ledger is read. */
export function readSelectorShadowUnreplayable(
  ledgerPath: string,
  opts: { nowMs?: number; rows?: ReadonlyArray<Record<string, unknown>> } = {},
): SelectorShadowUnreplayable | undefined {
  const sinceMs = (opts.nowMs ?? systemClock.now()) - STATUS_BOARD_WINDOW_MS;
  const rows = opts.rows ?? readLedgerUnionBounded(ledgerPath, {
    keep: (line) => line.includes(SELECTOR_SHADOW_UNREPLAYABLE_LEDGER_STEP),
  });
  let count = 0;
  let newestReason = "";
  for (const row of rows) {
    if (row.step !== SELECTOR_SHADOW_UNREPLAYABLE_LEDGER_STEP) continue;
    const ms = typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
    if (!Number.isFinite(ms) || ms < sinceMs) continue;
    if (count === 0) newestReason = typeof row.reason === "string" && row.reason !== "" ? row.reason : "no reason recorded";
    count++;
  }
  return count === 0 ? undefined : { count, newestReason };
}

/** {@link readLedgerUnionBounded} through a rotation memo: a request re-parses only the live file, and a rotation
 *  the memo lacks is loaded off the event loop before the union is read again. */
export async function readLedgerUnionMemoized(path: string, memo: LedgerRotationMemo, onTorn?: (raw: string) => void): Promise<LedgerLines> {
  // Only the complete pass's torn lines reach `onTorn`; an incomplete pass is discarded, so it must not count.
  let tornLines: string[] = [];
  const readPass = (pass: LedgerRotationMemoPass): LedgerLines => {
    tornLines = [];
    return readLedgerUnionBounded(path, { rotationRecords: pass.rotationRecords, onTorn: (raw) => tornLines.push(raw) });
  };
  let pass = memo.pass();
  let read = readPass(pass);
  while (!pass.complete()) {
    await memo.load(pass.missing());
    pass = memo.pass();
    read = readPass(pass);
  }
  for (const raw of tornLines) onTorn?.(raw);
  return read;
}

/**
 * THE LIVE FILE ALONE — one path, opened, parsed, returned; it never resolves rotations. THAT MAKES A BARE CALL
 * AMBIGUOUS AT THE CALL SITE (W1-T1262), since a live read and "the first step of a union read" are the SAME
 * call, so every call — checked by {@link ledgerReadIntentViolations} — must declare `ledger-read-intent: live`
 * or `ledger-read-intent: union` on the same line or the one above. A torn line is LOUD in TWO ways (W1-T206):
 * stderr for a human, and `.torn` for a consumer with no stderr, where the old fabricated-`{}` told neither.
 */
export function readLedgerLines(
  path: string, ledgerFs: LedgerFsDeps = realLedgerFs, onTorn?: (raw: string) => void, keep?: (line: string) => boolean,
): LedgerLines {
  const out: Array<Record<string, unknown>> = [];
  // `present: false` is the whole point of this early return carrying metadata at all. The empty array itself
  // is unchanged, so no existing consumer moves.
  if (!ledgerFs.existsSync(path)) return withReadMeta(out, 0, false);
  // The daemon already keeps these rows and reads only what was appended to them. They are shared, so no caller may change
  // one; the array is the caller's own.
  const kept = ledgerFs === realLedgerFs && !onTorn && !keep ? keptLiveLedgerRows(path) : undefined;
  if (kept) return enterKeptRead("live-read", withReadMeta([...kept.rows], kept.torn, true), { entries: kept.rows.length, bytes: 0 });
  return parseLedgerContent(path, ledgerFs.readFileSync(path, "utf8"), onTorn, keep);
}

function parseLedgerContent(path: string, content: string, onTorn?: (raw: string) => void, keep?: (line: string) => boolean): LedgerLines {
  const out: Array<Record<string, unknown>> = [];
  let torn = 0;
  let bytes = 0;
  for (const raw of content.split("\n")) {
    const l = raw.trim();
    if (!l || (keep && !keep(l))) continue;
    try {
      out.push(JSON.parse(l) as Record<string, unknown>);
      bytes += l.length;
    } catch {
      torn++;
      onTorn?.(l);
      console.error(`ledger: dropping unparseable line in ${path}: ${l}`);
    }
  }
  return enterKeptRead("live-read", withReadMeta(out, torn, true), { entries: out.length, bytes });
}

/** W1-T6358: the rows and index one selection pass shares. Its rows can be another reader's (W1-T18962), so they are
 *  read-only. */
export interface LedgerSnapshot {
  readonly lines: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly index: LedgerIndex;
}

export function readLedgerSnapshot(path: string): LedgerSnapshot & { readonly lines: LedgerLines } {
  let content: string;
  try {
    content = fs.readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const lines = withReadMeta([], 0, false);
    return { lines, index: buildLedgerIndex(lines) };
  }
  const lines = parseLedgerContent(path, content);
  return { lines, index: buildLedgerIndex(lines) };
}

/** The two ways a {@link readLedgerLines} call can be answered, and the only two a caller may declare. Neither
 *  value changes the return: declaring `"union"` does not make a bare call read rotations. This only makes the
 *  CHOICE visible (W1-T1262). */
export type LedgerReadIntent = "live" | "union";

/** One undeclared {@link readLedgerLines} call site, named — file and line — never folded into a bare count
 *  (W1-T1262's fourth acceptance claim: "the check names the offending reader"). */
export interface LedgerReadIntentViolation {
  file: string;
  line: number;
  text: string;
}

const LEDGER_READ_INTENT_CALL_RE = /\breadLedgerLines\s*\(/;
const LEDGER_READ_INTENT_DEFINITION_RE = /\bfunction\s+readLedgerLines\s*\(/;
const LEDGER_READ_INTENT_MARKER_RE = /ledger-read-intent:\s*(live|union)\b/;

/** THE CALLER-SIDE HALF of the structural fix W1-T444 gave the resolver side — a lint-style source scan, the
 *  house pattern `test/no-raw-nul.test.ts` already uses. Every call other than the definition is a VIOLATION
 *  unless an intent is declared. Both markers PASS equally: this polices whether a choice was DECLARED, never
 *  which was correct (W1-T1262). */
export function ledgerReadIntentViolations(
  files: ReadonlyArray<{ path: string; text: string }>,
): LedgerReadIntentViolation[] {
  const violations: LedgerReadIntentViolation[] = [];
  for (const { path, text } of files) {
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!LEDGER_READ_INTENT_CALL_RE.test(line)) continue;
      if (LEDGER_READ_INTENT_DEFINITION_RE.test(line)) continue; // the definition, not a call
      const declaredHere = LEDGER_READ_INTENT_MARKER_RE.test(line);
      const declaredAbove = i > 0 && LEDGER_READ_INTENT_MARKER_RE.test(lines[i - 1]);
      if (!declaredHere && !declaredAbove) {
        violations.push({ file: path, line: i + 1, text: line.trim() });
      }
    }
  }
  return violations;
}

/** The minimal extra fs surface an INCREMENTAL reader needs on top of {@link LedgerFsDeps}: the size, and the
 *  bytes from `start` to EOF — never the whole file. Property-accessed at call time, as above. */
export interface LedgerTailFsDeps extends LedgerFsDeps {
  statSize: (path: string) => number;
  readRange: (path: string, start: number, end: number) => string;
}

const realLedgerTailFs: LedgerTailFsDeps = {
  ...realLedgerFs,
  statSize: (path) => fs.statSync(path).size,
  readRange: (path, start, end) => {
    const fd = fs.openSync(path, "r");
    try {
      const buf = Buffer.alloc(end - start);
      fs.readSync(fd, buf, 0, end - start, start);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  },
};

/** Persistent state a {@link readLedgerTail} caller holds ACROSS calls — one per long-lived route, never
 *  rebuilt per render. `lines` is the SAME array reference every call and only ever appended to, so a prior
 *  return value stays valid. */
export interface LedgerTailCache {
  /** @internal — byte offset already consumed. */
  offset: number;
  /** @internal — a not-yet-newline-terminated trailing partial line, carried to the next read. */
  pending: string;
  /** @internal — cumulative parsed lines; never re-parsed once minted. */
  lines: Array<Record<string, unknown>>;
  /** Cumulative count of unparseable/torn lines dropped across every read this cache has ever done (W1-T206) —
   *  only incremented, so it survives everything `lines` survives, a rotation event included. */
  torn: number;
}

export function createLedgerTailCache(): LedgerTailCache {
  return { offset: 0, pending: "", lines: [], torn: 0 };
}

/** INCREMENTAL ledger read (W1-T184): only the bytes appended since the cache's last read are parsed, so an
 *  UNCHANGED file costs one `statSync`. A file SHORTER than last observed degrades safely by rescanning from
 *  byte 0. Why: a console refresh degraded into an O(history) operation, behind the 2026-07-20 latency outage */
export function readLedgerTail(
  path: string,
  cache: LedgerTailCache,
  fsDeps: LedgerTailFsDeps = realLedgerTailFs,
): Array<Record<string, unknown>> {
  if (!fsDeps.existsSync(path)) {
    if (cache.offset !== 0 || cache.lines.length > 0) {
      cache.offset = 0;
      cache.pending = "";
      cache.lines = [];
    }
    return cache.lines;
  }
  const size = fsDeps.statSize(path);
  if (size === cache.offset) return cache.lines; // unchanged -- one statSync, nothing else.
  if (size < cache.offset) {
    cache.offset = 0;
    cache.pending = "";
    cache.lines = [];
  }
  const chunk = fsDeps.readRange(path, cache.offset, size);
  cache.offset = size;
  const text = cache.pending + chunk;
  const segments = text.split("\n");
  cache.pending = segments.pop() ?? ""; // the last segment may be a not-yet-newline-terminated partial line.
  for (const raw of segments) {
    const line = raw.trim();
    if (!line) continue;
    try {
      cache.lines.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // Loud, not silent — a torn append must never be masked as a fabricated `{}` standing in for the record.
      console.error(`ledger: dropping unparseable line in ${path}: ${line}`);
    }
  }
  return cache.lines;
}

/** The PR-precedence fields ONLY from a prior {@link StatusProjection} (W1-T179), EXCLUDING the taxonomy layer,
 *  which is RE-DERIVED from the ledger. Carrying it forward unfiltered would leak a STALE `needsHuman`/`phase`
 *  a later, unobserved event already superseded, since `deriveStatus` never clears a stale `true`. */
function priorPrecedence(p: StatusProjection): StatusProjection {
  const out: StatusProjection = { taskId: p.taskId, status: p.status, merged: p.merged, source: p.source };
  if (p.prNumber !== undefined) out.prNumber = p.prNumber;
  if (p.prUrl !== undefined) out.prUrl = p.prUrl;
  if (p.prState !== undefined) out.prState = p.prState;
  if (p.rejected_candidates !== undefined) out.rejected_candidates = p.rejected_candidates;
  return out;
}

/** Parse a PR number off the END of a ref or url (W1-T130) — pure text parsing, never a gateway call. Backs
 *  ONLY the correction rung's decoration: a correction's url is trusted TEXT, never re-resolved, so there is no
 *  `PrRef` to read `.number` off. Undefined degrades the decoration, never the verdict. */
function prNumberFromRef(ref: string): number | undefined {
  const n = Number(ref.match(/(\d+)$/)?.[1]);
  return Number.isFinite(n) ? n : undefined;
}

/** Map a GitHub PR state onto a plan status label + the merged predicate. */
function fromPrState(state: string): { status: TaskStatus; merged: boolean } {
  switch (state.toUpperCase()) {
    case "MERGED":
      return { status: "merged", merged: true };
    case "OPEN":
      return { status: "running", merged: false };
    case "CLOSED":
      return { status: "blocked", merged: false };
    default:
      return { status: "queued", merged: false };
  }
}

/**
 * ONE PASS OVER THE LEDGER, SHARED BY EVERY PER-TASK HELPER (R-23). The ledger is already read once (W1-T187),
 * but each of the ten helpers then walks that whole array once per task. BUCKETED ON THE TWO ID FIELDS, NOT
 * ONE: nine helpers filter on `task_id` but one filters on `task`. Each helper re-filters its own bucket, so
 * the bucket need only be a SUPERSET in ledger order — which makes the substitution an identity, and a drifted
 * index falls back to a full scan. Why: 776 ms per projection at 1,393 tasks x 29,567 rows
 */
export interface LedgerIndex {
  /** The exact array this index was built over — identity-compared, never re-read. */
  readonly rows: ReadonlyArray<Record<string, unknown>>;
  /** Rows naming an id in `task_id` OR `task`, in ledger order, each row at most once per id. */
  readonly byTask: LedgerBuckets;
  /** Rows by `step`, in ledger order — backs the whole-ledger step scans, not the per-task ones. */
  readonly byStep: LedgerBuckets;
  /** Every `pr_url` carried by a `plan_only: true` `pr.opened` row — `isPlanOnlyFilingPr`'s set. */
  readonly planOnlyFilingPrUrls: ReadonlySet<string>;
  /** Positive plan-only review evidence, tied to the exact PR head so a later implementation push is not refused. */
  readonly planOnlyReviewedHeads: ReadonlyMap<string, ReadonlySet<string>>;
  /** W1-T13840: `taskId`'s rows of `steps` alone, with `task_id` equal to `taskId`, in ledger order. An index over a
   *  store answers it from its step buckets, so a reader of a few steps never reads a task's whole history. */
  readonly byTaskSteps?: { get(taskId: string, steps: readonly string[]): ReadonlyArray<Record<string, unknown>> };
  /** Append sequence for facts returned by `byTaskSteps` when the store's buckets are timestamp-ordered. */
  readonly appendSequenceOf?: (row: Record<string, unknown>) => number | undefined;
  /** W1-T3523: the newest parseable `ts` anywhere in `rows` — {@link orphanedRunIds}'s ledger-derived
   *  "now", computed ONCE here rather than re-scanned per task (R-23's own discipline). Undefined
   *  when no row carries a parseable `ts` at all. */
  readonly latestTsMs: number | undefined;
}

/** W1-T9436: what a {@link LedgerIndex} bucket answers — a lookup by key, never an enumeration — so an index can
 *  answer a bucket on demand from the read model's fact store instead of holding every row in memory. */
export interface LedgerBuckets {
  get(key: string): ReadonlyArray<Record<string, unknown>> | undefined;
}

/** The index {@link buildLedgerIndex} builds in memory: every bucket held, so it can also be enumerated. */
export interface InMemoryLedgerIndex extends LedgerIndex {
  readonly byTask: ReadonlyMap<string, ReadonlyArray<Record<string, unknown>>>;
  readonly byStep: ReadonlyMap<string, ReadonlyArray<Record<string, unknown>>>;
}

/** Append `row` to `id`'s bucket, creating it on first use. */
function pushIndexed(
  buckets: Map<string, Array<Record<string, unknown>>>,
  key: string,
  row: Record<string, unknown>,
): void {
  const bucket = buckets.get(key);
  if (bucket) bucket.push(row);
  else buckets.set(key, [row]);
}

/** W1-T6253: the row generation an owner of a mutable rows array last registered for it, and the index held for it. */
const ledgerGenerations = new WeakMap<ReadonlyArray<Record<string, unknown>>, number>();
const generationIndexes = new WeakMap<ReadonlyArray<Record<string, unknown>>, { generation: number; index: InMemoryLedgerIndex }>();
let ledgerIndexBuilds = 0;

/** W1-T6253: an owner mutating `rows` in place registers each generation; an unregistered array is indexed every call. */
export function noteLedgerGeneration(rows: ReadonlyArray<Record<string, unknown>>, generation: number): void {
  ledgerGenerations.set(rows, generation);
}

/** The generation registered for `rows`, or undefined when its owner registers none. */
export function ledgerGenerationOf(rows: ReadonlyArray<Record<string, unknown>>): number | undefined {
  return ledgerGenerations.get(rows);
}

/** How many indexes this process has computed: the W1-T6253 tests' counting seam. */
export function ledgerIndexBuildCount(): number {
  return ledgerIndexBuilds;
}

/** Build the {@link LedgerIndex} for `rows` in a single pass, or return the one held for its unchanged generation. */
export function buildLedgerIndex(rows: ReadonlyArray<Record<string, unknown>>): InMemoryLedgerIndex {
  const generation = ledgerGenerations.get(rows);
  const held = generation === undefined ? undefined : generationIndexes.get(rows);
  if (held && held.generation === generation) return held.index;
  ledgerIndexBuilds++;
  const index = computeLedgerIndex(rows);
  if (generation !== undefined) generationIndexes.set(rows, { generation, index });
  return index;
}

function computeLedgerIndex(rows: ReadonlyArray<Record<string, unknown>>): InMemoryLedgerIndex {
  const byTask = new Map<string, Array<Record<string, unknown>>>();
  const byStep = new Map<string, Array<Record<string, unknown>>>();
  const planOnlyFilingPrUrls = new Set<string>();
  const planOnlyReviewedHeads = new Map<string, Set<string>>();
  let latestTsMs: number | undefined;
  for (const row of rows) {
    const step = row.step;
    if (typeof step === "string") {
      pushIndexed(byStep, step, row);
      if (step === "pr.opened" && row.plan_only === true && typeof row.pr_url === "string") {
        planOnlyFilingPrUrls.add(row.pr_url);
      }
      if ((step === "review.posted" || step === PLAN_ONLY_REVIEW_MARKER_STEP) && row.plan_only === true &&
          typeof row.pr_url === "string" && typeof row.head_sha === "string") {
        const heads = planOnlyReviewedHeads.get(row.pr_url) ?? new Set<string>();
        heads.add(row.head_sha);
        planOnlyReviewedHeads.set(row.pr_url, heads);
      }
    }
    const taskId = row.task_id;
    const task = row.task;
    if (typeof taskId === "string") pushIndexed(byTask, taskId, row);
    // DEDUPED against `task_id` above: a row carrying the same id in both fields must land in the bucket ONCE,
    // or {@link dispatchesEver} would count one dispatch twice.
    if (typeof task === "string" && task !== taskId) pushIndexed(byTask, task, row);
    if (typeof row.ts === "string") {
      const ms = Date.parse(row.ts);
      if (Number.isFinite(ms) && (latestTsMs === undefined || ms > latestTsMs)) latestTsMs = ms;
    }
  }
  return { rows, byTask, byStep, planOnlyFilingPrUrls, planOnlyReviewedHeads, latestTsMs };
}

/** The empty bucket handed back for an id the index saw no rows for — never `lines`. */
const NO_INDEXED_ROWS: ReadonlyArray<Record<string, unknown>> = Object.freeze([]);

/** `taskId`'s rows from `index`, or `lines` itself when there is no usable index for them. */
function indexedTaskRows(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index: LedgerIndex | undefined,
): ReadonlyArray<Record<string, unknown>> {
  if (index === undefined || index.rows !== lines) return lines;
  return index.byTask.get(taskId) ?? NO_INDEXED_ROWS;
}

/** `step`'s rows from `index`, or `lines` itself when there is no usable index for them. */
function indexedStepRows(
  lines: ReadonlyArray<Record<string, unknown>>,
  step: string,
  index: LedgerIndex | undefined,
): ReadonlyArray<Record<string, unknown>> {
  if (index === undefined || index.rows !== lines) return lines;
  return index.byStep.get(step) ?? NO_INDEXED_ROWS;
}

/** The most recent `pr.opened` ledger line for a task id, if any. */
function lastPrOpened(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index?: LedgerIndex,
): string | undefined {
  let url: string | undefined;
  for (const line of indexedTaskRows(lines, taskId, index)) {
    if (line.step === "pr.opened" && line.task_id === taskId && typeof line.pr_url === "string") {
      url = line.pr_url; // keep scanning: last one wins
    }
  }
  return url;
}

/** One `manual.completed` ledger line, resolved — see {@link latestManualCompletion}. */
export interface ManualCompletion {
  actor: string;
  ts: string;
  /** OPTIONAL: a FULL PR url, self-describing its own owner and repo, never a bare number — the shape that lets
   *  this credit name a PR in ANY repository, not just the calling gateway's. */
  prUrl?: string;
}

/** The most recent `manual.completed` line for a task id — last one wins. An ACTOR-AND-TIME-STAMPED assertion
 *  (W1-T1029) widening rung (b) to the two shapes a bare number cannot express: a PR in another repository, and
 *  a completion with no PR at all. A line qualifies ONLY with both `actor` and `ts` non-empty. REVERSIBLE
 *  without deletion, since a later `correction.provenance` row is checked above this rung. */
export function latestManualCompletion(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index?: LedgerIndex,
): ManualCompletion | undefined {
  let found: ManualCompletion | undefined;
  for (const line of indexedTaskRows(lines, taskId, index)) {
    if (
      line.step === "manual.completed" &&
      line.task_id === taskId &&
      typeof line.actor === "string" &&
      line.actor.length > 0 &&
      typeof line.ts === "string" &&
      line.ts.length > 0
    ) {
      found = {
        actor: line.actor,
        ts: line.ts,
        ...(typeof line.pr_url === "string" && line.pr_url.length > 0 ? { prUrl: line.pr_url } : {}),
      }; // keep scanning: last one wins
    }
  }
  return found;
}

/** PER-TASK DISPATCH CIRCUIT BREAKER (MASTER-PLAN P29(ii)) — policy-as-data: how many times the SAME task may
 *  be dispatched with no NEW owned PR since. §9's per-WORKER tripwire's per-TASK dual, and the BACKSTOP that
 *  makes P29(i)'s fix safe to get wrong. Why: the W1-T1 storm ran ~130 dispatches / ~$130 / ~10h */
export const DEFAULT_MAX_TASK_DISPATCHES = 5;

/**
 * Does this ledger line record a MERGE CREDIT for its task? ONE DEFINITION, TWO CONSUMERS: the defect it was
 * extracted for is two mechanisms holding the same fact and never comparing notes. CORRECTED 2026-08-13 — this
 * comment used to conclude "so rotation cannot drop either out from under a reader", AND THAT WAS FALSE; it is
 * the belief that hid a live defect for months. "Was this EVER credited" needs {@link readMergeCreditedTaskIds}.
 */
export function isMergeCreditLine(line: Record<string, unknown>): boolean {
  return line.step === "verdict.merged" || (line.step === "verdict" && line.verdict === "merged");
}

/** W1-T2425: seed the prior count across rotation plus restart; per-invocation Maps miss that case.
 *  Trap: W1-T1279 stayed refused for 84 hours, then a restart mistook the shortened ledger for progress.
 *  Resets use `task_id`; daemon refusals carry the task elsewhere. Keep both keys and inline step
 *  literals: the rotation test scans consumer text, so replacing literals with symbols blinds it.
 *  W1-T4691: attributable `dispatch.breaker_released` (`rmd release`) joins PR/merge resets without
 *  archive reads. A halted task cannot open a new PR; without this reset it could never resume. */
export function seedCountFromCircuitBreak(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index?: LedgerIndex,
): number | undefined {
  let seed: number | undefined;
  // The ONE helper reading `task` as well as `task_id` — see {@link LedgerIndex} for why the bucket is keyed on
  // both, which is what keeps this scan's row set unchanged.
  for (const line of indexedTaskRows(lines, taskId, index)) {
    if (line.task_id === taskId && isDispatchStreakReset(line)) {
      seed = undefined; // forward progress — the same reset the counter itself applies
      continue;
    }
    if (line.step !== "dispatch.circuit_broken" || line.task !== taskId) continue;
    const fresh = line.freshCount;
    // A row with no usable count records that a refusal happened, not what it decided on: absence stays absence.
    if (typeof fresh === "number" && Number.isFinite(fresh) && fresh >= 0) seed = fresh;
  }
  return seed;
}

export { infrastructureRefusal, lifetimeInfrastructureRefusal, streakRefusal };

/** The ledger step of the dispatch-break judge's ruling ({@link judgeDispatchBreak}, stall-verifier.ts). */
export const DISPATCH_BREAKER_JUDGED_STEP = "dispatch.breaker_judged";

/** Rows that end a streak: a new owned PR, a merge credit, an operator's `rmd release` (W1-T4691), or the
 *  dispatch-break judge ruling the attempts so far are worth continuing (W1-T7742). */
export function isDispatchStreakReset(line: Record<string, unknown>): boolean {
  return line.step === "pr.opened" || isMergeCreditLine(line) || line.step === "dispatch.breaker_released" ||
    (line.step === "dispatch.breaker_judged" && line.decision === "continue");
}

/** Options shared by {@link orphanedRunIds} and every counter built on it — never widened for
 *  anything else, so a caller cannot smuggle unrelated behavior through this bag. */
export interface OrphanDetectionOpts {
  /** Overrides the LEDGER-DERIVED "now" {@link orphanedRunIds} computes by default — tests only. */
  nowMs?: number;
  /** Overrides {@link DEFAULT_LIVENESS_BOUND_MS} — tests only. */
  livenessBoundMs?: number;
}

/** Ledger "now": newest parseable `ts`, never wall time; keeps {@link orphanedRunIds} pure like sibling counters.
 *  Other tasks' activity supplies elapsed time. No parseable timestamp means no orphans.
 *  Multi-task callers supply {@link LedgerIndex}; caching array identity here would hide appended rows. */
function latestLedgerTsMs(lines: ReadonlyArray<Record<string, unknown>>): number | undefined {
  let max: number | undefined;
  for (const line of lines) {
    if (typeof line.ts !== "string") continue;
    const ms = Date.parse(line.ts);
    if (Number.isFinite(ms) && (max === undefined || ms > max)) max = ms;
  }
  return max;
}

/** W1-T3523: orphaned historical run_ids have only their own `run.start` and exceed
 *  {@link DEFAULT_LIVENESS_BOUND_MS}, the same bound {@link deriveStatus} uses. Quiet is not stale:
 *  a start ten seconds behind ledger "now" still counts as running.
 *  Missing run_id (pre-W1-T2423), start timestamp, or ledger "now" means unknown stays counted
 *  by {@link dispatchesWithoutNewOwnedPr}; malformed rows never buy extra dispatches. Host death can
 *  stop a worker before it writes another row. */
export function orphanedRunIds(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index?: LedgerIndex,
  opts: OrphanDetectionOpts = {},
): ReadonlySet<string> {
  // R-23: reuse the index's already-computed "now" when it was built over THIS exact array — the
  // same identity guard {@link indexedTaskRows} applies — falling back to a fresh scan otherwise.
  const nowMs = opts.nowMs ?? (index?.rows === lines ? index.latestTsMs : latestLedgerTsMs(lines));
  const livenessBoundMs = opts.livenessBoundMs ?? DEFAULT_LIVENESS_BOUND_MS;
  return provenOrphanRunIds(indexedTaskRows(lines, taskId, index), nowMs, livenessBoundMs, taskId);
}

/** P29(ii): starts since the latest owned `pr.opened` or {@link isMergeCreditLine} reset; successful
 *  loops belong to {@link dispatchesEver}. Exclude W1-T2423 preflight refusals and W1-T3523
 *  {@link orphanedRunIds}, since host death must not spend task budget. Any other run-produced row
 *  defeats orphan status; only recognized infrastructure refusals exclude it. Unrecognized failures
 *  count. W1-T4691: `dispatch.breaker_released` resets halted tasks without a new PR;
 *  {@link seedCountFromCircuitBreak} handles restart. */
interface DispatchStreakTally {
  count: number;
  excludedDispatches: number;
  excludedByReason: Record<string, number>;
  /** The newest reset row's identity: a count that dropped when it changed is that reset, not a rotation. */
  lastReset?: string;
}

/** `taskId`'s rows in timestamp order. A rotation union is live-first, then newest-first
 *  ({@link readLedgerUnionBounded}), and the streak resets on the first forward-progress row it walks,
 *  so walking a union in input order counted archived dispatches AFTER a live reset (measured
 *  2026-09-29: six released tasks still read circuit-broken). Already-ordered rows, and rows missing a
 *  `ts`, keep input order; the sort is stable. */
function taskRowsInTimeOrder(rows: ReadonlyArray<Record<string, unknown>>, taskId: string): ReadonlyArray<Record<string, unknown>> {
  // Each rotation re-archives the rows the live file retained, so a union carries up to one copy per
  // archive (measured 2026-09-29: W1-T2982's 32 dispatches read as 1,584). One step for one run at
  // one instant is one event, so its copies collapse here; rows without a ts or run_id are kept as they are.
  const seen = new Set<string>();
  const own = rows.filter((line) => {
    if (line.task_id !== taskId) return false;
    if (typeof line.ts !== "string" || typeof line.run_id !== "string") return true;
    const key = `${line.run_id}|${String(line.step)}|${line.ts}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (!own.every((line) => typeof line.ts === "string")) return own;
  let ordered = true;
  for (let i = 1; i < own.length && ordered; i++) ordered = (own[i - 1]!.ts as string) <= (own[i]!.ts as string);
  if (ordered) return own;
  return own
    .map((line, i) => ({ line, i }))
    .sort((a, b) => ((a.line.ts as string) < (b.line.ts as string) ? -1 : (a.line.ts as string) > (b.line.ts as string) ? 1 : a.i - b.i))
    .map(({ line }) => line);
}

function dispatchStreakTally(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index?: LedgerIndex,
  opts: OrphanDetectionOpts = {},
): DispatchStreakTally {
  const rows = taskRowsInTimeOrder(indexedTaskRows(lines, taskId, index), taskId);
  // A run's terminal verdict follows its start, so collect exclusions before counting starts.
  const refusalByRunId = new Map<string, string>();
  const runRows = runErrorRunRows(rows);
  for (const line of rows) {
    const refusal = line.task_id === taskId && line.step === "verdict" ? streakRefusal(line, typeof line.run_id === "string" ? runRows.get(line.run_id) : undefined) ?? (environmentalCause(line.cause) ? line.cause : undefined) : undefined;
    if (refusal !== undefined && typeof line.run_id === "string") refusalByRunId.set(line.run_id, refusal);
  }
  const orphanRunIds = orphanedRunIds(lines, taskId, index, opts);
  let count = 0;
  let excludedDispatches = 0;
  let excludedByReason: Record<string, number> = {};
  let lastReset: string | undefined;
  for (const line of rows) {
    if (line.task_id !== taskId) continue;
    if (isDispatchStreakReset(line)) {
      count = 0; // forward progress — a new PR, a credited merge, an operator release, or a judge's continue
      excludedDispatches = 0;
      excludedByReason = {};
      lastReset = `${String(line.step)}|${String(line.run_id)}|${String(line.ts)}`;
    } else if (line.step === "run.start") {
      const reason = typeof line.run_id === "string"
        ? refusalByRunId.get(line.run_id) ?? (orphanRunIds.has(line.run_id) ? "orphaned_run" : undefined)
        : undefined;
      if (reason !== undefined) {
        excludedDispatches++;
        excludedByReason[reason] = (excludedByReason[reason] ?? 0) + 1;
        continue;
      }
      // Unknown run ids and runs with worker evidence remain counted.
      count++;
    }
  }
  return { count, excludedDispatches, excludedByReason, lastReset };
}

export function dispatchesWithoutNewOwnedPr(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index?: LedgerIndex,
  opts: OrphanDetectionOpts = {},
): number {
  return dispatchStreakTally(lines, taskId, index, opts).count;
}

/** True once `taskId` has been dispatched {@link DEFAULT_MAX_TASK_DISPATCHES} times with no new owned PR since
 *  — dispatch nothing further and escalate exactly once (P29(ii)). Re-derived FRESH from the ledger every call,
 *  so unlike an in-memory flip it PERSISTS across restarts, which is what the W1-T1 storm needed. `opts` reaches
 *  {@link dispatchesWithoutNewOwnedPr}'s own {@link orphanedRunIds} clock/bound override — tests only; every
 *  real caller gets the wall clock and {@link DEFAULT_LIVENESS_BOUND_MS} untouched. */
export function isDispatchBreakerTripped(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  maxDispatches: number = DEFAULT_MAX_TASK_DISPATCHES,
  index?: LedgerIndex,
  opts?: OrphanDetectionOpts,
): boolean {
  return dispatchesWithoutNewOwnedPr(lines, taskId, index, opts) >= maxDispatches;
}

/** SIBLING LIFETIME DISPATCH COUNTER (W1-T271). The streak counter resets on each `pr.opened`, so it
 *  misses tasks that re-dispatch forever while merging genuine no-op PRs. This counts EVERY `run.start`
 *  and no step resets it. W1-T3523 design (ii): orphan exclusions deliberately do not apply here. This
 *  guards repeated dispatch regardless of streak resets; a host-killed worker still spent a slot, and
 *  excluding it would let a task that repeatedly kills its worker (OOM, poison input) re-dispatch forever. */
export function dispatchesEver(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index?: LedgerIndex,
): number {
  return lifetimeDispatchTally(lines, taskId, index).starts;
}

/** The two facts the lifetime cap needs. `daemon.spawn_infra_blocked` is written by the daemon
 * only after `runOne(task)` rejects before any provider can serve a turn; it deliberately names
 * the task in `task`, while the child writes its preceding `run.start` under `task_id`. Keeping
 * both counters visible prevents an absence-based exemption from forgiving a task-owned crash. */
export interface LifetimeDispatchTally {
  starts: number;
  capacityBlocked: number;
}

/** Derive one task's durable lifetime-dispatch inputs from either the live ledger or an audited
 * archive projection. A capacity receipt is a fleet-wide refusal stamped by its writer; every
 * other worker outcome, including an orphan with no terminal row, stays charged. */
export function lifetimeDispatchTally(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index?: LedgerIndex,
): LifetimeDispatchTally {
  let starts = 0;
  let capacityBlocked = 0;
  for (const line of indexedTaskRows(lines, taskId, index)) {
    if (line.task_id === taskId && line.step === "run.start") starts += 1;
    if (line.task === taskId && line.step === "daemon.spawn_infra_blocked") capacityBlocked += 1;
  }
  return { starts, capacityBlocked };
}

/** Capacity receipts cannot outnumber starts in a complete corpus. If they do, retain the old
 * all-starts count: a partial or malformed join must never make a task dispatchable. */
export function effectiveLifetimeDispatches(tally: LifetimeDispatchTally): number {
  return tally.capacityBlocked > tally.starts ? tally.starts : tally.starts - tally.capacityBlocked;
}

/** W1-T4025: task-attributable lifetime pressure, not a terminal ceiling. Capacity refusals,
 * infrastructure refusals, and proven orphaned worker starts are host evidence.
 * A run with an unknown identity remains counted: uncertainty must not buy an unbounded retry. */
export function taskAttributableLifetimeDispatches(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index?: LedgerIndex,
  opts: OrphanDetectionOpts = {},
): number {
  const rows = indexedTaskRows(lines, taskId, index);
  const orphanRunIds = orphanedRunIds(lines, taskId, index, opts);
  const infrastructureRunIds = new Set<string>();
  const runRows = runErrorRunRows(rows);
  for (const line of rows) {
    if (line.task_id === taskId && line.step === "verdict" &&
        typeof line.run_id === "string" && streakRefusal(line, runRows.get(line.run_id)) !== undefined) {
      infrastructureRunIds.add(line.run_id);
    }
  }
  let starts = 0;
  let capacityBlocked = 0;
  for (const line of rows) {
    if (line.step === "run.start" && line.task_id === taskId) {
      if (typeof line.run_id !== "string" ||
          (!orphanRunIds.has(line.run_id) && !infrastructureRunIds.has(line.run_id))) starts += 1;
    }
    if (line.step === "daemon.spawn_infra_blocked" && line.task === taskId) capacityBlocked += 1;
  }
  return effectiveLifetimeDispatches({ starts, capacityBlocked });
}

/** Repeated attributable work is a signal for the adaptive judge, never a refusal wall. Asked once per candidate, so a caller
 *  hands over its snapshot's `index`: without one, each call reads every row's timestamp and task again. OBSERVED 2026-12-26
 *  on core: 95 s of the daemon's 1,597 busy seconds in one half hour. */
export function hasRepeatedTaskAttributableLifetimeDispatches(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index?: LedgerIndex,
  opts: OrphanDetectionOpts = {},
): boolean {
  return taskAttributableLifetimeDispatches(lines, taskId, index, opts) > 1;
}

/** THE THRESHOLD IS A MEASUREMENT, NOT A GUESS (W1-T271): 274 of 282 ever-dispatched tasks (97%) were
 *  dispatched 1-4 times ever, and every count at or above 5 is a documented FAILURE. 10 sits above the ENTIRE
 *  legitimate population. Why: the corpus and per-task counts are in docs/forensics/status.md */
export const DEFAULT_MAX_TASK_LIFETIME_DISPATCHES = 10;

/** True once `taskId` has been dispatched {@link DEFAULT_MAX_TASK_LIFETIME_DISPATCHES} times EVER — unaffected
 *  by any `pr.opened`. Consulted ALONGSIDE the streak breaker, never in place of it. */
export function isLifetimeDispatchCapExceeded(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  maxLifetimeDispatches: number = DEFAULT_MAX_TASK_LIFETIME_DISPATCHES,
  index?: LedgerIndex,
): boolean {
  return effectiveLifetimeDispatches(lifetimeDispatchTally(lines, taskId, index)) >= maxLifetimeDispatches;
}

/** W1-T1266 BACKSTOP, W1-T3523 design (iii): report repeated host death separately from task stalls;
 *  ignoring orphans without a replacement bound would silently redispatch forever (design falsifier).
 *  Ordinary dispatch control stays {@link DEFAULT_MAX_TASK_DISPATCHES}'s. Same size, separate meaning:
 *  all six tasks measured 2026-09-13 had exactly five orphans, evidence about the host, not the task. */
export const DEFAULT_MAX_TASK_ORPHANED_DISPATCHES = 5;

/** WHAT {@link isOrphanFaultTripped} SAW — {@link DispatchBreakerDetail}'s host-fault sibling. `reason` is
 *  the text an escalation call site (mirroring `escalateCircuitBreak`/`escalateLifetimeCapExceeded`, both in
 *  lib/escalation-catalogue.ts, neither wired to this yet — see this task's PR body) would surface verbatim;
 *  it names the HOST and the run_ids so an operator reading only a title can tell this apart from the
 *  per-task circuit breaker's own reason. */
export interface OrphanFaultDetail {
  tripped: boolean;
  /** Every orphaned run_id this evaluation saw for `taskId`, oldest-observed first. */
  orphanRunIds: string[];
  maxOrphanedDispatches: number;
  reason: string;
}

/** {@link orphanedRunIds}, judged against a bound (design iii) — `taskId`'s worker has been killed by its
 *  host, with no evidence of ever running, at least `maxOrphanedDispatches` times. Never resets on `pr.opened`
 *  the way {@link dispatchesWithoutNewOwnedPr} does: a host that kills a worker five times and then happens to
 *  let one succeed is still a host worth naming, so this counts every orphan `orphanedRunIds` finds, not a
 *  streak since the last success. */
export function evaluateOrphanFault(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index?: LedgerIndex,
  opts: OrphanDetectionOpts & { maxOrphanedDispatches?: number } = {},
): OrphanFaultDetail {
  const maxOrphanedDispatches = opts.maxOrphanedDispatches ?? DEFAULT_MAX_TASK_ORPHANED_DISPATCHES;
  const orphanRunIds = [...orphanedRunIds(lines, taskId, index, opts)];
  const tripped = orphanRunIds.length >= maxOrphanedDispatches;
  const reason = tripped
    ? `HOST FAULT, not a task failure: ${taskId}'s worker was killed by its host before writing any evidence ` +
      `of running, ${orphanRunIds.length} time(s) (run_ids: ${orphanRunIds.join(", ")}) — at or above the ` +
      `${maxOrphanedDispatches}-orphan bound. This names the infrastructure, never the task.`
    : `${taskId} has ${orphanRunIds.length} orphaned run(s) (run_ids: ${orphanRunIds.join(", ") || "none"}), ` +
      `below the ${maxOrphanedDispatches}-orphan host-fault bound.`;
  return { tripped, orphanRunIds, maxOrphanedDispatches, reason };
}

/** Thin boolean read over {@link evaluateOrphanFault} — {@link isDispatchBreakerTripped}'s host-fault sibling. */
export function isOrphanFaultTripped(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  maxOrphanedDispatches: number = DEFAULT_MAX_TASK_ORPHANED_DISPATCHES,
  index?: LedgerIndex,
  opts?: OrphanDetectionOpts,
): boolean {
  return evaluateOrphanFault(lines, taskId, index, { ...opts, maxOrphanedDispatches }).tripped;
}

/** Per-process, cross-tick memory {@link evaluateDispatchBreaker} uses to notice an impossible regression
 *  (W1-T206): a task's count dropping without the `pr.opened` line that would explain it. In-memory only, so a
 *  RESTART starts empty; {@link isDispatchBreakerTripped} covers the cross-restart case. */
export interface DispatchBreakerCache {
  /** @internal highest per-task `dispatchesWithoutNewOwnedPr` count observed while the ledger was readable. */
  lastCounts: Map<string, number>;
  /** @internal the newest streak-reset row each `lastCounts` entry was observed under (W1-T7742). */
  lastResets?: Map<string, string | undefined>;
}

export function createDispatchBreakerCache(): DispatchBreakerCache {
  return { lastCounts: new Map(), lastResets: new Map() };
}

/**
 * One dispatch-breaker outcome. `"indeterminate"` fires instead of a false `"clear"` in the two cases where
 * trusting a fresh count would be trusting an ABSENCE as proof (W1-T206): the ledger file is gone after this
 * cache has seen a nonzero count, or the fresh count is LOWER with no `pr.opened` line to explain the drop. The
 * caller treats it as skip-this-tick — never escalates on it alone, never folds it into escalate-now.
 */
export type DispatchBreakerState = "tripped" | "clear" | "indeterminate";

/** WHAT THE BREAKER SAW, not merely that it fired (the W1-T314 gap): the refusal row used to carry the task id
 *  and nothing else. Every field is a value the decision CONSUMED, from the one evaluation that produced
 *  `state`, never a second call that could answer differently. */
export interface DispatchBreakerDetail {
  /** The outcome the gate ACTED on — post-corroboration when corroboration ran. */
  state: DispatchBreakerState;
  /** The outcome the LEDGER alone produced, BEFORE corroboration — kept distinct from {@link state} so "the
   *  ledger said tripped and GitHub cleared it" stays readable as the two facts it is. */
  ledgerState: DispatchBreakerState;
  /** `dispatchesWithoutNewOwnedPr` at decision time — the count the comparison used. */
  freshCount: number;
  /** Runs excluded since the last owned PR or merge credit, from this evaluation's ledger scan. */
  excludedDispatches: number;
  /** The exclusion count by terminal verdict, plus `orphaned_run` for stale starts with no later row. */
  excludedByReason: Record<string, number>;
  /** The bound `freshCount` was compared against. */
  maxDispatches: number;
  /** The cache's prior count for this task; absent on the first observation. W1-T2425: the cache may itself
   *  have been seeded from the newest breaker-refusal row (see {@link seedCountFromCircuitBreak}), so this can
   *  be present on a process's very first call. */
  priorCount?: number;
  /** Whether a `pr.opened` line exists — the regression check's second term. */
  hasNewOwnedPr: boolean;
  /** The three-way corroboration answer. ABSENT when it was never consulted; absent and `"unreadable"` are
   *  different facts, and this repo has collapsed that distinction repeatedly. */
  corroboration?: "corroborated" | "not-corroborated" | "unreadable";
}

/** The core evaluator — the two public entry points are thin `.state` reads over it. Corroboration runs only
 *  when the caller PASSES the key: presence, not value, because `undefined` is a real answer meaning "the
 *  gateway offered no read", reported as `"unreadable"`. */
export function evaluateDispatchBreakerDetailed(
  ledgerPath: string,
  taskId: string,
  cache: DispatchBreakerCache,
  opts: {
    maxDispatches?: number;
    ledgerFs?: LedgerFsDeps;
    openHeadBranches?: OpenHeadBranchesSource;
    snapshot?: LedgerSnapshot;
  } = {},
): DispatchBreakerDetail {
  const maxDispatches = opts.maxDispatches ?? DEFAULT_MAX_TASK_DISPATCHES;
  const ledgerFs = opts.ledgerFs ?? realLedgerFs;
  // ledger-read-intent: live — the dispatch breaker wants the newest rows only.
  const lines = opts.snapshot?.lines ?? readLedgerLines(ledgerPath, ledgerFs);
  // R-23: ONE pass to bucket, then per-task lookups — the helpers below otherwise walk the whole array each.
  const index = opts.snapshot?.index ?? buildLedgerIndex(lines);
  const { count: freshCount, excludedDispatches, excludedByReason, lastReset } = dispatchStreakTally(lines, taskId, index);
  const resetKeys = (cache.lastResets ??= new Map());
  let priorCount = cache.lastCounts.get(taskId);
  // W1-T2425: FIRST OBSERVATION OF THIS TASK IN THIS PROCESS — seed the baseline from the breaker's own on-disk
  // record so the regression arm below is reachable across a restart. Only ever on a MISS (a live process's own
  // observation outranks the ledger's), and only from the lines already read here.
  if (priorCount === undefined) {
    const seeded = seedCountFromCircuitBreak(lines, taskId, index);
    if (seeded !== undefined) {
      priorCount = seeded;
      cache.lastCounts.set(taskId, seeded);
    }
  }
  const hasNewOwnedPr = lastPrOpened(lines, taskId, index) !== undefined;
  const base = { freshCount, excludedDispatches, excludedByReason, maxDispatches, priorCount, hasNewOwnedPr };

  // W1-T7742: a reset written since the prior observation (a release, a judge's continue) explains the drop.
  const resetSincePrior = resetKeys.has(taskId) && resetKeys.get(taskId) !== lastReset;
  if (priorCount !== undefined && freshCount + excludedDispatches < priorCount && !hasNewOwnedPr && !resetSincePrior) {
    // count regressed with nothing in the ledger to explain it — runs now excluded as infrastructure DO explain it
    return { ...base, state: "indeterminate", ledgerState: "indeterminate" };
  }

  cache.lastCounts.set(taskId, freshCount);
  resetKeys.set(taskId, lastReset);
  const ledgerState: DispatchBreakerState = freshCount >= maxDispatches ? "tripped" : "clear";
  if (ledgerState !== "tripped" || !("openHeadBranches" in opts)) {
    return { ...base, state: ledgerState, ledgerState };
  }
  // W1-T2318: RESOLVED HERE, PAST THE GUARD — the only line that may read the list, reached only for a task
  // already tripped. Resolving the thunk at the call site would evaluate it on every call, clear tasks
  // included. An array, null or undefined passes through untouched.
  const branches = resolveOpenHeadBranches(opts.openHeadBranches);
  const corroboration = corroboratesForwardProgress(branches, taskId);
  return { ...base, ledgerState, corroboration, state: corroboration === "corroborated" ? "clear" : "tripped" };
}

export function evaluateDispatchBreaker(
  ledgerPath: string,
  taskId: string,
  cache: DispatchBreakerCache,
  opts: { maxDispatches?: number; ledgerFs?: LedgerFsDeps } = {},
): "tripped" | "clear" | "indeterminate" {
  return evaluateDispatchBreakerDetailed(ledgerPath, taskId, cache, opts).state;
}

/** W1-T414: does GitHub's OWN view of open PRs corroborate `taskId`'s forward progress, even when THIS host's
 *  ledger has no local `pr.opened` line? The streak reset is a statement about a BRANCH NAME, visible
 *  identically from every host. THREE-WAY, NOT BOOLEAN: collapsing `"unreadable"` into `"not-corroborated"`
 *  would let a network blip silently withdraw an already-legitimate reset. */
export function corroboratesForwardProgress(
  openHeadBranches: ReadonlyArray<PrRef> | null | undefined,
  taskId: string,
): "corroborated" | "not-corroborated" | "unreadable" {
  if (openHeadBranches == null) return "unreadable"; // null (failed read) or undefined (unoffered)
  const owned = openHeadBranches.some((pr) => {
    const head = pr.headRefName;
    return head !== undefined &&
      (ownsBranch(head, taskId) || isBareRunBranch(head, taskId) || isOwnedSlugBranch(head, taskId));
  });
  return owned ? "corroborated" : "not-corroborated";
}

/** W1-T414: {@link evaluateDispatchBreaker}, CORROBORATED by GitHub's own view of open PRs before a `"tripped"`
 *  verdict is handed back. ONLY `"tripped"` is reconsidered, and only in ONE direction. UNREADABLE FALLS BACK
 *  TO THE LOCAL COUNT — this can only relax a trip, never add one. */
export function evaluateDispatchBreakerCorroborated(
  ledgerPath: string,
  taskId: string,
  cache: DispatchBreakerCache,
  openHeadBranches: ReadonlyArray<PrRef> | null | undefined,
  opts: { maxDispatches?: number; ledgerFs?: LedgerFsDeps } = {},
): "tripped" | "clear" | "indeterminate" {
  return evaluateDispatchBreakerCorroboratedDetailed(ledgerPath, taskId, cache, openHeadBranches, opts).state;
}

/** The open-head-branch list, or a thunk producing it on demand (W1-T2318), so the boot path gets the ABILITY
 *  to walk the board without paying for the walk: the only site that resolves it sits past the already-tripped
 *  guard. Array, `null` and `undefined` behave exactly as before. */
export type OpenHeadBranchesSource =
  | ReadonlyArray<PrRef>
  | null
  | undefined
  | (() => ReadonlyArray<PrRef> | null | undefined);

/** Collapse an {@link OpenHeadBranchesSource} to the value `corroboratesForwardProgress` reads. */
export function resolveOpenHeadBranches(
  source: OpenHeadBranchesSource,
): ReadonlyArray<PrRef> | null | undefined {
  return typeof source === "function" ? source() : source;
}

export function evaluateDispatchBreakerCorroboratedDetailed(
  ledgerPath: string,
  taskId: string,
  cache: DispatchBreakerCache,
  openHeadBranches: OpenHeadBranchesSource,
  opts: { maxDispatches?: number; ledgerFs?: LedgerFsDeps; snapshot?: LedgerSnapshot } = {},
): DispatchBreakerDetail {
  return evaluateDispatchBreakerDetailed(ledgerPath, taskId, cache, { ...opts, openHeadBranches });
}

/** Escape a string for literal use inside a `RegExp` (dot/hyphen-safe task ids). */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `Remudero-Task: <id>` claimed as false for THIS task by a `correction.provenance` line (P9-iv, a FIRST-CLASS
 *  event): the operator has established the credit is wrong, so it must never re-surface. */
function debunkedTrailerUrls(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index?: LedgerIndex,
): Set<string> {
  const out = new Set<string>();
  for (const line of indexedTaskRows(lines, taskId, index)) {
    if (
      line.step === "correction.provenance" &&
      line.task_id === taskId &&
      typeof line.claimed_pr_url === "string"
    ) {
      out.add(line.claimed_pr_url);
    }
  }
  return out;
}

/**
 * CORRECTIONS WIN, SUPREME (P9-iv / W1-T75): the line debunks a claimed url AND names the actual one, credited
 * directly and checked BEFORE rungs (a)/(b)/(c), a stale `pr.opened` being no more trustworthy than the fuzzy
 * search this outranked. The actual PR is NOT re-subjected to the ownership and anchor asserts — a deliberate
 * human act SUPERSEDES them, and the real PR is often hand-authored from a non-`run-` branch. Last wins.
 */
function latestActualPrUrl(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index?: LedgerIndex,
): string | undefined {
  let url: string | undefined;
  for (const line of indexedTaskRows(lines, taskId, index)) {
    if (
      line.step === "correction.provenance" &&
      line.task_id === taskId &&
      typeof line.actual_pr_url === "string"
    ) {
      url = line.actual_pr_url; // keep scanning: last correction wins
    }
  }
  return url;
}

export { taskIdFromRunBranch };

/**
 * Extract the task id a SLUG branch declares in its own name — the shape {@link taskIdFromRunBranch} cannot
 * read, having no `run-` prefix (W1-T2629). PURE: the caller decides whether the id is credited. TRAP 1,
 * REUSED RATHER THAN REINVENTED: a bare prefix match would let `W1-T15` credit from a `W1-T152` branch, so
 * normalisation DELETES the hyphen boundary and one check replaces it — a candidate matches at the START of the
 * normalised head AND the next character is NOT A DIGIT. LONGEST MATCH WINS, the candidates being unordered.
 */
export function taskIdFromSlugBranch(
  head: string | undefined,
  candidateIds: Iterable<string>,
): string | undefined {
  if (!head) return undefined;
  const normalize = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const normalizedHead = normalize(head);
  if (!normalizedHead) return undefined;
  let best: string | undefined;
  let bestLength = -1;
  for (const candidateId of candidateIds) {
    const normalizedCandidate = normalize(candidateId);
    if (!normalizedCandidate) continue;
    if (!normalizedHead.startsWith(normalizedCandidate)) continue;
    const after = normalizedHead[normalizedCandidate.length];
    if (after !== undefined && /[0-9]/.test(after)) continue; // TRAP 1: digit boundary veto
    if (normalizedCandidate.length > bestLength) {
      best = candidateId;
      bestLength = normalizedCandidate.length;
    }
  }
  return best;
}

/** RUNG (c) OWNERSHIP-ASSERT (MASTER-PLAN P16 / W1-T69): a trailer credit is only trustworthy if the PR was
 *  opened from THIS task's own branch. LOAD-BEARING for the fix rung too (W1-T76), which amends the SAME run
 *  branch. SCOPE NARROWED 2026-07-30 (operator ruling): for a MERGED PR an anchored trailer is sufficient and
 *  the branch NAME may not veto it, but this REMAINS the gate for non-merged PRs and for rung (c2).
 *  Why: the old rule stranded W1-T64's real PR #115 permanently */
function ownsBranch(head: string | undefined, taskId: string): boolean {
  if (!head) return false;
  return new RegExp(`^run-${escapeRegExp(taskId)}-\\d+$`).test(head);
}

/** What is known about one remote branch, gathered by the caller (W1-T447). */
export interface BranchFacts {
  name: string;
  /** The most decisive PR state for this head: merged beats closed beats open. `"unknown"` means the caller
   *  could not prove a complete read, and must NEVER be produced by treating one as `"none"` (W1-T2246). */
  prState: "merged" | "closed" | "open" | "none" | "unknown";
  /** The tip is already an ancestor of main. `"unknown"` means the check could not be evaluated, and is
   *  DELIBERATELY NOT `false`, which is a decided "not an ancestor" (W1-T2246). */
  tipInMain: boolean | "unknown";
  /** The branch NAME appears in `src/`, `scripts/`, `deploy/` or `.github/`. */
  namedInSource: boolean;
  /** PATCH-ID EQUIVALENCE (W1-T2247): the cherry check decides only a quarter of a held set alone and MISLABELS
   *  A SQUASH-MERGE AS ABSENT, so it is never consulted once `prState` has resolved a branch. It exists for the
   *  OTHER shape: no PR at all, but commits already equivalent to main's. Omitted = not proven equivalent. */
  patchIdEquivalentInMain?: boolean;
  /** TASK ID THE BRANCH NAME ITSELF DECLARES (W1-T2629), resolved by the caller. Omitted means "never
   *  resolved", NOT "resolves to nothing", so an absent measurement cannot manufacture a split. */
  namedTaskId?: string;
  /** WHETHER {@link namedTaskId}'s task is merge-credited, per the caller's OWN existing read — never a second
   *  definition of merge credit. Omitted beside a present `namedTaskId` reads as "not proven credited". */
  namedTaskCredited?: boolean;
}

/** WHY A BRANCH LANDS WHERE IT LANDS (W1-T2247): five distinct reasons a branch is deletable or held, plus two
 *  carried over — NEVER one shared string. The squash-patch-id reason exists because the cherry check's blind
 *  spot must not be reported as a genuine "no PR ever". The two named-task reasons (W1-T2629) are NOT a sixth
 *  deletable disjunct: a task shipping elsewhere proves nothing about THIS branch's commits. */
export type BranchReapReason =
  | "protected"
  | "merged"
  | "merged_squash_patch_id_differs"
  | "closed_unmerged"
  | "tip_in_main"
  | "patch_id_equivalent"
  | "open"
  | "no_pr_ever"
  | "named_task_credited"
  | "named_task_open"
  | "state_undetermined";

/** Operator-facing label for each {@link BranchReapReason} — never printed as one shared string. */
export const BRANCH_REAP_REASON_LABEL: Readonly<Record<BranchReapReason, string>> = {
  protected: "guarded — named in source or on the declared list",
  merged: "PR merged",
  merged_squash_patch_id_differs:
    "PR merged (squash) — patch id differs from main, so patch-id alone would misreport this as absent",
  closed_unmerged: "PR closed unmerged — already declined by a human, not unknown",
  tip_in_main: "no PR — every commit already an ancestor of main",
  patch_id_equivalent: "no PR — every commit patch-id equivalent to a commit already in main, resolved without judgement",
  open: "PR open — in use, not swept",
  no_pr_ever: "no PR ever opened and no commit proven landed — the residue that needs adjudication",
  named_task_credited:
    "no PR — branch names a task already merge-credited elsewhere, but that does not prove THIS branch's own commits are in main — still needs adjudication",
  named_task_open:
    "no PR — branch names a task that is not merge-credited — a candidate stuck-task flag, still needs adjudication",
  state_undetermined: "could not be proven either way — state undetermined, not a confirmed no-PR hold",
};

/** The dry run's answer: three disjoint buckets plus the drift alarms (W1-T447, W1-T2228). */
export interface BranchReapPlan {
  deletable: string[];
  guarded: string[];
  hold: string[];
  /** SUBSET OF `hold` (W1-T2246): held because one of the two facts could not be PROVEN, not because they were
   *  decided. A manifest calling both cases "no PR" cannot tell an operator which held branches are the only
   *  copy. */
  undetermined: string[];
  /** Branches the NAME GREP protects that the declared list does not — the drift signal. */
  undeclaredGuards: string[];
  /** DECLARED, but no branch of that name is on origin (W1-T2228). `facts` holds only branches that EXIST, so
   *  this is the one comparison that must run against the full declared list. Citation status is irrelevant
   *  here: an ephemeral guard is routinely absent between landings, so "no branch on origin" is not drift. */
  missingBranches: string[];
  /** EVERY BRANCH NAMES THE TEST THAT PLACED IT (W1-T2247): one reason per entry, WITHIN whichever bucket the
   *  name landed in, so a reader greps it instead of re-deriving "why". */
  reasons: Record<string, BranchReapReason>;
}

/**
 * Classify remote branches for a DRY-RUN reap. PURE: no git, no network, no deletion.
 *
 * PROTECTION IS EVALUATED FIRST AND WINS OUTRIGHT — the whole safety argument: a landing branch can be both a
 * MERGED PR head and a live code constant, so the other order would delete a branch its own source names.
 * DELETABLE IS THREE DISJUNCTS and the third needs no trust: a merged head, a closed-unmerged head, or no PR
 * with a tip already in main. `"unknown"` NEVER SATISFIES ONE. `undeclaredGuards` IS AN ALARM, NOT A RESULT.
 * Why: `heartbeat` and the ephemeral landing branches — docs/forensics/status.md
 */
export function planBranchReap(
  facts: readonly BranchFacts[],
  declaredGuards: readonly string[],
): BranchReapPlan {
  const declared = new Set(declaredGuards);
  const plan: BranchReapPlan = {
    deletable: [],
    guarded: [],
    hold: [],
    undetermined: [],
    undeclaredGuards: [],
    missingBranches: [],
    reasons: {},
  };
  // THE RAW CANDIDATE, computed against the declared list rather than `facts`, which has no row for a branch no
  // longer on origin. PURE and UNCONDITIONAL: this function has no citation information, so the caller, which
  // has the citation scan, decides a dead declaration from an ephemeral one (W1-T2228 (v)).
  const factNames = new Set(facts.map((f) => f.name));
  for (const name of declaredGuards) {
    if (name !== "main" && !factNames.has(name)) plan.missingBranches.push(name);
  }
  for (const f of facts) {
    // `main` is never a candidate, whatever else is true of it.
    const isGuarded = f.namedInSource || isDeclaredBranchGuard(f.name, declaredGuards);
    if (isGuarded) {
      plan.guarded.push(f.name);
      plan.reasons[f.name] = "protected";
      if (f.namedInSource && !declared.has(f.name) && !isDeclaredBranchGuard(f.name, declaredGuards)) {
        plan.undeclaredGuards.push(f.name);
      }
      continue;
    }
    // MERGED AND CLOSED ARE DECIDED BY `prState` ALONE, BEFORE PATCH ID IS EVEN CONSULTED (W1-T2247: a
    // squash-merged branch must never read "absent" merely because its patch id differs). `patchIdEquivalentIn-
    // Main` only ever SPLITS THE REASON for an already-deletable merged head.
    if (f.prState === "merged") {
      plan.deletable.push(f.name);
      plan.reasons[f.name] = f.patchIdEquivalentInMain === false ? "merged_squash_patch_id_differs" : "merged";
      continue;
    }
    if (f.prState === "closed") {
      plan.deletable.push(f.name);
      plan.reasons[f.name] = "closed_unmerged";
      continue;
    }
    if (f.prState === "none" && f.tipInMain === true) {
      plan.deletable.push(f.name);
      plan.reasons[f.name] = "tip_in_main";
      continue;
    }
    // THE FOURTH DISJUNCT (W1-T2247): no PR at all, and every commit patch-id equivalent to one already in main
    // — content-identical even where the tip check reads `false` or `"unknown"`, since a rebase changes the sha
    // without changing the patch. Removing the ref cannot lose information.
    if (f.prState === "none" && f.patchIdEquivalentInMain === true) {
      plan.deletable.push(f.name);
      plan.reasons[f.name] = "patch_id_equivalent";
      continue;
    }
    plan.hold.push(f.name);
    // `"unknown"` PR state means merged/closed was never ruled out; `"none"` paired with an `"unknown"` tip
    // means the third disjunct's own precondition was never provable — "could not tell" (W1-T2246).
    if (f.prState === "unknown" || (f.prState === "none" && f.tipInMain === "unknown")) {
      plan.undetermined.push(f.name);
      plan.reasons[f.name] = "state_undetermined";
    } else if (f.prState === "open") {
      plan.reasons[f.name] = "open";
    } else if (f.namedTaskId !== undefined) {
      // W1-T2629: the branch's name declares a task id the run-anchored extractor cannot read. NEITHER outcome
      // moves this branch out of `hold`: a task shipping by another route does not prove THIS branch's commits
      // are in main, so this is a mechanically-checkable CITATION for the same adjudication, never a verdict.
      plan.reasons[f.name] = f.namedTaskCredited === true ? "named_task_credited" : "named_task_open";
    } else {
      // Confirmed: no PR ever, tip not an ancestor, not patch-id equivalent, and no resolvable task named —
      // the residue W1-T2247 exists to size correctly (20, not 75).
      plan.reasons[f.name] = "no_pr_ever";
    }
  }
  return plan;
}

/** A CITATION FOR ONE ADJUDICATION VERDICT (W1-T2247) — the residue `planBranchReap` could not resolve
 *  mechanically. A judgement without a falsifier is a guess: a citation names EITHER a plan task id the change
 *  would serve OR a symbol and path in the CURRENT tree, both re-checkable by a grep. */
export type AdjudicationCitation =
  | { kind: "plan_task"; taskId: string }
  | { kind: "tree_symbol"; path: string; exists: boolean };

/** One operator-facing verdict on a held, no-PR branch (W1-T2247 design (iii)). */
export interface AdjudicationVerdict {
  branch: string;
  verdict: "still needed" | "no longer needed";
  /** Absent means the verdict cites nothing — {@link admitAdjudicationVerdict} refuses it. */
  citation?: AdjudicationCitation;
}

/** {@link admitAdjudicationVerdict}'s answer: never a silent downgrade, only admit or refuse. */
export interface AdjudicationAdmission {
  admissible: boolean;
  /** Set only when `admissible` is `false` — why this verdict does not count as an answer. */
  refusalReason?: string;
}

/** THE VERDICT CARRIES ITS CITATION OR IT IS REFUSED (W1-T2247) — refused outright, never downgraded, because
 *  an accepted guess is indistinguishable from a checked answer downstream. PURE: it only checks that a
 *  citation is PRESENT and non-empty, leaving the walk of the plan and tree to the caller. */
export function admitAdjudicationVerdict(verdict: AdjudicationVerdict): AdjudicationAdmission {
  const c = verdict.citation;
  const hasPlanCitation = c?.kind === "plan_task" && c.taskId.trim().length > 0;
  const hasTreeCitation = c?.kind === "tree_symbol" && c.path.trim().length > 0;
  if (!hasPlanCitation && !hasTreeCitation) {
    return {
      admissible: false,
      refusalReason:
        `adjudication verdict for "${verdict.branch}" cites neither a plan task id nor a current ` +
        "tree symbol — refused, not downgraded (W1-T2247 rationale §5)",
    };
  }
  return { admissible: true };
}

/** The BARE run-branch form, with no timestamp suffix. Older and hand dispatches produced it — W1-T152's own
 *  merged PR #793 is this shape. Kept separate so rung (c2), which credits BY branch, stays strict. */
function isBareRunBranch(head: string, taskId: string): boolean {
  return head === `run-${taskId}`;
}

/**
 * The SLUG run-branch form — the task's own branch under a descriptive name rather than a timestamp. Third
 * accepted claim form: the old rule refused merged, correctly-trailered PRs whose branches "lacked only the
 * `-<epochMs>` suffix", so such a PR vetoed its own credit permanently, a merged PR's head never changing. THE
 * TRAILING `-` IS THE ENTIRE PREFIX-COLLISION GUARD (TRAP 1), KEPT OUT OF `ownsBranch`: widening that would
 * reach the corroboration rungs and grant credit the ruling deliberately refused.
 */
function isOwnedSlugBranch(head: string, taskId: string): boolean {
  return head.startsWith(`run-${taskId}-`);
}

/**
 * RUNG (c) FOREIGN-BRANCH VETO (operator ruling 2026-07-30). `true` iff `head` is a run-branch claiming a
 * DIFFERENT task — that, and ONLY that, still vetoes a trailer credit, a branch carrying no task claim vetoing
 * nothing. PREFIX COLLISION (TRAP 1) is held off by the BOUNDARY CHARACTER, not by avoiding prefix matching:
 * {@link isOwnedSlugBranch} does prefix-match, and the required hyphen is what makes it safe.
 */
function branchClaimsOtherTask(head: string | undefined, taskId: string): boolean {
  if (!head) return false; // unresolved head ref carries no claim — cannot veto
  if (!head.startsWith("run-")) return false; // no task claim encoded at all
  // `run-unfiled-<…>` is the head-identity gate's shape for a code PR that names NO task, so it claims
  // none. Read as `run-<id>-<epoch>` it vetoed every trailer credit on such a PR: W1-T3991 (#6569)
  // was re-dispatched four times as already_satisfied (measured 2026-09-22).
  if (head.startsWith("run-unfiled-")) return false;
  return !ownsBranch(head, taskId) && !isBareRunBranch(head, taskId) && !isOwnedSlugBranch(head, taskId);
}

/**
 * RUNG (c) ACCEPT TEST — the operator's 2026-07-30 ruling, implemented verbatim: an exactly-anchored trailer on
 * a MERGED PR is sufficient evidence and the head-branch NAME may no longer veto it, WITH a guard that a branch
 * clearly belonging to a different task can never credit. TRAP 2 — NO NON-MERGED CREDIT PATH: `state` is
 * asserted MERGED **here**, from the PrRef, not trusted from a method name a fixture may implement with any
 * state. Why: the old assert refused seven merged, correctly-trailered PRs — docs/forensics/status.md
 */
export function creditsByAnchoredTrailer(
  state: string,
  head: string | undefined,
  body: string | undefined,
  taskId: string,
  /** W1-T2387: does the COMMIT surface carry this task's anchored trailer for this PR? The union searches two
   *  surfaces, so the re-verify must check both or it discards the candidate the search just produced. Defaults
   *  FALSE. Why: measured on #3005, where the search returned the PR and this function threw it away */
  commitCredits = false,
): boolean {
  // W1-T2387: EITHER anchored surface satisfies this, and NOTHING below is relaxed — the branch veto, the
  // unreadable-head fail-closed and the non-merged ownership check all still apply.
  if (!hasAnchoredTrailer(body, taskId) && !commitCredits) return false;
  if (state.toUpperCase() !== "MERGED") {
    // Non-merged: unchanged from before the ruling (TRAP 2).
    return ownsBranch(head, taskId);
  }
  // UNREADABLE HEAD FAILS CLOSED (W1-T119, unchanged by the ruling). An ABSENT head ref is a read that FAILED,
  // not a branch that carries no claim. The ruling removed the veto power of a branch NAME we can SEE.
  if (!head) return false;
  return !branchClaimsOtherTask(head, taskId);
}

/** `findMergedByTrailerAll`'s fetch bound (W1-T441). The measured worst case is six; this leaves an order of
 *  magnitude of headroom without becoming an unbounded list. */
export const TRAILER_ALL_LIMIT = 50;

/** BOOKKEEPING-ONLY (W1-T441): a changeset that filed, closed or recorded a task rather than building it.
 *  Deliberately WIDER than {@link isPlanOnlyChangeset}, because the close path writes `DECISIONS.md`, which is
 *  NOT in plan scope. Why: the narrow one isolates 3 of 16 multi-hit ids; this isolates all five generators */
export function isBookkeepingOnlyChangeset(files: readonly string[]): boolean {
  return files.length > 0 && files.every((f) => isInPlanScope(f) || f === "DECISIONS.md");
}

/**
 * Prefer the merged PR that IMPLEMENTED `taskId` over a later bookkeeping close (W1-T441). ONE LAYER, AND
 * NEWEST-WINS SURVIVES AS THE FALLBACK, so this can only NARROW. A candidate whose files cannot be read is
 * KEPT: unreadable is missing information, not evidence. A SECOND LAYER (prefer a candidate touching `src/`)
 * WAS BUILT, MEASURED AND REMOVED — it changed the chosen PR in ZERO of the 16 multi-hit ids.
 * Why: this isolates 8 of the 16, including 5/5 generators
 */
export function preferImplementingPr(
  candidates: readonly PrRef[],
  changedFiles: (prUrl: string) => readonly string[] | undefined,
): PrRef | undefined {
  if (candidates.length <= 1) return candidates[0];
  const notBookkeeping = candidates.filter((pr) => {
    const f = changedFiles(pr.url);
    return f === undefined || !isBookkeepingOnlyChangeset(f);
  });
  return (notBookkeeping.length > 0 ? notBookkeeping : candidates)[0];
}

/** RUNG (c) PLAN-ONLY REFUSAL (W1-T413): true iff `files` is non-empty and EVERY path is in plan scope ({@link
 *  isInPlanScope}, CALLED rather than re-derived) — such a PR filed or closed a task, it did not build one.
 *  EMPTY IS FALSE, deliberately: an empty list is what an unreadable read looks like, and "every element of
 *  nothing is in plan scope" is the vacuous pass this repo keeps re-learning. DELETIONS COUNT (#1465). */
export function isPlanOnlyChangeset(files: readonly string[]): boolean {
  return files.length > 0 && files.every((f) => isInPlanScope(f));
}

/** W1-T5553: `files` DELIVERS `task`, whose `files:` are all plan scope — every path declared or its own shard
 *  (#6461), one declared and not its own shard. A filing adds only its own shard, so it stays refused. */
export function isPlanTextDeliverable(task: Pick<Task, "id" | "files">, files: readonly string[]): boolean {
  const declared = new Set(task.files ?? []);
  if (declared.size === 0 || ![...declared].every((f) => isInPlanScope(f))) return false;
  const ownShard = new RegExp(`^plan/tasks\\.d/${escapeRegExp(task.id)}(-|\\.ya?ml$)`);
  return files.every((f) => declared.has(f) || ownShard.test(f)) && files.some((f) => declared.has(f) && !ownShard.test(f));
}

// The plan-only DIFF refusal every credit rung applies (W1-T413), minus isPlanTextDeliverable.
export function refusesAsPlanOnly(task: Pick<Task, "id" | "files">, files: readonly string[]): boolean {
  return isPlanOnlyChangeset(files) && !isPlanTextDeliverable(task, files);
}

/**
 * Persist a VERIFIED already_satisfied credit where deriveStatus reads first (the durable store's
 * `trailer` entry), applying rung (c)'s plan-only refusal first. Without it the worker's verified
 * verdict credited only its own run, the dispatcher's projection disagreed, and the task looped:
 * W1-T3990 re-dispatched four times for $526 against #6492 (measured 2026-09-22). An unreadable file
 * list records nothing, never a guess.
 */
export function persistVerifiedCredit(
  ledgerPath: string,
  task: Pick<Task, "id" | "files"> | string,
  pr: { number: number; url: string },
  files: readonly string[] | undefined,
): "recorded" | "plan-only" | "unreadable" {
  if (!files || files.length === 0) return "unreadable";
  const creditTask = typeof task === "string" ? { id: task } : task;
  if (refusesAsPlanOnly(creditTask, files)) return "plan-only";
  const path = defaultCreditStorePath(ledgerPath);
  saveCreditStore(path, recordCredit(loadCreditStore(path), creditTask.id, { source: "trailer", prUrl: pr.url, prNumber: pr.number, prState: "MERGED" }));
  return "recorded";
}

/** Is `head` this task's OWN run branch, in any of the three accepted forms? A free, in-hand test that lets rung
 *  (c) credit a worker's own PR without reading its file list — the pre-filter that keeps {@link
 *  isPlanOnlyChangeset}'s read off the hot path. */
function ownsOwnRunBranch(head: string | undefined, taskId: string): boolean {
  if (!head) return false;
  return ownsBranch(head, taskId) || isBareRunBranch(head, taskId) || isOwnedSlugBranch(head, taskId);
}

/** RUNG (c) ANCHORED-TRAILER VERIFY (P16 / W1-T69): the merged-trailer search is a fuzzy full-text body search,
 *  capable of matching a PR whose trailer names a DIFFERENT, prefix-sharing id — the "W1-T20c false-credit"
 *  class this rung ratifies. That hit is a first pass; this is the authoritative check. */
function hasAnchoredTrailer(body: string | undefined, taskId: string): boolean {
  if (!body) return false;
  return new RegExp(`^Remudero-Task:\\s*${escapeRegExp(taskId)}\\s*$`, "m").test(body);
}

// ── W1-T2429 — A BUILD ON AN UNCLAIMED BRANCH IS INVISIBLE FOR THE WHOLE TIME A PR IS OPEN ─────

/** W1-T2429 — which shape of run-branch-claim gap {@link runBranchClaimGap} found. `"merged-untraced"`: the PR
 *  MERGED and its trailer already credited the task, but its head was never an accepted claim form, so the gap
 *  leaves no trace. `"open-unattributable"`: still OPEN on an unaccepted head, so no `pr.opened` line is
 *  written and a second dispatch stays admissible until it merges. */
export type RunBranchClaimGapKind = "merged-untraced" | "open-unattributable";

/** W1-T2429 — one PR's run-branch-claim gap, named and nothing else. */
export interface RunBranchClaimGap {
  kind: RunBranchClaimGapKind;
  taskId: string;
  prNumber: number;
  prUrl: string;
  headRefName?: string;
}

/**
 * W1-T2429 — DETECTION, AND NOTHING ELSE (rationale §5). Does `pr` carry `taskId`'s anchored trailer on a head
 * branch that claims the task in NONE of the three accepted forms? A PLAN FILING NAMES NOTHING (acceptance 3):
 */
export function runBranchClaimGap(pr: PrRef, taskId: string): RunBranchClaimGap | undefined {
  if (!hasAnchoredTrailer(pr.body, taskId)) return undefined;
  if (ownsOwnRunBranch(pr.headRefName, taskId)) return undefined;
  const state = pr.state.toUpperCase();
  if (state === "MERGED") {
    return { kind: "merged-untraced", taskId, prNumber: pr.number, prUrl: pr.url, headRefName: pr.headRefName };
  }
  if (state === "OPEN") {
    return { kind: "open-unattributable", taskId, prNumber: pr.number, prUrl: pr.url, headRefName: pr.headRefName };
  }
  return undefined; // CLOSED (unmerged): no credit path either way — nothing to report
}

/** PLAN-ONLY-FILING REFUSAL (W1-T1004) — was `prUrl` opened by a plan-only FILING run, per THAT run's own
 *  positive ledger record, never inferred from the diff? A SEPARATE COPY, NOT A SHARED IMPORT (design note v):
 *  the run-task.ts twin stays private there, and W1-T471 serialises every task naming that file. A plan-only
 *  REVIEW row is diff evidence, so callers pass no `headSha` for a proven plan-text delivery (W1-T5553). */
function isPlanOnlyFilingPr(
  ledgerLines: ReadonlyArray<Record<string, unknown>>,
  prUrl: string,
  index?: LedgerIndex,
  headSha?: string,
): boolean {
  if (index !== undefined && index.rows === ledgerLines) {
    return index.planOnlyFilingPrUrls.has(prUrl) ||
      (headSha !== undefined && index.planOnlyReviewedHeads.get(prUrl)?.has(headSha) === true);
  }
  return ledgerLines.some((l) =>
    l.pr_url === prUrl && l.plan_only === true &&
    (l.step === "pr.opened" || (headSha !== undefined && isPlanOnlyReviewEvidence(l) && l.head_sha === headSha)));
}

/** The review row only offers a safe durable-credit refusal after its head is checked against the merged PR. */
function hasPlanOnlyReviewForPr(
  ledgerLines: ReadonlyArray<Record<string, unknown>>,
  prUrl: string,
  index?: LedgerIndex,
): boolean {
  if (index !== undefined && index.rows === ledgerLines) return index.planOnlyReviewedHeads.has(prUrl);
  return ledgerLines.some((l) => isPlanOnlyReviewEvidence(l) && l.plan_only === true && l.pr_url === prUrl && typeof l.head_sha === "string");
}

/** A review row, or the compact marker rotation carries in its place once the PR's merge is recorded (ledger-carry.ts). */
function isPlanOnlyReviewEvidence(l: Record<string, unknown>): boolean {
  return l.step === "review.posted" || l.step === "review.plan_only_reviewed";
}

/** W1-T5353 — the override record as ONE derivation's per-PAIRING exclusion. The walk asks
 *  {@link CreditOverrideExclusion.excludes} at every rung that would credit a PR, so an overridden pairing is
 *  skipped where it sits and every LATER rung still answers. Applied to the walk's RESULT instead (the
 *  W1-T2970 shape), the durable rung's overridden entry returned first and masked every later legitimate
 *  merge of the same task, forever. */
interface CreditOverrideExclusion {
  /** Whether (task, prNumber) is overridden or reverted. Remembers the FIRST row and revert that excluded one. */
  excludes(prNumber: number | undefined, prUrl?: string): boolean;
  /** The row that excluded a pairing in this derivation, if any — the board's "why". */
  excludedBy(): CreditOverrideRow | undefined;
  /** W1-T14302: the revert that excluded a pairing in this derivation, if any. */
  revertedBy(): NonNullable<StatusProjection["revertedCredit"]> | undefined;
  /** The row naming this pairing, with no side effect. */
  rowFor(prNumber: number | undefined): CreditOverrideRow | undefined;
  /** W1-T14302: the standing, unrestored revert of this pairing, with no side effect. */
  revertFor(prNumber: number | undefined, prUrl?: string): NonNullable<StatusProjection["revertedCredit"]> | undefined;
}

/** Loads the override rows LAZILY and at most ONCE per derivation: a task no rung ever asks about pays no read. */
function creditOverrideExclusion(task: Pick<Task, "id" | "repo">, deps: DeriveDeps): CreditOverrideExclusion {
  const taskId = task.id;
  let rows: readonly CreditOverrideRow[] | undefined;
  let first: CreditOverrideRow | undefined;
  let firstRevert: NonNullable<StatusProjection["revertedCredit"]> | undefined;
  // A revert names a PR of the gateway's own repository; a declared credit in another repository is not it.
  const revertFor = (prNumber: number | undefined, prUrl?: string): NonNullable<StatusProjection["revertedCredit"]> | undefined => {
    if (prNumber === undefined || !deps.revertRestoration || !deps.github.revertedMergePr) return undefined;
    const urlRepo = prUrl === undefined ? undefined : /github\.com\/[^/]+\/([^/]+)\/pull\//i.exec(prUrl)?.[1];
    if (urlRepo !== undefined && urlRepo.toLowerCase() !== String(task.repo).toLowerCase()) return undefined;
    const revert = deps.github.revertedMergePr(prNumber);
    if (!revert || deps.revertRestoration(taskId, revert)) return undefined;
    return { pr: prNumber, revertSha: revert.revertSha, ...(revert.revertPr === undefined ? {} : { revertPr: revert.revertPr }) };
  };
  const rowFor = (prNumber: number | undefined): CreditOverrideRow | undefined => {
    if (prNumber === undefined) return undefined;
    rows ??= deps.creditOverrideRows?.() ?? loadCreditOverrides(
      deps.readCreditOverrideFile ??
        (() => nodeReadFileSync(deps.creditOverridePath ?? defaultCreditOverridePath(deps.ledgerPath), "utf8")),
    ).rows;
    return creditOverrideFor(rows, taskId, prNumber);
  };
  return {
    rowFor,
    revertFor,
    excludes(prNumber, prUrl) {
      const row = rowFor(prNumber);
      if (row && !first) first = row;
      const reverted = revertFor(prNumber, prUrl);
      if (reverted && !firstRevert) firstRevert = reverted;
      return row !== undefined || reverted !== undefined;
    },
    excludedBy: () => first,
    revertedBy: () => firstRevert,
  };
}

/** SUBTRACT-ONLY: an uncredited projection is never credited, so no row can manufacture credit. Two arms:
 *  - an UNCREDITED projection whose walk excluded a pairing carries that ruling's reason, so the board still
 *    says why a task that once read merged reads queued now;
 *  - BACKSTOP: a merged projection whose own pairing is overridden (a credit carried forward unexamined, e.g.
 *    the dark-cycle monotonic carry of a prior projection) is refused, keeping the PR it was credited by so a
 *    reader sees WHICH pairing was corrected. */
function applyCreditOverride(p: StatusProjection, overrides: CreditOverrideExclusion): StatusProjection {
  if (!p.merged) {
    const excluded = overrides.excludedBy();
    const reverted = overrides.revertedBy();
    if (!excluded && !reverted) return p;
    return {
      ...p,
      ...(excluded ? { creditOverride: { reason: excluded.reason, pr: excluded.pr } } : {}),
      ...(reverted ? { revertedCredit: reverted } : {}),
    };
  }
  const row = overrides.rowFor(p.prNumber);
  const reverted = overrides.revertFor(p.prNumber, p.prUrl);
  if (!row && !reverted) return p;
  return {
    ...p,
    status: "queued",
    merged: false,
    // `none` is the honest source once the credit is refused: no evidence stands. The finer fact
    // rides the sparse field, the taxonomy convention this file states for StatusProjection.
    source: "none",
    ...(row ? { creditOverride: { reason: row.reason, pr: row.pr } } : {}),
    ...(reverted ? { revertedCredit: reverted } : {}),
  };
}

/** Derive one task's PR-precedence merge-state from GitHub, in the fixed precedence — the logic `deriveStatus`
 *  carried before W1-T155. Takes the ledger its caller already read once, rather than re-reading the file. */
function derivePrPrecedence(
  task: Task,
  deps: DeriveDeps,
  ledgerLines: Array<Record<string, unknown>>,
  overrides: CreditOverrideExclusion,
): StatusProjection {
  const localMergePaths = (prNumber: number) =>
    deps.mergedPathsByPr?.get(prNumber) ?? deps.github.localMergedPaths?.(prNumber);
  // SUPREMACY (MASTER-PLAN P9 / W1-T75): an operator correction is checked FIRST, above rungs (a)/(b)/(c). It
  // is DECLARED credit, not INFERRED evidence, so it is EXEMPT from the ownership-assert, which guards the
  // fuzzy search and not a human declaration. SUPREME OFFLINE (W1-T130): `applyCorrection` already resolved the
  // ref through a real gateway call at WRITE time, so this returns BEFORE any `deps.github` call and no read
  // result may demote it. Why: under quota exhaustion this rung re-dispatched a satisfied task
  const ledgerIndex = deps.ledgerIndex;
  const readCreditStore = deps.readCreditStore ?? (() => loadCreditStore(deps.creditStorePath ?? defaultCreditStorePath(deps.ledgerPath)));
  const writeCreditStore =
    deps.writeCreditStore ?? ((store: CreditStore) => saveCreditStore(deps.creditStorePath ?? defaultCreditStorePath(deps.ledgerPath), store));
  let creditStore = readCreditStore();
  // W1-T5551: persisted on a live read, so the rung still answers once rotation has dropped the row.
  const liveCorrection = latestActualPrUrl(ledgerLines, task.id, ledgerIndex);
  if (liveCorrection && recordCorrectionCredit(creditStore, task.id, liveCorrection) !== creditStore) {
    writeCreditStore((creditStore = recordCorrectionCredit(creditStore, task.id, liveCorrection)));
  }
  const correctedUrl = liveCorrection ?? creditStore[task.id]?.correction?.prUrl;
  // W1-T5353: every crediting rung below skips an OVERRIDDEN (task, PR) pairing and lets the next rung answer.
  if (correctedUrl && !overrides.excludes(prNumberFromRef(correctedUrl), correctedUrl)) {
    return {
      taskId: task.id,
      source: "correction",
      status: "merged",
      merged: true,
      prUrl: correctedUrl,
      prNumber: prNumberFromRef(correctedUrl),
    };
  }

  // W1-T951 DURABLE CREDIT RUNG — directly UNDER `correction`, which must still override a stale entry, and
  // ABOVE every rung that reads a live PR record. That ordering is DELIVERABLE A's point: once credit is
  // durable, resolving it again costs NO PR-record read.
  const durableCredit = creditStore[task.id];
  // W1-T5552: PRs quarantined under EITHER source — no rung below may credit or re-persist one.
  const quarantinedUrls = quarantinedCreditUrls(durableCredit);
  if (durableCredit) {
    // Trailer is the STURDIER of the two evidentially — an anchored body hit, not a ref GitHub deletes on merge
    // — but either alone suffices: this is a tie-break for which url to report. W1-T5353: an OVERRIDDEN
    // entry (W1-T5552: or a QUARANTINED one) is skipped for its sibling; none left, the live rungs answer.
    for (const entry of [durableCredit.trailer, durableCredit["head-branch"]]) {
      if (entry === undefined || overrides.excludes(entry.prNumber)) continue;
      if (quarantinedUrls.has(entry.prUrl)) continue;
      // W1-T3996 DURABLE-CREDIT REVALIDATION — ONE more look from FREE local `mergedPathsByPr` evidence; no
      // row is no opinion. HEAD-BRANCH: its writer once skipped the diff check (W1-T3990/#6468). TRAILER
      // (W1-T5552): an entry saved before the diff refusal (W1-T413/W1-T3067) was never checked — W1-T380
      // stayed credited by plan-only #1437 until #8962. The `prByRef` review arm stays head-branch only.
      const planOnlyPaths = localMergePaths(entry.prNumber) ?? [];
      const reviewedPr = entry.source === "head-branch" && !isPlanTextDeliverable(task, planOnlyPaths) &&
        hasPlanOnlyReviewForPr(ledgerLines, entry.prUrl, ledgerIndex)
        ? deps.github.prByRef(entry.prUrl) : null;
      const isRevalidatedPlanOnly =
        refusesAsPlanOnly(task, planOnlyPaths) ||
        (reviewedPr?.headRefOid !== undefined &&
          isPlanOnlyFilingPr(ledgerLines, entry.prUrl, ledgerIndex, reviewedPr.headRefOid));
      if (isRevalidatedPlanOnly) {
        // durable-credit-plan-only: SUBTRACT ONLY, tied to the EXACT recorded PR — never inferred from the
        // branch name, a task status field, or an operator override. Persisted so a LATER call with no path
        // map in hand (the ordinary case: the map is one bounded `git log` per PASS, not every derivation)
        // reads this mark instead of re-deriving it, and so `corroborateByBranch` and rung (c) below — reached
        // in THIS very call once the durable rung declines — cannot silently re-persist the same known-bad PR.
        creditStore = invalidateDurableCredit(creditStore, task.id, entry.source, {
          prUrl: entry.prUrl,
          prNumber: entry.prNumber,
          reason: "durable-credit-plan-only",
        });
        writeCreditStore(creditStore);
        quarantinedUrls.add(entry.prUrl);
        continue; // the sibling gets its own look; none left, the live rungs answer, reopening dispatch
      }
      const base: StatusProjection = {
        taskId: task.id,
        source: entry.source,
        status: "merged",
        merged: true,
        prUrl: entry.prUrl,
        prNumber: entry.prNumber,
        prState: entry.prState,
        // DELIVERABLE B: the discoverable signal (design (iii)) — a task credited by exactly one
        // of the two durable paths says so right here, in the SAME projection every existing
        // caller of `merged`/`source` already reads, no second query required.
        ...(isSinglePathCredited(creditStore, task.id) ? { singlePathCredit: true as const } : {}),
      };
      // W1-T119/W1-T179 PARITY: the durable record proves the MERGE beyond doubt, but `indeterminate` asks
      // whether THIS cycle's read succeeded, so a dark cycle is still surfaced — from cheap flags the gateway
      // already computed, never a NEW PR-record read.
      if (deps.github.readFailed?.() || deps.github.readTruncated?.()) {
        const previous = deps.previousProjection?.(task.id);
        const now = deps.now ?? Date.now;
        return {
          ...base,
          indeterminate: true,
          unavailableReason: deps.github.readFailureReason?.() ?? "unknown",
          githubUnobservableSince: previous?.githubUnobservableSince ?? new Date(now()).toISOString(),
        };
      }
      return base;
    }
  }

  // (b2) LEDGER-RECORDED MANUAL COMPLETION (W1-T1029) — rung (b) widened to the two shapes a `pr:` number
  // cannot express: a PR in ANOTHER repository, and a completion with NO PR. DECLARED credit, never re-verified
  // (there is no live read this rung COULD perform), checked BEFORE (a)/(b) and reversible by a correction.
  const manualCompletion = latestManualCompletion(ledgerLines, task.id, ledgerIndex);
  if (manualCompletion && !(manualCompletion.prUrl && overrides.excludes(prNumberFromRef(manualCompletion.prUrl), manualCompletion.prUrl))) {
    return {
      taskId: task.id,
      source: "manual-completion",
      status: "merged",
      merged: true,
      ...(manualCompletion.prUrl
        ? { prUrl: manualCompletion.prUrl, prNumber: prNumberFromRef(manualCompletion.prUrl) }
        : {}),
    };
  }

  // Only repair the observed receipt-only class. The receipt selects work to verify; it never proves
  // implementation. Keep these early rungs' projection precedence and ordinary no-extra-read cost.
  const persistEarlyImplementation = (pr: PrRef): void => {
    try {
      const receipt = durableCredit?.backfillReceipt;
      if (!receipt || durableCredit?.trailer || durableCredit?.["head-branch"] ||
          receipt.source !== "sweep.credit_backfill" || receipt.prUrl !== pr.url || receipt.prNumber !== pr.number ||
          pr.state !== "MERGED" || quarantinedUrls.has(pr.url) ||
          Object.values(durableCredit.invalidated ?? {}).some(mark => mark.prNumber === pr.number) ||
          debunkedTrailerUrls(ledgerLines, task.id, ledgerIndex).has(pr.url) ||
          isPlanOnlyFilingPr(ledgerLines, pr.url, ledgerIndex, pr.headRefOid)) return;
      if (!deps.github.implementationCreditEvidence) return;
      const head = deps.github.headRefName(pr.url), body = deps.github.prBody(pr.url);
      const trailer = creditsByAnchoredTrailer(pr.state, head, body, task.id,
        deps.github.creditedByCommitTrailer?.(task.id, pr.url) ?? false);
      const source = trailer ? "trailer" : ownsBranch(head, task.id) ? "head-branch" : undefined;
      if (!source) return;
      const context = deps.github.implementationCreditEvidence(pr.url);
      if (!context || context.repository.split("/")[1] !== task.repo ||
          creditPrProblem({ prUrl: pr.url, prNumber: pr.number }, context.repository)) return;
      const evidence = context.evidence;
      if (evidence.status !== "complete" || evidence.repository !== context.repository ||
          evidence.prNumber !== pr.number || evidence.prState !== "MERGED" || evidence.complete !== true ||
          evidence.source !== "github_rest_pull_files_paginated" || evidence.freshness !== "immutable_merged_head" ||
          !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(pr.headRefOid ?? "") || evidence.headRefOid !== pr.headRefOid ||
          !Number.isFinite(evidence.observedAt) || evidence.observedAt < 0 || evidence.observedAt > (deps.now ?? Date.now)() ||
          // The existing cache qualifies only below GitHub's 3,000-file pagination ceiling.
          !Array.isArray(evidence.files) || evidence.files.length === 0 || evidence.files.length >= 3000 ||
          new Set(evidence.files).size !== evidence.files.length || !evidence.files.every(file =>
            typeof file === "string" && !file.includes("\0") && file.split("/").every(part => part !== "" && part !== "." && part !== "..")) ||
          isPlanOnlyChangeset(evidence.files)) return;
      writeCreditStore(recordCredit(creditStore, task.id, { source, prUrl: pr.url, prNumber: pr.number, prState: "MERGED" }));
    } catch {
      // Evidence or persistence is unavailable. The known merge remains the projection's answer;
      // only a later real stored canonical slot can satisfy the strict dependency reader.
    }
  };

  // (a) ledger `pr.opened` -> query that PR. A MERGED resolution returns immediately; a NON-merged one is
  // stashed rather than returned — SIBLING CREDIT (P29(i)): a later redispatch's own closed or open PR must
  // never permanently mask an earlier sibling run's already-merged credit found at rung (c).
  // Why: this was the W1-T1 spin's mechanism — docs/forensics/status.md#second-pass-2026-09-06
  let ownResult: StatusProjection | undefined;
  const openedUrl = lastPrOpened(ledgerLines, task.id, ledgerIndex);
  if (openedUrl) {
    const pr = deps.github.prByRef(openedUrl);
    if (pr) {
      const result: StatusProjection = { taskId: task.id, source: "ledger", ...fromPrState(pr.state), prNumber: pr.number, prUrl: pr.url, prState: pr.state };
      if (result.merged) {
        if (!overrides.excludes(pr.number)) { persistEarlyImplementation(pr); return result; }
      } else {
        ownResult = result;
      }
    }
  }

  // (b) explicit `pr:` field — W1-T116: ALWAYS consulted, even when (a) captured a non-merged result. THE
  // INVARIANT: an open-PR ledger claim is the WEAKEST evidence in the system and must never outrank a
  // VERIFIED-MERGED credit found anywhere else. A non-merged (b) result still never displaces an existing one.
  // Why: docs/forensics/status.md#second-pass-2026-09-06
  if (task.pr !== undefined) {
    const pr = deps.github.prByRef(task.pr);
    if (pr) {
      const result: StatusProjection = { taskId: task.id, source: "pr-field", ...fromPrState(pr.state), prNumber: pr.number, prUrl: pr.url, prState: pr.state };
      if (result.merged) {
        if (!overrides.excludes(pr.number)) { persistEarlyImplementation(pr); return result; }
      } else if (!ownResult) {
        ownResult = result;
      }
    }
  }

  // (c) a merged PR carrying the anchored `Remudero-Task:` trailer — ownership-asserted and correction-aware
  // (P16 / W1-T69). deriveStatus GATES DISPATCH, so a false credit makes the daemon BUILD against an unmet dep.
  // SIBLING CREDIT (P29(i)): reached even when (a)/(b) captured a non-merged result, ownership assert UNCHANGED.
  // (c2) HEAD-BRANCH CORROBORATION (W1-T256): rung (c) reads the eventually-consistent BODY index, where an
  // exit-0 EMPTY result is INDETERMINATE rather than "not merged", so corroborate deterministically by head
  // branch and RE-ASSERT ownership. null on FAILURE and [] on a genuine miss keep the two apart.
  // Why: one body-index miss caused four spurious 07-24 re-dispatches
  const changedFilesByPr = new Map<string, string[] | undefined>();
  const changedFiles = (pr: PrRef): string[] | undefined => {
    if (!changedFilesByPr.has(pr.url)) changedFilesByPr.set(pr.url, deps.github.changedFiles?.(pr.url));
    return changedFilesByPr.get(pr.url);
  };
  const reviewHead = (pr: PrRef): string | undefined => {
    let files = localMergePaths(pr.number);
    if ((!files || files.length === 0) &&
        !isPlanOnlyFilingPr(ledgerLines, pr.url, ledgerIndex) &&
        isPlanOnlyFilingPr(ledgerLines, pr.url, ledgerIndex, pr.headRefOid)) {
      files = changedFiles(pr);
    }
    return isPlanTextDeliverable(task, files ?? []) ? undefined : pr.headRefOid;
  };
  const corroborateByBranch = (): StatusProjection | undefined => {
    // BATCHED first (W1-T257): the one-fetch-per-projection index, returning null ONLY when the batch FAILED —
    // then, and only then, the per-task fetch runs; on both failing, W1-T119 defers rather than a false none.
    const cands = deps.mergedHeadBranches?.(task.id) ?? deps.github.findMergedByHeadBranch?.(task.id);
    if (!cands) return undefined; // null (read failed → W1-T119) or method absent (fixture) — skip
    const debunked = debunkedTrailerUrls(ledgerLines, task.id, ledgerIndex);
    // W1-T3996: the durable rung above may have JUST quarantined this exact PR this very call (or on a
    // previous one) — without this, a plan-only filing whose ledger row carries no `plan_only` marker
    // would sail past `isPlanOnlyFilingPr` below and get re-persisted in the SAME projection that just
    // refused it, undoing the revalidation before this function even returns. W1-T5552: under EITHER source.
    const planOnlyByDiff = (pr: PrRef): boolean => {
      const files = localMergePaths(pr.number) ?? changedFiles(pr);
      return files !== undefined && refusesAsPlanOnly(task, files);
    };
    const hit = cands.find(
      (pr) =>
        pr.state.toUpperCase() === "MERGED" &&
        ownsBranch(pr.headRefName, task.id) &&
        !debunked.has(pr.url) &&
        !quarantinedUrls.has(pr.url) &&
        // W1-T5353: an overridden pairing neither credits nor persists.
        !overrides.excludes(pr.number) &&
        // W1-T1004: this rung had NO plan-only guard at all before — a filing PR dispatched from this task's
        // OWN worktree, which the retro, triage and plan flows reuse, would otherwise credit the task it just
        // filed unconditionally.
        !isPlanOnlyFilingPr(ledgerLines, pr.url, ledgerIndex, reviewHead(pr)) &&
        !planOnlyByDiff(pr),
    );
    if (!hit) return undefined;
    // W1-T951 DELIVERABLE A: a merged branch hit is a NEW live credit the durable store lacks — the durable
    // rung above returned early if it had it — so persist it now, and the NEXT derivation resolves from the
    // store even after GitHub deletes the head ref. Best-effort: a write failure never blocks this projection.
    writeCreditStore(recordCredit(creditStore, task.id, { source: "head-branch", prUrl: hit.url, prNumber: hit.number, prState: hit.state }));
    return { taskId: task.id, source: "head-branch", ...fromPrState(hit.state), prNumber: hit.number, prUrl: hit.url, prState: hit.state };
  };

  /**
   * (c3) OPEN HEAD-BRANCH CORROBORATION (W1-T377) — the LAST rung, consulted only once every merged path has
   * declined. THE GAP IT CLOSES: rung (a) is the only route to an OPEN credit and it reads the LEDGER, while
   * (c2) covers MERGED only, so an open PR whose `pr.opened` line never landed is invisible. NEWEST WINS. FAIL
   * DIRECTION, deliberately: a false OPEN credit DEFERS a dispatch while a missed one DUPLICATES a build.
   */
  const corroborateOpenByBranch = (): StatusProjection | undefined => {
    const cands = deps.openHeadBranches?.(task.id) ?? deps.github.listOpenHeadBranches?.();
    if (!cands) return undefined; // null (read failed → W1-T119) or method absent (fixture) — skip
    const hit = cands
      .filter(
        (pr) =>
          pr.state.toUpperCase() === "OPEN" &&
          (ownsBranch(pr.headRefName, task.id) || hasAnchoredTrailer(pr.body, task.id)),
      )
      .sort((a, b) => b.number - a.number)[0];
    return hit
      ? { taskId: task.id, source: "head-branch", ...fromPrState(hit.state), prNumber: hit.number, prUrl: hit.url, prState: hit.state }
      : undefined;
  };

  // W1-T3763: projectPlan captures the batched gateway's merged rows once before its task loop. Using that
  // lookup here keeps body-first/commit-fallback credit semantics while avoiding one full merged-body scan per
  // task. Standalone derivations and non-batched gateways have no captured lookup, so their established path
  // remains the direct query.
  const firstTrailerPr = deps.mergedTrailerLookup ? deps.mergedTrailerLookup(task.id) : deps.github.findMergedByTrailer(task.id);
  // W1-T5353: an OVERRIDDEN trailer hit is not this task's answer, but a later merge carrying the same trailer may
  // be — so widen to every trailered candidate (newest first) and take the first pairing the override leaves
  // standing. Paid ONLY when an override actually names the first hit. None standing reads as no hit at all.
  // W1-T5552: a QUARANTINED hit is skipped the same way, so an older build behind it still answers
  // (W1-T2318: build #2972, then plan-only amendment #3059).
  const skipsTrailerPr = (pr: PrRef): boolean => overrides.excludes(pr.number) || quarantinedUrls.has(pr.url);
  const trailerPr =
    firstTrailerPr && skipsTrailerPr(firstTrailerPr)
      ? (deps.github.findMergedByTrailerAll?.(task.id) ?? []).find((pr) => !skipsTrailerPr(pr)) ?? null
      : firstTrailerPr;
  if (trailerPr && !debunkedTrailerUrls(ledgerLines, task.id, ledgerIndex).has(trailerPr.url)) {
    const head = deps.github.headRefName(trailerPr.url);
    const body = deps.github.prBody(trailerPr.url);
    // W1-T2387: the union's own second surface, off the SAME memoised commit index the search used. Absent
    // gateway method ⇒ false ⇒ body-only, exactly as before.
    const commitCredits = deps.github.creditedByCommitTrailer?.(task.id, trailerPr.url) ?? false;
    const wouldCredit = creditsByAnchoredTrailer(trailerPr.state, head, body, task.id, commitCredits);
    // W1-T1004: the ledger-backed plan-only-FILING refusal, checked BEFORE and INDEPENDENTLY of
    // `ownsOwnRunBranch`, unlike the diff-based refusal below — a filing PR dispatched from this task's OWN run
    // branch sits on that branch too, so that test would wave it through by construction.
    const planOnlyFilingRefusal = wouldCredit && isPlanOnlyFilingPr(ledgerLines, trailerPr.url, ledgerIndex, reviewHead(trailerPr));
    // W1-T413: the DIFF-BASED plan-only refusal, for any hit that would otherwise credit and that the ledger
    // check did not refuse.
    const planOnlyDiffRefusal =
      wouldCredit && !planOnlyFilingRefusal
        ? (() => {
            // LOCAL EVIDENCE FIRST, AND IT IS FREE. A merged PR's merge commit is on origin/main by
            // definition, so the one-git-log map answers for exactly the population that matters.
            const local = localMergePaths(trailerPr.number);
            if (local && local.length > 0) return refusesAsPlanOnly(task, local);
            // ⚠ NO LOCAL ANSWER: FALL BACK TO EXACTLY THE PRE-W1-T3067 BEHAVIOUR, INCLUDING THE
            // SHORTCUT. That shortcut is a TESTED COST GUARANTEE, not an oversight — "a worker's own
            // run- branch credits without ever reading the changed-file list" is an existing test,
            // and `deriveStatus` runs once per plan task (~1,400 a pass). Paying a GitHub call here
            // would trade a rare wrong credit for 1,400 requests. So the fix is NARROW: the shortcut
            // no longer decides when free local evidence exists, and is untouched when it does not.
            if (ownsOwnRunBranch(head, task.id)) return false;
            if (changedFilesByPr.has(trailerPr.url)) return refusesAsPlanOnly(task, changedFilesByPr.get(trailerPr.url) ?? []);
            const files = deps.github.changedFiles?.(trailerPr.url);
            return files !== undefined && refusesAsPlanOnly(task, files);
          })()
        : false;
    const planOnlyRefusal = planOnlyFilingRefusal || planOnlyDiffRefusal;
    if (!planOnlyRefusal && wouldCredit) {
      // W1-T951 DELIVERABLE A: persist ONLY the MERGED case. `wouldCredit` is also true for a non-merged
      // own-branch PR (TRAP 2's fallback), and the durable store records MERGE credit alone.
      if (trailerPr.state.toUpperCase() === "MERGED") {
        writeCreditStore(
          recordCredit(creditStore, task.id, { source: "trailer", prUrl: trailerPr.url, prNumber: trailerPr.number, prState: trailerPr.state }),
        );
      }
      return { taskId: task.id, source: "trailer", ...fromPrState(trailerPr.state), prNumber: trailerPr.number, prUrl: trailerPr.url, prState: trailerPr.state };
    }
    // Rejected: a branch claiming ANOTHER task, a non-merged PR off a foreign branch, or an unanchored hit.
    // Corroborate by head branch first, so a foreign trailer hit cannot mask this task's own merged run, then
    // surface WHY (W1-T69) only when (a)/(b) found nothing either.
    if (!ownResult) {
      const branchCredit = corroborateByBranch();
      if (branchCredit) return branchCredit;
      // (c3) here too — this early return is a SECOND exit concluding `source: "none"`, and a task whose only
      // trailer hit was foreign or unanchored is exactly as dispatchable-looking as one with no hit at all.
      const openHere = corroborateOpenByBranch();
      if (openHere) return openHere;
      // Reason mirrors `creditsByAnchoredTrailer`'s OWN order of refusal, so a rejection never names a cause
      // the accept test did not act on: an unanchored body reports that regardless of branch.
      const reason = planOnlyRefusal
        ? "plan-only-changeset"
        : !hasAnchoredTrailer(body, task.id) && !commitCredits
          ? "trailer-not-anchored"
          : branchClaimsOtherTask(head, task.id)
            ? "branch-claims-other-task"
            : "trailer-pr-not-merged";
      return {
        taskId: task.id,
        status: "queued",
        merged: false,
        source: "none",
        rejected_candidates: [{ pr: trailerPr.url, reason }],
      };
    }
  }

  // (c2, continued) The trailer search credited nothing — empty, debunked, or foreign with an own PR — so
  // corroborate by head branch first. A merged, ownership-asserted branch hit is a sibling credit exactly like
  // rung (c)'s, and WINS over (a)/(b)'s non-merged `ownResult`.
  const branchCredit = corroborateByBranch();
  if (branchCredit) return branchCredit;

  // No merged sibling credit found: fall back to (a)/(b)'s own non-merged resolution.
  if (ownResult) return ownResult;

  // (c3) Nothing merged anywhere and NO association of this task's own — the one state in which an open PR the
  // ledger never recorded is the best evidence available. Strictly BELOW every rung above, so it only ever
  // fills a hole.
  const openCredit = corroborateOpenByBranch();
  if (openCredit) return openCredit;

  // No GitHub evidence: not merged. EXCEPT (W1-T119) when that "no evidence" is really "GitHub could not be
  // read", which must defer — a PARTIAL read too (W1-T415): by this line every rung has credited anything the
  // truncated view DID contain, so this arm catches only an absence, as unsound partial as failed.
  if (deps.github.readFailed?.() || deps.github.readTruncated?.()) {
    const unavailableReason = deps.github.readFailureReason?.() ?? "unknown";
    // MONOTONIC UNDER DARKNESS (W1-T179): a genuine FAILURE must never regress a previously observed status to
    // `queued`. Carry the prior conclusion forward and mark the gap. The stamp is the START of the current
    // unbroken run of failures, so consecutive failures report the same instant.
    const previous = deps.previousProjection?.(task.id);
    // W1-T16706: a rebuild credit is never carried forward; projectPlan re-derives it while the rebuild reads merged.
    if (previous && previous.rebuiltBy === undefined) {
      const now = deps.now ?? Date.now;
      return {
        ...priorPrecedence(previous),
        indeterminate: true,
        unavailableReason,
        githubUnobservableSince: previous.githubUnobservableSince ?? new Date(now()).toISOString(),
      };
    }
    // No prior observation to fall back on (this task has never been seen) — nothing to keep monotonic, so the
    // pre-W1-T179 shape stands.
    return {
      taskId: task.id,
      status: "queued",
      merged: false,
      source: "throttled",
      indeterminate: true,
      unavailableReason,
    };
  }
  return { taskId: task.id, status: "queued", merged: false, source: "none" };
}

/** {@link derivePrPrecedence}'s scan of a task's LATEST run, for the in-flight taxonomy. */
interface RunState {
  /** A `run.start` for this task with no `verdict` line since — still executing. */
  inFlight: boolean;
  phase?: Phase;
  /** The in-flight run's `run.start` `ts`. */
  startedAt?: string;
  /** `ts` of the LATEST ledger line naming this task, any step (W1-T179's liveness heartbeat). Every append
   *  stamps `ts`, so this is a real proxy for "the worker is still doing something". */
  lastActivityTs?: string;
  /** W1-T944: the newest worker-state row's state for THIS run, reset to `undefined` on every fresh {@link
   *  LANE_START_STEPS} entry exactly like `phase` resets — an earlier run's state must never leak forward. */
  workerState?: WorkerState;
  /** `ts` of the ledger row that set {@link workerState}. Such a row is only ever appended ON a transition
   *  (run-task.ts's `buildWorkerStateSensor`), so the row's own `ts` IS the transition time. */
  workerStateSince?: string;
  workerTelemetry?: WorkerTelemetry;
}

/** The ledger step a `worker.state` transition rides — run-task.ts's own constant, mirrored here as a literal
 *  rather than imported, because run-task.ts imports FROM this module and the reverse would be circular, the
 *  same way {@link LANE_START_STEPS} mirrors its other step literals. */
const WORKER_STATE_STEP = "worker.state";
/** A read model's one row per run standing for its `worker.activity` rows (`run_worker`): derived exactly as one of them. */
export const WORKER_ACTIVITY_STAND_IN_STEP = "read_model.run_worker";

/** Type guard for a `worker.state` ledger row's `state` field — a malformed value is simply ignored, so this
 *  run's `workerState` stays whatever it was rather than becoming a garbage fourth value. */
function isWorkerState(value: unknown): value is WorkerState {
  return value === "working" || value === "tool-executing" || value === "quiet";
}

function isWorkerRole(value: unknown): value is WorkerRole {
  return value === "recon" || value === "implementer" || value === "reviewer" || value === "fixer" || value === "triage" || value === "retro" || value === "unknown";
}

function isWorkerActivityKind(value: unknown): value is WorkerActivityKind {
  return value === "working" || value === "tool-executing" || value === "message";
}

function roleForPhase(phase: Phase): WorkerRole {
  switch (phase) {
    case "recon": return "recon";
    case "implement": return "implementer";
    case "review": return "reviewer";
    case "fix-rung": return "fixer";
  }
}

function roleForRunStart(line: Record<string, unknown>): WorkerRole | undefined {
  if (isWorkerRole(line.worker_role)) return line.worker_role;
  if (line.type === "triage") return "triage";
  if (line.type === "retro") return "retro";
  if (line.type === "implement") return "implementer";
  return undefined;
}

/** Every REAL ledger step that OPENS a fresh in-flight run, ONE ENTRY PER LANE (W1-T282), generalised off the
 *  single literal this used to switch on, MEASURED to be blind to the other six. A given id only ever carries
 *  ONE lane's steps, so one shared scan cannot conflate two lanes. */
const LANE_START_STEPS: ReadonlySet<string> = new Set([
  "run.start",
  "daemon.start",
  "drain.start",
  "plan.start",
  "retro.start",
  "serve.start",
  "triage.start",
]);

/** Every REAL ledger step that CLOSES an in-flight run — deliberately NOT symmetric with {@link
 *  LANE_START_STEPS} (W1-T282: "the close side is not uniform and must not be pretended uniform"). The retro
 *  and triage lanes have only an error terminal, a SUCCESSFUL run of either logging none, so their close relies
 *  on the liveness bound rather than a fabricated step with no writer. */
const LANE_TERMINAL_STEPS: ReadonlySet<string> = new Set([
  "verdict",
  "run.error",
  "daemon.stop",
  "daemon.summary",
  "drain.stop",
  "drain.summary",
  "plan.verdict",
  "plan.error",
  "retro.error",
  "serve.stop",
  "triage.error",
]);

/** The cold fix rung runs under its caller's run_id, not the task run's. Its task_id is deliberately
 *  preserved, so allow only that fix invocation's own rows to extend liveness after fix.dispatch;
 *  a later sweep/automerge/review row naming the same task is not evidence that the worker lived. */
export const FIX_LANE_TERMINAL_STEPS: ReadonlySet<string> = new Set([
  "fix.done",
  "fix.resolved",
  "fix.exhausted",
  "fix.stood_down",
  "fix.superseded",
  "fix.superseded_unknown",
  "fix.spawn_abandoned",
]);

/** Scan `taskId`'s ledger lines for the state of its LATEST run: still in flight, and if so the CURRENT phase
 *  and start (W1-T155). ANY {@link LANE_START_STEPS} entry resets every field to `recon`, so an earlier run's
 *  stale phase never leaks in — the falsifier the acceptance criteria name. W1-T282: opening and closing are
 *  table-driven, and a dispatched TASK run behaves exactly as before. */
function deriveRunState(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index?: LedgerIndex,
): RunState {
  let inFlight = false;
  let phase: Phase | undefined;
  let startedAt: string | undefined;
  let lastActivityTs: string | undefined;
  let activeRunId: string | undefined;
  let activeFixRunId: string | undefined;
  let workerState: WorkerState | undefined;
  let workerStateSince: string | undefined;
  let workerTelemetry: WorkerTelemetry | undefined;
  for (const line of indexedTaskRows(lines, taskId, index)) {
    if (line.task_id !== taskId) continue;
    // Read into a bare local BEFORE the typeof guard, never inline off the property access: the rotation test's
    // consumer scan greps every consumer file's raw TEXT, comments included, for a property-access equality
    // check quoting a literal, and is not fussy about WHICH literal follows. Same reason the lane tables are
    // Set-membership checks rather than case labels: this function's reads are display-only.
    const rawStep = line.step;
    const step = typeof rawStep === "string" ? rawStep : undefined;
    if (step !== undefined && LANE_START_STEPS.has(step)) {
      inFlight = true;
      activeRunId = typeof line.run_id === "string" && line.run_id.trim() !== "" ? line.run_id : undefined;
      activeFixRunId = undefined;
      phase = "recon";
      startedAt = typeof line.ts === "string" ? line.ts : undefined;
      if (typeof line.ts === "string") lastActivityTs = line.ts;
      // W1-T944: a fresh run.start resets worker.state exactly like phase resets to "recon" — an earlier run's
      // last-observed liveness must never leak into a later run's row.
      workerState = undefined;
      workerStateSince = undefined;
      const mount = line.mount;
      const mountRecord = mount && typeof mount === "object" ? (mount as Record<string, unknown>) : undefined;
      const role = roleForRunStart(line);
      workerTelemetry = {
        ...(activeRunId ? { runId: activeRunId } : {}),
        ...(role ? { role } : {}),
        ...(typeof line.provider === "string" ? { provider: line.provider } : {}),
        ...(typeof mountRecord?.model === "string" ? { requestedModel: mountRecord.model } : {}),
      };
      continue;
    }
    const rowRunId = typeof line.run_id === "string" ? line.run_id : undefined;
    if (step === "fix.dispatch" && inFlight) activeFixRunId = rowRunId;
    const isOwnRunActivity = inFlight && activeRunId !== undefined && rowRunId === activeRunId;
    const isActiveFixActivity =
      inFlight &&
      activeFixRunId !== undefined &&
      rowRunId === activeFixRunId &&
      step !== undefined &&
      step.startsWith("fix.");
    if ((isOwnRunActivity || isActiveFixActivity) && typeof line.ts === "string") lastActivityTs = line.ts;
    if (isActiveFixActivity && step !== undefined && FIX_LANE_TERMINAL_STEPS.has(step)) activeFixRunId = undefined;
    if (step !== undefined && LANE_TERMINAL_STEPS.has(step)) {
      inFlight = false;
      activeFixRunId = undefined;
      continue;
    }
    // W1-T944: a worker-state row is only appended ON A TRANSITION, so its own `ts` doubles as the transition
    // time. The comparison reads the bare local, for the harvesting reason above.
    if (step === WORKER_STATE_STEP) {
      if (!isOwnRunActivity) continue;
      const rawState = line.state;
      if (isWorkerState(rawState)) {
        workerState = rawState;
        workerStateSince = typeof line.ts === "string" ? line.ts : undefined;
      }
      continue;
    }
    if (step === "worker.activity" || step === WORKER_ACTIVITY_STAND_IN_STEP) {
      if (!isOwnRunActivity) continue;
      const eventAt = typeof line.event_at === "string" ? line.event_at : typeof line.ts === "string" ? line.ts : undefined;
      const eventKind = isWorkerActivityKind(line.event_kind) ? line.event_kind : undefined;
      if (eventAt && eventKind) {
        const current = workerTelemetry ?? {};
        const next: WorkerTelemetry = {
          ...current,
          lastEventAt: eventAt,
          lastEventKind: eventKind,
          ...(current.firstSignalAt
            ? {}
            : {
                firstSignalAt: eventAt,
                ...(startedAt && Number.isFinite(Date.parse(startedAt)) && Number.isFinite(Date.parse(eventAt))
                  ? { firstSignalLatencyMs: Math.max(0, Date.parse(eventAt) - Date.parse(startedAt)) }
                  : {}),
              }),
          ...(isWorkerRole(line.worker_role) ? { role: line.worker_role } : {}),
          ...(typeof line.provider === "string" ? { provider: line.provider } : {}),
          ...(typeof line.requested_model === "string" ? { requestedModel: line.requested_model } : {}),
          ...(typeof line.served_model === "string" ? { servedModel: line.served_model } : {}),
        };
        if (eventKind === "tool-executing") {
          workerTelemetry = {
            ...next,
            currentTool: typeof line.tool_name === "string" && line.tool_name !== "" ? line.tool_name : "unknown",
            ...(typeof line.tool_reason === "string" ? { currentToolReason: line.tool_reason } : {}),
            ...(typeof line.tool_started_at === "string" ? { currentToolStartedAt: line.tool_started_at } : {}),
          };
        } else if (typeof line.tool_completed_at === "string" && typeof line.tool_duration_ms === "number") {
          workerTelemetry = {
            ...next,
            lastTool: {
              name: typeof line.tool_name === "string" && line.tool_name !== "" ? line.tool_name : "unknown",
              durationMs: Math.max(0, line.tool_duration_ms),
              completedAt: line.tool_completed_at,
              ...(line.tool_outcome === "success" || line.tool_outcome === "error" ? { outcome: line.tool_outcome } : {}),
            },
          };
          delete workerTelemetry.currentTool;
          delete workerTelemetry.currentToolReason;
          delete workerTelemetry.currentToolStartedAt;
        } else {
          delete next.currentTool;
          delete next.currentToolReason;
          delete next.currentToolStartedAt;
          workerTelemetry = next;
        }
      }
      continue;
    }
    switch (step) {
      case "recon.done":
      case "implement.resumed":
        if (inFlight) {
          phase = "implement";
          if (workerTelemetry) workerTelemetry = { ...workerTelemetry, role: roleForPhase(phase) };
        }
        break;
      case "implement.done":
      case "pr.opened":
        if (inFlight) {
          phase = "review";
          if (workerTelemetry) workerTelemetry = { ...workerTelemetry, role: roleForPhase(phase) };
        }
        break;
      case "fix.dispatch":
      case "fix.review":
        if (inFlight) {
          phase = "fix-rung";
          if (workerTelemetry) workerTelemetry = { ...workerTelemetry, role: roleForPhase(phase) };
        }
        break;
      case "fix.resolved":
        if (inFlight) {
          phase = "review";
          if (workerTelemetry) workerTelemetry = { ...workerTelemetry, role: roleForPhase(phase) };
        }
        break;
    }
  }
  if (inFlight && phase && workerTelemetry) workerTelemetry = { ...workerTelemetry, role: roleForPhase(phase) };
  return { inFlight, phase, startedAt, lastActivityTs, workerState, workerStateSince, workerTelemetry };
}

/** W1-T13840: the steps {@link latestEscalationLine} reads; every other row of a task leaves its answer unchanged. */
export const ESCALATION_SIGNAL_STEPS: readonly string[] = ["run.start", "escalation.issue_opened", "primary_shadow.issue_published"];

/** The task's escalation line, if an escalation is its last appended signal (W1-T155). The ledger is
 *  append-only, so it can say one WAS opened but never that it has since closed — that needs {@link
 *  resolveEscalation}'s live join. An absent url never suppresses the escalation, only the join. */
export function latestEscalationLine(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index?: LedgerIndex,
): { issueUrl?: string; escalationClass?: string; openedAt?: string } | undefined {
  let latest: Record<string, unknown> | undefined;
  let latestSeq = 0;
  // W1-T13840: only these steps decide the answer, so an index that can hand over just them is asked for just them
  // (core's DAEMON id names 706,926 fact rows, 358 MB, read in full on every build before this).
  const signals = index !== undefined && index.rows === lines && index.byTaskSteps !== undefined
    ? index.byTaskSteps.get(taskId, ESCALATION_SIGNAL_STEPS) : indexedTaskRows(lines, taskId, index);
  const appendSequenceOf = index?.rows === lines ? index.appendSequenceOf : undefined;
  for (const line of signals) {
    if (line.task_id !== taskId) continue;
    if (typeof line.step !== "string" || !ESCALATION_SIGNAL_STEPS.includes(line.step)) continue;
    // In-memory rows already arrive in append order, so equal sequences also let the last signal win.
    const seq = appendSequenceOf?.(line) ?? 0;
    if (seq < latestSeq) continue;
    latest = line;
    latestSeq = seq;
  }
  if (!latest || latest.step === "run.start") return undefined;
  return {
    issueUrl: typeof latest.issue_url === "string" ? latest.issue_url : undefined,
    escalationClass: typeof latest.class === "string" ? latest.class : undefined,
    openedAt: typeof latest.ts === "string" ? latest.ts : undefined,
  };
}

/** {@link deriveStatus}'s escalation-derived fields, once an escalation resolves as still-relevant. */
export interface EscalationState {
  issueUrl?: string;
  escalationClass?: string;
  title?: string;
  unverified?: true;
  openedAt?: string;
}

/** W1-T4597: verdicts that say the fleet's ENVIRONMENT refused to run a task, never the task itself. */
export const ENVIRONMENTAL_BLOCK_VERDICTS: ReadonlySet<string> = new Set([
  "blocked_containment",
  "blocked_isolation",
  "blocked_transient",
  "blocked_git_fetch",
]);
/** W1-T4597: `failed` verdict stages that are environmental (the Codex output cap, W1-T4595). */
export const ENVIRONMENTAL_BLOCK_STAGES: ReadonlySet<string> = new Set(["worker.bounded_output"]);
/** W1-T9854: `failed` verdict causes that are environmental: the harness process could not load one of its own modules. */
export const ENVIRONMENTAL_BLOCK_CAUSES: ReadonlySet<string> = new Set(["harness-module-unresolved"]);
/** W1-T4655/W1-T4701: the stages of the verdict a THROWN run writes (run-task.ts `endThrownRun`) — its
 *  ending, never a new signal about the task, so each leaves the streak where its verdict-less run did. */
export const THROWN_RUN_VERDICT_STAGE_LIST = [
  "run.error",
  "managed_checkout.refresh",
  "worktree.node_modules",
  "worktree.add",
  "preflight.containment",
  "preflight.isolation",
] as const;
export type ThrownRunVerdictStage = (typeof THROWN_RUN_VERDICT_STAGE_LIST)[number];
/** W1-T4708: the stages of the verdict a pre-worktree refusal that RETURNS writes (run-task.ts `endRefusedRun`). */
export const REFUSED_RUN_VERDICT_STAGE_LIST = ["dispatch.claim", "worktree.stale_base"] as const;
export type RefusedRunVerdictStage = (typeof REFUSED_RUN_VERDICT_STAGE_LIST)[number];
/** Every run-ending stage above, thrown or returned: a reader excluding one excludes the other (W1-T4708). */
export const THROWN_RUN_VERDICT_STAGES: ReadonlySet<string> = new Set([...THROWN_RUN_VERDICT_STAGE_LIST, ...REFUSED_RUN_VERDICT_STAGE_LIST]);
/** Those that end a run before it can restore a pending checkpoint: all but `run.error`. Such a run consumed no receipt. */
export const PRE_RESTORE_RUN_VERDICT_STAGES: ReadonlySet<string> = new Set([...THROWN_RUN_VERDICT_STAGES].filter((stage) => stage !== "run.error"));
/** W1-T4597: an environmental block with no deploy since is re-offered after this long. */
export const ENVIRONMENTAL_BLOCK_COOLDOWN_MS = 6 * 60 * 60 * 1000;
/** PRIMARY CONTROL (W1-T4597): consecutive environmental re-offers before a deploy stops releasing the block and the
 *  cooldown starts to double. A block that outlived the fault held three console tasks for good after one bad day. */
export const MAX_ENVIRONMENTAL_REOFFERS = 2;

export function isEnvironmentalBlock(verdict: unknown, stage: unknown, cause?: unknown): boolean {
  if (typeof verdict === "string" && ENVIRONMENTAL_BLOCK_VERDICTS.has(verdict)) return true;
  return verdict === "failed" && ((typeof stage === "string" && ENVIRONMENTAL_BLOCK_STAGES.has(stage)) || environmentalCause(cause));
}

function environmentalCause(cause: unknown): cause is string {
  return typeof cause === "string" && ENVIRONMENTAL_BLOCK_CAUSES.has(cause);
}

/** W1-T4597: has the environment plausibly changed since an environmental block at `blockMs` — a
 *  later `daemon.boot` on different code than the one running at the block, a later boot on a different
 *  host than the block's own (W1-T4600: a replaced container), or the cooldown elapsed? */
function environmentChangedSince(
  lines: ReadonlyArray<Record<string, unknown>>,
  blockMs: number,
  blockHost: string | undefined,
  nowMs: number,
  index: LedgerIndex | undefined,
): boolean {
  if (nowMs - blockMs >= ENVIRONMENTAL_BLOCK_COOLDOWN_MS) return true;
  let before: { ms: number; sha: string } | undefined;
  const afterShas: string[] = [];
  for (const line of indexedStepRows(lines, "daemon.boot", index)) {
    if (line.step !== "daemon.boot" || typeof line.ts !== "string") continue;
    const ms = Date.parse(line.ts);
    if (!Number.isFinite(ms)) continue;
    if (ms > blockMs && blockHost !== undefined && typeof line.host === "string" && line.host !== blockHost) return true;
    if (typeof line.head_sha !== "string") continue;
    if (ms <= blockMs) {
      if (!before || ms > before.ms) before = { ms, sha: line.head_sha };
    } else {
      afterShas.push(line.head_sha);
    }
  }
  // No known code at block time (its boot may have rotated away): only the host or the cooldown can
  // release it, never a guess.
  return before !== undefined && afterShas.some((sha) => sha !== before.sha);
}

/** W1-T18448: the preflight check behind each verdict that refuses a run without proof, and its row's field for a pass. */
const PREFLIGHT_CHECKS: Readonly<Record<string, { step: string; proven: string }>> = {
  blocked_containment: { step: "containment.probe", proven: "contained" },
  blocked_isolation: { step: "isolation.probe", proven: "isolated" },
};

/** W1-T18448: true when the check that refused a run was proven (for any task) strictly after `blockMs`, on `provider`
 *  when the refused row named one. It shortens a wait, never a check: the next run proves its own or is refused again. */
function checkProvenSince(
  lines: ReadonlyArray<Record<string, unknown>>,
  blockMs: number,
  check: { step: string; proven: string },
  provider: string | undefined,
  index: LedgerIndex | undefined,
): boolean {
  return indexedStepRows(lines, check.step, index).some((line) =>
    line.step === check.step && line[check.proven] === true && (provider === undefined || line.provider === provider) &&
    typeof line.ts === "string" && Date.parse(line.ts) > blockMs);
}

/** W1-T7533: the first back-off a released `failed`/`no_pr` latch serves; each consecutive latch doubles it. */
export const INDEPENDENT_BLOCK_BASE_BACKOFF_MS = 60 * 60 * 1000;
/** The stops that release on a back-off plus new evidence. Data a build could not fetch arrives as a merge or a changed
 *  record, and until this list named that stop nothing could start such a task again. */
const LATCH_RELEASING_VERDICTS: ReadonlySet<string> = new Set(["failed", "no_pr", EXTERNAL_DATA_VERDICT]);
/** W1-T18880: how long a `failed`/`no_pr` latch waits with no merge and no changed record before the clock alone re-offers
 *  its task; each further failure in a row doubles it, counted from the block. */
export const INDEPENDENT_BLOCK_QUIET_WAIT_MS = 24 * 60 * 60 * 1000;
/** W1-T18880: the verdicts a quiet wait may release. A stop for data a build could not fetch keeps waiting for evidence. */
const QUIET_RELEASING_VERDICTS: ReadonlySet<string> = new Set(["failed", "no_pr"]);
/** W1-T7533: the ledger step a writer records once per released latch, keyed by `blocking_run_id`. */
export const INDEPENDENT_BLOCK_RELEASED_STEP = "dispatch.independent_block_released";

/** W1-T7533: why a `failed`/`no_pr` latch stopped excluding its task. A re-offer, never a credit: the
 *  next dispatch's `run.start` clears the latch through the ordinary path. */
export interface IndependentBlockRelease {
  blockingRunId: string;
  blockedAt: string;
  /** W1-T18537, `scope_granted`: the record now declares every file that the stopped build asked for.
   *  W1-T18774, `proof_corrected`: the record no longer holds the proof that kept the finished build from opening.
   *  W1-T18880, `waited_alone`: no merge and no changed record came, and the quiet wait ended. */
  evidence: "main_moved" | "contract_revised" | "provider_recovered" | "scope_granted" | "proof_corrected" | "waited_alone";
  /** For `main_moved`: the first merge credit (any task) dated after the block. */
  mergedTaskId?: string;
  mergedAt?: string;
  /** W1-T8676, for `provider_recovered`: the failed worker's provider and its first later clean result row. */
  provider?: string;
  recoveredAt?: string;
  recoveredTaskId?: string;
  recoveredStep?: string;
  /** Consecutive `failed`/`no_pr` latches on this task, this one included. */
  latchCount: number;
  /** The back-off served: the base doubled for each earlier consecutive latch; for `waited_alone`, the quiet wait. */
  backoffMs: number;
  /** A {@link INDEPENDENT_BLOCK_RELEASED_STEP} row already names this blocking run, so it is not re-ledgered. */
  receiptRecorded: boolean;
}

/** W1-T18537: every path a `scope_needed` stop asked for is declared, by its own name or by a folder that holds it. A stop
 *  that names no path asked for nothing that a record can grant. */
function scopeGranted(asked: unknown, declared: readonly string[]): boolean {
  return Array.isArray(asked) && asked.length > 0 && asked.every((path) => typeof path === "string" &&
    declared.some((entry) => path === entry || path.startsWith(entry.endsWith("/") ? entry : `${entry}/`)));
}

/** W1-T18774: the latched run finished its build, one proof kept that build from opening, and the record has since replaced
 *  that very proof under the same claims, so the kept build can be checked again without a worker. */
function refusedProofCorrected(
  rows: Iterable<Record<string, unknown>>,
  taskId: string,
  latchedRunId: string,
  refusedOpen: Record<string, unknown> | undefined,
  record: RefusedBuildContract | undefined,
): boolean {
  if (record === undefined || refusedOpen?.run_id !== latchedRunId || typeof refusedOpen.proof !== "string") return false;
  const refusedProof = refusedOpen.proof.trim();
  if ((record.acceptance ?? []).some((criterion) => criterion.proof?.trim() === refusedProof)) return false;
  const kept = refusedBuildInRows(rows, taskId, record);
  return kept !== undefined && kept.branch === refusedOpen.branch && kept.headSha === refusedOpen.head_sha;
}

/** W1-T7533: the first merge credit (any task) dated strictly after `blockMs`, if main has moved since. */
function firstMergeAfter(
  lines: ReadonlyArray<Record<string, unknown>>,
  blockMs: number,
  index: LedgerIndex | undefined,
): { taskId: string; ts: string; ms: number } | undefined {
  let first: { taskId: string; ts: string; ms: number } | undefined;
  const rows = index?.rows === lines
    ? [...indexedStepRows(lines, "verdict.merged", index), ...indexedStepRows(lines, "verdict", index)]
    : lines;
  for (const line of rows) {
    if (!isMergeCreditLine(line) || typeof line.ts !== "string") continue;
    const ms = Date.parse(line.ts);
    if (!Number.isFinite(ms) || ms <= blockMs || (first && ms >= first.ms)) continue;
    const taskId = typeof line.task_id === "string" ? line.task_id : typeof line.task === "string" ? line.task : "";
    first = { taskId, ts: line.ts, ms };
  }
  return first;
}

/** W1-T8676: the rows a worker writes when its call ends, each naming its `provider` and `subtype`. */
const WORKER_RESULT_STEPS: ReadonlySet<string> = new Set(["recon.done", "implement.done", "implement.continued", "fix.done"]);
/** W1-T9981: the steps {@link projectPlan} reads by step, not through a task's own rows; it also reads the newest
 *  `ts` anywhere. A reader feeding it only plan tasks' rows must keep these too. */
export const PROJECTION_STEP_READS: ReadonlySet<string> = new Set([
  "pr.opened", "review.posted", PLAN_ONLY_REVIEW_MARKER_STEP, "daemon.boot", "verdict", "verdict.merged",
  "escalation.issue_opened", "primary_shadow.issue_published", "containment.probe", "isolation.probe", ...WORKER_RESULT_STEPS,
]);
/** W1-T8676: the reasons `workerErrorVerdict` (src/run-task.ts) gives a non-budget worker error. W1-T9034: only the
 *  fallback for a verdict row carrying neither `stage` nor `subtype`, since `failOnWorkerError` may overwrite it. */
const WORKER_ERROR_REASON = /^worker (?:error at |ended by signal )/;
/** W1-T9034: every stage `failOnWorkerError` (src/cli/commands/run-task-verb.ts) is called with. A new call site
 *  adds its stage here, or its `failed` verdict reads as task-caused and never takes the provider_recovered release. */
export const WORKER_ERROR_VERDICT_STAGES: ReadonlySet<string> = new Set([
  "recon", "implement", "implement.resumed", "implement.continued", "implement.preopen_continued",
]);

/** W1-T9034: a `failed` verdict row `workerErrorVerdict` wrote, read off its structured fields (a worker stage and an
 *  `error_*` subtype, never a budget breach), whatever reason text `failOnWorkerError` left on it. */
function isWorkerErrorVerdict(line: Record<string, unknown>): boolean {
  if (line.verdict !== "failed") return false;
  const { stage, subtype, reason } = line;
  if (typeof stage === "string" || typeof subtype === "string") {
    return typeof stage === "string" && WORKER_ERROR_VERDICT_STAGES.has(stage) && typeof subtype === "string" &&
      subtype.startsWith("error_") && subtype !== "error_max_budget_usd";
  }
  return typeof reason === "string" && WORKER_ERROR_REASON.test(reason);
}

/** W1-T8676: the first worker result row (any task) from `provider` that ended clean strictly after `afterMs`. */
function firstCleanWorkerResultAfter(
  lines: ReadonlyArray<Record<string, unknown>>,
  provider: string,
  afterMs: number,
  index: LedgerIndex | undefined,
): { taskId: string; ts: string; step: string; ms: number } | undefined {
  let first: { taskId: string; ts: string; step: string; ms: number } | undefined;
  const rows = index?.rows === lines ? [...WORKER_RESULT_STEPS].flatMap((step) => indexedStepRows(lines, step, index)) : lines;
  for (const line of rows) {
    if (typeof line.step !== "string" || !WORKER_RESULT_STEPS.has(line.step) || line.provider !== provider ||
      line.subtype !== "success" || line.api_error === true || typeof line.ts !== "string") continue;
    const ms = Date.parse(line.ts);
    if (!Number.isFinite(ms) || ms <= afterMs || (first && ms >= first.ms)) continue;
    first = { taskId: typeof line.task_id === "string" ? line.task_id : "", ts: line.ts, step: line.step, ms };
  }
  return first;
}

/** W1-T8676: every task's projected latch release, read off one status projection for the daemon to ledger. */
export function independentBlockReleasesFrom(
  projection: ReadonlyMap<string, StatusProjection> | undefined,
): ReadonlyMap<string, IndependentBlockRelease> {
  const releases = new Map<string, IndependentBlockRelease>();
  for (const [taskId, p] of projection ?? []) if (p.independentBlockRelease) releases.set(taskId, p.independentBlockRelease);
  return releases;
}

/** Latest durable independent-failure block, unless superseded by dispatch.
 *  Historical `blocked_illformed` is zero-cost, before lock/worker creation; keep the row but readmit.
 *  Unknown/absent verdicts remain durable: only proven pre-dispatch refusals qualify.
 *  W1-T7533: see {@link independentFailureLatch}. */
export function latestIndependentFailureBlock(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index?: LedgerIndex,
  nowMs?: number,
  categorizedRefusalRunId?: string,
  currentContractRevision?: string | (() => string),
): boolean {
  return independentFailureLatch(lines, taskId, index, nowMs, categorizedRefusalRunId, currentContractRevision).blocked;
}

/** W1-T17685: whether two refused PR opens, read as their `pr.open_refused` rows, are the SAME refusal: one proof, one class,
 * one task contract and one runner scope. A rebuild cannot change that answer; the record can. A proof that could not be run
 * (`proof_exec`) says nothing about the record, so it never counts. */
export function isIdenticalPrOpenRefusal(
  latest: Record<string, unknown> | undefined,
  previous: Record<string, unknown> | undefined,
): boolean {
  if (latest === undefined || previous === undefined) return false;
  if (latest.proof_exec !== undefined || previous.proof_exec !== undefined) return false;
  if (typeof latest.proof !== "string" || typeof latest.pre_dispatch_contract_revision !== "string") return false;
  return latest.proof === previous.proof && latest.refusal_class === previous.refusal_class &&
    latest.pre_dispatch_contract_revision === previous.pre_dispatch_contract_revision &&
    latest.runner_config_digest === previous.runner_config_digest;
}

/** W1-T7533: a `failed`/`no_pr` latch releases after a merge credit or contract revision, and after
 *  a back-off doubling per consecutive latch. Data-unavailable stops follow the same rule; other verdicts
 *  keep their own. W1-T18537: a request for more files releases when `declaredFiles` includes them; the
 *  same revision stays blocked. W1-T18774: a finished build releases when `record` replaces the failed
 *  proof; otherwise it stays blocked. W1-T8676: a worker-error latch releases after the same provider
 *  later succeeds. W1-T18880: unreleased `failed`/`no_pr` retries after 24 h, doubled per consecutive
 *  failure; an identical refusal never does. W1-T17685: a same-contract refused PR open keeps its streak
 *  across a merge; only a revised contract releases it. A handoff before PR open keeps the streak. */
export function independentFailureLatch(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  index?: LedgerIndex,
  nowMs?: number,
  categorizedRefusalRunId?: string,
  currentContractRevision?: string | (() => string),
  declaredFiles?: readonly string[],
  record?: RefusedBuildContract,
): { blocked: boolean; release?: IndependentBlockRelease; retryAtMs?: number; hold?: "identical-refusal" } {
  let retryAtMs: number | undefined;
  let last: "run" | "blocked" | "admission_refused" | "inflight_deferral" | "credit_refused" | undefined;
  // W1-T4597: the stage each run's verdict named, the current streak of consecutive environmental
  // blocks, and when the latest one landed.
  const stageByRun = new Map<string, unknown>();
  const causeByRun = new Map<string, unknown>();
  const environmentalRuns = new Set<string>();
  let environmentalBlockMs: number | undefined;
  let environmentalBlockHost: string | undefined;
  // W1-T18448: the run and the check behind the latest environmental block, and the provider each refused check ran on.
  let refusedCheck: { runId: string; step: string; proven: string } | undefined;
  const refusedProviders = new Map<string, string>();
  // W1-T17841: the run whose refusal still blocks. A later run that ends another way clears it, and so does
  // the start of a run that the released latch allowed. A re-offer's start alone does not: it is spent, not judged.
  let harnessRefusalRun: string | undefined;
  const startedSinceRefusal = new Set<string>();
  const refusedBy = (runId: string): void => {
    harnessRefusalRun = runId;
    startedSinceRefusal.clear();
  };
  const endedAnotherWay = (runId: unknown): void => {
    if (typeof runId === "string" && startedSinceRefusal.has(runId)) harnessRefusalRun = undefined;
  };
  let retryPending = false;
  let retrySpent = false;
  const harnessRefusalRuns = new Set<string>();
  // W1-T7533: the latest `failed`/`no_pr` latch, how many consecutive runs latched that way, and the
  // contract revision each run's verdict saw. A run that ends without any block resets the streak.
  const revisionByRun = new Map<string, unknown>();
  const scopeAskedByRun = new Map<string, unknown>();
  // W1-T8676: each run's worker-error verdict (when, and which provider), and the provider its worker rows name.
  const workerErrorByRun = new Map<string, { ms: number; provider: unknown }>();
  const providerByRun = new Map<string, string>();
  const releasedRuns = new Set<string>();
  let failureLatch: { runId: string; ts: string; ms: number; verdict: unknown } | undefined;
  let failureStreak = 0;
  let runOpen = false;
  let runLatched = false;
  let runHandedOffUnopened = false;
  let runOpenedPr = false;
  let refusedOpen: Record<string, unknown> | undefined;
  let previousRefusedOpen: Record<string, unknown> | undefined;
  for (const line of indexedTaskRows(lines, taskId, index)) {
    if (line.task_id !== taskId && line.task !== taskId) continue;
    if (line.step === INDEPENDENT_BLOCK_RELEASED_STEP && typeof line.blocking_run_id === "string") {
      releasedRuns.add(line.blocking_run_id);
    }
    if (line.step === "run.start") {
      if (runOpen && !runLatched && (runOpenedPr || !runHandedOffUnopened)) failureStreak = 0;
      runOpen = true;
      runLatched = false;
      runHandedOffUnopened = false;
      runOpenedPr = false;
    }
    if (line.step === "pr.opened") runOpenedPr = true;
    if (line.step === "verdict" && line.verdict === "handed_off") runHandedOffUnopened = !line.pr_url;
    if (line.step === "pr.open_refused") {
      if (line.run_id !== refusedOpen?.run_id) previousRefusedOpen = refusedOpen; // a rotated ledger can carry one row twice
      refusedOpen = line;
    }
    if (typeof line.step === "string" && WORKER_RESULT_STEPS.has(line.step) && typeof line.run_id === "string" &&
      typeof line.provider === "string") providerByRun.set(line.run_id, line.provider);
    if (typeof line.run_id === "string" && typeof line.provider === "string" &&
      Object.values(PREFLIGHT_CHECKS).some((check) => check.step === line.step && line[check.proven] === false)) {
      refusedProviders.set(`${line.step} ${line.run_id}`, line.provider);
    }
    if (line.step === "verdict" && typeof line.run_id === "string") {
      stageByRun.set(line.run_id, line.stage);
      causeByRun.set(line.run_id, line.cause);
      revisionByRun.set(line.run_id, line.pre_dispatch_contract_revision);
      if (line.verdict === "no_pr" && line.reason === "scope_needed") scopeAskedByRun.set(line.run_id, line.paths);
      const verdictMs = typeof line.ts === "string" ? Date.parse(line.ts) : Number.NaN;
      if (isWorkerErrorVerdict(line) && Number.isFinite(verdictMs)) workerErrorByRun.set(line.run_id, { ms: verdictMs, provider: line.provider });
      // W1-T4655/W1-T4701: a thrown run's verdict keeps the streak, as its verdict-less row did.
      const thrownRunEnding = typeof line.stage === "string" && THROWN_RUN_VERDICT_STAGES.has(line.stage);
      if (!thrownRunEnding && !isEnvironmentalBlock(line.verdict, line.stage, line.cause)) environmentalRuns.clear();
    }
    if (line.step === "run.start") {
      if (retryPending) retrySpent = true;
      retryPending = false;
      if (harnessRefusalRun !== undefined && releasedRuns.has(harnessRefusalRun)) harnessRefusalRun = undefined;
      if (typeof line.run_id === "string") startedSinceRefusal.add(line.run_id);
      last = "run";
    } else if (line.step === "implement.harness_commit_refused") {
      harnessRefusalRuns.add(typeof line.run_id === "string" ? line.run_id : "");
    } else if (line.step === "verdict" && line.verdict === "no_pr" && line.terminal_class === "harness_commit_refused") {
      refusedBy(typeof line.run_id === "string" ? line.run_id : "");
      if (typeof line.run_id === "string") harnessRefusalRuns.add(line.run_id);
      last = "blocked";
      // A daemon that stops before it writes the block row leaves this verdict as the only record, so it latches too.
      const refusedMs = typeof line.ts === "string" ? Date.parse(line.ts) : Number.NaN;
      if (typeof line.run_id === "string" && typeof line.ts === "string" && Number.isFinite(refusedMs)) {
        if (!runLatched) failureStreak += 1;
        runLatched = true;
        failureLatch = { runId: line.run_id, ts: line.ts, ms: refusedMs, verdict: line.verdict };
      }
    } else if (line.step === "verdict") {
      // A run can recover from a refused commit: the harness asks for the missing subject and commits. A run that ends as
      // refused says so in its verdict (above), so any other verdict means the refusal inside that run did not stand.
      if (typeof line.run_id === "string" && startedSinceRefusal.has(line.run_id)) harnessRefusalRuns.delete(line.run_id);
      endedAnotherWay(line.run_id);
      // W1-T9854: a run that throws gets no block row, so this verdict is itself the environmental block. Without it a paid
      // run would be offered again at once, and fail at the same missing module.
      if (typeof line.run_id === "string" && line.verdict === "failed" && environmentalCause(line.cause)) {
        const ms = typeof line.ts === "string" ? Date.parse(line.ts) : Number.NaN;
        last = "blocked";
        environmentalRuns.add(line.run_id);
        environmentalBlockMs = Number.isFinite(ms) ? ms : undefined;
        environmentalBlockHost = typeof line.host === "string" ? line.host : undefined;
        failureLatch = undefined;
        runLatched = true;
      }
    } else if (line.step === "dispatch.blocked_independent") {
      const runId = typeof line.run_id === "string" ? line.run_id : "";
      const exactHarnessRefusal =
        line.verdict === "no_pr" &&
        (line.terminal_class === "harness_commit_refused" || harnessRefusalRuns.has(runId));
      if (exactHarnessRefusal) {
        refusedBy(runId);
        if (runId) harnessRefusalRuns.add(runId);
      } else {
        endedAnotherWay(runId);
      }
      last =
        line.verdict === "blocked_illformed"
          ? "admission_refused"
          : line.verdict === "blocked_inflight"
            ? "inflight_deferral"
            : line.verdict === "task_already_merged"
              ? "credit_refused" // W1-T4413: a refusal about credit, not a task failure
              : "blocked";
      const environmental = last === "blocked" && isEnvironmentalBlock(line.verdict, line.stage ?? stageByRun.get(runId), line.cause ?? causeByRun.get(runId));
      const ms = typeof line.ts === "string" ? Date.parse(line.ts) : Number.NaN;
      if (environmental) {
        environmentalRuns.add(runId || String(line.ts)); // by run: a rotated ledger can carry one block's row twice
        environmentalBlockMs = Number.isFinite(ms) ? ms : undefined;
        environmentalBlockHost = typeof line.host === "string" ? line.host : undefined;
        const check = PREFLIGHT_CHECKS[String(line.verdict)];
        refusedCheck = check && { runId, ...check };
      } else if (last === "blocked") {
        environmentalRuns.clear();
        environmentalBlockMs = undefined;
        environmentalBlockHost = undefined;
      }
      if (last === "blocked" && !environmental && typeof line.verdict === "string" && LATCH_RELEASING_VERDICTS.has(line.verdict) &&
        runId && typeof line.ts === "string" && Number.isFinite(ms)) {
        if (!runLatched) failureStreak += 1;
        failureLatch = { runId, ts: line.ts, ms, verdict: line.verdict };
      } else {
        failureLatch = undefined;
      }
      runLatched = true;
    } else if (
      line.step === "dispatch.harness_commit_retry" &&
      line.original_refusal === "harness_commit_refused" &&
      line.original_verdict === "no_pr" &&
      line.harness_commit_refused === true
    ) {
      const originalRunId = typeof line.original_run_id === "string" ? line.original_run_id : "";
      if (harnessRefusalRuns.has(originalRunId) && !retrySpent && originalRunId !== categorizedRefusalRunId) {
        retryPending = true;
      }
    }
  }
  if (retryPending) return { blocked: false };
  let hold: "identical-refusal" | undefined;
  // W1-T7533: the latest block is a task-caused `failed`/`no_pr` latch (any W1-T3978 retry already
  // spent, since a pending one returned above) and not a W1-T6593 categorized refusal.
  if (last === "blocked" && failureLatch !== undefined && failureLatch.runId !== categorizedRefusalRunId) {
    const now = nowMs ?? (index?.rows === lines ? index.latestTsMs : latestLedgerTsMs(lines)) ?? failureLatch.ms;
    const latchCount = Math.max(1, failureStreak);
    const workerError = failureLatch.verdict === "failed" ? workerErrorByRun.get(failureLatch.runId) : undefined;
    const provider = typeof workerError?.provider === "string" ? workerError.provider : providerByRun.get(failureLatch.runId);
    const recovered = workerError && provider ? firstCleanWorkerResultAfter(lines, provider, workerError.ms, index) : undefined;
    if (recovered) {
      return { blocked: false, release: { blockingRunId: failureLatch.runId, blockedAt: failureLatch.ts, latchCount, backoffMs: 0,
        receiptRecorded: releasedRuns.has(failureLatch.runId), evidence: "provider_recovered", provider,
        recoveredAt: recovered.ts, recoveredTaskId: recovered.taskId, recoveredStep: recovered.step } };
    }
    const seenRevision = revisionByRun.get(failureLatch.runId);
    const revision = (): string | undefined =>
      typeof currentContractRevision === "function" ? currentContractRevision() : currentContractRevision;
    if (scopeGranted(scopeAskedByRun.get(failureLatch.runId), declaredFiles ?? []) &&
      (typeof seenRevision !== "string" || seenRevision !== revision())) {
      return { blocked: false, release: { blockingRunId: failureLatch.runId, blockedAt: failureLatch.ts, latchCount, backoffMs: 0,
        receiptRecorded: releasedRuns.has(failureLatch.runId), evidence: "scope_granted" } };
    }
    if (refusedProofCorrected(indexedTaskRows(lines, taskId, index), taskId, failureLatch.runId, refusedOpen, record)) {
      return { blocked: false, release: { blockingRunId: failureLatch.runId, blockedAt: failureLatch.ts, latchCount, backoffMs: 0,
        receiptRecorded: releasedRuns.has(failureLatch.runId), evidence: "proof_corrected" } };
    }
    const backoffMs = INDEPENDENT_BLOCK_BASE_BACKOFF_MS * 2 ** (latchCount - 1);
    if (now - failureLatch.ms >= backoffMs) {
      const served = { blockingRunId: failureLatch.runId, blockedAt: failureLatch.ts, latchCount, backoffMs,
        receiptRecorded: releasedRuns.has(failureLatch.runId) };
      const current = revision();
      if (typeof seenRevision === "string" && current !== undefined && seenRevision !== current) {
        return { blocked: false, release: { ...served, evidence: "contract_revised" } };
      }
      if (refusedOpen?.run_id === failureLatch.runId && isIdenticalPrOpenRefusal(refusedOpen, previousRefusedOpen)) {
        hold = "identical-refusal";
      }
      const merge = hold === undefined ? firstMergeAfter(lines, failureLatch.ms, index) : undefined;
      if (merge) {
        return { blocked: false, release: { ...served, evidence: "main_moved", mergedTaskId: merge.taskId, mergedAt: merge.ts } };
      }
      // W1-T18880: nothing changed, so only the clock can end the hold; an identical refusal gets neither release nor retry time,
      // and neither does a harness commit refusal still standing (W1-T17841: time alone does not release it).
      if (hold === undefined && harnessRefusalRun === undefined && typeof failureLatch.verdict === "string" && QUIET_RELEASING_VERDICTS.has(failureLatch.verdict)) {
        const quietMs = INDEPENDENT_BLOCK_QUIET_WAIT_MS * 2 ** (latchCount - 1);
        if (now - failureLatch.ms >= quietMs) {
          return { blocked: false, release: { ...served, backoffMs: quietMs, evidence: "waited_alone" } };
        }
        retryAtMs = failureLatch.ms + quietMs;
      }
    } else retryAtMs = failureLatch.ms + backoffMs;
  }
  if (harnessRefusalRun !== undefined) return { blocked: true, ...(retryAtMs !== undefined ? { retryAtMs } : {}) };
  if (last === "blocked" && environmentalBlockMs !== undefined) {
    const now = nowMs ?? (index?.rows === lines ? index.latestTsMs : latestLedgerTsMs(lines)) ?? environmentalBlockMs;
    const past = environmentalRuns.size - MAX_ENVIRONMENTAL_REOFFERS;
    // W1-T18448: the doubled wait stands for a fault that lasts. A check proven since says it is over: one cooldown is enough.
    const over = past > 0 && refusedCheck !== undefined && checkProvenSince(
      lines, environmentalBlockMs, refusedCheck, refusedProviders.get(`${refusedCheck.step} ${refusedCheck.runId}`), index);
    const waitMs = ENVIRONMENTAL_BLOCK_COOLDOWN_MS * 2 ** (over ? 0 : Math.max(0, past));
    if (past > 0
      ? now - environmentalBlockMs >= waitMs
      : environmentChangedSince(lines, environmentalBlockMs, environmentalBlockHost, now, index)) return { blocked: false };
    retryAtMs = environmentalBlockMs + waitMs;
  }
  return { blocked: last === "blocked", ...(retryAtMs !== undefined ? { retryAtMs } : {}), ...(hold ? { hold } : {}) };
}

/** JOIN LIVE STATE, DO NOT PATCH THE HISTORY SCAN (W1-T182). Returns `undefined` ONLY when the issue is
 *  CONFIRMED closed; every other outcome FAILS CLOSED, keeping the row and marking it unverified, because
 *  hiding a possibly-open escalation is the more dangerous direction — the inverse of W1-T181's fail-direction,
 *  and the two must never be unified behind one "unreadable" policy. */
export function resolveEscalation(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  github: GitHub,
  index?: LedgerIndex,
): EscalationState | undefined {
  const latest = latestEscalationLine(lines, taskId, index);
  if (!latest) return undefined;
  // No issue_url at all (a malformed or pre-W1-T8 line) ⇒ nothing to join against — the same fail-closed
  // treatment as an unreadable url, never a dropped row.
  let issue: { state: string; title?: string } | null = null;
  if (latest.issueUrl) {
    try {
      // A THROWING issueByUrl — an injected fixture that raises, or an unanticipated gateway — must NEVER
      // propagate out of deriveStatus and crash the whole projection instead of degrading this ONE task to
      // unverified. This call is EXTERNALLY supplied, so it gets its own catch.
      issue = github.issueByUrl?.(latest.issueUrl) ?? null;
    } catch {
      issue = null;
    }
  }
  // Case-INSENSITIVE: the issue-list read reports uppercase states while this repo's OTHER GitHub-issue reader
  // sees lowercase ones for the SAME resource — two real, coexisting conventions.
  const state = typeof issue?.state === "string" ? issue.state.toUpperCase() : undefined;
  if (state === "CLOSED") return undefined; // confirmed resolved — the only way to drop the row.
  return {
    issueUrl: latest.issueUrl,
    escalationClass: latest.escalationClass,
    title: issue?.title,
    unverified: state === "OPEN" ? undefined : true,
    openedAt: latest.openedAt,
  };
}

/** Derive one task's FULL status taxonomy (W1-T155, MASTER-PLAN §7/§9): {@link derivePrPrecedence}'s merge-state
 *  layered with the in-flight phase and elapsed clock, the needs-human flag, and armed-awaiting-merge off the
 *  auto-merge state the batched gateway's single fetch already carries — zero extra calls. Pure over its deps. */
export function deriveStatus(task: Task, deps: DeriveDeps): StatusProjection {
  const readLedger = deps.readLedger ?? readLedgerLines;
  const ledgerLines = readLedger(deps.ledgerPath);
  // W1-T2970 / W1-T5353 — THE OVERRIDE RULING, as a per-PAIRING exclusion INSIDE the walk: an overridden
  // (task, PR) pairing is skipped at the rung that would credit it, so a later legitimate merge still answers.
  const overrides = creditOverrideExclusion(task, deps);
  const credited = derivePrPrecedence(task, deps, ledgerLines, overrides);
  const base = applyCreditOverride(credited, overrides);

  // MERGED is terminal — nothing below can add anything more useful than "it landed".
  if (base.merged) return base;

  const now = deps.now ?? (() => Date.now());
  const projection: StatusProjection = { ...base };

  const taskRows = indexedTaskRows(ledgerLines, task.id, deps.ledgerIndex);
  const refusalSource = activeCategorizedRefusal(task.id, taskRows);
  const latch = independentFailureLatch(
    ledgerLines, task.id, deps.ledgerIndex, now(), refusalSource?.runId, () => preDispatchContractRevision(task), task.files, task,
  );
  if (latch.release) projection.independentBlockRelease = latch.release;
  if (latch.blocked) {
    const rejoin = categorizedRefusalRejoin(dirname(deps.ledgerPath), task, taskRows, refusalSource);
    if (rejoin) projection.categorizedRefusalRejoin = rejoin;
    else {
      projection.status = "blocked";
      projection.independentFailureBlocked = true;
      if (latch.retryAtMs !== undefined) projection.independentFailureRetryAtMs = latch.retryAtMs;
      if (latch.hold) projection.independentFailureHold = latch.hold;
    }
  }

  // IN-FLIGHT + PHASE: never overrides an already-definitive `blocked` — a closed PR is stronger GitHub
  // evidence than an unresolved ledger scan reaching a stale run.start.
  if (projection.status !== "blocked") {
    const runState = deriveRunState(ledgerLines, task.id, deps.ledgerIndex);
    if (runState.inFlight && runState.phase) {
      // LIVENESS BOUND (W1-T179 design (ii), W1-T155's amended criterion): a ledger-only in-flight trace is only
      // "running" while BACKED by an open PR — independent, stronger GitHub evidence, never subject to this
      // bound — OR by ledger activity within it. Absent both, it is a stale dispatch and must not render.
      const hasOpenPr = base.status === "running";
      const livenessBoundMs = deps.livenessBoundMs ?? DEFAULT_LIVENESS_BOUND_MS;
      const recentActivity =
        runState.lastActivityTs !== undefined && now() - Date.parse(runState.lastActivityTs) <= livenessBoundMs;
      // THE THIRD DISJUNCT (see {@link DeriveDeps.inflightHolder}): a HELD lock whose holder is judged STILL
      // ALIVE by `isHolderStale` (W1-T368 — pid liveness alone is not enough, a recycled pid must not count).
      const holder = deps.inflightHolder?.(task.id) ?? null;
      const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
      const hasLiveLock =
        holder !== null &&
        !isHolderStale(holder, { isPidAlive, getProcessStartTime: deps.getProcessStartTime });
      if (hasOpenPr || recentActivity || hasLiveLock) {
        projection.status = "running";
        projection.phase = runState.phase;
        // PROCESS-UNEVIDENCED (design note ii): held SEPARATELY from the disjunction just evaluated. When an
        // open PR is the ONLY reason this row entered the branch, the decoration is honest about resting on a
        // remote fact. Never flips the status word, and never turns a skipped lock read into "dead".
        if (hasOpenPr && !recentActivity && !hasLiveLock) {
          projection.processUnevidenced = true;
        }
        if (runState.startedAt) {
          projection.startedAt = runState.startedAt;
          projection.elapsedMs = Math.max(0, now() - Date.parse(runState.startedAt));
        }
        // A remote PR proves the work remains open, not that its last worker activity is current.
        if (!projection.processUnevidenced && runState.workerState) {
          projection.workerState = runState.workerState;
          // workerStateSince backs the client's "quiet Nm" ageing tick (design note ii) — only meaningful while
          // the CURRENT state is quiet, so it stays sparse otherwise.
          if (runState.workerState === "quiet" && runState.workerStateSince) {
            projection.workerStateSince = runState.workerStateSince;
          }
        }
        if (!projection.processUnevidenced && runState.workerTelemetry) projection.workerTelemetry = runState.workerTelemetry;
      } else {
        // Dispatched, no terminal verdict, no open PR, no recent activity and no live lock: orphaned, never
        // running — the falsifier being an orphaned dispatch rendered as running. A lock held by a DEAD pid
        // lands here too: a stale lock must not resurrect the very defect this rung prevents.
        projection.orphaned = true;
      }
    }
  }

  // W1-T2392: reaching here already proves NOT merged, so this only asks the remaining question, "did a build
  // for this land anyway?". The index is SUPPLIED by `projectPlan` off the merged list it already fetched —
  // W1-T257's guard counts batched calls and a second one would break it. A declared file scope prevents prose
  // mentions in unrelated PRs from becoming warnings; an unscoped task preserves the historical fail-open path.
  if (task.repo !== "none" && task.status !== "blocked" && !deps.skipUncreditedBuildWarning) {
    const uncredited = uncreditedBuildWarning(
      task.id,
      deps.proseNamedTaskIds,
      deps.github.changedFiles?.bind(deps.github),
      task.files,
    );
    if (uncredited) projection.uncreditedBuild = uncredited;
  }

  const escalation = resolveEscalation(ledgerLines, task.id, deps.github, deps.ledgerIndex);
  if (escalation) {
    projection.needsHuman = true;
    if (escalation.issueUrl) projection.escalationIssueUrl = escalation.issueUrl;
    if (escalation.title) projection.escalationTitle = escalation.title;
    if (escalation.unverified) projection.escalationUnverified = true;
    if (escalation.openedAt) projection.escalationOpenedAt = escalation.openedAt;
  }

  // ARMED-AWAITING-MERGE: only meaningful for a currently OPEN PR, and it reuses the exact url the precedence
  // rungs already resolved — never a second, independently-resolved PR reference.
  if (projection.status === "running" && projection.prUrl && deps.github.autoMergeArmed?.(projection.prUrl)) {
    projection.armedAwaitingMerge = true;
  }

  // W1-T507: the OTHER reason a row needs a person — a task filed `verify: human`. Three call sites treat that
  // as an EXCLUSION from machine attention and nothing else, so nothing before this point tells a person such a
  // task is theirs. COMPUTED HERE rather than at the projectPlan level: a pure function of `task` plus this
  // call's own resolved state, which keeps every caller DERIVATION-EQUIVALENT. `merged` is always false here,
  // so only `indeterminate` needs checking — flagging off an unread state is the fail-open direction W1-T119
  // prevents.
  if (task.verify === "human" && !projection.indeterminate) {
    projection.verifyHumanPending = true;
  }

  return projection;
}

/** Every distinct `task_id` named on an `escalation.issue_opened` line (W1-T283) — the ONE scan {@link
 *  projectPlan} needs to find escalations belonging to no plan task, done once over the already-read ledger. */
function taskIdsWithEscalationLines(
  lines: ReadonlyArray<Record<string, unknown>>,
  index?: LedgerIndex,
): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const line of [...indexedStepRows(lines, "escalation.issue_opened", index), ...indexedStepRows(lines, "primary_shadow.issue_published", index)]) {
    if (line.step !== "escalation.issue_opened" && line.step !== "primary_shadow.issue_published") continue;
    if (typeof line.task_id !== "string") continue;
    if (seen.has(line.task_id)) continue;
    seen.add(line.task_id);
    ids.push(line.task_id);
  }
  return ids;
}

// ── W1-T485: SUBSTANCE THAT SHIPPED UNDER ANOTHER TASK'S TRAILER ─────────────────────────────
// THE GAP THIS FILLS: W1-T458's `unresolved_task_scope` advisory fires when a merging diff resolves NO task, so
// it answers "no task at all" and cannot answer "the WRONG task". A REPORT, NEVER A GATE: a merge-time refusal
// keyed on a trailer mismatch would fire on every FILING, since filings must omit the trailer (#1527).
// Why: a PR merged carrying one task's trailer while shipping another's — docs/forensics/status.md

/** One commit `git log -S` attributes to a symbol, with whatever trailer it carries. */
export interface SupersessionCommit {
  sha: string;
  subject: string;
  /** The `Remudero-Task:` trailer this commit carries, when it carries one. */
  trailerTaskId?: string;
}

/** Evidence that an unmerged task's substance is already on main under ANOTHER task's trailer. */
export interface SupersessionEvidence {
  /** The task's OWN `grep:` proof pattern that matched — its most distinctive string. */
  symbol: string;
  /** The task's own declared path the symbol was searched in. */
  path: string;
  /** The task the crediting commit actually named — never this task. */
  creditedTaskId: string;
  sha: string;
  subject: string;
}

/** Search history for a symbol within one path. Returns the commits that introduced or removed it, or `null`
 *  when the read FAILED — a failed search must never read as "no evidence". */
export type SupersessionSearch = (symbol: string, path: string) => readonly SupersessionCommit[] | null;

const TRAILER_RE = /^Remudero-Task:[ \t]*([A-Za-z0-9-]+)[ \t]*$/m;

/** The task ids an open PR builds: its `run-<id>-<epoch>` head, then a distinct well-formed
 *  `Remudero-Task:` trailer. One extractor for `projectPlan`'s open index and the dispatch's
 *  observed-scope producer (lib/observed-overlap.ts), so the two cannot map a PR differently. */
export function prOwningTaskIds(pr: Pick<PrRef, "headRefName" | "body">): string[] {
  const owner = taskIdFromRunBranch(pr.headRefName);
  const owners = owner === undefined ? [] : [owner];
  const trailerOwner = (pr.body ?? "").match(TRAILER_RE)?.[1];
  if (trailerOwner && TASK_ID_TRAILER_RE.test(trailerOwner) && trailerOwner !== owner) owners.push(trailerOwner);
  return owners;
}

/**
 * A task's proof-derived symbols paired with every path the task declared. W1-T506 WIDENED THIS FROM
 * `grep:`-ONLY, which was dialect-gated and getting worse as convention moves proofs to `unit test:`, whose
 * body carries a TITLE and never a path; `files:` supplies one for EVERY task. WHY THE PROOF TEXT AND NOT THE
 * FILE PATH ALONE: the cheap predicate was measured and REJECTED — a task naming a busy file is flagged by a
 * file that moves daily, while a proof pattern is forced by the linter to be distinctive.
 * Why: both motivating cases were all-`unit test:` and invisible to the old predicate
 */
export function proofGrepTargets(task: Task): Array<{ symbol: string; path: string }> {
  const declared = task.files ?? [];
  const symbols: string[] = [];
  for (const c of task.acceptance ?? []) {
    const proof = typeof c.proof === "string" ? c.proof : "";
    const trimmed = proof.trim();
    const grepMatch = trimmed.match(/^grep:\s*([\s\S]*)$/i);
    if (grepMatch) {
      const split = grepMatch[1].match(/^([\s\S]*?)\s+in\s+(\S*[./]\S*)\s*$/i);
      const symbol = (split ? split[1] : grepMatch[1]).trim();
      if (symbol) symbols.push(symbol);
      continue;
    }
    const unitMatch = trimmed.match(/^unit test:\s*([\s\S]*)$/i);
    if (unitMatch) {
      const symbol = unitMatch[1].trim();
      if (symbol) symbols.push(symbol);
    }
  }
  if (symbols.length === 0 || declared.length === 0) return [];
  const out: Array<{ symbol: string; path: string }> = [];
  for (const symbol of symbols) for (const path of declared) out.push({ symbol, path });
  return out;
}

/**
 * The evidence that this task's substance shipped under a DIFFERENT task's trailer, or `undefined`. FOUR
 * OUTCOMES ARE DELIBERATELY COLLAPSED TO "NO EVIDENCE": `opts.merged` contradicts a stronger signal — and THIS
 * GUARD LIVES HERE, NOT ONLY AT THE CALL SITE (W1-T506); a commit with THIS task's trailer is CREDIT; one with
 * NO trailer is W1-T458's territory; and a `null` search is a FAILED READ. THE OLDEST QUALIFYING COMMIT WINS,
 * the search returning newest-first, so the first hit would credit whichever task most recently touched the
 * symbol rather than the one that introduced it.
 */
export function findSupersessionEvidence(
  task: Task,
  search: SupersessionSearch,
  opts?: { merged?: boolean },
): SupersessionEvidence | undefined {
  if (opts?.merged) return undefined;
  for (const { symbol, path } of proofGrepTargets(task)) {
    const commits = search(symbol, path);
    if (commits === null) continue; // a failed read is not evidence of absence
    for (let i = commits.length - 1; i >= 0; i--) {
      const c = commits[i];
      const credited = c?.trailerTaskId;
      if (!c || !credited || credited === task.id) continue;
      return { symbol, path, creditedTaskId: credited, sha: c.sha, subject: c.subject };
    }
  }
  return undefined;
}

/** A {@link SupersessionSearch} backed by the `git log` pickaxe that found both measured cases. `exec` is
 *  injectable so the predicate is testable without a repository; a throwing exec yields `null`, never `[]`. NOT
 *  WIRED INTO ANY HOT PATH BY DEFAULT: one history search per task per projection would be the O(N)-subprocess
 *  cost W1-T187 and W1-T257 both had to remove. */
export function buildGitLogSupersessionSearch(opts: {
  ref?: string;
  cwd?: string;
  exec?: (args: string[]) => string;
}): SupersessionSearch {
  const ref = opts.ref ?? "origin/main";
  const exec =
    opts.exec ??
    ((args: string[]) =>
      execFileSync("git", args, { encoding: "utf8", cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] }));
  return (symbol, path) => {
    let raw: string;
    try {
      // `-S<symbol>` with an explicit `--` so a symbol that looks like a flag or a path cannot be read as one.
      // RECORD-SEPARATED output, so a subject or body containing a newline cannot split a record.
      raw = exec(["log", ref, `-S${symbol}`, "--format=%H%x00%s%x00%b%x1e", "--", path]);
    } catch {
      return null;
    }
    const out: SupersessionCommit[] = [];
    for (const record of raw.split("\x1e")) {
      const trimmed = record.replace(/^\n+/, "");
      if (!trimmed.trim()) continue;
      const [sha, subject, body] = trimmed.split("\x00");
      if (!sha || subject === undefined) continue;
      const trailer = (body ?? "").match(TRAILER_RE);
      out.push({ sha: sha.trim(), subject, ...(trailer ? { trailerTaskId: trailer[1] } : {}) });
    }
    return out;
  };
}

/** W1-T2387 — THE TASK-ID GRAMMAR THE COMMIT SURFACE MUST BE FILTERED THROUGH. The trailer-appending helper is
 *  called at TWO sites and the second passes a RUN ID (W1-T1012), so a union that indexed those would credit a
 *  run as though it were a task. The optional trailing letter is real, ids like `W1-T123a` being live.
 *  Why: this rejects 0 of 921 plan ids and 170 of 740 commit tokens, every rejected one a run id */
export const TASK_ID_TRAILER_RE = /^W[0-9]+-T[0-9]+[A-Za-z]?$/;

/** The per-task gateway used by plan lint has no daemon path snapshot. Index squash commits once,
 * then read and cache only the diffs for the PRs the projection considers. */
function localMergedPathsReader(slug: string, cwd: string): NonNullable<GitHub["localMergedPaths"]> {
  const git = (...args: string[]) => {
    try {
      return hostWorktreeGit(cwd, args, { maxBuffer: 1 << 24, timeout: 10_000 });
    } catch (error) {
      // Missing or unreadable local history leaves the existing credit evidence in charge.
      void error;
      return undefined;
    }
  };
  const index = () => {
    const commits = new Map<number, string>();
    const origin = git("config", "--get", "remote.origin.url")?.trim();
    if (!origin || originRepoSlug(origin) !== slug.toLowerCase()) return commits;
    const log = git("log", "--first-parent", "--no-merges", "--format=%H%x00%s", "origin/main");
    for (const row of (log ?? "").split("\n")) {
      const [sha, subject] = row.split("\0");
      if (!sha || !subject) continue;
      const number = prNumberFromSquashSubject(subject);
      if (number !== undefined && !commits.has(number)) commits.set(number, sha);
    }
    return commits;
  };
  let commits: Map<number, string> | undefined;
  const paths = new Map<number, readonly string[] | undefined>();
  return (number) => {
    if (!paths.has(number)) {
      const sha = (commits ??= index()).get(number);
      const diff = sha && git("diff-tree", "-r", "--no-ext-diff", "--no-textconv",
        "--no-renames", "--no-commit-id", "--name-only", "-z", sha, "--");
      paths.set(number, diff ? diff.split("\0").filter(Boolean) : undefined);
    }
    return paths.get(number);
  };
}

function originRepoSlug(url: string): string {
  return url.replace(/\.git$/, "").replace(/^.*[:/]([^/]+\/[^/]+)$/, "$1").toLowerCase();
}

/** W1-T14364 BACKSTOP on buffered `git log` output for both commit trailer readers. The 256 MiB cap matches the
 *  reviewer's git reads and aborts an oversized read. The buffer grows with actual output. */
export const COMMIT_TRAILER_LOG_MAX_BYTES = 256 * 1024 * 1024;

/** The commit trailer index read; W1-T14302 adds `reverts`, the same walk's standing reverts keyed by PR number. */
export type CommitTrailerIndexReader = (() => Map<string, PrRef[]> | null) & {
  /** Re-walks only when the ref's sha moved. Empty for a foreign checkout; null for a failed read. */
  reverts?: () => ReadonlyMap<number, RevertedMerge> | null;
};

interface CommitHistoryIndexes {
  trailers: Map<string, PrRef[]>;
  reverts: ReadonlyMap<number, RevertedMerge>;
}

type CommitHistoryExec = (args: string[]) => string;
type CommitHistoryMemo = Map<string, { sha: string; indexes: CommitHistoryIndexes }>;
const commitHistoryMemo: CommitHistoryMemo = new Map();
const injectedCommitHistoryMemos = new WeakMap<CommitHistoryExec, CommitHistoryMemo>();

/** W1-T2387: union machine-written commit trailers after hand-written body trailers miss; add credit only,
 *  never compare surfaces or fetch again. Failed read returns null, never [].
 *  W1-T2447: admin-only `squash_merge_commit_message` must remain `COMMIT_MESSAGES` for trailers to survive.
 *  `PR_BODY` discards branch commits, silently stopping future index growth without a commit/review/ledger row.
 *  Falsifier: test/commit-trailer-surface-squash-setting.test.ts; docs/forensics/status.md. */
export function buildCommitTrailerIndex(opts: {
  /** `owner/repo`, only ever used to render the {@link PrRef} url — never to fetch anything. */
  slug: string;
  ref?: string;
  cwd?: string;
  exec?: CommitHistoryExec;
}): CommitTrailerIndexReader {
  const slug = opts.slug;
  const ref = opts.ref ?? "origin/main";
  let memo = commitHistoryMemo;
  if (opts.exec) {
    memo = injectedCommitHistoryMemos.get(opts.exec) ?? new Map();
    injectedCommitHistoryMemos.set(opts.exec, memo);
  }
  const exec =
    opts.exec ??
    ((args: string[]) =>
      execFileSync("git", args, {
        encoding: "utf8",
        cwd: opts.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        // NOT OPTIONAL HARDENING — MEASURED: this repo's history renders 3.6 MB through this format and Node's
        // default `maxBuffer` is 1 MiB, so the default throws ENOBUFS and the index reads `null` on every real
        // repository. The first probe against the live corpus returned exactly that.
        maxBuffer: COMMIT_TRAILER_LOG_MAX_BYTES,
      }));
  const read = (requireSha: boolean): CommitHistoryIndexes | null => {
    // THE CHECKOUT MUST BE THIS GATEWAY'S OWN REPO, AND THIS IS A DEFECT THIS TASK SHIPPED ONCE AND CAUGHT. A
    // gateway is constructed for an explicit owner and repo, but `git log` reads whatever checkout the PROCESS
    // sits in, and the first draft consulted it unconditionally, so a fixture asking about one repo was
    // answered from another's history. AN EMPTY MAP, NOT `null`: a foreign checkout is a genuine ABSENCE (W1-T119).
    let originUrl: string;
    try {
      originUrl = exec(["config", "--get", "remote.origin.url"]).trim();
    } catch (error) {
      // No `origin` remote, so this checkout cannot be SHOWN to be this gateway's repo — the foreign-checkout
      // case above, a genuine ABSENCE. An empty map, never `null`, which is reserved for a failed read.
      void error;
      return { trailers: new Map(), reverts: new Map() };
    }
    if (originRepoSlug(originUrl) !== slug.toLowerCase()) return { trailers: new Map(), reverts: new Map() };
    let sha: string | undefined;
    let share = false;
    try {
      const commit = `${ref}^{commit}`;
      if (opts.exec) {
        sha = exec(["rev-parse", "--verify", commit]).trim();
        share = true;
      } else {
        const [shallow, tip] = exec(["rev-parse", "--is-shallow-repository", "--verify", commit]).trim().split("\n");
        sha = tip;
        // Deepening a shallow checkout can expose more history at the same tip.
        share = shallow === "false" && tip !== undefined;
      }
    } catch (error) {
      // Trailer readers with no pinned commit can still try the original ref. Revert readers require a pin.
      void error;
      if (requireSha && sha === undefined) return null;
    }
    const key = JSON.stringify([opts.cwd ?? process.cwd(), slug, ref]);
    const cached = share ? memo.get(key) : undefined;
    if (cached && cached.sha === sha) return cached.indexes;
    let raw: string;
    try {
      raw = exec(["log", sha ?? ref, "--format=%H%x00%s%x00%b%x1e"]);
    } catch (error) {
      // The local commit surface could not be READ (no such ref, a shallow clone, a git that would not run).
      // `null` is this file's "unreadable", kept distinct from the empty map above (W1-T119).
      void error;
      return null;
    }
    const trailers = new Map<string, PrRef[]>();
    const records: MainHistoryRecord[] = [];
    for (const record of raw.split("\x1e")) {
      const trimmed = record.replace(/^\n+/, "");
      if (!trimmed.trim()) continue;
      const [commit, subject, body] = trimmed.split("\x00");
      if (subject === undefined) continue;
      const token = (body ?? "").match(TRAILER_RE)?.[1];
      const taskId = token && TASK_ID_TRAILER_RE.test(token) ? token : undefined;
      if (commit) records.push({ sha: commit, subject, body: body ?? "", ...(taskId ? { taskId } : {}) });
      // THE GRAMMAR CHECK IS LOAD-BEARING, not defensive tidiness: without it every run-id trailer becomes an
      // indexed "task".
      if (!taskId) continue;
      const number = prNumberFromSquashSubject(subject);
      if (number === undefined) continue;
      const list = trailers.get(taskId) ?? [];
      list.push({ number, url: `https://github.com/${slug}/pull/${number}`, state: "merged" });
      trailers.set(taskId, list);
    }
    const indexes = { trailers, reverts: revertedMergesFromLog(records) };
    if (share) {
      memo.delete(key);
      memo.set(key, { sha: sha!, indexes });
      if (memo.size > 16) memo.delete(memo.keys().next().value!);
    }
    return indexes;
  };
  return Object.assign(() => {
    const trailers = read(false)?.trailers;
    return trailers ? new Map([...trailers].map(([id, refs]) => [id, refs.map((pr) => ({ ...pr }))])) : null;
  }, { reverts: () => read(true)?.reverts ?? null });
}

/** W1-T13662: {@link projectPlan} over a plan of the one named task, with the same deps; an id not in the plan
 *  gives an empty map. Task-less escalations are skipped: in a one-task plan every other task would count as one. */
export function projectTask(plan: Plan, taskId: string, deps: DeriveDeps): Map<string, StatusProjection> {
  const task = plan.byId.get(taskId);
  if (task === undefined) return new Map();
  // W1-T16706: the named task's rebuilds (and theirs) decide its credit, so they are derived with it.
  const tasks = [task];
  const byId = new Map([[taskId, task]]);
  for (const replaced of tasks) {
    for (const rebuild of plan.tasks) {
      if (rebuild.rebuilds !== replaced.id || byId.has(rebuild.id)) continue;
      byId.set(rebuild.id, rebuild);
      tasks.push(rebuild);
    }
  }
  const projected = projectPlan({ tasks, byId },
    { ...deps, skipTasklessEscalations: true, revertRestoration: deps.revertRestoration ?? planRevertRestoration(plan) });
  return new Map([[taskId, projected.get(taskId)!]]);
}

/** W1-T16706: give a task replaced by a merged rebuild that rebuild's merge credit, on down a chain of rebuilds.
 *  A task already merged keeps its own credit, and any operator override row for the replaced task refuses it. */
function creditRebuiltTasks(
  tasks: readonly Task[],
  byId: Map<string, StatusProjection>,
  overrideRows: () => readonly CreditOverrideRow[],
): void {
  const replacedBy = new Map<string, string>();
  for (const task of tasks) if (task.rebuilds !== undefined) replacedBy.set(task.id, task.rebuilds);
  const rebuildIds = [...replacedBy.keys()];
  // A task credited here is appended again: it now reads merged, so the task IT replaces is due another look.
  for (const rebuildId of rebuildIds) {
    const rebuild = byId.get(rebuildId)!; // every id here is a plan task, and each of those was projected above
    const taskId = replacedBy.get(rebuildId)!;
    const replaced = byId.get(taskId); // absent when the replaced task's record is in no projected catalog
    if (!rebuild.merged || replaced === undefined || replaced.merged) continue;
    if (overrideRows().some((row) => row.task === taskId)) continue;
    const { prNumber, prUrl, prState, indeterminate, unavailableReason, githubUnobservableSince } = rebuild;
    byId.set(taskId, {
      taskId,
      source: "trailer",
      status: "merged",
      merged: true,
      rebuiltBy: rebuildId,
      ...(prNumber !== undefined ? { prNumber } : {}),
      ...(prUrl !== undefined ? { prUrl } : {}),
      ...(prState !== undefined ? { prState } : {}),
      // A dark cycle stays marked: the rebuild's credit is only as fresh as its own read.
      ...(indeterminate ? { indeterminate, unavailableReason, githubUnobservableSince } : {}),
    });
    if (replacedBy.has(taskId)) rebuildIds.push(taskId);
  }
}

/** W1-T14302: the restoration check over a whole plan's shards (see {@link revertRestored}). */
function planRevertRestoration(plan: Plan): NonNullable<DeriveDeps["revertRestoration"]> {
  let byId: ReadonlyMap<string, Task> | undefined;
  return (taskId, revert) => {
    byId ??= plan.byId ?? new Map(plan.tasks.map((t) => [t.id, t]));
    return revertRestored(revert, taskId, (id) => byId!.get(id));
  };
}

/** W1-T14644: one phase of a projection pass, its elapsed milliseconds and the records it handled. */
export interface ProjectPlanPhase { ms: number; records: number }

/**
 * W1-T14644: where one {@link projectPlan} pass spent its time, the answer to "what did the refreshMerged probe wait for".
 * `ledger_credit_reads`: the ledger read, its index, the credit store and override load (records: ledger rows + credit
 * store entries). `credited_merged`: deriving the tasks that came out merged (records: those tasks). `open`: deriving
 * every other task (records: those tasks). `github_reads`: the batched merged and open listings (records: PR rows
 * returned). A per-task GitHub fallback read inside a derivation is counted in the derivation phase that made it.
 */
export interface ProjectPlanPhases {
  ledger_credit_reads: ProjectPlanPhase;
  credited_merged: ProjectPlanPhase;
  open: ProjectPlanPhase;
  github_reads: ProjectPlanPhase;
}

/** Derive every task in a plan and cache the projection to `cachePath` (state/status.json). Returns a taskId ->
 *  projection map. Writes ONLY the cache. */
export function projectPlan(
  plan: Plan,
  deps: DeriveDeps,
  cachePath?: string,
): Map<string, StatusProjection> {
  // MONOTONIC UNDER DARKNESS (W1-T179): absent an injected `previousProjection`, read THIS cache file's PRIOR
  // contents before overwriting them. Fails soft on a missing or corrupt cache.
  let effectiveDeps = deps;
  if (cachePath && !deps.previousProjection) {
    const previousByTaskId = readCachedProjections(cachePath);
    if (previousByTaskId) {
      effectiveDeps = { ...deps, previousProjection: (taskId) => previousByTaskId.get(taskId) };
    }
  }
  const phaseNow = effectiveDeps.observePhases ? (effectiveDeps.phaseClock ?? (() => performance.now())) : undefined;
  const phaseStart = phaseNow?.() ?? 0;
  // READ THE LEDGER ONCE (W1-T187): `deriveStatus` parses the WHOLE ledger per call and the loop below calls it
  // once PER TASK — clocked at 5-8s per projection against the console's <2s budget. The path cannot change
  // mid-loop, so it is parsed once and every task is handed the SAME array.
  const readLedgerOnce = effectiveDeps.readLedger ?? readLedgerLines;
  const ledgerLinesOnce = readLedgerOnce(effectiveDeps.ledgerPath);
  // R-23: AND INDEX IT ONCE. Reading once was half the fix — the ten per-task helpers each still walked the
  // whole array, so an N-task plan scanned it ~10N times.
  const supplied = effectiveDeps.ledgerIndex?.rows === ledgerLinesOnce ? effectiveDeps.ledgerIndex : undefined;
  const ledgerIndex = effectiveDeps.unindexedForEquivalenceTest ? undefined : supplied ?? buildLedgerIndex(ledgerLinesOnce);
  effectiveDeps = { ...effectiveDeps, readLedger: () => ledgerLinesOnce, ledgerIndex };
  // W1-T951 DELIVERABLE A, READ AND WRITE THE DURABLE STORE ONCE PER PLAN. Without it an N-task plan would
  // parse the store once per task and fsync N times per projection.
  const creditStorePathOnce = effectiveDeps.creditStorePath ?? defaultCreditStorePath(effectiveDeps.ledgerPath);
  const creditStoreAtStart = effectiveDeps.readCreditStore ? effectiveDeps.readCreditStore() : loadCreditStore(creditStorePathOnce);
  const flushCreditStore = effectiveDeps.writeCreditStore ?? ((store: CreditStore) => saveCreditStore(creditStorePathOnce, store));
  let creditStoreLive = creditStoreAtStart;
  // AND THE OVERRIDE RECORD, ONCE PER PLAN, LAZILY: each task asking loaded it afresh, a file read (a thrown
  // ENOENT where there is none) and a YAML parse per task, ~3,000 a pass, on every read-model build.
  let overrideRows: readonly CreditOverrideRow[] | undefined;
  const passDeps = effectiveDeps;
  const creditOverrideRows = passDeps.creditOverrideRows ?? ((): readonly CreditOverrideRow[] => (overrideRows ??= loadCreditOverrides(
    passDeps.readCreditOverrideFile ??
      (() => nodeReadFileSync(passDeps.creditOverridePath ?? defaultCreditOverridePath(passDeps.ledgerPath), "utf8")),
  ).rows));
  effectiveDeps = {
    ...effectiveDeps,
    creditOverrideRows,
    revertRestoration: passDeps.revertRestoration ?? planRevertRestoration(plan),
    readCreditStore: () => creditStoreLive,
    writeCreditStore: (store: CreditStore) => {
      creditStoreLive = store;
    },
  };
  const readsEndedAt = phaseNow?.() ?? 0;
  let githubReadMs = 0;
  let githubReadRecords = 0;
  // BATCHED rung (c2) CORROBORATION (W1-T257): the per-task corroboration fires for EVERY uncredited task on
  // EVERY projection — the 07-23 GraphQL-exhaustion multiplier. Fetch every merged PR's head ref ONCE and match
  // CLIENT-SIDE, on the STRUCTURED ref. A FAILED batch yields `null` for every task, so derivation falls back
  // per-task and, failing that, W1-T119 defers.
  const mergedReadAt = phaseNow?.() ?? 0;
  const allMerged = effectiveDeps.github.listMergedHeadBranches?.();
  if (phaseNow) { githubReadMs += phaseNow() - mergedReadAt; githubReadRecords += allMerged?.length ?? 0; }
  if (allMerged !== undefined) {
    let byTask: Map<string, PrRef[]> | null = null;
    if (allMerged !== null) {
      byTask = new Map<string, PrRef[]>();
      for (const pr of allMerged) {
        const owner = taskIdFromRunBranch(pr.headRefName);
        if (owner === undefined) continue;
        const existing = byTask.get(owner);
        if (existing) existing.push(pr);
        else byTask.set(owner, [pr]);
      }
    }
    const captured = byTask;
    // W1-T2392: the SAME rows, walked once more in memory for the prose index — no second fetch, and skipped
    // entirely when the batched read failed.
    const prose = allMerged !== null && !effectiveDeps.skipUncreditedBuildWarning
      ? effectiveDeps.github.mergedProseIndex?.(allMerged) ?? indexProseNamedTaskIds(allMerged)
      : undefined;
    // W1-T3763: capture the exact trailer lookup from this projection's SAME merged snapshot. A failed merged
    // read must stay a failure for every task, never fall back into N direct probes that can restart the board
    // walk. A gateway without this optional batched surface keeps its existing direct lookup.
    const batchedTrailerLookup = allMerged === null ? null : effectiveDeps.github.mergedTrailerLookup?.();
    const trailerLookup = batchedTrailerLookup === null ? (() => null) : batchedTrailerLookup;
    effectiveDeps = {
      ...effectiveDeps,
      ...(prose ? { proseNamedTaskIds: prose } : {}),
      ...(trailerLookup ? { mergedTrailerLookup: trailerLookup } : {}),
      mergedHeadBranches: captured ? (taskId: string) => captured.get(taskId) ?? [] : () => null,
    };
  }
  /** W1-T2397: every OPEN PR this pass already fetched, for the open-sibling observation. */
  let openForSiblings: readonly PrRef[] | undefined;
  // BATCHED rung (c3) CORROBORATION (W1-T377) — the same batch-once shape, over the OPEN slice of the SAME
  // fetch. Free on `buildBatchedGithub`; one extra list read on `ghGateway`. A FAILED read yields `null` for
  // every task, so the rung skips and W1-T119 does the deferring — never a false "no open PR".
  const openReadAt = phaseNow?.() ?? 0;
  const allOpen = effectiveDeps.github.listOpenHeadBranches?.();
  if (phaseNow) { githubReadMs += phaseNow() - openReadAt; githubReadRecords += allOpen?.length ?? 0; }
  if (allOpen !== undefined) {
    // W1-T3144: one board read, two consumers. Dispatch's WIP governor needs every open PR, while
    // the projection below intentionally indexes only plan tasks. Hand the already-fetched batch
    // outward before grouping; never reconstruct board depth from the smaller task-indexed Map.
    // W1-T4465: the FULL rows, not merely their count, so the governor's ownership split (design
    // (i)) can read each PR's `headRefName` off this SAME fetch.
    effectiveDeps.observeOpenPrCount?.(allOpen === null ? undefined : allOpen);
    let openByTask: Map<string, PrRef[]> | null = null;
    if (allOpen !== null) {
      openByTask = new Map<string, PrRef[]>();
      for (const pr of allOpen) {
        for (const owner of prOwningTaskIds(pr)) {
          const existing = openByTask.get(owner);
          if (existing) existing.push(pr);
          else openByTask.set(owner, [pr]);
        }
      }
    }
    const capturedOpen = openByTask;
    effectiveDeps = {
      ...effectiveDeps,
      openHeadBranches: capturedOpen ? (taskId: string) => capturedOpen.get(taskId) ?? [] : () => null,
    };
    // W1-T2397: the SAME rows, kept for the open-sibling observation below — no second enumeration, and a
    // failed read stays `undefined` so the observation does not fire rather than reporting an unseen absence.
    openForSiblings = allOpen ?? undefined;
  }
  const byId = new Map<string, StatusProjection>();
  // W1-T17686: the open-sibling check asks every open PR's changed files for every task, so one pass asked
  // tasks x open PRs times (169,280 calls for 2,800 tasks and 40 open PRs, each a cross-thread round trip in
  // the board worker). The answer is a property of the PR, not the task: held per url for this pass, as
  // deriveStatus's changedFilesByPr is, and asked again by the next pass.
  const passChangedFiles = siblingChangedFilesOf(effectiveDeps.github);
  const creditedMergedPhase: ProjectPlanPhase = { ms: 0, records: 0 };
  const openPhase: ProjectPlanPhase = { ms: 0, records: 0 };
  for (const task of plan.tasks) {
    // {@link DeriveDeps.reuseProjection} — absent by default, so this is a no-op for every
    // caller that does not opt in.
    const reused = effectiveDeps.reuseProjection?.(task, effectiveDeps);
    if (reused !== undefined) {
      byId.set(task.id, reused);
      if (phaseNow) (reused.merged ? creditedMergedPhase : openPhase).records++;
      continue;
    }
    const deriveStartedAt = phaseNow?.() ?? 0;
    const p = deriveStatus(task, effectiveDeps);
    // W1-T2397: computed HERE rather than inside `deriveStatus` so it can never be mistaken for a precedence
    // input — attached after the projection is decided, and read only by a log.
    if (!p.merged && p.prState !== "OPEN") {
      const sib = openSiblingBuild(task.id, task.files, openForSiblings, passChangedFiles);
      if (sib) p.openSiblingBuild = sib;
    }
    effectiveDeps.afterProjectTask?.(task, p);
    byId.set(task.id, p);
    if (phaseNow) {
      const phase = p.merged ? creditedMergedPhase : openPhase;
      phase.ms += phaseNow() - deriveStartedAt;
      phase.records++;
    }
  }
  creditRebuiltTasks(plan.tasks, byId, creditOverrideRows);
  if (phaseNow) {
    const round = (ms: number) => Math.max(0, Math.round(ms * 1000) / 1000);
    effectiveDeps.observePhases?.({
      ledger_credit_reads: { ms: round(readsEndedAt - phaseStart), records: ledgerLinesOnce.length + Object.keys(creditStoreAtStart).length },
      credited_merged: { ms: round(creditedMergedPhase.ms), records: creditedMergedPhase.records },
      open: { ms: round(openPhase.ms), records: openPhase.records },
      github_reads: { ms: round(githubReadMs), records: githubReadRecords },
    });
  }
  // W1-T951: ONE flush for the whole plan sweep, skipped entirely when nothing new was discovered — the common
  // case once a plan's credits are mostly durable, so a steady-state poll loop costs zero writes.
  if (creditStoreLive !== creditStoreAtStart) flushCreditStore(creditStoreLive);
  // W1-T485 — attached HERE rather than inside `deriveStatus`, so that function, which every precedence rung
  // and every existing test drives, is left byte-identical: an additive observation about already-resolved
  // tasks, not a new rung. Skips merged, and skips `indeterminate`, whose `merged: false` was never observed —
  // reporting off an unread state would be the fail-open direction W1-T119 prevents.
  const supersessionSearch = effectiveDeps.supersessionSearch;
  if (supersessionSearch) {
    for (const task of plan.tasks) {
      const projection = byId.get(task.id);
      if (!projection || projection.merged || projection.indeterminate) continue;
      // `merged` is always false here, the loop above having skipped a merged projection. Passed explicitly so
      // the invariant is the PREDICATE's, not just this loop's — see {@link findSupersessionEvidence}.
      const evidence = findSupersessionEvidence(task, supersessionSearch, { merged: projection.merged });
      if (evidence) byId.set(task.id, { ...projection, supersededBy: evidence });
    }
  }
  // TASK-LESS ESCALATIONS (W1-T283): the loop above is a function of plan.tasks ALONE, so an escalation whose
  // `task_id` names no plan task had no row to attach to — the panel read "nothing needs you" while dozens were
  // open. A SECOND, INDEPENDENT source. An id the plan DOES own is skipped.
  // An in-place selection edit rebinds the same issue URL to its delivered digest.
  // Pending observations must not change what an operator acknowledges on the board.
  const primaryShadowCurrent = new Map<string, string>();
  // A published edit follows its issue's actual creation; each bucket preserves append order.
  for (const row of [...indexedStepRows(ledgerLinesOnce, "escalation.issue_opened", ledgerIndex),
    ...indexedStepRows(ledgerLinesOnce, "primary_shadow.issue_published", ledgerIndex)]) {
    if ((row.step !== "escalation.issue_opened" && row.step !== "primary_shadow.issue_published")
      || typeof row.task_id !== "string" || !/^PRIMARY-SHADOW-[a-f0-9]{64}$/.test(row.task_id)
      || typeof row.issue_url !== "string") continue;
    primaryShadowCurrent.set(row.issue_url, row.task_id);
  }
  for (const taskId of effectiveDeps.skipTasklessEscalations ? [] : taskIdsWithEscalationLines(ledgerLinesOnce, ledgerIndex)) {
    if (plan.byId.has(taskId)) continue;
    if (/^PRIMARY-SHADOW-[a-f0-9]{64}$/.test(taskId)) {
      const issueUrl = latestEscalationLine(ledgerLinesOnce, taskId, ledgerIndex)?.issueUrl;
      if (issueUrl && primaryShadowCurrent.get(issueUrl) !== taskId) continue;
    }
    const escalation = resolveEscalation(ledgerLinesOnce, taskId, effectiveDeps.github, ledgerIndex);
    if (!escalation) continue; // confirmed closed (or otherwise resolved) — no row, same as above.
    byId.set(taskId, {
      taskId,
      status: "blocked",
      merged: false,
      source: "none",
      needsHuman: true,
      ...(escalation.issueUrl !== undefined ? { escalationIssueUrl: escalation.issueUrl } : {}),
      ...(escalation.title !== undefined ? { escalationTitle: escalation.title } : {}),
      ...(escalation.unverified !== undefined ? { escalationUnverified: true } : {}),
      ...(escalation.openedAt !== undefined ? { escalationOpenedAt: escalation.openedAt } : {}),
    });
  }
  if (cachePath) {
    fs.mkdirSync(dirname(cachePath), { recursive: true });
    const projection = {
      generated_at: new Date().toISOString(),
      note: "Machine-owned projection derived from GitHub. tasks.yaml is never rewritten.",
      tasks: Object.fromEntries([...byId].map(([id, p]) => [id, p])),
    };
    // ATOMIC WRITE: four call sites share this path and a 250ms-polled reader can land mid-write. A torn read
    // parses as garbage and the reader fails soft to `undefined`, silently discarding the very "last
    // successfully observed projection" W1-T179 depends on. Temp file then rename, salted by pid and a random
    // suffix so two writers never collide.
    const tmpPath = `${cachePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(projection, null, 2) + "\n");
    fs.renameSync(tmpPath, cachePath);
  }
  return byId;
}

/** Read a previously-written `state/status.json` cache back into a taskId -> projection map (W1-T179) —
 *  undefined on anything short of a well-formed prior write, never throwing. Not exported: a caller wanting a
 *  `previousProjection` for other reasons injects one directly. */
function readCachedProjections(cachePath: string): Map<string, StatusProjection> | undefined {
  if (!fs.existsSync(cachePath)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8")) as { tasks?: Record<string, StatusProjection> };
    if (!parsed || typeof parsed.tasks !== "object" || parsed.tasks === null) return undefined;
    return new Map(Object.entries(parsed.tasks));
  } catch {
    return undefined;
  }
}

/**
 * W1-T2399 — THE THREE READINGS THAT USED TO COLLAPSE INTO ONE `undefined`: no required contexts, an empty
 * list, and a read that FAILED OUTRIGHT. The caller sets one boolean from it, so a repo-wide outage was
 * reported as a claim about the PR's own checks. The same split W1-T2370 made between `unverifiable` and
 * `refuted`. FAIL-SOFT IS UNCHANGED (W1-T176 (ii) is NOT reopened).
 */
export type RequiredContextsRead =
  | { kind: "contexts"; contexts: string[] }
  | { kind: "none" }
  | { kind: "unreadable"; branch: string; reason: string };

/** W1-T2399: the classified read of a repo's REQUIRED status-check contexts, straight from GitHub branch
 *  protection (W1-T103, the #170 stuck-ambiguous fix) — read ONCE per repo and branch. */
export function readRequiredStatusCheckContexts(owner: string, repo: string, branch = "main"): RequiredContextsRead {
  let raw: string;
  try {
    const requiredArgs = requiredStatusChecksArgs(owner, repo, branch);
    raw = ghExec(requiredArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (e) {
    // THE FACT THIS TASK EXISTS TO PRESERVE. Classified at the point of failure, because nothing downstream can
    // recover it: an absent binary, an unprivileged token, a network error and a 404 on an unprotected branch
    // all land here and all used to become a bare `undefined`.
    return { kind: "unreadable", branch, reason: firstLine((e as Error)?.message) || "gh read failed" };
  }
  return requiredContextsFromProtection(raw, branch);
}

export async function readRequiredStatusCheckContextsAsync(
  owner: string,
  repo: string,
  branch = "main",
  readText: (args: string[]) => Promise<string> = ghTextAsync,
): Promise<RequiredContextsRead> {
  let raw: string;
  try {
    raw = await readText(requiredStatusChecksArgs(owner, repo, branch));
  } catch (e) {
    const unreadable = { kind: "unreadable", branch, reason: firstLine((e as Error)?.message) || "gh read failed" } as const;
    // W1-T17005: only GitHub's "Branch not protected" sends the read to the branch's rulesets; any other failure stands.
    if (!classicProtectionAbsent(e)) return unreadable;
    let rules: string;
    try {
      rules = await readText(branchRulesArgs(owner, repo, branch));
    } catch (rulesError) {
      return { ...unreadable, reason: `${unreadable.reason}; the ruleset read failed: ${firstLine((rulesError as Error)?.message) || "gh read failed"}` };
    }
    return rulesetRequiredContextsFrom(rules, unreadable);
  }
  return requiredContextsFromProtection(raw, branch);
}

function requiredStatusChecksArgs(owner: string, repo: string, branch: string): string[] {
  return ["api", `repos/${owner}/${repo}/branches/${branch}/protection/required_status_checks`];
}

/** W1-T17005 — GitHub's active-rules read for a branch: repository AND organization rulesets, never classic
 *  protection. `branch` is already URL-safe where callers pass `encodeURIComponent(baseRef)`. */
function branchRulesArgs(owner: string, repo: string, branch: string): string[] {
  return ["api", `repos/${owner}/${repo}/rules/branches/${branch}?per_page=100`];
}

/** W1-T17005 — the classic read failed BECAUSE the branch has no classic protection (GitHub answers 404
 *  "Branch not protected"), as distinct from an unprivileged token or an outage, which keep their unreadable. */
function classicProtectionAbsent(error: unknown): boolean {
  const e = error as { message?: unknown; stderr?: unknown; stdout?: unknown } | undefined;
  return /Branch not protected/i.test([e?.message, e?.stderr, e?.stdout].map((v) => String(v ?? "")).join("\n"));
}

/** W1-T17005 — the required checks a ruleset-only branch declares (oley-arcade: ruleset 17999751 requires
 *  `verify`). Only a positive answer replaces the classic read's `unreadable`: rules that do not parse, or that
 *  name no required check, keep it with the reason, so nothing is judged more permissively on a read that did not
 *  answer. Only the async read (the sweep's and the review's) asks: the sync form stays one spawn on the loop. */
function rulesetRequiredContextsFrom(
  rulesText: string,
  unreadable: Extract<RequiredContextsRead, { kind: "unreadable" }>,
): RequiredContextsRead {
  const kept = (why: string): RequiredContextsRead => ({ ...unreadable, reason: `${unreadable.reason}; the ruleset read ${why}` });
  let body: unknown;
  try {
    body = JSON.parse(rulesText);
  } catch {
    return { ...unreadable, reason: `${unreadable.reason}; the ruleset read did not parse` };
  }
  if (!Array.isArray(body)) return kept("is not a rule list");
  const contexts: string[] = [];
  for (const rule of body as Array<{ type?: unknown; parameters?: { required_status_checks?: unknown } } | null>) {
    if (rule?.type !== "required_status_checks") continue;
    const checks = rule.parameters?.required_status_checks;
    if (!Array.isArray(checks)) return kept("names a required-checks rule with no check list");
    for (const check of checks as Array<{ context?: unknown } | null>) {
      if (typeof check?.context !== "string" || check.context.length === 0) return kept("names a required check with no context");
      contexts.push(check.context);
    }
  }
  return contexts.length > 0 ? { kind: "contexts", contexts: [...new Set(contexts)] } : kept("names no required check");
}

function requiredContextsFromProtection(raw: string, branch: string): RequiredContextsRead {
  try {
    const parsed = JSON.parse(raw) as { contexts?: unknown; checks?: Array<{ context?: unknown }> };
    const fromChecks = (parsed.checks ?? [])
      .map((c) => c.context)
      .filter((c): c is string => typeof c === "string" && c.length > 0);
    if (fromChecks.length > 0) return { kind: "contexts", contexts: fromChecks };
    const fromContexts = Array.isArray(parsed.contexts) ? parsed.contexts.filter((c): c is string => typeof c === "string") : [];
    // READ SUCCESSFULLY, AND THE ANSWER IS NONE — a different fact from a failed read, and the whole point of
    // the split. The branch is protected; it simply requires no contexts.
    return fromContexts.length > 0 ? { kind: "contexts", contexts: fromContexts } : { kind: "none" };
  } catch (e) {
    return { kind: "unreadable", branch, reason: firstLine((e as Error)?.message) || "unparseable protection payload" };
  }
}

/** W1-T2399: keeps a multi-line `gh` error to one legible sentence for an escalation body. */
function firstLine(msg: string | undefined): string {
  if (!msg) return "";
  const line = msg.split("\n").find((l) => l.trim().length > 0) ?? "";
  return line.trim().slice(0, 160);
}

/** The required-context names for a caller that only needs the list. It reads through the same async reader as the
 *  sweep, so a branch protected only by a ruleset names its checks here too. */
export async function ghRequiredStatusCheckContexts(
  owner: string,
  repo: string,
  branch = "main",
  readText?: (args: string[]) => Promise<string>,
): Promise<string[] | undefined> {
  // W1-T2399: a THIN WRAPPER over the classified read, so every pre-existing caller keeps the
  // `string[] | undefined` answer. `none` and `unreadable` both answer `undefined` here — precisely the
  // collapse the classified form avoids, so a caller needing them apart calls that directly.
  const read = await readRequiredStatusCheckContextsAsync(owner, repo, branch, readText);
  return read.kind === "contexts" ? read.contexts : undefined;
}

// ── Real GitHub gateway (execs `gh`; runs outside the sandbox — TLS only there).

/** Build a {@link GitHub} gateway scoped to `owner/repo`. Every query is fail-soft: a missing PR or an error
 *  resolves to null, so derivation degrades to the next precedence source rather than throwing. `opts.exec`
 *  (W1-T119) is an INJECTABLE stand-in for the raw invocation. */
export function ghGateway(
  owner: string,
  repo: string,
  opts: {
    exec?: (args: string[]) => string;
    /** Checkout for local changed-path evidence. Required when injecting a GitHub transport. */
    cwd?: string;
    /** W1-T2387: injectable stand-in for {@link buildCommitTrailerIndex}'s real `git log` read. */
    commitTrailerIndex?: CommitTrailerIndexReader;
  } = {},
): GitHub {
  const slug = `${owner}/${repo}`;
  const localPathsCwd = opts.cwd ?? (opts.exec === undefined ? process.cwd() : undefined);
  // W1-T2387 — THE COMMIT SURFACE, MEMOIZED AND LAZY: built at most ONCE per gateway instance and only once a
  // task has missed on the body surface. NOT TTL'd, commits being append-only, so a stale index can only LACK a
  // very recent merge — the case the body surface answers.
  const trailerSource = opts.commitTrailerIndex ?? buildCommitTrailerIndex({ slug });
  let commitIndex: Map<string, PrRef[]> | null | undefined;
  const commitTrailerFallback = (taskId: string): PrRef[] => {
    if (commitIndex === undefined) commitIndex = trailerSource();
    return commitIndex?.get(taskId) ?? [];
  };
  // W1-T14302: one revert read per gateway; this gateway lives for one command.
  let revertIndex: ReadonlyMap<number, RevertedMerge> | null | undefined;
  const revertSource = trailerSource.reverts;
  // W1-T2387: the re-verify half, over the SAME memoised index — never a second `git` call.
  const commitCreditsFor = (taskId: string, prUrl: string): boolean =>
    commitTrailerFallback(taskId).some((r) => r.url === prUrl);
  // Sticky for this gateway instance's lifetime (W1-T119): once ANY call fails, every null or empty result
  // since is untrustworthy as "absent". A short-lived gateway cannot know which calls shared the outage.
  let failed = false;
  let failureReason: GhFailureReason | undefined;
  const rawRun =
    opts.exec ??
    // stdio's 3rd fd is `pipe`, not `ignore` (W1-T119): the pre-fix triple discarded stderr, the one place a
    // rate-limit or auth message appears. `timeout` is not optional hardening — this call is synchronous, so an
    // unbounded one parks the whole process (see {@link GH_CALL_TIMEOUT_MS}).
    ((args: string[]) =>
      ghExec(args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: GH_CALL_TIMEOUT_MS }));
  // W1-T2219: these back `readState()`. Wrapping the ONE call point every query method funnels through means
  // neither needs its own bookkeeping. In-flight is observable only from a REENTRANT call.
  let attempted = false;
  let inFlight = false;
  const run = (args: string[]): string => {
    attempted = true;
    inFlight = true;
    try {
      return rawRun(args);
    } finally {
      inFlight = false;
    }
  };
  const tryJson = <T>(args: string[]): T | null => {
    try {
      return JSON.parse(run(args)) as T;
    } catch (err) {
      failed = true;
      const e = err as NodeJS.ErrnoException & { status?: number | null; stderr?: string | Buffer };
      failureReason = classifyGhFailure(e?.status, e?.stderr != null ? String(e.stderr) : undefined, e?.code);
      return null;
    }
  };
  // Same sticky-failure bookkeeping as the JSON path, for the ONE call reading `--jq`-filtered lines:
  // paginating without `--jq` emits one JSON array PER PAGE, which the parser rejects outright.
  const tryLines = (args: string[]): string[] | null => {
    try {
      return run(args).split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
    } catch (err) {
      failed = true;
      const e = err as NodeJS.ErrnoException & { status?: number | null; stderr?: string | Buffer };
      failureReason = classifyGhFailure(e?.status, e?.stderr != null ? String(e.stderr) : undefined, e?.code);
      return null;
    }
  };
  // `ref` is either a bare PR number or a full PR URL. REST addresses a PR by number only, so both are folded
  // down here rather than at each call site.
  const prNumberFromRef = (ref: string | number): number | undefined => {
    if (typeof ref === "number") return Number.isInteger(ref) ? ref : undefined;
    const fromPath = ref.match(/\/pull\/(\d+)(?:[/?#]|$)/)?.[1];
    if (fromPath) return Number(fromPath);
    return /^\d+$/.test(ref.trim()) ? Number(ref.trim()) : undefined;
  };
  const fetchPrRow = (ref: string | number): RestPullRow | null => {
    const n = prNumberFromRef(ref);
    return n === undefined ? null : tryJson<RestPullRow>(singlePrRestArgs(owner, repo, n));
  };
  /** One REST search-issues result item — the shape actually needed off it, not the whole schema. */
  interface RestSearchItem {
    number: number;
    html_url: string;
    state?: string;
    pull_request?: { merged_at?: string | null };
  }
  // Body and head-branch search over REST's search endpoint, not the CLI's list verb, which is answered off
  // GraphQL's search connection whatever flags are passed. The qualifier language is shared verbatim, so only
  // the transport changes. Sorting is pinned to creation order, which the pre-conversion callers relied on.
  const searchMergedPrs = (query: string, limit: number): PrRef[] | null => {
    const q = `repo:${slug} is:pr is:merged ${query}`;
    const res = tryJson<{ items?: RestSearchItem[] }>([
      "api", `search/issues?q=${encodeURIComponent(q)}&sort=created&order=desc&per_page=${limit}`,
    ]);
    if (!res) return null;
    return (res.items ?? []).slice(0, limit).map((it) => ({
      number: it.number,
      url: it.html_url,
      state: prStateFromRest({ state: it.state, merged_at: it.pull_request?.merged_at }),
    }));
  };
  const listPullsByState = (state: "open" | "closed", maxItems: number): RestPullRow[] | null => {
    const perPage = 100;
    const out: RestPullRow[] = [];
    for (let page = 1; out.length < maxItems; page += 1) {
      const rows = tryJson<RestPullRow[]>(boardPrsRestArgs(owner, repo, state, page, perPage));
      if (rows === null) return null;
      out.push(...rows);
      if (rows.length < perPage) break;
    }
    return out.slice(0, maxItems);
  };
  return {
    prByRef(ref) {
      // "title" rides this SAME fetch (W1-T184) — a decoration, never an extra call.
      const row = fetchPrRow(ref);
      return row && typeof row.number === "number"
        ? { number: row.number, url: row.html_url, state: prStateFromRest(row), title: row.title }
        : null;
    },
    findMergedByTrailer(taskId) {
      // Body search for the exact trailer, merged only, newest first. Fuzzy (P16 / W1-T69): a first pass, never
      // the authority, so callers re-verify head ref and body before crediting.
      const list = searchMergedPrs(`"Remudero-Task: ${taskId}" in:body`, 1);
      if (list && list.length > 0) return list[0];
      // W1-T2387: THE BODY IS STILL THE FIRST SURFACE — this runs only when that search SUCCEEDED and found
      // nothing. `null` means the read FAILED, and an outage must keep reporting as one (W1-T119).
      if (list === null) return null;
      return commitTrailerFallback(taskId)[0] ?? null;
    },
    findMergedByTrailerAll(taskId) {
      // W1-T441: the SAME body search widened past the single-hit limit. Unlike the batched twin this DOES cost
      // a wider fetch, hence a separate method; {@link TRAILER_ALL_LIMIT} bounds it.
      const byBody = searchMergedPrs(`"Remudero-Task: ${taskId}" in:body`, TRAILER_ALL_LIMIT);
      // W1-T2387: same union, body first — see the sibling above.
      if (byBody === null || byBody.length > 0) return byBody;
      return commitTrailerFallback(taskId).slice(0, TRAILER_ALL_LIMIT);
    },
    findMergedByHeadBranch(taskId) {
      // W1-T256's STRUCTURED qualifier. Fuzzy, since a prefix can over-match, so the head ref rides along and
      // the caller re-asserts ownership. REST's search result carries no head field, being an Issue shape, so
      // each bounded hit pays one more read to recover it.
      const hits = searchMergedPrs(`head:run-${taskId}-`, 10);
      if (hits === null) return null;
      return hits.map((h) => {
        const row = tryJson<RestPullRow>(singlePrRestArgs(owner, repo, h.number));
        return { ...h, headRefName: row ? mapRestPr(row).headRefName : undefined };
      });
    },
    listMergedHeadBranches() {
      // The closed listing carries CLOSED-and-unmerged rows too, so `prStateFromRest` rather than a raw state
      // comparison separates the two. Contract: {@link GitHub.listMergedHeadBranches}.
      const rows = listPullsByState("closed", 1000);
      if (rows === null) return null;
      return rows
        .filter((r) => prStateFromRest(r) === "MERGED")
        .map((r) => ({ number: r.number, url: r.html_url, state: "MERGED", headRefName: r.head?.ref ?? "" }));
    },
    listOpenHeadBranches() {
      // W1-T377: the OPEN twin, off the deterministic LIST API. Contract: {@link GitHub.listOpenHeadBranches}.
      const rows = listPullsByState("open", 1000);
      if (rows === null) return null;
      // W1-T13957: the body rides this SAME list fetch (REST `null` is an empty body, read as ""), so the Inbox CLI's
      // inboxBoardReferents can tell a run branch's own Remudero-Task trailer from a conflicting one. A row whose
      // `body` key is absent stays body-less, so ownership reads unknown rather than trailer-free.
      return rows.map((r) => ({ number: r.number, url: r.html_url, state: "OPEN", headRefName: r.head?.ref ?? "",
        ...(r.body === undefined ? {} : { body: r.body ?? "" }) }));
    },
    headRefName(prUrl) {
      const row = fetchPrRow(prUrl);
      return row ? mapRestPr(row).headRefName : undefined;
    },
    prBody(prUrl) {
      const row = fetchPrRow(prUrl);
      return row ? mapRestPr(row).body : undefined;
    },
    // W1-T2387: the union's second anchored surface, for `creditsByAnchoredTrailer`'s re-verify.
    creditedByCommitTrailer(taskId, prUrl) {
      return commitCreditsFor(taskId, prUrl);
    },
    ...(revertSource ? { revertedMergePr: (prNumber: number) => (revertIndex === undefined ? (revertIndex = revertSource()) : revertIndex)?.get(prNumber) } : {}),
    localMergedPaths: localPathsCwd === undefined ? undefined : localMergedPathsReader(slug, localPathsCwd),
    changedFiles(prUrl) {
      // W1-T413. The files endpoint has no field-selection story, so filenames come straight off `--jq`.
      const n = prNumberFromRef(prUrl);
      if (n === undefined) return undefined;
      const lines = tryLines(["api", "--paginate", `repos/${slug}/pulls/${n}/files`, "--jq", ".[].filename"]);
      if (!lines) return undefined;
      // A row set that parsed but yielded no usable path is a MALFORMED read, not an empty PR.
      return lines.length > 0 ? lines : undefined;
    },
    autoMergeArmed(prUrl) {
      const row = fetchPrRow(prUrl);
      return (row ? mapRestPr(row).autoMergeRequest : null) != null;
    },
    issueByUrl(url) {
      const n = url.match(/\/issues\/(\d+)/)?.[1];
      if (!n) return null;
      // W1-T14998: read the issue where its URL says it lives; an escalation filed privately is not this slug's.
      const view = tryJson<{ state?: string; title?: string }>(["api", `repos/${issueUrlRepository(url) ?? slug}/issues/${n}`]);
      return view && typeof view.state === "string" ? { state: view.state, title: view.title } : null;
    },
    readFailed() {
      // Already non-forcing (W1-T2219): this gateway never shelled out on its own initiative.
      return failed;
    },
    readFailureReason() {
      return failureReason;
    },
    readState() {
      if (inFlight) return "in_flight";
      if (!attempted) return "not_attempted";
      return failed ? "failed" : "ok";
    },
    // Shares the same sticky flag as `readFailed()` (W1-T119's "one outage taints every read since"
    // discipline): this per-task gateway makes one call per query, so there is no separate batched issue fetch
    // to distinguish.
    issueReadFailed() {
      return failed;
    },
    // W1-T2219: same one-call-per-query shape as the flag above — no separate issue-channel fetch here, so this
    // shares the SAME sticky reason.
    issueReadFailureReason() {
      return failureReason;
    },
  };
}

/** One PR row from the single batched `gh pr list` fetch that backs {@link buildBatchedGithub}. */
export interface BatchedPr {
  number: number;
  url: string;
  state: string;
  mergedAt?: string;
  headRefName?: string;
  /** The exact current head commit; see {@link PrRef.headRefOid}. */
  headRefOid?: string;
  body?: string;
  /** See {@link PrRef.bodyCut}. */
  bodyCut?: true;
  /** GitHub's raw auto-merge field (W1-T155): absent when not armed, an object when it is. Carried verbatim,
   *  never pre-reduced, so the gateway applies the SAME null test `ghGateway` and run-task.ts already use. */
  autoMergeRequest?: unknown;
  /** The PR's title (W1-T184) — see {@link PrRef.title}; carried verbatim off the same batched fetch. */
  title?: string;
  /** W1-T15170: see {@link PrRef.authorLogin}; carried verbatim off the same batched fetch. */
  authorLogin?: string;
}

/** One issue row from the single batched issue-list fetch backing {@link GitHub.issueByUrl} (W1-T182) — the
 *  escalation counterpart to {@link BatchedPr}, so resolving 44+ escalated rows costs the SAME one call. */
export interface BatchedIssue {
  number: number;
  url: string;
  state: string;
  title?: string;
}


/** The commit-status context the merge gate keys on — a LOCAL literal rather than an import, exactly like
 *  run-task.ts, because lib/review.ts imports `readLedgerLines` from HERE and the reverse would be circular. */
const REVIEW_STATUS_CONTEXT = "remudero-review";

type ReviewStateValue = "success" | "failure" | "pending" | "none";

/** Only a REAL status row becomes an entry: the top-level roll-up reports pending for a commit with zero statuses. */
function reviewStateFromCombinedStatus(raw: { statuses?: Array<{ context?: string; state?: string }> }): ReviewStateValue {
  const entry = (raw.statuses ?? []).find((s) => s.context === REVIEW_STATUS_CONTEXT);
  if (!entry) return "none";
  const state = (entry.state ?? "").toLowerCase();
  if (state === "success") return "success";
  return state === "failure" || state === "error" ? "failure" : "pending";
}

/**
 * W1-T1005: the process-lifetime {@link GhCallPacer} every gateway shares when its caller omits `opts.pacer`.
 * Module scope, not function scope, is what makes "shared" true — a pacer per construction gives each gateway
 * its own gap state, which is the defect under a new name. ITS BLOCKING WAIT IS REAL EVERYWHERE EXCEPT UNDER
 * THE NODE TEST RUNNER: measured on test/status.test.ts alone, 1.3s before this existed, 64.4s with a plain
 * default.
 */
let defaultGhCallPacer: GhCallPacer | undefined;

/** TEST-ONLY (W1-T1005). Installs or clears the module-scoped {@link defaultGhCallPacer} so test/status.test.ts
 *  can prove the DEFAULT is shared and overridable without depending on load order across that file's other
 *  ~140 tests. No production path calls this. */
export function resetDefaultGhCallPacerForTest(pacer?: GhCallPacer): void {
  defaultGhCallPacer = pacer;
}

// ── W1-T2440 — THE PRE-WARM'S WALK, OFF THE REQUEST-SERVING THREAD ──────────────────────────
// `GitHub.warm?(): void` is fire-and-forget. The two index builders can block the process for 18-22s,
// and widening the signature to a promise reaches unowned implementers and callers. Move the walk to an
// OS thread and reuse the exported fetch helpers. This file loads twice; `isMainThread`/`workerData`
// selects the branch, and structured-cloned `workerData` keeps injected execs on the sync path.
/** W1-T14998 — needs-human issues filed by the fleet and legacy issues on the code repository. Each
 *  repository walks its own delta from `known` rows whose URL names it, so equal issue numbers never share a stop test. */
export function fetchEscalationIssuesRest(owner: string, repo: string, fetch: Parameters<typeof fetchLabelledIssuesRest>[3],
  known?: readonly BoardIssueRest[]): ReturnType<typeof fetchLabelledIssuesRest> {
  const rows: BoardIssueRest[] = [];
  let calls = 0, truncated = false, delta = true;
  for (const repository of escalationIssueRepositories(owner, repo)) {
    const lower = repository.toLowerCase();
    const own = known?.filter((r) => issueUrlRepository(r.url)?.toLowerCase() === lower);
    const [o, r] = repository.split("/") as [string, string];
    const fetched = fetchLabelledIssuesRest(o, r, NEEDS_HUMAN_LABEL, fetch, own && own.length > 0 ? new Map(own.map((i) => [i.number, i])) : undefined);
    rows.push(...fetched.rows);
    calls += fetched.calls;
    truncated ||= fetched.truncated;
    delta &&= fetched.mode === "delta";
  }
  return { rows, calls, mode: delta ? "delta" : "full", truncated };
}

/** W1-T14998: the snapshot holds every escalation repository's issues, keyed by URL so equal numbers do not collide. */
const issueSeedRows = (seed: ReadonlyMap<string, BoardIssueRest> | undefined): BoardIssueRest[] | undefined => seed ? [...seed.values()] : undefined;

const BOARD_PREWARM_WORKER_KIND = "remudero-board-prewarm-walk" as const;

/** What the main thread hands the worker — plain data only, per `workerData`'s structured-clone contract. The
 *  `known` values are what the delta walks stop against; they clone structurally, so the worker's copy is a
 *  snapshot, never a live handle into this process's memory. */
interface PrewarmWorkerRequest {
  kind: typeof BOARD_PREWARM_WORKER_KIND;
  owner: string;
  repo: string;
  ghBin: string;
  fetchOpen: boolean;
  fetchMerged: boolean;
  fetchIssues: boolean;
  /** W1-T18482: each held closed PR's `updatedAt`, all the delta walk reads of it. The rows stay on the main thread. */
  knownClosed?: Map<number, string>;
  knownIssues?: BoardIssueRest[];
  /** Open PRs whose review state the walk refreshes, so a board recompute never shells one per row. */
  reviewRefs?: Array<{ url: string; headRef: string }>;
  /** W1-T12555: the main thread's budget state, so the walk's reads take their share of it. */
  budget?: InstallationBudgetThreadInput;
}

function isPrewarmWorkerRequest(v: unknown): v is PrewarmWorkerRequest {
  return !!v && typeof v === "object" && (v as { kind?: unknown }).kind === BOARD_PREWARM_WORKER_KIND;
}

/** One channel's outcome, classified exactly like `attemptFetch`'s own catch (same {@link classifyGhFailure}),
 *  so a worker-side failure reads identically to a synchronous one. */
type PrewarmChannelOutcome<T> =
  | { ok: true; rows: T[]; truncated: boolean; bytes: number; calls: number; mode: "full" | "delta" }
  | { ok: false; reason: GhFailureReason; message: string };

interface PrewarmWorkerResponse {
  open?: PrewarmChannelOutcome<BoardPrRest>;
  merged?: PrewarmChannelOutcome<BoardPrRest>;
  issues?: PrewarmChannelOutcome<BoardIssueRest>;
  /** One `[url, state]` per readable ref; an unreadable one is absent, as the synchronous read caches nothing. */
  reviews?: Array<[string, ReviewStateValue]>;
  /** The newest X-Ratelimit-* reading off the walk's own metered calls, and how many calls the walk made. */
  rateLimit?: GhRateLimitReading;
  calls?: number;
}

/** Runs one channel's fetch inside the worker and NEVER throws out of this function — a failure becomes data in
 *  the response, mirroring W1-T181's "the catch classifies and marks, it never propagates". */
function prewarmRunChannel<T, R extends { rows: T[]; truncated: boolean; calls: number; mode: "full" | "delta" }>(
  fetch: () => R,
  bytes: () => number,
): PrewarmChannelOutcome<T> {
  try {
    const fetched = fetch();
    return { ok: true, rows: fetched.rows, truncated: fetched.truncated, bytes: bytes(), calls: fetched.calls, mode: fetched.mode };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { status?: number | null; stderr?: string | Buffer };
    return {
      ok: false,
      reason: classifyGhFailure(e?.status, e?.stderr != null ? String(e.stderr) : undefined, e?.code),
      message: e?.message ?? String(err),
    };
  }
}

/** W1-T18482: the closed walk against the held rows' stamps. A delta answers ONLY the rows it read, never the held ones:
 *  a reply with every closed PR was a second copy of the board in the main heap after each refresh. */
function closedRowsRead(req: PrewarmWorkerRequest, fetchJson: (args: string[]) => unknown): BoardFetchResult {
  const known = new Map([...(req.knownClosed ?? [])].map(([number, updatedAt]) => [number, { number, updatedAt } as BoardPrRest]));
  const fetched = fetchBoardPrsRest(req.owner, req.repo, fetchJson, known, "closed");
  return { ...fetched, rows: fetched.rows.filter((row) => known.get(row.number) !== row) };
}

/** W1-T18482: the whole closed half a walk answers: the rows held when it started, each row it read in its place. */
function withHeldClosed(outcome: PrewarmChannelOutcome<BoardPrRest>, held: ReadonlyMap<number, BoardPrRest> | undefined): PrewarmChannelOutcome<BoardPrRest> {
  if (!outcome.ok || outcome.mode !== "delta" || held === undefined) return outcome;
  const rows = new Map(held);
  for (const row of outcome.rows) rows.set(row.number, row);
  return { ...outcome, rows: [...rows.values()] };
}

/** THE WALK ITSELF — one channel set, run synchronously wherever it is CALLED FROM. Factored out of the worker
 *  branch so it has exactly ONE body: the worker calls it in the spawned thread, and the spawn-failure fallback
 *  calls it on the main thread, which keeps that fallback binary-aware and gives every line real coverage. */
function runPrewarmChannelsSync(req: PrewarmWorkerRequest): PrewarmWorkerResponse {
  if (!isMainThread && req.budget !== undefined) configureGithubInstallationBudget(installationBudgetForThread(req.budget, systemClock));
  // Its OWN pacer, not the main thread's module-scoped default — a `Worker` has its own heap, so the two cannot
  // share one gap-tracking object. Priced, not hidden: a narrower rate-limit exposure, worth a follow-up, never
  // a reason to keep the walk on the serving thread.
  const walkPacer = createGhCallPacer(isTestRunner() ? { sleepSync: () => {} } : {});
  const runSync = (args: string[]): string =>
    ghExecFile(req.ghBin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26, timeout: GH_CALL_TIMEOUT_MS });
  const response: PrewarmWorkerResponse = { calls: 0 };
  const makeFetchJson = (): { fetchJson: (args: string[]) => unknown; bytes: () => number } => {
    let bytes = 0;
    return {
      fetchJson: (args: string[]): unknown => {
        response.calls = (response.calls ?? 0) + 1;
        const { headers, body } = splitGhHeaderBlock(paceGhEntry(walkPacer, isGhRateLimitError, () =>
          runBoardApiRead(() => runSync(["api", "-i", ...args.slice(1)]), walkPacer.sleepSync)));
        const reading = parseGhRateLimitHeaders(headers);
        if (reading.remaining !== undefined) response.rateLimit = reading;
        bytes += Buffer.byteLength(body, "utf8");
        return JSON.parse(body);
      },
      bytes: () => bytes,
    };
  };
  if (req.fetchOpen) {
    const { fetchJson, bytes } = makeFetchJson();
    response.open = prewarmRunChannel(() => fetchBoardPrsRest(req.owner, req.repo, fetchJson, undefined, "open"), bytes);
  }
  if (req.fetchMerged) {
    const { fetchJson, bytes } = makeFetchJson();
    response.merged = prewarmRunChannel(() => closedRowsRead(req, fetchJson), bytes);
  }
  if (req.fetchIssues) {
    const { fetchJson, bytes } = makeFetchJson();
    response.issues = prewarmRunChannel(
      // W1-T14998: needs-human issues are read where they are filed, and legacy ones where they were.
      () => fetchEscalationIssuesRest(req.owner, req.repo, fetchJson, req.knownIssues),
      bytes,
    );
  }
  if (req.reviewRefs && req.reviewRefs.length > 0) {
    const reviews: Array<[string, ReviewStateValue]> = [];
    for (const ref of req.reviewRefs) {
      response.calls = (response.calls ?? 0) + 1;
      try {
        reviews.push([ref.url, reviewStateFromCombinedStatus(JSON.parse(runSync(combinedStatusRestArgs(req.owner, req.repo, ref.headRef))))]);
      } catch {
        // deliberate: an unreadable status stays uncached, so the row reads undetermined exactly as a synchronous miss does.
      }
    }
    response.reviews = reviews;
  }
  return response;
}

/**
 * THE WORKER BRANCH's whole body, as a named function rather than an inline statement. EXTRACTED FOR COVERAGE,
 * AND THE EXEMPTION ROUTE IS CLOSED BY DESIGN: Node's coverage instruments the PARENT only, so a statement
 * running solely inside a spawned `Worker` records zero hits, and diff-coverage refuses the process-boundary
 * directive unless the declaration is re-exec or exit glue. The guard below stays a ONE-LINE `if` on purpose.
 */
export function postPrewarmWorkerResponse(
  port: { postMessage: (value: unknown) => void } | null,
  req: PrewarmWorkerRequest,
): void {
  port?.postMessage(runPrewarmChannelsSync(req));
}

// THE WORKER BRANCH ITSELF. Only reachable inside a worker thread this module's own `runPrewarmWorker` spawned
// with the matching kind; a normal main-thread load leaves it untouched.
if (!isMainThread && isPrewarmWorkerRequest(workerData)) postPrewarmWorkerResponse(parentPort, workerData);

/** W1-T12954: each task id's PRs whose body has an anchored `Remudero-Task: <id>` line, in list order. For an id
 *  with no whitespace this answers exactly what `^Remudero-Task:\s*<id>\s*$` (multiline) answers per PR. */
function mergedTrailerIndex<T extends { body?: string }>(list: readonly T[]): Map<string, T[]> {
  const key = "Remudero-Task:";
  const value = /\s*(\S+)(?=\s*$)/my;
  const byTask = new Map<string, T[]>();
  for (const pr of list) {
    const body = pr.body ?? "";
    for (let at = body.indexOf(key); at !== -1; at = body.indexOf(key, at + 1)) {
      if (at > 0 && !"\n\r\u2028\u2029".includes(body[at - 1]!)) continue;
      value.lastIndex = at + key.length;
      const taskId = value.exec(body)?.[1];
      if (taskId === undefined) continue;
      const prs = byTask.get(taskId);
      if (prs === undefined) byTask.set(taskId, [pr]);
      else if (prs.at(-1) !== pr) prs.push(pr);
    }
  }
  return byTask;
}

/**
 * A GitHub gateway answering ALL of {@link GitHub}'s methods from ONE batched fetch of the repo's PRs, held in
 * memory with a short TTL, instead of one subprocess PER call: {@link ghGateway}'s trailer search runs one
 * search PER task, so `projectPlan` over 183 tasks made O(N) sequential subprocesses and took ~74s. Its trailer
 * search matches the ANCHORED line, so `W1-T1` never mis-selects a `W1-T15` PR.
 *
 * W1-T181: a THROWING fetch was the deep defect, the pre-fix catch converting "I could not read GitHub" into
 * "GitHub says there are zero PRs". The catch now wraps `fetchAll` itself, and the flags back `readFailed()`,
 * consulted BEFORE trusting an empty result. Why: ENOBUFS carries no stderr — docs/forensics/status.md
 */
export function buildBatchedGithub(
  owner: string,
  repo: string,
  opts: {
    ttlMs?: number;
    now?: () => number;
    fetchAll?: () => BatchedPr[];
    /** INJECTABLE stand-in for the raw PR-list invocation (W1-T181, mirroring {@link ghGateway}'s seam). Tests
     *  inject a fake returning a large seeded JSON string, or one throwing a classified-failure-shaped error —
     *  without shelling out, and without bypassing the default's parse and byte-size-log wrapper. */
    exec?: (args: string[]) => string;
    /** W1-T2387: injectable stand-in for the real `git log` read; mirrors {@link ghGateway}'s own seam. */
    commitTrailerIndex?: CommitTrailerIndexReader;
    /** Observability hook: changes and failures keep full rows; every successful read is counted
     *  in a five-minute rollup (W1-T4480). */
    log?: (event: string, extra?: Record<string, unknown>) => void;
    /** INJECTABLE stand-in for the batched escalation-issue fetch (W1-T182), mirroring `fetchAll`'s role for
     *  PRs — a fixture array or a throwing fake proves the join is O(1) and fails closed, without shelling. */
    fetchAllIssues?: () => BatchedIssue[];
    /** PACES this gateway's two REST reads against the daemon's OTHER burst call site (W1-T468) — see
     *  lib/open-prs-rest.ts for why one shared instance prevents the collision. An explicit value always wins;
     *  OMITTED ⇒ W1-T1005's {@link defaultGhCallPacer}, never a fresh pacer per construction. */
    pacer?: GhCallPacer;
    /** W1-T2323 OPTION C — THE MERGED HALF'S OWN CLOCK, `ttlMs` now governing the OPEN half alone. DEFAULTS TO
     *  `ttlMs`, AND THE DEFAULT IS THE ARGUMENT: MEASURED, full walks come from COLD gateways with no cache to
     *  expire, not from TTL expiry on warm ones. THE WIN IS LAZINESS, NOT LENGTH. */
    mergedTtlMs?: number;
    /** W1-T2440: which binary the WORKER-based warm walk shells — `opts.exec`'s role for the synchronous path,
     *  but a path rather than a function, because `workerData` cannot carry a closure. */
    ghBin?: string;
    /** W1-T2440 TEST-ONLY SEAM: overrides the URL handed to `new Worker(...)`. Every REAL caller omits it. It
     *  exists solely so a test can point a REAL `Worker` at a deliberately throwing script and observe the
     *  genuine error handling against an ACTUAL crashed thread — a real, fake seam over a mock. */
    workerUrl?: string | URL;
    snapshotCache?: BoardSnapshotCache;
    /** The BOARD's non-blocking, durable `changedFiles` (lib/changed-files-cache.ts). Omitted ⇒ the synchronous memo below. */
    changedFilesCache?: ChangedFilesCache;
    /** How far AHEAD of expiry `warm()` refreshes: a warm on the TTL's own cadence must pass that cadence, or the
     *  cache expires between two warms and the next request walks GitHub on the serving thread. Omitted ⇒ 0. */
    prewarmLeadMs?: number;
    /** W1-T4771: start in {@link GitHub.serveOffLoop} mode, so no child process is ever spawned on the calling thread. */
    offLoop?: boolean;
  } = {},
): GitHub {
  const ttlMs = opts.ttlMs ?? 15_000;
  // W1-T2323: A CACHE MUST SERVE FOR AT LEAST AS LONG AS IT COST TO BUILD. WHAT IT DOES NOT BUY, SAID PLAINLY:
  // the expensive walks are the FULL ones, and they come from COLD GATEWAY INSTANCES, not from TTL expiry, so
  // this DOES NOT REDUCE THAT COUNT. ONE FLOOR PER HALF, NOT ONE PER GATEWAY: a SHARED floor would let the
  // merged walk's duration govern the open clock. `ttlMs === 0` IS EXEMPT ON BOTH HALVES, being the suite's
  // never-cache idiom (#2998's carve-out). Why: the measured per-half walk costs are in
  // docs/forensics/status.md
  const mergedTtlMs = opts.mergedTtlMs ?? ttlMs;
  let openFetchDurationMs = 0;
  let mergedFetchDurationMs = 0;
  const effectiveOpenTtlMs = (): number => (ttlMs === 0 ? 0 : Math.max(ttlMs, openFetchDurationMs));
  const effectiveMergedTtlMs = (): number => (mergedTtlMs === 0 ? 0 : Math.max(mergedTtlMs, mergedFetchDurationMs));
  // W1-T1005: an explicit `opts.pacer` always wins (design iii); omitted, every gateway built in this process
  // falls back to the SAME module-scoped instance, rather than each discovering the secondary limit alone.
  const pacer = opts.pacer ?? (defaultGhCallPacer ??= createGhCallPacer(isTestRunner() ? { sleepSync: () => {} } : {}));
  const now = opts.now ?? (() => Date.now());
  const log = opts.log ?? (() => {});
  const rollup = boardRefreshRollup(opts.log);
  const writtenCounts = new Map<string, number>();
  const failedChannels = new Set<string>();
  const writtenFetches = new Map<string, { mode: string; truncated: boolean }>();
  const recordFetchOk = (prCount: number, channel: string): void => {
    rollup?.fetchOk(channel);
    if (writtenCounts.get(channel) !== prCount || failedChannels.has(channel)) {
      log("board_gateway.fetch_ok", { prCount, channel });
      writtenCounts.set(channel, prCount);
      failedChannels.delete(channel);
    }
  };
  const recordFetchBytes = (bytes: number, restCalls: number, mode: string, truncated: boolean, half: string): void => {
    rollup?.fetch(half, mode, restCalls, bytes, truncated);
    const previous = writtenFetches.get(half);
    if (!previous || previous.mode !== mode || previous.truncated !== truncated || truncated) {
      log("board_gateway.fetch_bytes", { bytes, restCalls, mode, truncated, half });
      writtenFetches.set(half, { mode, truncated });
    }
  };
  // W1-T4771: off-loop mode (serve). The pacer it runs under refuses rather than sleeping the thread, and a due
  // read is only ever REQUESTED of the background walk, at most once per `warmRetryGapMs`, so a walk that keeps
  // failing is not respawned by every board read.
  let offLoop = opts.offLoop ?? false;
  const offLoopPacer = createNonBlockingGhCallPacer();
  const activePacer = (injected: boolean): GhCallPacer => (offLoop && !injected ? offLoopPacer : pacer);
  const warmRetryGapMs = Math.min(ttlMs, 15_000);
  let lastWarmRequestAt: number | undefined;
  /**
   * W1-T2323: PER HALF, because the halves attempt independently and a single pair of flags would let the
   * second attempt ERASE the first one's verdict — an open-half outage masked by a merged-half success is the
   * "GitHub says zero PRs" reading W1-T181 prevents, arriving by a new route. `readFailed()` reports their OR,
   * strictly no weaker than the single flag it replaces. Each reflects only the MOST RECENT attempt (W1-T119).
   */
  interface FetchOutcome {
    failed: boolean;
    reason: GhFailureReason | undefined;
  }
  let openOutcome: FetchOutcome | undefined;
  let mergedOutcome: FetchOutcome | undefined;
  let fetchInFlight = false;
  // W1-T2440: true from the moment `runPrewarmWorker` spawns a worker for this channel until its result is
  // applied. The row readers check these FIRST, so a request arriving mid-warm is served the existing cache
  // instead of racing the worker with a second, synchronous fetch on this thread.
  let openWarmInFlight = false;
  let mergedWarmInFlight = false;
  let issuesWarmInFlight = false;
  /** The one background walk this gateway ever has in flight at a time (W1-T2440) — a second `warm()` while
   *  this is set is a no-op, exactly like the existing "within TTL" no-op the synchronous path has. */
  let prewarmWorker: Worker | undefined;
  let lastWarm: WarmRefreshOutcome | undefined;
  const lastFetchFailed = (): boolean => (openOutcome?.failed ?? false) || (mergedOutcome?.failed ?? false);
  const lastFetchFailureReason = (): GhFailureReason | undefined =>
    (openOutcome?.failed ? openOutcome.reason : undefined) ?? (mergedOutcome?.failed ? mergedOutcome.reason : undefined);
  // W1-T2219: backs `readState()` — not attempted until the index first runs, in flight for one attempt
  // (observable only from a REENTRANT call), then mirroring the failure flag. Unlike that flag, never forced
  // true by an accessor: only an actual query or `warm()` advances this.
  const fetchState = (): GhReadState => {
    if (fetchInFlight) return "in_flight";
    if (!openOutcome && !mergedOutcome) return "not_attempted";
    return lastFetchFailed() ? "failed" : "ok";
  };
  // W1-T415: set on every fetch this default performs; an INJECTED `opts.fetchAll` never touches it, leaving it
  // `false`. W1-T2323: retained PER HALF, since a later untruncated refresh of one must not clear a truncation
  // the other still carries. The accessor reports their OR.
  let lastOpenTruncated = false;
  let lastClosedTruncated = false;
  let lastClosedFloor: string | undefined;
  const lastFetchTruncated = (): boolean => lastOpenTruncated || lastClosedTruncated;
  const run =
    opts.exec ??
    // 3rd fd is `pipe` (W1-T119), not `ignore` — the stderr-capture fix, so this gateway's failure reason is
    // real rather than always "unknown". maxBuffer is 64 MiB (W1-T181), and `timeout` bounds the call the
    // 2026-08-13 hour-long sweep was parked on. W1-T2440: the binary comes from `opts.ghBin`, since this
    // closure is EVERY synchronous call made OUTSIDE the warm worker — a test that sets it must get the SAME
    // fake binary here, or a read landing between warms reaches the real one.
    ((args: string[]) =>
      ghExecFile(opts.ghBin ?? "gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26, timeout: GH_CALL_TIMEOUT_MS }));
  // W1-T265: the cross-refresh row cache the REST delta stops against, held at gateway scope rather than inside
  // the index builder, which deliberately replaces its cache with an EMPTY one on a failed fetch (the W1-T181
  // pairing) — reusing that as the delta base would turn one transient failure into a permanent cold re-walk.
  // W1-T2323: IN SPLIT MODE THIS HOLDS CLOSED ROWS ONLY, so the stop test compares like with like.
  let snapshotCache = opts.snapshotCache;
  let knownBoardPrs: Map<number, BoardPrRest> | undefined = snapshotCache?.closedSeed();
  // W1-T2222: the issue fetch's OWN cross-refresh cache, same reasoning and same untouched-on-a-throw
  // discipline — an independent map, the two deltas having independent row shapes and failure modes.
  let knownIssues: BoardIssueRest[] | undefined = issueSeedRows(snapshotCache?.issueSeed());
  let instanceSeedDue = snapshotCache === undefined && opts.ttlMs !== 0 && opts.exec === undefined && opts.fetchAll === undefined;
  let seededFromInstance = false;
  const seedFromInstance = (): void => {
    if (!instanceSeedDue) return;
    instanceSeedDue = false;
    const cache = instanceBoardSnapshotCache(owner, repo, process.env, opts.log ? { log: opts.log } : {});
    if (!cache) return;
    snapshotCache = cache;
    seededFromInstance = true;
    knownBoardPrs ??= cache.closedSeed();
    knownIssues ??= issueSeedRows(cache.issueSeed());
  };
  /** W1-T413: per-URL changed-file memo. `null` records a read that FAILED, so one unreachable PR is read once
   *  per gateway rather than once per task. */
  const changedFilesByUrl = new Map<string, string[] | null>();
  /**
   * W1-T914: per-URL memo for {@link GitHub.reviewState}, TTL-matched to the index's own clock for an OPEN row.
   * W1-T2217 tried memoising a terminal row forever; W1-T2235 found that memo UNREACHABLE for exactly those
   * rows, the guard consulting the cached state only on a cache HIT, so a terminal row fell through to a call
   * keyed on a branch name GitHub deletes on merge — a 404 the catch never cached. The fix: a MERGED or CLOSED
   * row never reaches this cache at all.
   */
  const reviewStateCache = new Map<string, { at: number; state: ReviewStateValue }>();
  const reviewsWarmInFlight = new Set<string>();
  /** ONE HALF OF THE BOARD, OVER REST — W1-T2323 option C's whole mechanism. The body is byte-for-byte what the
   *  single combined fetch always did, parameterised by WHICH half it walks. A gateway built with an injected
   *  `opts.fetchAll` never reaches it. Why: welded together, `listOpenHeadBranches` paid a 26-request closed
   *  walk for the 1 request it reads */
  const restFetchHalf = (half: BoardFetchHalf): BatchedPr[] => {
      // W1-T265: REST, not the CLI's all-states list verb, which is implemented over GraphQL and MEASURED at 12
      // GraphQL points and 2,888,862 bytes per call for this repo's 687 PRs — at a 15 s TTL, one console tab
      // drove ~58% of the account's whole GraphQL budget, and when it ran out long-merged tasks stayed pinned
      // at the head of UP NEXT. The three decoration fields still ride the SAME fetch.
      let bytes = 0;
      const fetchJson = (args: string[]): unknown => {
        const raw = runBoardApiRead(() => run(args), pacer.sleepSync);
        bytes += Buffer.byteLength(raw, "utf8");
        return JSON.parse(raw);
      };
      // W1-T2323: THE OPEN HALF IS GIVEN NO DELTA BASE AND WRITES NONE. It re-reads the open set completely
      // every call, so the rows it returns ARE the open set, and a PR that merged since is absent from GitHub's
      // answer rather than resurrected from a cache. Seeding it would be the bug.
      if (half !== "open") seedFromInstance();
      const known = half === "open" ? undefined : knownBoardPrs;
      const fetched = fetchBoardPrsRest(owner, repo, fetchJson, known, half);
      if (half !== "open") {
        knownBoardPrs = new Map(fetched.rows.map((r) => [r.number, r]));
        const persisted = !fetched.truncated && snapshotCache?.commitClosed(fetched.rows) === true;
        snapshotCache?.recordClosedAttempt?.({ ok: true, truncated: fetched.truncated, persisted });
      }
      // W1-T415: ledgered on every successful fetch and RETAINED so `readTruncated()` can surface it — a
      // truncated view is a SUCCESS that still hit the page ceiling, distinct from a failure, which the catch
      // sets only on a THROW. W1-T2323: recorded against the half that produced it. Only the two real halves
      // reach here, so a third arm would be dead code no fixture could exercise.
      if (half === "open") lastOpenTruncated = fetched.truncated;
      else {
        lastClosedTruncated = fetched.truncated;
        lastClosedFloor = fetched.truncated ? fetched.closedFloor : undefined;
      }
      if (half === "open" && !fetched.truncated) snapshotCache?.commitOpen?.(fetched.rows, now());
      recordFetchBytes(bytes, fetched.calls, fetched.mode, fetched.truncated, fetched.half);
      return fetched.rows;
  };
  /** W1-T2323: TRUE ONLY WHEN THIS GATEWAY OWNS ITS OWN FETCHES. An injected `opts.fetchAll` returns the WHOLE
   *  board in one call and every fixture counts on it being called exactly once per refresh, so such a gateway
   *  keeps the single combined clock it has always had. Real gateways go down the split path. */
  const splitHalves = opts.fetchAll === undefined;

  // W1-T182: an INDEPENDENT batched fetch and cache pair for escalation issues, deliberately not folded into
  // the PR fetch — a PR-fetch outage and an issue-fetch outage are different failures with different classified
  // reasons, and the fail-closed escalation join needs its OWN signal. Scoped to the needs-human label:
  // MEASURED 2026-08-24, that set is 523-524 rows (~3.04 MB).
  let lastIssueFetchFailed = false;
  let lastIssueFetchFailureReason: GhFailureReason | undefined;
  const fetchAllIssues =
    opts.fetchAllIssues ??
    (() => {
      // W1-T2222: REST, page-walked under this module's own control — never a paginating flag, which issues
      // every page inside one exec call and cannot be interrupted mid-walk. The delta cache carries the COLD PR
      // half's proven stop test over rather than a second mechanism.
      let bytes = 0;
      const fetchJson = (args: string[]): unknown => {
        const raw = runBoardApiRead(() => run(args), pacer.sleepSync);
        bytes += Buffer.byteLength(raw, "utf8");
        return JSON.parse(raw);
      };
      seedFromInstance();
      const fetched = fetchEscalationIssuesRest(owner, repo, fetchJson, knownIssues);
      // Reassigned only on a SUCCESSFUL return, exactly like `knownBoardPrs` — a throw skips this line, so a
      // transient failure leaves the previous complete snapshot intact and the NEXT call is still a cheap delta.
      knownIssues = fetched.rows;
      if (!fetched.truncated) snapshotCache?.commitIssues(fetched.rows);
      log("board_gateway.issue_fetch_bytes", {
        bytes,
        restCalls: fetched.calls,
        mode: fetched.mode,
        truncated: fetched.truncated,
      });
      return fetched.rows.map((r) => ({ number: r.number, url: r.url, state: r.state, title: r.title }));
    });

  interface IssueIndex {
    at: number;
    byUrl: Map<string, BatchedIssue>;
    byNum: Map<string, BatchedIssue>;
  }
  let issueCache: IssueIndex | undefined;
  const issueIndex = (): IssueIndex => {
    // W1-T2440: same guard as the row readers'. The fallback mirrors this function's own pre-first-fetch answer
    // (empty maps), never a new "no issues" fabrication.
    if (issuesWarmInFlight) return issueCache ?? { at: 0, byUrl: new Map(), byNum: new Map() };
    if (offLoop && !opts.fetchAllIssues) {
      if (!issueCache || now() - issueCache.at >= ttlMs) requestWarm();
      return issueCache ?? { at: 0, byUrl: new Map(), byNum: new Map() };
    }
    if (!issueCache || now() - issueCache.at >= ttlMs) {
      let all: BatchedIssue[];
      try {
        // W1-T468/W1-T1005: waits its turn on the shared pacer — an explicit `opts.pacer`, or the module-scoped
        // default — BEFORE the real call, and reports back whether it was rate-limited.
        all = paceGhEntry(activePacer(opts.fetchAllIssues !== undefined), isGhRateLimitError, fetchAllIssues);
        lastIssueFetchFailed = false;
        lastIssueFetchFailureReason = undefined;
        log("board_gateway.issue_fetch_ok", { issueCount: all.length });
      } catch (err) {
        lastIssueFetchFailed = true;
        const e = err as NodeJS.ErrnoException & { status?: number | null; stderr?: string | Buffer };
        lastIssueFetchFailureReason = classifyGhFailure(e?.status, e?.stderr != null ? String(e.stderr) : undefined, e?.code);
        console.error(`board gateway: batched issue fetch failed (${lastIssueFetchFailureReason}): ${e?.message ?? String(err)}`);
        log("board_gateway.issue_fetch_failed", { reason: lastIssueFetchFailureReason, message: e?.message ?? String(err) });
        // A bare [] here is the SAME W1-T181 hazard as the PR fetch's, so it is paired with the issue-channel
        // failure flag: `issueReadFailed()` tells `resolveEscalation` this is an outage, never a clean miss.
        all = [];
      }
      issueCache = {
        at: now(),
        byUrl: new Map(all.map((i) => [i.url, i])),
        byNum: new Map(all.map((i) => [String(i.number), i])),
      };
    }
    return issueCache;
  };
  // Flexible ref resolution — accepts a full issue URL OR a bare number, mirroring the PR lookup below.
  // escalate.ts always writes a full URL, but a caller resolving by number should not silently miss.
  const lookupIssue = (ref: string): BatchedIssue | undefined => {
    const idx = issueIndex();
    const exact = idx.byUrl.get(ref);
    if (exact) return exact;
    const byNumber = idx.byNum.get(ref) ?? idx.byNum.get(ref.replace(/^.*\/(\d+)$/, "$1"));
    // W1-T14998: the index holds two repositories' issues, so a URL's number answers only for its own repository.
    const named = issueUrlRepository(ref)?.toLowerCase(), held = byNumber && issueUrlRepository(byNumber.url)?.toLowerCase();
    return named !== undefined && held !== undefined && held !== named ? undefined : byNumber;
  };

  interface Index {
    at: number;
    byUrl: Map<string, BatchedPr>;
    byNum: Map<string, BatchedPr>;
    mergedNewestFirst: BatchedPr[];
    /** W1-T377: the OPEN slice of the SAME fetch, for `listOpenHeadBranches`. */
    openNewestFirst: BatchedPr[];
  }
  /** W1-T2323: one half's rows and the clock that governs THAT half, nothing else. */
  interface Half {
    at: number;
    rows: BatchedPr[];
  }
  let openHalf: Half | undefined;
  let mergedHalf: Half | undefined;
  let cache: Index | undefined;
  /** The two half-stamps `cache` was last composed from — a union rebuild is needed only when one moves, so a
   *  warm `index()` still costs no map construction at all. */
  let composedFrom: { open: number; merged: number } | undefined;
  /**
   * THE MEMO KEY, AND WHY IT IS NOT A TIMESTAMP. Keyed on millisecond readings, two refreshes completing inside
   * ONE millisecond made the key match and the index hand back the PREVIOUS union. Reachable, not theoretical:
   * a failed fetch empties both halves (the W1-T181 pairing), and the next SUCCESSFUL refresh often lands in
   * the same millisecond. A monotonic counter per half cannot collide. Why: MEASURED at 8-14 failures per 60
   */
  let openEpoch = 0;
  let mergedEpoch = 0;

  /** ONE FETCH ATTEMPT, WITH ALL OF W1-T119/W1-T181/W1-T468/W1-T2219'S HANDLING AROUND IT. Lifted VERBATIM out
   *  of the old index builder so both halves share exactly one classification, marking, pacing and logging path
   *  — a second copy is how a fail-closed contract rots. The flags mean "the most recent attempt", by EITHER
   *  half, deliberately the conservative reading. */
  const attemptFetch = (fetch: () => BatchedPr[], channel: "open" | "merged" | "both"): BatchedPr[] => {
      // #2998's start stamp, moved INTO the one shared attempt: there is no longer a single `index()` guard to
      // hang it off, and both halves must earn their own floor.
      const fetchStartedAt = now();
      const record = (outcome: FetchOutcome): void => {
        if (channel !== "merged") openOutcome = outcome;
        if (channel !== "open") mergedOutcome = outcome;
      };
      // W1-T181: the catch lives HERE, wrapping `fetchAll()` itself rather than only inside the default
      // implementation, so an INJECTED `fetchAll` that throws is classified and marked exactly like a real
      // failure instead of propagating uncaught out of every GitHub method this gateway returns.
      let all: BatchedPr[];
      // W1-T2219: flips BEFORE the attempt so a REENTRANT `readState()` from inside an injected `fetchAll`
      // observes "in_flight" rather than whatever the PREVIOUS attempt left behind.
      fetchInFlight = true;
      try {
        // W1-T468: same shared-pacer guard as the issue fetch above — one pacer instance across BOTH of this
        // gateway's reads, and run-task.ts's sweep enumeration, keeps three polite callers off second zero.
        all = paceGhEntry(activePacer(opts.fetchAll !== undefined), isGhRateLimitError, fetch);
        record({ failed: false, reason: undefined });
        recordFetchOk(all.length, channel);
      } catch (err) {
        const e = err as NodeJS.ErrnoException & { status?: number | null; stderr?: string | Buffer };
        if (channel !== "open") snapshotCache?.recordClosedAttempt?.({ ok: false });
        record({ failed: true, reason: classifyGhFailure(e?.status, e?.stderr != null ? String(e.stderr) : undefined, e?.code) });
        // LOUD (W1-T181 design (ii)/(v)): the pre-fix catch was silent for hours, with zero error lines, ENOBUFS
        // classifying "unknown" and nothing surfacing it. `console.error` guarantees this reaches whatever log
        // the process is redirected into even if a caller never wires `opts.log`; the injectable log ALSO fires.
        console.error(`board gateway: batched PR fetch failed (${lastFetchFailureReason()}): ${e?.message ?? String(err)}`);
        failedChannels.add(channel);
        log("board_gateway.fetch_failed", { reason: lastFetchFailureReason(), message: e?.message ?? String(err), channel });
        // W1-T181 design (v): a bare [] here is what converted "I could not read GitHub" into "GitHub says there
        // are zero PRs". The [] below is now always PAIRED with the failure flags, which
        // `readFailed()`/`readFailureReason()` surface to `derivePrPrecedence`: a caller that consults those
        // BEFORE trusting an empty result sees a MARKED failure, never a bare absence.
        all = [];
      } finally {
        fetchInFlight = false;
        // #2998, PER CHANNEL. Recorded on BOTH arms: a failed fetch blocked the loop just as long as a
        // successful one, so it earns the same floor. On the COMBINED path both halves take the same value.
        const elapsedMs = Math.max(0, now() - fetchStartedAt);
        if (channel !== "merged") openFetchDurationMs = elapsedMs;
        if (channel !== "open") mergedFetchDurationMs = elapsedMs;
      }
      return all;
  };

  /** THE OPEN HALF, ON `ttlMs` — W1-T2323. The rows come straight from GitHub's open-state query, so this is a
   *  COMPLETE answer, never a cache union. ON A FAILED FETCH THE HALF IS REPLACED WITH AN EMPTY ONE AND STAMPED
   *  (the W1-T181 pairing) — never handed out unpaired. */
  const openRows = (): BatchedPr[] => {
    if (!splitHalves) return bothHalves().open;
    // W1-T2440: a background worker already owns this channel's refresh, and serving the possibly stale cache
    // beats a SECOND synchronous walk racing it on THIS thread. A caller needing to tell "no PRs" from "not
    // fetched yet" has `readState()`, which reports `"in_flight"` for the whole time this guard is taken.
    if (openWarmInFlight) return openHalf?.rows ?? [];
    if (offLoop) {
      if (!openHalf || now() - openHalf.at >= effectiveOpenTtlMs()) requestWarm();
      return openHalf?.rows ?? [];
    }
    if (!openHalf || now() - openHalf.at >= effectiveOpenTtlMs()) {
      const previouslyOpen = openHalf ? new Set(openHalf.rows.map((p) => p.number)) : undefined;
      const fetched = attemptFetch(() => restFetchHalf("open"), "open");
      // STORED VERBATIM — these rows ARE GitHub's answer to the open-state query, and re-deciding their state
      // here would be a second, weaker opinion about a question the query already settled.
      openHalf = { at: now(), rows: fetched };
      openEpoch += 1;
      // W1-T2323: WHAT SEPARATE CLOCKS COST, AND THE ONE LINE THAT PAYS MOST OF IT BACK. The merged half can now
      // be older, so the merged searches can answer "not merged" about a PR that has in fact merged — and the
      // consumer acting on that decides a task's disposition, not a display. A PR IN THIS REPO ALWAYS MERGES
      // OUT OF THE OPEN SET, so a successful open pass returning without a number the previous one had IS the
      // merge or close, observed, and expiring the merged clock here makes the miss window ZERO. GUARDED ON A
      // SUCCESSFUL FETCH: a failed pass's `[]` read as "every open PR just merged" is the W1-T181 hazard again.
      if (!lastFetchFailed() && previouslyOpen) {
        const stillOpen = new Set(openHalf.rows.map((p) => p.number));
        for (const number of previouslyOpen) {
          if (!stillOpen.has(number)) {
            mergedHalf = undefined;
            break;
          }
        }
      }
    }
    return openHalf.rows;
  };

  /** THE MERGED/CLOSED HALF, ON `mergedTtlMs` — W1-T2323. STILL BUILT AND STILL SHARED: all three merged lookups
   *  read off this one index (W1-T377's design), and its walk still stops on the delta boundary with the same
   *  ceiling. The change is WHEN it is fetched: lazily, by a consumer that actually needs a merged row. */
  const mergedRows = (): BatchedPr[] => {
    if (!splitHalves) return bothHalves().merged;
    // W1-T2440: same guard as `openRows` immediately above — the background worker owns this refresh.
    if (mergedWarmInFlight) return mergedHalf?.rows ?? [];
    if (offLoop) {
      if (!mergedHalf || now() - mergedHalf.at >= effectiveMergedTtlMs()) requestWarm();
      return mergedHalf?.rows ?? [];
    }
    if (!mergedHalf || now() - mergedHalf.at >= effectiveMergedTtlMs()) {
      const fetched = attemptFetch(() => restFetchHalf("closed"), "merged");
      // Verbatim, same reasoning as the open half — `mergedNewestFirst`'s own filter still decides merged-ness.
      mergedHalf = { at: now(), rows: fetched };
      mergedEpoch += 1;
    }
    return mergedHalf.rows;
  };

  /** THE COMBINED PATH, for a gateway built with an injected `opts.fetchAll` — ONE call, ONE clock, both halves
   *  stamped alike. The pre-split behaviour unchanged, and what every existing fixture runs, so "the split" is
   *  a production behaviour rather than a rewrite of what the suite measures. */
  const bothHalves = (): { open: BatchedPr[]; merged: BatchedPr[] } => {
    if (!openHalf || !mergedHalf || now() - openHalf.at >= effectiveOpenTtlMs()) {
      // `bothHalves` is only ever reached through the two split-mode guards above, so `opts.fetchAll` is always
      // set on every path that lands here. The assertion states that invariant rather than carrying a fallback
      // that could never run — the dead branch coverage-ratchet flagged.
      const all = attemptFetch(opts.fetchAll as () => BatchedPr[], "both");
      const at = now();
      openHalf = { at, rows: all.filter((p) => p.state === "OPEN") };
      mergedHalf = { at, rows: all.filter((p) => p.state !== "OPEN") };
      openEpoch += 1;
      mergedEpoch += 1;
    }
    return { open: openHalf.rows, merged: mergedHalf.rows };
  };

  /** THE UNION, for every consumer that needs a row of any state. Forces BOTH halves. Only
   *  `listOpenHeadBranches` is routed away from here, being the one method whose answer is a function of the
   *  open half alone — and the one the dispatch path reads. */
  const index = (): Index => {
    // W1-T2323: ON THE COMBINED PATH THIS MUST BE ONE CALL, NOT TWO. Asking for each half in turn would enter
    // `bothHalves()` twice, and at `ttlMs: 0` — which several fixtures use — the second entry sees an already-
    // stale stamp and fetches AGAIN, doubling the injected fetch count, the pacer's retry budget and the rows.
    const both = splitHalves ? undefined : bothHalves();
    const open = both ? both.open : openRows();
    const merged = both ? both.merged : mergedRows();
    // KEYED ON THE REFRESH COUNTERS, NEVER ON THE STAMPS — see `openEpoch`'s doc for the same-millisecond
    // collision that made this memo serve an empty union with a healthy label.
    const openAt = openEpoch;
    const mergedAt = mergedEpoch;
    if (!cache || composedFrom?.open !== openAt || composedFrom?.merged !== mergedAt) {
      // MERGED LAST, so a row present in both halves resolves to its TERMINAL state, never the stale open one.
      const all = [...new Map([...open, ...merged].map((p) => [p.number, p])).values()];
      cache = {
        // The union is only as fresh as its OLDER half — reported honestly rather than as the
        // newer stamp, which would claim a currency the merged rows do not have.
        at: Math.min(openHalf?.at ?? 0, mergedHalf?.at ?? 0),
        byUrl: new Map(all.map((p) => [p.url, p])),
        byNum: new Map(all.map((p) => [String(p.number), p])),
        // Higher PR number = more recent; mirrors ghGateway's search "newest first".
        mergedNewestFirst: all.filter((p) => p.state === "MERGED").sort((a, b) => b.number - a.number),
        openNewestFirst: all.filter((p) => p.state === "OPEN").sort((a, b) => b.number - a.number),
      };
      composedFrom = { open: openAt, merged: mergedAt };
    }
    return cache;
  };

  /**
   * R-24 — THE PER-TICK VERDICT RESET; see {@link GitHub.resetFailureFlags} for the contract. PER HALF,
   * mirroring the outcome split (W1-T2323): a half whose last attempt SUCCEEDED keeps verdict and rows, so a
   * reset never costs a re-fetch it did not have to pay, while a FAILED half loses both together — the verdict
   * AND the stamped EMPTY half it is the only safe pairing for. The delta caches are DELIBERATELY UNTOUCHED:
   * they are the reason a caller holds one gateway across ticks.
   */
  const resetFailureFlags = (): void => {
    if (openOutcome?.failed) {
      openOutcome = undefined;
      openHalf = undefined;
    }
    if (mergedOutcome?.failed) {
      mergedOutcome = undefined;
      mergedHalf = undefined;
    }
    if (lastIssueFetchFailed) {
      lastIssueFetchFailed = false;
      lastIssueFetchFailureReason = undefined;
      issueCache = undefined;
    }
  };

  // W1-T2392: `body` rides along for the prose index — already on the row, no extra fetch.
  const asRef = (p: BatchedPr): PrRef => ({
    number: p.number,
    url: p.url,
    state: p.state,
    ...(p.mergedAt === undefined ? {} : { mergedAt: p.mergedAt }),
    title: p.title,
    headRefName: p.headRefName,
    ...(p.headRefOid ? { headRefOid: p.headRefOid } : {}),
    body: p.body,
    ...(p.bodyCut ? { bodyCut: p.bodyCut } : {}),
    ...(typeof p.authorLogin === "string" ? { authorLogin: p.authorLogin } : {}),
  });
  const mergedBatches = new WeakMap<readonly PrRef[], Index>();
  const proseByIndex = new WeakMap<Index, Map<string, UncreditedBuildWarning[]>>();
  // W1-T2387 — the COMMIT surface, memoized and lazy; mirrors {@link ghGateway}'s own fallback exactly, same
  // doc and same precedence. Built at most ONCE per gateway and only after a task has missed on the body index,
  // so a board whose PRs all carry the body trailer never shells out. Deliberately NOT TTL'd.
  const trailerSource = opts.commitTrailerIndex ?? buildCommitTrailerIndex({ slug: `${owner}/${repo}` });
  let commitIndex: Map<string, PrRef[]> | null | undefined;
  const commitTrailerFallback = (taskId: string): PrRef[] => {
    if (commitIndex === undefined) {
      commitIndex = trailerSource();
    }
    return commitIndex?.get(taskId) ?? [];
  };
  // W1-T14302: the standing reverts, read again after each resetFailureFlags() so a gateway that lives across
  // ticks sees a new revert; the source re-walks main only when its sha moved.
  let revertIndex: ReadonlyMap<number, RevertedMerge> | null | undefined;
  const revertSource = trailerSource.reverts;
  // W1-T2387: the re-verify half, over the SAME memoised index — never a second `git` call.
  const commitCreditsFor = (taskId: string, prUrl: string): boolean =>
    commitTrailerFallback(taskId).some((r) => r.url === prUrl);
  /** W1-T3763: materialize every exact body trailer ONCE against the current merged snapshot. The direct
   *  `findMergedByTrailer` path only needs one task at a time and is deliberately left as-is for callers that
   *  do not already hold a board snapshot. `projectPlan`, however, derives every task: rescanning thousands of
   *  bodies for every absent id lets its gateway TTL expire mid-pass and restarts the same GitHub walk. */
  /** The trailer map of the index it was built from: a pass over an unrefreshed index reuses it, not rescans every body. */
  let trailersOf: { idx: Index; byTask: Map<string, PrRef> } | undefined;
  const mergedTrailerLookup = (): ((taskId: string) => PrRef | null) | null => {
    const idx = index();
    if (unreadable()) return null;
    const byTask = trailersOf?.idx === idx ? trailersOf.byTask : new Map<string, PrRef>();
    if (trailersOf?.idx !== idx) {
      for (const pr of idx.mergedNewestFirst) {
        for (const rawLine of (pr.body ?? "").split(/\r?\n/)) {
          // `[ \t]*` keeps the established anchored-trailer dialect while the captured value remains exact.
          const match = /^Remudero-Task:[ \t]*(.*?)[ \t]*$/.exec(rawLine);
          const taskId = match?.[1];
          if (taskId !== undefined && !byTask.has(taskId)) byTask.set(taskId, asRef(pr));
        }
      }
      trailersOf = { idx, byTask };
    }
    // The old lookup falls back to the memoized commit index only after a body miss. Keep that laziness and
    // precedence; the difference is that the body miss is now O(1), not a fresh O(merged PRs) scan per task.
    return (taskId: string): PrRef | null => byTask.get(taskId) ?? commitTrailerFallback(taskId)[0] ?? null;
  };
  // W1-T12954: one body pass for each index() result; an id an index key cannot be keeps the old scan.
  let trailerIndexOf: { idx: Index; byTask: Map<string, BatchedPr[]> } | undefined;
  const mergedByTrailer = (taskId: string): BatchedPr[] => {
    const idx = index();
    if (taskId === "" || /\s/.test(taskId)) {
      const anchored = new RegExp(`^Remudero-Task:\\s*${escapeRegExp(taskId)}\\s*$`, "m");
      return idx.mergedNewestFirst.filter((p) => anchored.test(p.body ?? ""));
    }
    if (trailerIndexOf?.idx !== idx) trailerIndexOf = { idx, byTask: mergedTrailerIndex(idx.mergedNewestFirst) };
    return trailerIndexOf.byTask.get(taskId) ?? [];
  };
  const lookup = (ref: string | number): BatchedPr | undefined => {
    const idx = index();
    const s = String(ref);
    return idx.byUrl.get(s) ?? idx.byNum.get(s) ?? idx.byNum.get(s.replace(/^.*\/(\d+)$/, "$1"));
  };

  // ── W1-T2440 — APPLYING A WORKER'S RESULT, ON THIS THREAD ──────────────────────────────────
  // These three mirror the synchronous success and failure bookkeeping exactly — same fields, same log events,
  // same W1-T119/W1-T181 discipline. They exist because a worker's result arrives on a MESSAGE, not a return
  // value, so there is no call site left to wrap. Only WHEN it runs changes.
  const applyOpenOutcome = (outcome: PrewarmChannelOutcome<BoardPrRest>, elapsedMs: number, previouslyOpen: Set<number> | undefined): void => {
    openFetchDurationMs = elapsedMs;
    if (!outcome.ok) {
      openOutcome = { failed: true, reason: outcome.reason };
      console.error(`board gateway: batched PR fetch failed (${outcome.reason}): ${outcome.message}`);
      failedChannels.add("open");
      log("board_gateway.fetch_failed", { reason: outcome.reason, message: outcome.message, channel: "open" });
      return;
    }
    openOutcome = { failed: false, reason: undefined };
    openHalf = { at: now(), rows: outcome.rows };
    openEpoch += 1;
    lastOpenTruncated = outcome.truncated;
    if (!outcome.truncated) snapshotCache?.commitOpen?.(outcome.rows, now());
    recordFetchOk(outcome.rows.length, "open");
    recordFetchBytes(outcome.bytes, outcome.calls, outcome.mode, outcome.truncated, "open");
    // W1-T2323's own cross-half invalidation, replayed here verbatim for the async path — see `openRows`'s doc
    // for why a PR leaving the open set is the merge or close itself, observed.
    if (previouslyOpen) {
      const stillOpen = new Set(outcome.rows.map((p) => p.number));
      for (const number of previouslyOpen) {
        if (!stillOpen.has(number)) {
          // W1-T4771: off-loop keeps the held rows, marked due, so a read serves them stale rather than an empty half.
          mergedHalf = offLoop && mergedHalf ? { ...mergedHalf, at: Number.MIN_SAFE_INTEGER } : undefined;
          break;
        }
      }
    }
  };
  const applyMergedOutcome = (outcome: PrewarmChannelOutcome<BoardPrRest>, elapsedMs: number): void => {
    mergedFetchDurationMs = elapsedMs;
    lastClosedFloor = undefined;
    if (!outcome.ok) {
      snapshotCache?.recordClosedAttempt?.({ ok: false });
      mergedOutcome = { failed: true, reason: outcome.reason };
      console.error(`board gateway: batched PR fetch failed (${outcome.reason}): ${outcome.message}`);
      failedChannels.add("merged");
      log("board_gateway.fetch_failed", { reason: outcome.reason, message: outcome.message, channel: "merged" });
      return;
    }
    mergedOutcome = { failed: false, reason: undefined };
    mergedHalf = { at: now(), rows: outcome.rows };
    mergedEpoch += 1;
    lastClosedTruncated = outcome.truncated;
    knownBoardPrs = new Map(outcome.rows.map((r) => [r.number, r]));
    const persisted = !outcome.truncated && snapshotCache?.commitClosed(outcome.rows) === true;
    snapshotCache?.recordClosedAttempt?.({ ok: true, truncated: outcome.truncated, persisted });
    recordFetchOk(outcome.rows.length, "merged");
    recordFetchBytes(outcome.bytes, outcome.calls, outcome.mode, outcome.truncated, "closed");
  };
  const applyIssuesOutcome = (outcome: PrewarmChannelOutcome<BoardIssueRest>): void => {
    if (!outcome.ok) {
      lastIssueFetchFailed = true;
      lastIssueFetchFailureReason = outcome.reason;
      console.error(`board gateway: batched issue fetch failed (${outcome.reason}): ${outcome.message}`);
      log("board_gateway.issue_fetch_failed", { reason: outcome.reason, message: outcome.message });
      return;
    }
    knownIssues = outcome.rows;
    if (!outcome.truncated) snapshotCache?.commitIssues(outcome.rows);
    const all: BatchedIssue[] = outcome.rows.map((r) => ({ number: r.number, url: r.url, state: r.state, title: r.title }));
    issueCache = { at: now(), byUrl: new Map(all.map((i) => [i.url, i])), byNum: new Map(all.map((i) => [String(i.number), i])) };
    lastIssueFetchFailed = false;
    lastIssueFetchFailureReason = undefined;
    log("board_gateway.issue_fetch_ok", { issueCount: all.length });
  };

  const applyReviews = (reviews: Array<[string, ReviewStateValue]> | undefined): void => {
    for (const [url, state] of reviews ?? []) reviewStateCache.set(url, { at: now(), state });
  };

  /** W1-T2440 — `warm()`'S REAL-DEFAULT PATH. See the module-scope doc above {@link BOARD_PREWARM_WORKER_KIND}
   *  for why a `Worker` rather than an async rewrite. Computes "is a refresh due" per channel EXACTLY as the
   *  three read paths do, less `prewarmLeadMs`, so a `warm()` faster than that is a no-op, and at most ONE worker
   *  is ever in flight. */
  const runPrewarmWorker = (): void => {
    if (prewarmWorker) return;
    const lead = opts.prewarmLeadMs ?? 0;
    const fetchOpen = !openHalf || now() - openHalf.at + lead >= effectiveOpenTtlMs();
    const fetchMerged = !mergedHalf || now() - mergedHalf.at + lead >= effectiveMergedTtlMs();
    const fetchIssues = !issueCache || now() - issueCache.at + lead >= ttlMs;
    const reviewRefs: Array<{ url: string; headRef: string }> = [];
    for (const pr of openHalf?.rows ?? []) {
      const held = reviewStateCache.get(pr.url);
      if (pr.state === "OPEN" && pr.headRefName && (!held || now() - held.at + lead >= ttlMs)) reviewRefs.push({ url: pr.url, headRef: pr.headRefName });
    }
    if (!fetchOpen && !fetchMerged && !fetchIssues && reviewRefs.length === 0) return;
    // Captured BEFORE the walk starts, exactly like `openRows`'s own snapshot — the set this compares against
    // must be the pre-refresh one, not whatever the half becomes by the time the message arrives.
    const previouslyOpen = fetchOpen && openHalf ? new Set(openHalf.rows.map((p) => p.number)) : undefined;
    const startedAt = now();
    if (fetchOpen) openWarmInFlight = true;
    if (fetchMerged) mergedWarmInFlight = true;
    if (fetchIssues) issuesWarmInFlight = true;
    for (const ref of reviewRefs) reviewsWarmInFlight.add(ref.url);
    fetchInFlight = true;
    const recordWarm = (msg: PrewarmWorkerResponse | undefined): void => {
      const channels = [msg?.open, msg?.merged, msg?.issues].filter((c) => c !== undefined);
      const calls = msg?.calls ?? 0;
      lastWarm = {
        seq: (lastWarm?.seq ?? 0) + 1,
        settledAtMs: now(),
        durationMs: Math.max(0, now() - startedAt),
        spend: [{ resource: msg?.rateLimit?.resource ?? "core", calls, reading: msg?.rateLimit }],
        rateLimited: channels.some((c) => !c.ok && c.reason === "rate_limit"),
        failed: !msg || channels.some((c) => !c.ok),
      };
    };
    const finish = (): void => {
      prewarmWorker = undefined;
      openWarmInFlight = false;
      mergedWarmInFlight = false;
      issuesWarmInFlight = false;
      reviewsWarmInFlight.clear();
      fetchInFlight = false;
    };
    if (fetchMerged || fetchIssues) seedFromInstance();
    const budget = githubInstallationBudget().threadInput();
    const heldClosed = knownBoardPrs;
    const req: PrewarmWorkerRequest = {
      kind: BOARD_PREWARM_WORKER_KIND,
      owner,
      repo,
      ghBin: opts.ghBin ?? "gh",
      fetchOpen,
      fetchMerged,
      fetchIssues,
      ...(fetchMerged && heldClosed ? { knownClosed: new Map([...heldClosed.values()].map((row) => [row.number, row.updatedAt])) } : {}),
      knownIssues,
      reviewRefs,
      ...(budget === undefined ? {} : { budget }),
    };
    let worker: Worker;
    try {
      worker = startWorker(import.meta.url, { name: threadName("statusChannels"), workerData: req }, { override: opts.workerUrl });
    } catch (err) {
      // Spawning itself failed (e.g. no worker_threads support) — fall back to the SAME channel walk
      // synchronously on THIS thread, applied through the SAME bookkeeping a landed message uses. The ONE place
      // this fix degrades to a blocking call on the request-serving thread, and even degraded it stays
      // binary-aware.
      finish();
      const elapsedMs = Math.max(0, now() - startedAt);
      if (offLoop) {
        // W1-T4771: no synchronous fallback on serve's thread — the channels this call asked for are marked failed.
        const failure = { ok: false as const, reason: "transport" as GhFailureReason, message: `prewarm worker spawn failed: ${err instanceof Error ? err.message : String(err)}` };
        if (fetchOpen) applyOpenOutcome(failure, elapsedMs, previouslyOpen);
        if (fetchMerged) applyMergedOutcome(failure, elapsedMs);
        if (fetchIssues) applyIssuesOutcome(failure);
        recordWarm(undefined);
        return;
      }
      console.error(`board gateway: prewarm worker spawn failed, falling back to a synchronous walk: ${err instanceof Error ? err.message : String(err)}`);
      const response = runPrewarmChannelsSync(req);
      if (response.open) applyOpenOutcome(response.open, elapsedMs, previouslyOpen);
      if (response.merged) applyMergedOutcome(withHeldClosed(response.merged, heldClosed), elapsedMs);
      if (response.issues) applyIssuesOutcome(response.issues);
      applyReviews(response.reviews);
      recordWarm(response);
      return;
    }
    prewarmWorker = worker;
    // EVERY TERMINAL PATH MUST REACH `finish()` EXACTLY ONCE, AND `exit` IS A TERMINAL PATH. `message` and
    // `error` are not exhaustive — an in-worker exit emits neither — and before this guard that left the handle
    // SET, so every LATER warm became a permanent no-op. The latch is not three independent handlers, because
    // `error` and `exit` BOTH fire for a crashed worker.
    let settled = false;
    const settle = (apply: () => void, msg?: PrewarmWorkerResponse): void => {
      if (settled) return;
      settled = true;
      apply();
      recordWarm(msg);
      finish();
    };
    worker.once("exit", (code) => {
      settle(() => {
        const elapsedMs = Math.max(0, now() - startedAt);
        const failure = {
          ok: false as const,
          reason: "unknown" as GhFailureReason,
          message: `prewarm worker exited with code ${code} before reporting`,
        };
        if (fetchOpen) applyOpenOutcome(failure, elapsedMs, previouslyOpen);
        if (fetchMerged) applyMergedOutcome(failure, elapsedMs);
        if (fetchIssues) applyIssuesOutcome(failure);
      });
    });
    worker.once("message", (msg: PrewarmWorkerResponse) => {
      settle(() => {
        const elapsedMs = Math.max(0, now() - startedAt);
        if (msg.open) applyOpenOutcome(msg.open, elapsedMs, previouslyOpen);
        if (msg.merged) applyMergedOutcome(withHeldClosed(msg.merged, heldClosed), elapsedMs);
        if (msg.issues) applyIssuesOutcome(msg.issues);
        applyReviews(msg.reviews);
      }, msg);
      void worker.terminate();
    });
    worker.once("error", (err) => {
      // The worker itself died — never a per-channel classified failure, which arrives via a normal message —
      // so every channel THIS call asked for is marked failed, W1-T181's "loud, classified, never silent".
      settle(() => {
        const elapsedMs = Math.max(0, now() - startedAt);
        const failure = { ok: false as const, reason: "unknown" as GhFailureReason, message: err instanceof Error ? err.message : String(err) };
        if (fetchOpen) applyOpenOutcome(failure, elapsedMs, previouslyOpen);
        if (fetchMerged) applyMergedOutcome(failure, elapsedMs);
        if (fetchIssues) applyIssuesOutcome(failure);
      });
    });
  };

  // W1-T4771: hands a due read to the background walk. Never fetches here, and at most once per `warmRetryGapMs`.
  const requestWarm = (): void => {
    if (lastWarmRequestAt !== undefined && now() - lastWarmRequestAt < warmRetryGapMs) return;
    lastWarmRequestAt = now();
    runPrewarmWorker();
  };
  // W1-T4771: off-loop, a PR half never collected reads as a FAILED read, never as "GitHub holds zero PRs".
  const notYetCollected = (): boolean => offLoop && splitHalves && (!openHalf || !mergedHalf);
  const unreadable = (): boolean => lastFetchFailed() || notYetCollected();

  return {
    prByRef(ref) {
      const p = lookup(ref);
      return p && typeof p.number === "number" ? asRef(p) : null;
    },
    findMergedByTrailer(taskId) {
      const hit = mergedByTrailer(taskId)[0];
      if (hit) return asRef(hit);
      // W1-T2387: THIS is the gateway `resolveAlreadySatisfied` actually builds, so the union has to live here
      // too or the fix ships unwired. Body first; a FAILED fetch still reports as a failure.
      if (unreadable()) return null;
      return commitTrailerFallback(taskId)[0] ?? null;
    },
    findMergedByTrailerAll(taskId) {
      // W1-T441: NO ADDITIONAL FETCH — the merged index already carries every merged PR's body from the ONE
      // batched read, so this is a filter over data in hand. null on a fetch failure (W1-T119), never [].
      if (unreadable()) return null;
      const byBody = mergedByTrailer(taskId).map(asRef);
      // W1-T2387: union, body-first — see the sibling above.
      return byBody.length > 0 ? byBody : commitTrailerFallback(taskId);
    },
    findMergedByHeadBranch(taskId) {
      // W1-T257: client-side head-ref match from the SAME single fetch — zero extra calls, STRUCTURED ref only.
      const idx = index();
      return unreadable() ? null : idx.mergedNewestFirst.filter((p) => ownsBranch(p.headRefName, taskId)).map(asRef);
    },
    listMergedHeadBranches() {
      // W1-T257: every merged PR with its head ref, from the ONE fetch; projectPlan groups client-side.
      const idx = index();
      if (unreadable()) return null;
      const rows = idx.mergedNewestFirst.map(asRef);
      mergedBatches.set(rows, idx);
      return rows;
    },
    mergedProseIndex(rows) {
      const idx = mergedBatches.get(rows);
      if (idx === undefined) return undefined;
      let prose = proseByIndex.get(idx);
      if (prose === undefined) proseByIndex.set(idx, (prose = indexProseNamedTaskIds(rows)));
      return prose;
    },
    mergedTrailerLookup,
    listOpenHeadBranches() {
      // W1-T2323: THE OPEN HALF ONLY — the single behavioural change to a public method. MEASURED, a cold
      // gateway answering this walked 26 REST requests over 22.2 s for 6 open rows; it now walks 1 request over
      // 432 ms. THE VALUE IS UNCHANGED: the rows come from GitHub's own open-state query.
      const open = openRows();
      return unreadable()
        ? null
        : open
            .filter((p) => p.state === "OPEN")
            .sort((a, b) => b.number - a.number)
            .map(asRef);
    },
    headRefName(prUrl) {
      return index().byUrl.get(prUrl)?.headRefName;
    },
    prBody(prUrl) {
      return index().byUrl.get(prUrl)?.body;
    },
    // W1-T2387: the union's second anchored surface, for `creditsByAnchoredTrailer`'s re-verify.
    creditedByCommitTrailer(taskId, prUrl) {
      return commitCreditsFor(taskId, prUrl);
    },
    ...(revertSource ? { revertedMergePr: (prNumber: number) => (revertIndex === undefined ? (revertIndex = revertSource()) : revertIndex)?.get(prNumber) } : {}),
    changedFiles(prUrl, snapshotPr) {
      // W1-T413, AND THE O(N) QUESTION ANSWERED RATHER THAN DODGED. The REST PR *list* does not carry changed
      // files at any page size, so this cannot ride the one fetch the way body, head ref and title do. It is
      // O(1) per PR that reaches the refusal, MEMOISED for the gateway's lifetime, and pre-filtered by the free
      // own-run-branch test.
      if (opts.changedFilesCache) {
        const row = snapshotPr ?? cache?.byUrl.get(prUrl);
        return opts.changedFilesCache.lookup(prUrl, row?.state, row?.headRefOid);
      }
      const cached = changedFilesByUrl.get(prUrl);
      if (cached !== undefined) return cached ?? undefined;
      const number = prUrl.match(/\/pull\/(\d+)/)?.[1];
      if (!number || offLoop) return undefined;
      let paths: string[] | undefined;
      try {
        const raw = run(["api", "--paginate", `repos/${owner}/${repo}/pulls/${number}/files`, "--jq", ".[].filename"]);
        const lines = raw.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
        paths = lines.length > 0 ? lines : undefined;
      } catch {
        paths = undefined; // UNAVAILABLE — the caller keeps today's answer, never withdraws a credit.
      }
      // Cache the failure too, as null, so one unreachable PR cannot be re-read once per task in the same
      // projection — the exact multiplication this method exists to avoid.
      changedFilesByUrl.set(prUrl, paths ?? null);
      return paths;
    },
    changedFileEvidence(prUrl) {
      const row = index().byUrl.get(prUrl);
      return opts.changedFilesCache?.evidence?.(prUrl, row?.state, row?.headRefOid) ?? { status: "unknown", reason: "qualified_cache_unavailable" };
    },
    implementationCreditEvidence(prUrl) {
      const repository = `${owner}/${repo}`;
      const unknown = (reason: string): { repository: string; evidence: ChangedFileEvidence } =>
        ({ repository, evidence: { status: "unknown", reason } });
      if (!opts.changedFilesCache || creditPrProblem({ prUrl, prNumber: prNumberFromRef(prUrl) }, repository))
        return unknown("qualified_cache_unavailable");
      const row = index().byUrl.get(prUrl);
      if (row?.state !== "MERGED" || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(row.headRefOid ?? ""))
        return unknown("missing_merged_head");
      const evidence = opts.changedFilesCache.evidence?.(prUrl, row.state, row.headRefOid) ??
        { status: "unknown" as const, reason: "qualified_cache_unavailable" };
      if (evidence.status === "unknown") opts.changedFilesCache.lookup(prUrl, row.state, row.headRefOid);
      return { repository, evidence };
    },
    autoMergeArmed(prUrl) {
      return index().byUrl.get(prUrl)?.autoMergeRequest != null;
    },
    reviewState(prUrl) {
      // W1-T914, over the SAME combined-status endpoint open-prs-rest.ts documents. Keyed off the PR's own head
      // BRANCH NAME, already on this index at zero cost, rather than its sha: the endpoint accepts any git ref.
      const entry = index().byUrl.get(prUrl);
      if (!entry) return undefined; // this prUrl isn't in the current index -> undetermined
      // W1-T2235: a MERGED or CLOSED row has NO live check state to show, full stop — checked FIRST, ahead of
      // any cache lookup and any call. That ordering was the whole defect: the head ref is a branch name GitHub
      // deletes on merge, so the call below 404s for every terminal row, and the catch caches nothing, so the
      // row re-failed on every paint forever.
      if (entry.state !== "OPEN") return "not-applicable";
      const headRef = entry.headRefName;
      if (!headRef) return undefined; // open PR with no resolvable head ref -> undetermined
      const cached = reviewStateCache.get(prUrl);
      if (cached && (now() - cached.at < ttlMs || reviewsWarmInFlight.has(prUrl))) return cached.state;
      if (offLoop) {
        requestWarm();
        return cached?.state;
      }
      try {
        const state = reviewStateFromCombinedStatus(JSON.parse(run(combinedStatusRestArgs(owner, repo, headRef))));
        reviewStateCache.set(prUrl, { at: now(), state });
        return state;
      } catch {
        return undefined; // UNREADABLE — board.ts marks the row explicitly, never guesses "none".
      }
    },
    issueByUrl(url) {
      const i = lookupIssue(url);
      return i ? { state: i.state, title: i.title } : null;
    },
    // W1-T154: forces a fetch NOW. Boot calls this once with an empty cache, and a background timer paced to
    // `ttlMs` calls it again every tick — by construction the cache is always at or past its TTL when that
    // fires, so no separate force branch is needed. W1-T182: warms the issue index on the same cadence.
    // W1-T2440: an INJECTED gateway keeps calling the index builders directly and SYNCHRONOUSLY, since a
    // `Worker` cannot receive a closure; the real, unconfigured default takes `runPrewarmWorker`.
    warm() {
      if (opts.fetchAll || opts.fetchAllIssues || (opts.exec && !offLoop)) {
        index();
        issueIndex();
        return;
      }
      runPrewarmWorker();
    },
    // W1-T18811: a run child reads the board once and then waits for its agent, often for an hour, holding every closed
    // PR's text twice (rows and snapshot lines). Those rows are past their TTL when it reads again, so all they still save
    // is the delta's starting point, and the snapshot file has that. A missing or refused file gives no starting point:
    // the next read is then the full walk, never an empty board. The halves go with the rows, so no emptied half can be
    // served as "GitHub has no PRs".
    releaseHeldRows() {
      if (!seededFromInstance || offLoop || prewarmWorker) return;
      snapshotCache = undefined;
      knownBoardPrs = undefined;
      knownIssues = undefined;
      openHalf = undefined;
      mergedHalf = undefined;
      issueCache = undefined;
      cache = undefined;
      composedFrom = undefined;
      trailersOf = undefined;
      trailerIndexOf = undefined;
      seededFromInstance = false;
      instanceSeedDue = true;
    },
    seedBoardSnapshot(cache) {
      seededFromInstance = false;
      instanceSeedDue = false;
      snapshotCache = cache;
      knownBoardPrs ??= cache.closedSeed();
      knownIssues ??= issueSeedRows(cache.issueSeed());
    },
    // W1-T2219: these accessors no longer force a fetch. Pre-fix, EITHER alone did, so asking "did the read
    // fail" PERFORMED the read and blocked the caller while reporting the PREVIOUS attempt's verdict
    // throughout. Every real caller reaches these AFTER a query method that fetches, so the reported verdict is
    // UNCHANGED; only a caller that asks FIRST changes, and it now gets the honest "not attempted" reading
    // rather than a forced, blocking fetch.
    readFailed() {
      return unreadable();
    },
    readFailureReason() {
      return lastFetchFailureReason() ?? (notYetCollected() ? "not_yet_collected" : undefined);
    },
    readState() {
      return fetchState();
    },
    readTruncated() {
      // Same force-a-fetch-first shape `readFailed()` used to have (W1-T415, unchanged here): a caller that asks
      // this FIRST, never preceded by another method call, still reports accurately.
      index();
      return lastFetchTruncated();
    },
    readBoardCoverage() {
      index();
      return { openTruncated: lastOpenTruncated, ...(lastClosedTruncated && lastClosedFloor !== undefined ? { closedFloor: lastClosedFloor } : {}) };
    },
    // R-24: NEVER forces a fetch and performs no I/O — the whole point is that a caller can call
    // it at the top of every tick for free. See `resetFailureFlags`'s own doc above.
    resetFailureFlags() {
      resetFailureFlags();
      revertIndex = undefined;
    },
    issueReadFailed() {
      issueIndex();
      return lastIssueFetchFailed || (offLoop && !opts.fetchAllIssues && !issueCache);
    },
    // W1-T2219: closes rationale (2)(c) — the issue-channel failure reason was already classified and logged
    // but had no accessor, so it was reachable only by reading the ledger, never by a caller. Non-forcing, like
    // `readFailureReason()` above: a caller consults this only after `issueReadFailed()`, which already forces
    // the issue index, is `true`.
    issueReadFailureReason() {
      return lastIssueFetchFailureReason ?? (offLoop && !opts.fetchAllIssues && !issueCache ? "not_yet_collected" : undefined);
    },
    serveOffLoop() {
      offLoop = true;
    },
    warmsOffLoop() {
      return offLoop && !opts.fetchAll && !opts.fetchAllIssues;
    },
    warmTelemetry() {
      return { inFlight: prewarmWorker !== undefined, last: lastWarm };
    },
    factsAgeMs() {
      return openHalf && mergedHalf ? Math.max(0, now() - Math.min(openHalf.at, mergedHalf.at)) : undefined;
    },
    factsStale() {
      return !openHalf || !mergedHalf || now() - openHalf.at >= effectiveOpenTtlMs() || now() - mergedHalf.at >= effectiveMergedTtlMs();
    },
  };
}

// ── W1-T2392 — A BUILD THAT MERGED WITH NO CREDIT ON ANY SURFACE ─────────────────────────────

/** W1-T2392 — WHAT A MERGED, UNCREDITED BUILD LOOKS LIKE ONCE SOMEONE NOTICES. A REPORT, NEVER A CREDIT (the
 *  shard's Q2): carrying this changes no merge state, no dispatch decision and no disposition. Crediting from
 *  prose would be the over-crediting W1-T2387 ruled out — a task credited wrongly is never built at all. */
export interface UncreditedBuildWarning {
  /** The merged PR that names this task in its own prose. */
  prNumber: number;
  prUrl: string;
  /** Which prose surface carried the id. Measured at head: 5 of 19 name it in the title and 14 only in the
   *  body, so a title-only reader would have missed the instance this exists for. */
  namedIn: "title" | "body";
}

/** W1-T2392: the anchored id form, using an explicit digit class so `W1-T239` never matches a mention of
 *  `W1-T2392`. Built per lookup — see {@link indexProseNamedTaskIds} for why the scan is inverted. */
function proseNamesTaskId(text: string | undefined, taskId: string): boolean {
  if (!text) return false;
  const at = text.indexOf(taskId);
  if (at < 0) return false;
  return new RegExp(`${taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^0-9]|$)`).test(text);
}

/**
 * W1-T2392 — THE SCAN IS INVERTED, AND THAT IS A COST DECISION RATHER THAN A STYLE ONE. The naive shape asks,
 * per task, "does any merged PR name me?" — roughly 2,400 merged PRs times roughly 900 plan tasks over
 * multi-kilobyte bodies, tens of gigabytes per projection. So this walks the merged set ONCE. Titles AND bodies
 * are read because the measurement says so: of the 19 uncredited builds naming an id at head, only 5 name it
 * in the TITLE.
 */
export function indexProseNamedTaskIds(prs: readonly PrRef[]): Map<string, UncreditedBuildWarning[]> {
  const ID = /W1-T[0-9]+/g;
  const out = new Map<string, UncreditedBuildWarning[]>();
  for (const pr of prs) {
    const seen = new Map<string, "title" | "body">();
    for (const m of (pr.title ?? "").matchAll(ID)) seen.set(m[0], "title");
    for (const m of (pr.body ?? "").matchAll(ID)) if (!seen.has(m[0])) seen.set(m[0], "body");
    for (const [id, where] of seen) {
      // Re-assert ANCHORED, because the cheap global scan above matches a prefix: `W1-T239` would otherwise be
      // credited a mention of `W1-T2392`.
      const text = where === "title" ? pr.title : pr.body;
      if (!proseNamesTaskId(text, id)) continue;
      const arr = out.get(id) ?? [];
      arr.push({ prNumber: pr.number, prUrl: pr.url, namedIn: where });
      out.set(id, arr);
    }
  }
  return out;
}

/**
 * W1-T2392 — DOES THIS TASK HAVE A MERGED BUILD NOBODY CREDITED? THE CREDIT CHECK IS NOT RE-IMPLEMENTED HERE:
 * this is consulted only on a projection that is NOT merged, and "not merged" already means all three paths
 * came back empty. THE PLAN-ONLY REFUSAL IS LOAD-BEARING, not hygiene: the largest naming population is shard
 * FILINGS, whose titles name their own id by convention, so without it every filed task would warn about the
 * PR that filed it. When a task declares files, the merged diff must overlap that scope; tasks without a declared
 * scope retain the historical fail-open warning because there is no safe way to infer ownership. It fails OPEN,
 * exactly as rung (c)'s own plan-only refusal does (W1-T413).
 */
export function uncreditedBuildWarning(
  taskId: string,
  named: Map<string, UncreditedBuildWarning[]> | undefined,
  changedFiles: ((prUrl: string) => string[] | undefined) | undefined,
  declaredFiles?: readonly string[],
): UncreditedBuildWarning | undefined {
  const candidates = named?.get(taskId);
  if (!candidates || candidates.length === 0) return undefined;
  if (!changedFiles) return undefined; // no way to tell a build from a filing — say nothing
  const hasDeclaredScope = declaredFiles !== undefined && declaredFiles.length > 0;
  for (const c of candidates) {
    const files = changedFiles(c.prUrl);
    if (files === undefined) continue; // unreadable — fail OPEN, never fabricate
    if (files.some((f) =>
      f.startsWith("src/") &&
      !f.endsWith(".test.ts") &&
      (!hasDeclaredScope || declaredFiles!.some((scope) =>
        f === scope || f.startsWith(scope.endsWith("/") ? scope : `${scope}/`),
      )),
    )) return c;
  }
  return undefined;
}

// ── W1-T2397 — AN OPEN, UNMERGED BUILD OF THIS TASK, OBSERVED AND NEVER ACTED ON ─────────────

/**
 * W1-T2397 — WHAT AN OPEN SIBLING BUILD LOOKS LIKE, AND WHY IT IS ONLY EVER A REPORT. THE ASYMMETRY THIS
 * NAMES: the eligibility check already sees open PRs but attributes them by {@link ownsBranch} alone — ONE
 * surface, where the merged side now has three — so an operator-briefed build on a `fix/` branch is invisible
 * and the task is dispatched again. A WARN, AND THE MEASUREMENT IS WHY: the naive predicate fired four times in
 * 72 hours and THREE OF THOSE MERGED, and no staleness bound rescues it. IT MUST NEVER FEED THE ELIGIBILITY
 * SIGNAL. Why: the time-to-merge distribution is in docs/forensics/status.md
 */
export interface OpenSiblingBuild {
  prNumber: number;
  prUrl: string;
  headRefName?: string;
  /** The declared paths this open PR touches — the discriminator, not the prose. */
  overlappingPaths: string[];
}

/** W1-T17686: one projection's `changedFiles`, asked once per PR url; undefined when the gateway has none. */
export function siblingChangedFilesOf(github: Pick<GitHub, "changedFiles">): ((prUrl: string) => string[] | undefined) | undefined {
  if (!github.changedFiles) return undefined;
  const held = new Map<string, string[] | undefined>();
  return (prUrl) => {
    if (!held.has(prUrl)) held.set(prUrl, github.changedFiles?.(prUrl));
    return held.get(prUrl);
  };
}

/**
 * W1-T2397 — IS THERE AN OPEN PR BUILDING THIS TASK THAT IS NOT ITS OWN RUN BRANCH? FILE OVERLAP IS THE SIGNAL,
 * NOT THE PROSE, and that is what makes it quiet: of the four naive firings, two siblings were plan FILINGS and
 * two were builds of DIFFERENT tasks mentioning the id in passing, and requiring a path in the dispatched
 * task's own declared `files:` drops both classes by construction. THE TASK'S OWN RUN BRANCH IS EXCLUDED.
 * `changedFiles` UNREADABLE ⇒ NO OBSERVATION, never a guess.
 */
export function openSiblingBuild(
  taskId: string,
  declaredFiles: readonly string[] | undefined,
  openPrs: readonly PrRef[] | null | undefined,
  changedFiles: ((prUrl: string) => string[] | undefined) | undefined,
): OpenSiblingBuild | undefined {
  if (!declaredFiles || declaredFiles.length === 0) return undefined;
  if (!openPrs || openPrs.length === 0) return undefined;
  if (!changedFiles) return undefined;
  const declared = new Set(declaredFiles);
  // Newest first: a task with two open builds already has the problem this reports, and the newest is the one
  // still moving. Mirrors `corroborateOpenByBranch`'s own tiebreak rather than inventing one.
  for (const pr of [...openPrs].sort((a, b) => b.number - a.number)) {
    if (pr.state.toUpperCase() !== "OPEN") continue;
    if (ownsBranch(pr.headRefName, taskId)) continue; // the in-flight case `isOpenPr` already owns
    const files = changedFiles(pr.url);
    if (files === undefined) continue; // unreadable — never a guess
    const overlappingPaths = files.filter((f) => declared.has(f));
    if (overlappingPaths.length === 0) continue;
    return { prNumber: pr.number, prUrl: pr.url, headRefName: pr.headRefName, overlappingPaths };
  }
  return undefined;
}
