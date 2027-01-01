/**
 * The `now?instance=<id>` view (Phase 1 design §3.5; P1-11): everything the console's /now renders,
 * for ONE instance, in one body.
 *
 * - `board`: the board's own `computeBoardSnapshot`, fed the read model's board projection
 *   (P1-10) as its reuse, so every row is the legacy derivation over the fact store's full history
 *   (operator ruling Q1). `groups` precomputes the console's `groupBoard`.
 * - `actions`: blocked PRs and merge holds with a structured `strike`, replacing the console's regex.
 * - `recent` and an exact `mergedToday`.
 * - `health`: the SELECTED instance's own host probes. Today's /now shows core's for every repository.
 * - `decisions`: every open thing the operator answers, each with the route that steers it (now-decisions.ts).
 *
 * GitHub facts come from the legacy gateway's persisted snapshot (ruling Q3), which now carries the
 * open half too, so the view adds no GitHub read of its own.
 *
 * DARK: the view materializes only while `switches.views.now` reads `shadow`, `serve` or `auto`, and no route
 * serves it yet (P1-12 declares the route, P1-14 compares it).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve as resolvePath } from "node:path";
import {
  computeBoardSnapshot,
  feedRecentActivity,
  savedRecentActivity,
  recentActivityEntries,
  type BoardRow,
  isBlockedRow,
  isRunningRow,
  projectionAgesWithTheClock,
  type BoardSnapshot,
  type BoardSnapshotLedger,
  type PrQueueRow,
  type RecentActivityCache,
  type RecentActivityEntry,
} from "./board.js";
import {
  boardSweepRepeat, createBoardProjection, githubDigest, githubViewOf, recordingGithub, rowsNamingTasksBefore,
  type BoardProjection, type BoardProjectionOptions, type GithubReadLog, type Row,
  savedBoardIsOld,
} from "./board-projection.js";
import { savedBoardTrails } from "./board-resume.js";
import { boardOpenSnapshotPath, boardSnapshotPath, createBoardSnapshotReader, OPEN_SNAPSHOT_RESAVE_MS, readOpenBoardSnapshot, type SharedBoardSnapshotRows } from "./board-snapshot-cache.js";
import { changedFilesCachePath, createChangedFilesCache } from "./changed-files-cache.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { serveBoardCatalogs, type BoardCatalogClient, type BoardCatalogContext } from "./serve-plan-reload.js";
import { deriveLastPoll, readDiskFreeBytes, readGhRateLimitRemaining } from "./daemon-health.js";
import { deployAutoPath, deployImageManualPath, deployMarkerPath } from "./deployer.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import { TOKEN_REFRESHED_STEP, TOKEN_REFRESH_FAILED_STEP } from "./github-app.js";
import { feedbackDir, listFeedback, type FeedbackEntry } from "./feedback.js";
import { overlayQueuedFeedbackEntries, queuedFeedbackDir } from "./feedback-landing.js";
import { heldDependencyRoots } from "./held-dependency-roots.js";
import { SERVE_MOUNT_ACTION } from "./instances-view.js";
import {
  consumeHumanGateCounts,
  measureFeedbackAge,
  projectChangeManagementGates,
  projectDependencyVerificationGates,
  projectFeedbackGates,
  projectHumanGates,
  projectOperatorItemGates,
  projectPinReviewerGates,
  shownHumanGates,
  type DependencyEscalation,
  type DependencyReviewFact,
  type FeedbackAgeEvidence,
  type DeployMarkerReading,
  type FeedbackAgeRoot,
  type HumanGateCountSummary,
  type HumanGateObservation,
  type HumanGateProjection,
  type HumanGateSource,
  type OperatorItemProjection,
} from "./human-gate.js";
import { createLedgerDayRowsReader, LEDGER_DAY_ROWS_HOLDER } from "./ledger-day-rows.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { readTaskActivity } from "./ledger-projector.js";
import { createLedgerRotationMemo, ledgerRotationDigests, readLedgerUnionRecordsSync, realLedgerFs, rotationStampIso, type LedgerRotationMemo, type LedgerRotationMemoPass } from "./ledger-union.js";
import {
  capDecisions,
  escalationClasses,
  escalationDecisions,
  type SnoozedEscalation,
  grillDecisions,
  questionStorePath,
  readQuestionStore,
  taskQuestionDecisions,
  heldTaskDecisions,
  type NowDecision,
  type QuestionStoreLine,
} from "./now-decisions.js";
import type { BoardIssueRest, BoardPrRest } from "./open-prs-rest.js";
import { projectReconciledFeedback } from "./panel-graph.js";
import { answerRecords, publishAnswers, sharedAnswerEvidence, sharedAnswersPath, unmetDependencies, type AnswerRecord, type Plan, type AcceptanceCriterion, type SharedAnswerEvidence, type Task } from "./plan.js";
import { loadPolicy, policyPath, type PolicyValues } from "./policy.js";
import { ratificationsPath, type Ratifications } from "./ratification.js";
import { parse as parseYaml } from "yaml";
import type { ReadModelDb, ReadModelLease } from "./read-model-db.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { buildBatchedGithub, buildLedgerIndex, ledgerGenerationOf, noteLedgerGeneration, projectPlan, readLedgerLines, resolveEscalation, type BatchedPr, type BoardDeps, type GitHub, type LedgerIndex, type StatusProjection } from "./status.js";
import { loadTargetPlanQuarantiningDuplicates } from "./drain.js";
import { deriveOperatorItems } from "./status-board.js";
import { deriveDayCostUsd, windowCostRows } from "./sweep.js";
import { threadPlan, threadPlanPin, threadPlanPinnedRef } from "./thread-plan.js";
import { utcDayWindowMs } from "./time-window.js";
import { createViewHoldBook } from "./worker-heaps.js";
import { currentVerifyHumanRulings, VERIFY_HUMAN_JUDGED_STEP } from "./verify-human-judge.js";
import { judgeSource } from "./view-freshness.js";
import { legacyRowIndex, type LegacyRows, type ShadowLatest, type ShadowSum } from "./view-shadow.js";
import { effectiveViewMode, type ViewSource, type ViewSwitchMode } from "./views.js";

export const NOW_VIEW_NAME = "now";
export const NOW_VIEW_VERSION = 3;
/** Re-materialize at least this often with no new row: `elapsedMs`, the liveness bound and the 6 h cooldown move with the clock. */
export const NOW_REFRESH_MS = 30_000;
/** W1-T14586 PRIMARY CONTROL: the longest wait between retries of an instance whose build keeps failing the same way. */
export const NOW_FAILED_BACKOFF_CAP_MS = 10 * 60_000;
/** The host probes' cadence (design §3.5), per instance. */
export const NOW_HOST_PROBE_MS = 60_000;
/** Queued rows carried in full; every task id is still in `groups`. */
export const NOW_QUEUED_ROWS = 50;
/** The open snapshot is re-saved at least every minute while its gateway runs; three misses make it stale. */
export const NOW_GITHUB_STALE_MS = 3 * OPEN_SNAPSHOT_RESAVE_MS;
/** One build stage slower than the read model's 2.5 s pass is named in `read_model.now_slow_stage`. */
export const NOW_SLOW_STAGE_MS = 2_500;
/** A daemon with no `daemon.*` row for this long reads silent: the console's own health-freshness bound. */
export const NOW_DAEMON_SILENT_MS = 5 * 60_000;
/** A row emitter's declared cadence widens that bound: one late pulse is jitter, two missed ones are silence. */
export const NOW_DAEMON_SILENT_CADENCES = 2;

/** One instance as the worker knows it; `repo`, `planPath` and `feedbackRoot` come from serve's registry resolution. */
export interface NowInstance {
  name: string;
  /** The instance's state dir, holding its live ledger. */
  ledgerDir: string;
  /** `owner/name`: locates the persisted board snapshot and the instance checkout's plan. */
  repo?: string;
  /** Core's plan (serve's own checkout); another instance's is its checkout under `<root>/repos/<name>`. */
  planPath?: string;
  /** Core only: where `plan/feedback/` lives. */
  feedbackRoot?: string;
}

export interface NowTask {
  taskId: string;
  title: string;
  status: string;
  risk: string;
  catalog?: "ops";
  acceptance?: AcceptanceCriterion[];
  lastActivityAt?: string;
  prUrl?: string;
  prNumber?: number;
  phase?: string;
  startedAt?: string;
  needsHuman?: true;
  verifyHumanPending?: true;
  escalation?: { title?: string; issueUrl?: string; unverified?: true; openedAt?: string };
  worker?: Pick<NonNullable<BoardRow["workerTelemetry"]>, "runId" | "role" | "provider" | "servedModel" | "requestedModel">;
  /** The run's worker liveness, carried from {@link BoardRow.workerState}: the console's fleet map evidences a
   *  worker process only from it (a phase or a model is task context, not process evidence). It moves only on a
   *  `worker.state` transition, so it does not churn the ETag the way per-event activity would. */
  workerState?: BoardRow["workerState"];
  /** When the run went quiet; present only while `workerState` is `quiet` ({@link BoardRow.workerStateSince}). */
  workerStateSince?: string;
  /** The row is running only on an open PR's strength: no live lock and no recent activity ({@link BoardRow.processUnevidenced}). */
  processUnevidenced?: true;
}

export interface NowGroups {
  running: string[];
  needsYou: string[];
  blocked: string[];
  queued: string[];
}

export type NowActionTone = "exhausted" | "held" | "blocked" | "unknown" | "repairing";

export interface NowAction {
  kind: "blocked_pr" | "merge_held";
  taskId?: string;
  prNumber?: number;
  prUrl?: string;
  disposition: string;
  reason: string;
  tone: NowActionTone;
  strike?: { n: number; of: number };
  sortAt?: string;
}

/** The daemon's poll liveness: `at` appears only once it went silent, and then stays put until it polls again. */
export type NowDaemonPoll = { state: "polling" } | { state: "silent"; at?: string; reason: string };

export interface NowHealth {
  diskFreeBytes?: number;
  rateLimitRemaining?: number;
  daemon: NowDaemonPoll;
  /** Why a field is absent, per field. */
  reasons?: Record<string, string>;
}

/** One host probe: the gauges `data` carries, plus the sample time the `host-probe:<i>` source carries. */
export interface NowHostProbe {
  sampledAt: string;
  health: NowHealth;
  /** How many rows the probe's live-ledger read returned: until a rotation cuts it the file only grows, so that prefix is what it saw. */
  liveRows?: number;
}

export interface NowViewData {
  instance: string;
  board: {
    counts: { running: number; queued: number; blocked: number };
    spendTodayUsd: number;
    taskProjection: { complete: boolean; returned: number; limit: number; total: number };
    tasks: NowTask[];
    groups: NowGroups;
    opsCatalog?: { outcome: "ok"; taskCount: number } | { outcome: "unreadable"; reason: string };
  };
  prQueue: { complete: boolean; unavailableReason?: string; rows: Array<{ prNumber: number; prUrl: string; title: string; taskId?: string; disposition: string; queueClass: string; held: boolean; reviewState: PrQueueRow["reviewState"] }> };
  actions: NowAction[];
  recent: { entries: RecentActivityEntry[]; mergedToday: { count: number; day: string } };
  health: NowHealth;
  decisions: NowDecision[];
  /** How many open decisions past the cap `decisions` leaves out. */
  decisionsMore?: number;
  snoozed?: SnoozedEscalation[];
  /** Why a decision source was not read for this instance, by kind; its decisions are then absent, never zero. */
  decisionsReasons?: Partial<Record<"grill" | "task_question", string>>;
  /** Additive decision projection; its counts precede the legacy decisions display cap. */
  humanGates?: HumanGateProjection;
  /** W1-T5373: this instance's needs-you count, read through the shared consumer before the display cap. */
  needsYou?: HumanGateCountSummary;
}

/** The `decisions` half of one instance's body. */
export type NowDecisionsData = Pick<NowViewData, "decisions" | "decisionsMore" | "decisionsReasons" | "snoozed" | "humanGates" | "needsYou">;

function decisionGate(decision: NowDecision): HumanGateObservation {
  const kind = decision.kind === "grill" ? "feedback_grill" : decision.kind;
  const subject = decision.kind === "task_question" ? decision.id : decision.taskId ?? decision.answer.fields.replyTo ?? decision.id;
  return {
    kind, subject, ownerSurface: "inbox", openedAt: decision.askedAt ?? null,
    url: decision.answer.fields.issueUrl ?? null,
    reason: decision.prompt.split("\n").find((line) => line.trim() !== "")?.trim() ?? decision.title,
    resolutionVerb: decision.kind === "manual_approval" ? "approve" : decision.kind === "escalation" ? "mark_handled" : "answer",
  };
}

const DEP_REVIEW_TASK = /^dep-review(?:-(arm|hold))?-PR(\d+)$/;

/** W1-T5370: each producer's own record, joined the board's way. Dependency escalations go through resolveEscalation's
 *  issue join; held roots through heldDependencyRoots over the board's merge state; verify-human through the
 *  judge's current ruling. An existing release (`ratify.approved`, `released: verify-human`) frees a root and
 *  settles its verify ask. */
export function nowDependencyVerificationGates(input: {
  instance: string; repo?: string; plan: Plan | undefined; rows: ReadonlyArray<Row>; github: GitHub;
  snapshot: Pick<BoardSnapshot, "tasks" | "prQueue" | "github_unreachable">;
  /** W1-T9436: the board's index over these rows, whose step and task buckets the fact store answers. */
  index?: LedgerIndex;
}): HumanGateSource[] {
  const { snapshot, rows, plan } = input;
  const ledger = rows as Array<Record<string, unknown>>;
  // Every read below is of a few steps' rows or a few tasks' rows: the step and task buckets of the index the board's
  // snapshot stage already built for this row generation, never a walk of the whole ledger. Four whole-ledger walks
  // (this loop, the rulings and one per dependency escalation) were the `decisions.dependencies` lap: 0.33-0.6 s per
  // core build over ~0.85 M fact rows on 2026-10-08, due on every new ledger row.
  const index = input.index?.rows === ledger ? input.index : buildLedgerIndex(ledger);
  const stepRows = (step: string): ReadonlyArray<Row> => (index.byStep.get(step) ?? []) as ReadonlyArray<Row>;
  const decided = new Map<number, Row>();
  const escalated = new Map<number, Set<string>>();
  const released = new Set<string>();
  for (const row of stepRows("ratify.approved")) if (typeof row.task_id === "string" && row.released === "verify-human") released.add(row.task_id);
  for (const row of stepRows("dep-review.decided")) {
    const dep = typeof row.task_id === "string" ? DEP_REVIEW_TASK.exec(row.task_id) : null;
    if (dep && !dep[1]) decided.set(Number(dep[2]), row);
  }
  for (const row of stepRows("escalation.issue_opened")) {
    const dep = typeof row.task_id === "string" ? DEP_REVIEW_TASK.exec(row.task_id) : null;
    if (dep) escalated.set(Number(dep[2]), (escalated.get(Number(dep[2])) ?? new Set()).add(row.task_id as string));
  }
  const openPrs = new Map(snapshot.prQueue.rows.map((pr) => [pr.prNumber, pr.prUrl]));
  const dependencyReview = [...escalated].sort(([a], [b]) => a - b).map(([prNumber, taskIds]): DependencyReviewFact => {
    const verdict = decided.get(prNumber);
    // A reconciliation failure re-logs the review as `hold`; the review's own verdict rides `review_decision`.
    const decision = verdict?.review_decision ?? verdict?.decision;
    return {
      repo: input.repo ?? null, prNumber, prUrl: openPrs.get(prNumber) ?? (typeof verdict?.pr_url === "string" ? verdict.pr_url : null),
      decision: typeof decision === "string" ? decision : null, prOpen: snapshot.prQueue.complete ? openPrs.has(prNumber) : null,
      escalations: [...taskIds].sort().flatMap((taskId): DependencyEscalation[] => {
        const open = resolveEscalation(ledger, taskId, input.github, index);
        return open ? [{ producer: (DEP_REVIEW_TASK.exec(taskId)![1] ?? "manual") as DependencyEscalation["producer"], ...(open.escalationClass ? { class: open.escalationClass } : {}),
          ...(open.issueUrl ? { issueUrl: open.issueUrl } : {}), ...(open.openedAt ? { openedAt: open.openedAt } : {}), ...(open.unverified ? { unverified: true as const } : {}) }] : [];
      }),
    };
  });
  const byId = new Map(snapshot.tasks.map((t) => [t.taskId, t]));
  const merged = (id: string): boolean => byId.get(id)?.merged === true;
  const depsMerged = (id: string): boolean | undefined => {
    const task = plan?.byId.get(id);
    return task ? unmetDependencies(plan!, task, (t) => merged(t.id)).length === 0 : undefined;
  };
  const rulings = currentVerifyHumanRulings(stepRows(VERIFY_HUMAN_JUDGED_STEP) as ReadonlyArray<Record<string, unknown>>, depsMerged);
  const githubGap = snapshot.github_unreachable || !snapshot.prQueue.complete;
  return projectDependencyVerificationGates({
    instance: input.instance,
    dependencyReview: { state: githubGap ? "partial" : "complete", ...(githubGap ? { reason: snapshot.prQueue.unavailableReason ?? "GitHub PR state could not be completely verified" } : {}), items: dependencyReview },
    heldRoots: { state: plan ? "complete" : "unavailable", ...(plan ? {} : { reason: "no plan was read, so held roots are unknown" }),
      items: (plan ? heldDependencyRoots(plan, merged, released) : []).map((root) => ({ ...root, url: byId.get(root.rootId)?.prUrl ?? byId.get(root.rootId)?.escalationIssueUrl ?? null })) },
    verifyHuman: { state: "complete", items: snapshot.tasks.filter((t) => t.verifyHumanPending && !released.has(t.taskId)).map((t) => ({
      taskId: t.taskId, url: t.prUrl ?? null, judgment: rulings.get(t.taskId) ?? { state: "unclassified" as const, reason: "no judge verdict recorded" } })) },
  });
}

const RUNNING_STATUSES = new Set(["running", "fixing", "review", "diagnosing"]);

/**
 * Whether the sweep is re-emitting the disposition it already recorded for this PR: each pass writes
 * `sweep.disposed` again, and taking that row's time moved `lastActivityAt`, `sortAt` and so the
 * ETag on every pass with nothing changed (replayed: about 22% of `now`'s changes).
 */
function sweepRepeat(): (row: Row) => boolean {
  const last = new Map<number, unknown>();
  return (row) => {
    if (row.step !== "sweep.disposed" || typeof row.pr_number !== "number") return false;
    // W1-T9436: a board keeping only some rows judged each one over every row it ingested; its earlier ones are gone.
    const same = boardSweepRepeat(row) ?? (last.has(row.pr_number) && last.get(row.pr_number) === row.disposition);
    last.set(row.pr_number, row.disposition);
    return same;
  };
}

/** The time of each task's newest ledger row that changed something: the board's join, less sweep repeats. */
export function changedActivityByTask(rows: ReadonlyArray<Row>, previousSweeps: ReadonlyArray<Row> = []): Map<string, string> {
  const repeat = sweepRepeat();
  for (const row of previousSweeps) repeat(row);
  const out = new Map<string, string>();
  for (const row of rows) {
    if (repeat(row) || typeof row.task_id !== "string" || typeof row.ts !== "string") continue;
    out.set(row.task_id, row.ts);
  }
  return out;
}

function byRecency(tasks: readonly BoardRow[]): BoardRow[] {
  const at = (t: BoardRow): number => {
    const ms = t.lastActivityAt ? Date.parse(t.lastActivityAt) : Number.NaN;
    return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
  };
  return [...tasks].sort((a, b) => at(b) - at(a));
}

/** Which tasks each header count counted, by the same predicates as `summarizeCounts`: a count diff's members. */
export function nowCountMembers(tasks: readonly BoardRow[]): Record<string, string[]> {
  const ids = (predicate: (t: BoardRow) => boolean): string[] => tasks.filter(predicate).map((t) => t.taskId);
  return {
    "board.counts.running": ids(isRunningRow),
    "board.counts.queued": ids((t) => t.status === "queued"),
    "board.counts.blocked": ids(isBlockedRow),
    "board.taskProjection.total": ids(() => true),
  };
}

/** The console's `groupBoard` (app/board.tsx), precomputed: each task lands in exactly one group, in priority order. */
export function groupNowBoard(tasks: readonly BoardRow[]): NowGroups {
  const claimed = new Set<string>();
  const take = (predicate: (t: BoardRow) => boolean): BoardRow[] => {
    const picked = tasks.filter((t) => !claimed.has(t.taskId) && predicate(t));
    for (const t of picked) claimed.add(t.taskId);
    return byRecency(picked);
  };
  const ids = (rows: BoardRow[]): string[] => rows.map((t) => t.taskId);
  const running = ids(take((t) => t.phase != null || RUNNING_STATUSES.has(t.status)));
  const needsYou = ids(take((t) => t.needsHuman === true));
  const blocked = ids(take((t) => t.status === "blocked"));
  const queuedExact = take((t) => t.status === "queued");
  const leftover = byRecency(tasks.filter((t) => !claimed.has(t.taskId)));
  return { running, needsYou, blocked, queued: ids(byRecency([...queuedExact, ...leftover])) };
}

/** A strike count from a sweep reason, in every form sweep writes it (`strike 1/2`, `fix strikes exhausted (3/2)`,
 *  `exhausted: fix strikes 2/2`, `fix budget is exhausted (2/2)`). Parsed once here, so the wire carries numbers. */
export function parseStrike(reason: string): { n: number; of: number } | undefined {
  const match = /strikes?\b[^0-9\n]{0,24}?(\d+)\s*\/\s*(\d+)/i.exec(reason) ?? /exhausted\s*\((\d+)\s*\/\s*(\d+)\)/i.exec(reason);
  return match ? { n: Number(match[1]), of: Number(match[2]) } : undefined;
}

function toneOf(disposition: string, strike: { n: number; of: number } | undefined): NowActionTone {
  const d = disposition.toLowerCase();
  if (d.includes("exhaust") || (strike && strike.n >= strike.of)) return "exhausted";
  if (d.includes("fixable") || (strike && strike.n < strike.of)) return "repairing";
  return "unknown";
}

const ACTION_RANK: Record<NowActionTone, number> = { exhausted: 0, held: 1, blocked: 2, unknown: 3, repairing: 4 };

/** The console's `actionQueueFromStatus`, with the strike and the row's own time as fields. */
export function nowActions(snapshot: Pick<BoardSnapshot, "blockedPrs" | "mergeHeld">, rows: ReadonlyArray<Row>): NowAction[] {
  const disposedAt = new Map<number, string>();
  const heldAt = new Map<number, string>();
  const repeat = sweepRepeat();
  for (const row of rows) {
    if (repeat(row) || typeof row.pr_number !== "number" || typeof row.ts !== "string") continue;
    if (row.step === "sweep.disposed") disposedAt.set(row.pr_number, row.ts);
    else if (row.step === "automerge.hold_engaged") heldAt.set(row.pr_number, row.ts);
  }
  const blocked = snapshot.blockedPrs.map((b): NowAction => {
    const strike = parseStrike(b.reason);
    const sortAt = disposedAt.get(b.prNumber);
    return {
      kind: "blocked_pr", prNumber: b.prNumber, disposition: b.disposition, reason: b.reason, tone: toneOf(b.disposition, strike),
      ...(b.taskId ? { taskId: b.taskId } : {}), ...(b.prUrl ? { prUrl: b.prUrl } : {}), ...(strike ? { strike } : {}), ...(sortAt ? { sortAt } : {}),
    };
  });
  const held = snapshot.mergeHeld.map((h): NowAction => {
    const sortAt = h.prNumber === undefined ? undefined : heldAt.get(h.prNumber);
    return {
      kind: "merge_held", disposition: "merge-held", reason: h.reason, tone: "held",
      ...(h.prNumber !== undefined ? { prNumber: h.prNumber } : {}), ...(h.taskId ? { taskId: h.taskId } : {}), ...(sortAt ? { sortAt } : {}),
    };
  });
  return [...blocked, ...held].sort((a, b) => ACTION_RANK[a.tone] - ACTION_RANK[b.tone]);
}

/** Merges today (UTC), one per task and PR however many rows record it: the recent feed's own rule, over full history. */
export function mergedTodayCount(rows: ReadonlyArray<Row>, plan: Plan, nowMs: number): { count: number; day: string } {
  const day = fixedClock(nowMs).iso().slice(0, 10);
  const prByRun = new Map<string, string>();
  const merges = new Set<string>();
  for (const row of rows) {
    if (row.step === "pr.opened" && typeof row.run_id === "string" && typeof row.pr_url === "string") prByRun.set(row.run_id, row.pr_url);
    const merged = (row.step === "verdict" && row.verdict === "merged") || row.step === "verdict.merged";
    if (!merged || typeof row.ts !== "string" || !row.ts.startsWith(day) || typeof row.task_id !== "string" || !plan.byId.has(row.task_id)) continue;
    const prUrl = typeof row.pr_url === "string" ? row.pr_url : typeof row.run_id === "string" ? prByRun.get(row.run_id) : undefined;
    merges.add(`${row.task_id}|${prUrl ?? ""}`);
  }
  return { count: merges.size, day };
}

function nowTask(row: BoardRow): NowTask {
  const escalation = row.escalationIssueUrl || row.escalationTitle
    ? { ...(row.escalationTitle ? { title: row.escalationTitle } : {}), ...(row.escalationIssueUrl ? { issueUrl: row.escalationIssueUrl } : {}),
        ...(row.escalationUnverified ? { unverified: row.escalationUnverified } : {}), ...(row.escalationOpenedAt ? { openedAt: row.escalationOpenedAt } : {}) }
    : undefined;
  const t = row.workerTelemetry;
  return {
    taskId: row.taskId, title: row.title, status: row.status,
    // Public rows retain their legacy risk. Only ops rows omit private risk at the board boundary.
    risk: row.catalog === "ops" ? "withheld" : row.risk!,
    ...(row.catalog === "ops" ? { catalog: row.catalog, acceptance: row.acceptance } : {}),
    ...(row.lastActivityAt ? { lastActivityAt: row.lastActivityAt } : {}), ...(row.prUrl ? { prUrl: row.prUrl } : {}),
    ...(row.prNumber !== undefined ? { prNumber: row.prNumber } : {}), ...(row.phase ? { phase: row.phase } : {}),
    ...(row.startedAt ? { startedAt: row.startedAt } : {}),
    ...(row.needsHuman ? { needsHuman: row.needsHuman } : {}), ...(row.verifyHumanPending ? { verifyHumanPending: row.verifyHumanPending } : {}),
    ...(escalation ? { escalation } : {}),
    ...(t ? { worker: {
      ...(t.runId ? { runId: t.runId } : {}), ...(t.role ? { role: t.role } : {}),
      ...(t.provider ? { provider: t.provider } : {}),
      ...(t.servedModel ? { servedModel: t.servedModel } : {}),
      ...(t.requestedModel ? { requestedModel: t.requestedModel } : {}),
    } } : {}),
    ...(row.workerState ? { workerState: row.workerState } : {}),
    ...(row.workerState === "quiet" && row.workerStateSince ? { workerStateSince: row.workerStateSince } : {}),
    ...(row.processUnevidenced ? { processUnevidenced: true as const } : {}),
  };
}

/** Assembles one instance's body from the board snapshot and its side inputs. Pure. */
export function assembleNowView(input: {
  instance: string;
  snapshot: BoardSnapshot;
  rows: ReadonlyArray<Row>;
  plan: Plan;
  recent: ReturnType<typeof recentActivityEntries>;
  health: NowHealth;
  decisions: NowDecisionsData;
  nowMs: number;
  /** Each task's newest changed row time of any step, when the caller holds it already (the store's projection); else read off `rows`. */
  activity?: ReadonlyMap<string, string>;
}): NowViewData {
  const { snapshot } = input;
  const groups = groupNowBoard(snapshot.tasks);
  const shown = new Set([...groups.running, ...groups.needsYou, ...groups.blocked, ...groups.queued.slice(0, NOW_QUEUED_ROWS)]);
  const activity = input.activity ?? changedActivityByTask(input.rows);
  const tasks = byRecency(snapshot.tasks.filter((t) => shown.has(t.taskId)).map((t) => {
    const row: BoardRow = { ...t };
    const at = activity.get(t.taskId);
    if (at && row.catalog !== "ops") row.lastActivityAt = at;
    else delete row.lastActivityAt;
    return row;
  })).map(nowTask);
  return {
    instance: input.instance,
    board: {
      counts: { running: snapshot.counts.running, queued: snapshot.counts.queued, blocked: snapshot.counts.blocked },
      spendTodayUsd: snapshot.spend.spendTodayUsd,
      taskProjection: { complete: tasks.length === snapshot.tasks.length, returned: tasks.length, limit: NOW_QUEUED_ROWS, total: snapshot.tasks.length },
      tasks,
      groups,
      ...(snapshot.opsCatalog ? { opsCatalog: snapshot.opsCatalog.outcome === "ok"
        ? { outcome: "ok" as const, taskCount: snapshot.opsCatalog.taskCount }
        : { outcome: "unreadable" as const, reason: snapshot.opsCatalog.reason } } : {}),
    },
    prQueue: {
      complete: snapshot.prQueue.complete,
      ...(snapshot.prQueue.unavailableReason ? { unavailableReason: snapshot.prQueue.unavailableReason } : {}),
      rows: snapshot.prQueue.rows.map((r) => ({ prNumber: r.prNumber, prUrl: r.prUrl, title: r.title, ...(r.taskId ? { taskId: r.taskId } : {}), disposition: r.disposition, queueClass: r.queueClass, held: r.held, reviewState: r.reviewState })),
    },
    actions: nowActions(snapshot, input.rows),
    recent: {
      entries: input.recent.map((e) => ({
        ts: e.ts, verb: e.verb, taskId: e.taskId, title: e.title,
        ...(e.runId ? { runId: e.runId } : {}), ...(e.detail ? { detail: e.detail } : {}),
        ...(e.costUsd !== undefined ? { costUsd: e.costUsd } : {}),
        ...(e.numTurns !== undefined ? { numTurns: e.numTurns } : {}),
        ...(e.prUrl ? { prUrl: e.prUrl } : {}), ...(e.prNumber !== undefined ? { prNumber: e.prNumber } : {}),
        ...(e.eventKind ? { eventKind: e.eventKind } : {}), ...(e.eventAt ? { eventAt: e.eventAt } : {}),
        ...(e.workerRole ? { workerRole: e.workerRole } : {}), ...(e.provider ? { provider: e.provider } : {}),
        ...(e.requestedModel ? { requestedModel: e.requestedModel } : {}), ...(e.servedModel ? { servedModel: e.servedModel } : {}),
        ...(e.turnsSoFar !== undefined ? { turnsSoFar: e.turnsSoFar } : {}),
        ...(e.toolName ? { toolName: e.toolName } : {}), ...(e.toolReason ? { toolReason: e.toolReason } : {}),
        ...(e.toolStartedAt ? { toolStartedAt: e.toolStartedAt } : {}), ...(e.toolCompletedAt ? { toolCompletedAt: e.toolCompletedAt } : {}),
        ...(e.toolDurationMs !== undefined ? { toolDurationMs: e.toolDurationMs } : {}),
        ...(e.toolOutcome ? { toolOutcome: e.toolOutcome } : {}),
        ...(e.prTitle ? { prTitle: e.prTitle } : {}), ...(e.githubUnavailable ? { githubUnavailable: true as const } : {}),
      })),
      mergedToday: mergedTodayCount(input.rows, input.plan, input.nowMs),
    },
    health: input.health,
    ...input.decisions,
  };
}

export type NowShadowClassification = "legacy_horizon" | "bug";

/**
 * Where the view's board groups differ from the legacy /v1/status board's (the live file only). A task named
 * by a row older than the legacy horizon is `legacy_horizon` (operator ruling Q1); any other difference is a `bug`.
 */
export function nowBoardShadowDiff(
  view: Pick<NowViewData, "board">,
  legacy: Pick<BoardSnapshot, "tasks">,
  rows: ReadonlyArray<Row>,
  legacyHorizonTsMs: number,
): Array<{ taskId: string; view: string; legacy: string; classification: NowShadowClassification }> {
  const groupOf = (groups: NowGroups): Map<string, string> => {
    const out = new Map<string, string>();
    for (const [name, ids] of Object.entries(groups)) for (const id of ids) out.set(id, name);
    return out;
  };
  const mine = groupOf(view.board.groups);
  const theirs = groupOf(groupNowBoard(legacy.tasks));
  const older = rowsNamingTasksBefore(rows, legacyHorizonTsMs);
  const out: Array<{ taskId: string; view: string; legacy: string; classification: NowShadowClassification }> = [];
  for (const id of [...new Set([...mine.keys(), ...theirs.keys()])].sort()) {
    const a = mine.get(id) ?? "absent";
    const b = theirs.get(id) ?? "absent";
    if (a !== b) out.push({ taskId: id, view: a, legacy: b, classification: older.has(id) ? "legacy_horizon" : "bug" });
  }
  return out;
}

class NowViewError extends RmdError {
  constructor(message: string) {
    super("read-model", GENERIC_EXIT_CODE, message);
  }
}

function mtimeOf(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch (error) {
    // deliberate: an absent file reads as "never written", which the caller reports as a stale source.
    void error;
    return undefined;
  }
}

const NO_PACER = { wait(): void {}, recordResult(): void {} };

/** A task's nonblank `panel.question_answered` facts, by its task index, which keeps a row rotation dropped. */
function answerFacts(db: ReadModelDb): (taskId: string) => AnswerRecord[] {
  // The daemon's answerText decides; SQLite would return an array answer as its JSON text, so only a text answer is read.
  const text = (key: string) => `CASE json_type(body, '$.${key}') WHEN 'text' THEN json_extract(body, '$.${key}') END AS ${key}`;
  const query = db.prepare(`SELECT ts, ${text("answer")}, ${text("origin")}, ${text("answer_id")} FROM fact WHERE task_id = ? AND step = 'panel.question_answered'`);
  return (taskId) => answerRecords((query.all(taskId) as Array<Record<string, unknown>>).map((row) => ({ ...row, task: taskId })), taskId);
}

/** A task's newest answer fact time: the route ledgers one even when its store write failed. */
function answeredByFact(facts: (taskId: string) => AnswerRecord[]): (taskId: string) => string | undefined {
  return (taskId) => facts(taskId).reduce<string | undefined>((newest, fact) => newest === undefined || fact.ts > newest ? fact.ts : newest, undefined);
}

const asBatched = (r: BoardPrRest): BatchedPr => ({ number: r.number, url: r.url, state: r.state, headRefName: r.headRefName, headRefOid: r.headRefOid, body: r.body, ...(r.bodyCut ? { bodyCut: true } : {}), autoMergeRequest: r.autoMergeRequest, title: r.title });

/** What one parse of the closed/issues snapshot yields for a gateway, and the newest gateway built over it. */
interface ClosedHalf {
  closed: BatchedPr[];
  issues: BoardIssueRest[];
  present: boolean;
  digest: string;
  gateway?: { key: string; github: GitHub };
}

const sharedBoardSnapshots = createBoardSnapshotReader();
/** By the closed rows' own map: a minute's new observation time answers a new envelope around the same maps (W1-T18903). */
const closedHalves = new WeakMap<object, { issues: SharedBoardSnapshotRows["issues"]; half: ClosedHalf }>();
/** W1-T18903: a row the reader kept keeps its gateway form and its hash, so a changed file hashes only its changed rows. */
const batchedRows = new WeakMap<BoardPrRest, { row: BatchedPr; hash: string }>();
const batchedOnce = (source: BoardPrRest): { row: BatchedPr; hash: string } => {
  const held = batchedRows.get(source);
  if (held) return held;
  const row = asBatched(source);
  const made = { row, hash: createHash("sha1").update(JSON.stringify(row)).digest("hex") };
  batchedRows.set(source, made);
  return made;
};
/** An issue row is taken as it is, so only its hash is kept. */
const issueHashes = new WeakMap<BoardIssueRest, string>();
const issueHashOnce = (row: BoardIssueRest): string => {
  const held = issueHashes.get(row);
  if (held !== undefined) return held;
  const hash = createHash("sha1").update(JSON.stringify(row)).digest("hex");
  issueHashes.set(row, hash);
  return hash;
};

/** A gateway keeps the rows it was built over, so a reader that keeps one keeps its parse from being repeated. */
const gatewayRows = new WeakMap<GitHub, SharedBoardSnapshotRows>();
/** W1-T18665: gives back this thread's parsed board snapshots that no view keeps a gateway over. */
export const releaseBoardSnapshots = (): void => sharedBoardSnapshots.release();

function closedHalfOf(rows: SharedBoardSnapshotRows): ClosedHalf {
  const key = rows.closed ?? rows;
  const hit = closedHalves.get(key);
  if (hit && hit.issues === rows.issues) return hit.half;
  const batched = [...(rows.closed?.values() ?? [])].map(batchedOnce);
  const closed = batched.map((b) => b.row);
  const issues = [...(rows.issues?.values() ?? [])];
  const hash = createHash("sha1");
  for (const b of batched) hash.update(`${b.hash}\n`);
  hash.update("issues\n");
  for (const row of issues) hash.update(`${issueHashOnce(row)}\n`);
  const half: ClosedHalf = { closed, issues, present: rows.closed !== undefined, digest: hash.digest("hex") };
  closedHalves.set(key, { issues: rows.issues, half });
  return half;
}

/**
 * A gateway over the legacy gateway's persisted snapshot (ruling Q3): open PRs, closed PRs and issues, no GitHub read.
 * `generation` tracks file identities and the local main tip. `projectionKey` tracks their inputs to derivation.
 * The closed/issues file is parsed once per change and shared ({@link createBoardSnapshotReader}), and so is the
 * gateway while `content` holds: the open half's 60 s re-save rebuilt both on every build (E33).
 */
export function snapshotGithub(
  root: string, owner: string, repo: string, clock: Clock = systemClock,
  opts: { refuseIncomplete?: boolean; read?: (root: string, owner: string, repo: string) => SharedBoardSnapshotRows } = {},
): { github: GitHub; generation: string; content?: string; projectionKey?: string; source: Omit<ViewSource, "name">; unavailable?: string } {
  const rows = (opts.read ?? sharedBoardSnapshots)(root, owner, repo);
  const half = closedHalfOf(rows);
  const open = readOpenBoardSnapshot(root, owner, repo);
  const openRows = open.ok ? open.snapshot.rows.map(asBatched) : [];
  // An incomplete snapshot read as complete would say no PR ever merged; refused, the gateway reads failed instead.
  const unavailable = !opts.refuseIncomplete ? undefined : !open.ok ? open.reason : half.present ? undefined : "the board snapshot holds no closed pull requests";
  const content = createHash("sha1").update(`${JSON.stringify(openRows)}\n${half.digest}`).digest("hex").slice(0, 16);
  const checkout = process.cwd();
  const main = originMainOf(checkout);
  const key = `${root}\n${owner}/${repo}\n${content}\n${snapshotFileIdentity(changedFilesCachePath(root, owner, repo))}\n${unavailable ?? ""}\n${checkout}\n${main ?? ""}`;
  if (half.gateway?.key !== key) {
    const openNumbers = new Set(openRows.map((r) => r.number));
    const all = [...openRows, ...half.closed.filter((r) => !openNumbers.has(r.number))];
    const github = buildBatchedGithub(owner, repo, {
      ttlMs: Number.MAX_SAFE_INTEGER, pacer: NO_PACER,
      changedFilesCache: createChangedFilesCache(root, owner, repo, { clock, readOnly: true }),
      fetchAll: () => {
        if (unavailable !== undefined) throw new NowViewError(`github snapshot unavailable: ${unavailable}`);
        return all;
      },
      fetchAllIssues: () => half.issues.map((i) => ({ number: i.number, url: i.url, state: i.state, ...(i.title ? { title: i.title } : {}) })),
      exec: () => {
        throw new NowViewError("a snapshot gateway reads GitHub from the persisted snapshot only");
      },
    });
    half.gateway = { key, github };
  }
  gatewayRows.set(half.gateway.github, rows);
  const source = unavailable !== undefined ? { asOf: null, state: "unavailable" as const, reason: unavailable } : snapshotSource(open.ok ? open.snapshot.savedAt : null, open.ok ? undefined : open.reason, clock.now());
  return { github: half.gateway.github, generation: snapshotFileGeneration(root, owner, repo, main), content, projectionKey: key, source, ...(unavailable !== undefined ? { unavailable } : {}) };
}

/** A plan file's identity: its own mtime and its `tasks.d`'s. */
export function planStamp(path: string): string {
  return `${mtimeOf(path) ?? "-"}:${mtimeOf(join(dirname(path), "tasks.d")) ?? "-"}`;
}

/** The persisted snapshot's source, judged at `nowMs` from when its open half was last saved, or why it is unreadable. */
export function snapshotSource(savedAt: string | null, reason: string | undefined, nowMs: number): Omit<ViewSource, "name"> {
  if (savedAt === null) return { asOf: null, state: "stale", reason };
  const ageMs = nowMs - Date.parse(savedAt);
  return ageMs > NOW_GITHUB_STALE_MS ? { asOf: savedAt, state: "stale", reason: `open pull requests last saved ${Math.round(ageMs / 1000)} s ago` } : { asOf: savedAt, state: "fresh" };
}

function snapshotFileIdentity(path: string): string {
  try {
    const st = statSync(path);
    return `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch {
    // Missing/unreadable is an identity, not fresh evidence; snapshotGithub names the refusal.
    return "-";
  }
}

function snapshotFileGeneration(root: string, owner: string, repo: string, main: string | undefined): string {
  return [boardSnapshotPath(root, owner, repo), boardOpenSnapshotPath(root, owner, repo), changedFilesCachePath(root, owner, repo)].map(snapshotFileIdentity).concat(main ?? "-").join(":");
}

export function snapshotGeneration(root: string, owner: string, repo: string): string {
  return snapshotFileGeneration(root, owner, repo, originMainOf(process.cwd()));
}

export interface NowViewOptions {
  /** Private parent-owned reader; absent legacy callers retain their existing catalog binding. */
  catalogs?: BoardCatalogClient;
  instances: readonly NowInstance[];
  /** Defaults to the first instance (serve's own). */
  coreInstance?: string;
  /** The worker's `ledger:<i>` source judge; omitted, the body carries no ledger source. */
  ledgerSource?: (state: NowSlotState, now: number) => ViewSource;
  clock?: Clock;
  log?: (step: string, extra: Record<string, unknown>) => void;
  readPlan?: (instance: NowInstance) => Plan;
  github?: (instance: NowInstance) => ReturnType<typeof snapshotGithub>;
  /** Under the default `github`: the thread's shared, parse-once-per-change reader of the closed/issues snapshot. */
  readBoardSnapshot?: (root: string, owner: string, repo: string) => SharedBoardSnapshotRows;
  /** Seams under {@link defaultProbeHost}; production reads statfs, the live ledger and `gh api rate_limit`. */
  hostProbe?: {
    readLive?: (path: string) => ReadonlyArray<Record<string, unknown>>;
    rateLimit?: () => number | undefined;
    diskFree?: (path: string) => number | undefined;
  };
  /** Legacy grill-only injection seam; production reads all statuses so durable answers remain visible. */
  listGrilling?: (instance: NowInstance) => FeedbackEntry[];
  dependencyGates?: typeof nowDependencyVerificationGates;
  feedbackAgeObservation?: { roots: readonly FeedbackAgeRoot[]; window: FeedbackAgeEvidence["window"] };
  /** How far each instance's checkout is behind origin/main's plan; production reads git ({@link gitPlanBehind}). */
  planBehind?: (instance: NowInstance) => PlanBehind;
  readPinPolicy?: (instance: NowInstance) => PolicyValues;
  /** Fact rows one `board` step ingests at most (W1-T6014); the projection's default when omitted. */
  boardIngestChunkRows?: number;
  /** False: the board keeps its rows' parsed strings (W1-T6467's equality arm). */
  boardInternStrings?: boolean;
  /** W1-T9436's equality and census arms: further board projection options (`keepEveryRow`, `deriveFromRows`). */
  boardOptions?: Pick<BoardProjectionOptions, "keepEveryRow" | "deriveFromRows">;
  /** W1-T9436's census seam: the rows each build's readers walk, wrapped (a recording proxy per row). */
  wrapBoardRows?: (rows: ReadonlyArray<Row>) => ReadonlyArray<Row>;
}

/** How many plan-touching commits on origin/main a checkout lacks, and the oldest one's time; or why that is unknowable. */
export type PlanBehind = { commits: number; sinceMs?: number } | { reason: string };

function feedbackFileIdentities(path: string): string {
  try {
    return JSON.stringify(readdirSync(path).filter((name) => name.endsWith(".yaml")).sort().map((name) => {
      const s = statSync(join(path, name), { bigint: true });
      return [name, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.mode].map(String);
    }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return `missing: ${(error as Error).message}`;
    return `unreadable: ${(error as Error).message}`;
  }
}

/** A full sha, never an abbreviation: what `git rev-parse` prints, so a file answer is compared byte for byte. */
const isFullSha = (text: string): boolean => /^[0-9a-f]{40,64}$/.test(text);

function readRefFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    // deliberate: absent or unreadable means this layout does not hold the ref here; the caller spawns git.
    return undefined;
  }
}

/** A full ref's sha from the common dir's loose ref, else its packed-refs line (a loose ref wins, as in git). */
function refShaFromFiles(commonDir: string, ref: string): string | undefined {
  const loose = readRefFile(join(commonDir, ref))?.trim();
  if (loose !== undefined) return isFullSha(loose) ? loose : undefined;
  const packed = readRefFile(join(commonDir, "packed-refs"));
  return packed?.split("\n").find((line) => line.endsWith(` ${ref}`) && isFullSha(line.slice(0, line.indexOf(" "))))?.split(" ")[0];
}

function gitRefDirs(dir: string): { gitDir: string; commonDir: string } {
  const dotGit = join(dir, ".git");
  const pointer = readRefFile(dotGit);
  const gitDir = pointer?.startsWith("gitdir:") ? resolvePath(dir, pointer.slice("gitdir:".length).trim()) : dotGit;
  const common = readRefFile(join(gitDir, "commondir"));
  const commonDir = common === undefined ? gitDir : resolvePath(gitDir, common.trim());
  return { gitDir, commonDir };
}

function originMainOf(dir: string): string | undefined {
  return refShaFromFiles(gitRefDirs(dir).commonDir, "refs/remotes/origin/main");
}

/**
 * What `git -C <dir> rev-parse <base> origin/main` prints, read from the ref files with no spawn — `.git` (a
 * directory, or a linked worktree's `gitdir:` file), its `commondir`, the loose ref, then `packed-refs`; the
 * inbox's {@link "./inbox.js".readOriginMainSha} reads origin/main the same way. `base` is a full sha (a pinned
 * plan) or `HEAD` (direct, or one symbolic hop to a branch). Undefined for any other shape — the caller spawns.
 */
export function planHeadsFromRefFiles(dir: string, base: string): string | undefined {
  const { gitDir, commonDir } = gitRefDirs(dir);
  let left: string | undefined;
  if (isFullSha(base)) left = base;
  else if (base === "HEAD") {
    const head = readRefFile(join(gitDir, "HEAD"))?.trim();
    const symbolic = head?.startsWith("ref: ") ? head.slice("ref: ".length).trim() : undefined;
    left = symbolic === undefined ? (head !== undefined && isFullSha(head) ? head : undefined) : refShaFromFiles(commonDir, symbolic);
  }
  const main = left === undefined ? undefined : refShaFromFiles(commonDir, "refs/remotes/origin/main");
  return main === undefined ? undefined : `${left}\n${main}`;
}

/**
 * Compares the plan this thread serves with its origin/main. The pair of heads is read from the ref files
 * ({@link planHeadsFromRefFiles}); only a layout those cannot answer spawns `git rev-parse`. The commit log is
 * read only when the heads moved since `memo` last saw them, so an idle materialize spawns no git at all.
 * MEASURED 2026-10-06: the rev-parse ran on every read-model materialize, idle passes included (~7 ms each).
 * `base` is the commit the plan is pinned to when serve reloaded it in place (thread-plan.ts), else the
 * checkout's HEAD: a generation's working tree never moves, so HEAD read every plan merge after its boot
 * as behind while the pinned plan already held it (2026-10-06: 74 of 74 now reads stale over 8 reloads).
 */
export function gitPlanBehind(
  planPath: string,
  memo: { heads?: string; result?: PlanBehind } = {},
  git: (args: string[]) => string = (args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
  base: string = threadPlanPinnedRef(planPath) ?? "HEAD",
  readHeads: (dir: string, base: string) => string | undefined = planHeadsFromRefFiles,
): PlanBehind {
  const dir = dirname(dirname(planPath));
  try {
    const heads = readHeads(dir, base) ?? git(["-C", dir, "rev-parse", base, "origin/main"]).trim();
    if (memo.heads === heads && memo.result) return memo.result;
    const [head, main] = heads.split("\n");
    const paths = [relative(dir, planPath), relative(dir, join(dirname(planPath), "tasks.d"))];
    const times = head === main ? [] : git(["-C", dir, "log", "--format=%ct", `${head}..${main}`, "--", ...paths]).split("\n").filter(Boolean).map(Number);
    const result: PlanBehind = times.length === 0 ? { commits: 0 } : { commits: times.length, sinceMs: Math.min(...times) * 1000 };
    Object.assign(memo, { heads, result });
    return result;
  } catch (error) {
    return { reason: `cannot compare the plan's checkout with origin/main: ${String((error as Error).message).split("\n")[0]}` };
  }
}

/**
 * The `plan:<i>` source. A checkout as new as origin/main's plan is fresh as of now; one behind it is
 * as old as the oldest plan commit it lacks, which the budget table judges, so a checkout behind for
 * longer than {@link judgeSource}'s plan budget reads stale, phase `behind`.
 */
export function planSource(name: string, behind: PlanBehind, now: number): ViewSource {
  if ("reason" in behind) return judgeSource({ name, asOf: null, state: "unavailable", reason: behind.reason }, now);
  if (behind.sinceMs === undefined) return judgeSource({ name, asOf: fixedClock(now).iso(), state: "fresh" }, now);
  const reason = `plan ${behind.commits} merge${behind.commits === 1 ? "" : "s"} behind origin/main`;
  const judged = judgeSource({ name, asOf: fixedClock(behind.sinceMs).iso(), state: "fresh" }, now);
  return judged.state === "fresh" ? judged : { ...judged, reason };
}

/** The slice of the worker's per-instance state this view reads (structurally the worker's `ReadModelInstanceState`). */
export interface NowSlotState {
  instance: string;
  generation: number;
  lease: "held" | "elsewhere" | "none";
  failures: number;
  tickedAt?: number;
  newestTs: string | null;
  reason?: string;
}

export interface NowViewContext {
  now: number;
  /** `lease`: the writer lease the board projection persists behind; absent, it lives in memory only. */
  instances: ReadonlyArray<{ state: NowSlotState; db?: ReadModelDb; lease?: ReadModelLease }>;
  switches?: { views: Record<string, ViewSwitchMode> };
  /** W1-T12270: the first build after the worker stopped this unrevisited unit: built now, inside {@link NOW_REFRESH_MS} too. */
  resumed?: true;
}


/**
 * W1-T13826: another instance's plan, read as its own daemon reads it. A task of a different repository (the ops
 * catalog holds core tasks) may keep a depends_on id this plan does not hold; the instance's own tasks stay strict.
 */
export function nowInstancePlan(path: string, repo: string | undefined): Plan {
  return loadTargetPlanQuarantiningDuplicates(path, repo ?? "").plan;
}
/** The instance checkout's plan: core's is serve's own; another's is its managed clone under `<root>/repos/<name>`. */
export function nowPlanPath(instance: NowInstance): string | undefined {
  if (instance.planPath) return instance.planPath;
  const name = instance.repo?.split("/")[1];
  return name ? resolveRepoLayout(join(dirname(instance.ledgerDir), "repos", name)).planMonolith : undefined;
}

type OpsLedgerRead =
  | { kind: "byTask" | "byStep"; id: string }
  | { kind: "byTaskSteps"; id: string; steps: readonly string[] }
  | { kind: "latestTsMs" | "planOnlyFilingPrUrls" | "planOnlyReviewedHeads" };
type LedgerReads = Map<string, { read: OpsLedgerRead; digest: string }>;
interface OpsProjectionInput {
  stamp: string;
  ledger: LedgerReads;
  github: GithubReadLog;
}

interface HeldOpsProjection {
  stamp: string;
  ledger: LedgerReads;
  githubKeys: readonly string[];
  githubKey: string;
  gateway: GitHub;
  githubDigest: string;
  projection: StatusProjection;
}

function opsLedgerDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value, (_key, entry: unknown) =>
    entry instanceof Map || entry instanceof Set ? [...entry] : entry) ?? "undefined").digest("hex");
}

function readOpsLedger(index: LedgerIndex, read: OpsLedgerRead): unknown {
  switch (read.kind) {
    case "byTask":
    case "byStep":
      return index[read.kind].get(read.id);
    case "byTaskSteps":
      return index.byTaskSteps?.get(read.id, read.steps);
    default:
      return index[read.kind];
  }
}

function digestOpsRead(index: LedgerIndex, read: OpsLedgerRead, value: unknown): string {
  if (read.kind === "byTaskSteps" && index.appendSequenceOf && Array.isArray(value)) {
    return opsLedgerDigest(value.map((row) => [index.appendSequenceOf!(row), row]));
  }
  return opsLedgerDigest(value);
}

/** Holds only the last snapshot's private projections. Ledger reads use the board's bound fact index. */
function createOpsProjectionMemo() {
  let held = new Map<string, HeldOpsProjection>();
  let lastNow = Number.NEGATIVE_INFINITY;
  return (deps: BoardDeps, catalog: BoardCatalogContext, githubKey: string, gateway: GitHub) => {
    const plan = catalog.plan ?? deps.plan;
    const index = deps.ledgerIndex;
    if (index === undefined || catalog.opsIds.size === 0) {
      held.clear();
      return projectPlan(plan, deps);
    }
    const now = (deps.now ?? Date.now)();
    const next = new Map<string, HeldOpsProjection>();
    const digests = new Map<string, string>();
    let recording: OpsProjectionInput | undefined;
    let view: ReturnType<typeof githubViewOf> | undefined;
    const githubView = () => (view ??= githubViewOf(deps.github, githubKey));
    const observe = <T>(read: OpsLedgerRead, value: T): T => {
      if (!recording) return value;
      const key = JSON.stringify(read);
      if (!recording.ledger.has(key)) {
        const digest = digests.get(key) ?? digestOpsRead(index, read, value);
        digests.set(key, digest);
        recording.ledger.set(key, { read, digest });
      }
      return value;
    };
    const ledgerIndex: LedgerIndex = {
      rows: index.rows,
      byTask: { get: (id) => observe({ kind: "byTask", id }, index.byTask.get(id)) },
      byStep: { get: (id) => observe({ kind: "byStep", id }, index.byStep.get(id)) },
      ...(index.byTaskSteps ? { byTaskSteps: { get: (id, steps) =>
        observe({ kind: "byTaskSteps", id, steps }, index.byTaskSteps!.get(id, steps)) } } : {}),
      appendSequenceOf: index.appendSequenceOf,
      get latestTsMs() { return observe({ kind: "latestTsMs" }, index.latestTsMs); },
      get planOnlyFilingPrUrls() { return observe({ kind: "planOnlyFilingPrUrls" }, index.planOnlyFilingPrUrls); },
      get planOnlyReviewedHeads() { return observe({ kind: "planOnlyReviewedHeads" }, index.planOnlyReviewedHeads); },
    };
    // A restoration can depend on another shard which names the reverted task in plan_refs.
    const restorers = new Map<string, Task[]>();
    for (const task of plan.tasks) {
      for (const id of task.plan_refs ?? []) {
        const tasks = restorers.get(id) ?? [];
        tasks.push(task);
        restorers.set(id, tasks);
      }
    }
    const projections = projectPlan(plan, {
      ...deps,
      github: recordingGithub(deps.github, () => recording?.github),
      ledgerIndex,
      afterProjectTask: (task, projection) => {
        const inputs = recording;
        recording = undefined;
        deps.afterProjectTask?.(task, projection);
        // Live runs, blocked latches and refusal amendments can change without a ledger append.
        if (!inputs || projectionAgesWithTheClock(projection) || projection.indeterminate ||
            projection.independentFailureBlocked || projection.categorizedRefusalRejoin) return;
        const digest = githubDigest(githubView(), task.id, task, projection, inputs.github.answers);
        next.set(task.id, { stamp: inputs.stamp, ledger: inputs.ledger, githubKeys: inputs.github.keys,
          githubKey, gateway, githubDigest: digest, projection });
      },
      reuseProjection: (task, inputs) => {
        if (!catalog.opsIds.has(task.id)) return deps.reuseProjection?.(task, inputs);
        const { sourcePath: _label, ...content } = task;
        const stamp = opsLedgerDigest([content, restorers.get(task.id), inputs.readCreditStore?.()[task.id],
          inputs.proseNamedTaskIds?.get(task.id),
          inputs.creditOverrideRows?.().filter((row) => row.task === task.id)]);
        const previous = held.get(task.id);
        if (now >= lastNow && previous?.stamp === stamp && [...previous.ledger].every(([key, { read, digest }]) => {
          const current = digests.get(key) ?? digestOpsRead(index, read, readOpsLedger(index, read));
          digests.set(key, current);
          return current === digest;
        })) {
          const sameGateway = previous.githubKey === githubKey && previous.gateway === gateway;
          const digest = sameGateway ? previous.githubDigest : githubDigest(
            githubView(), task.id, task, previous.projection, previous.githubKeys.map((key) => githubView().answer(key)),
          );
          if (digest === previous.githubDigest) {
            next.set(task.id, sameGateway ? previous : { ...previous, githubKey, gateway });
            return previous.projection;
          }
        }
        recording = { stamp, ledger: new Map(), github: { keys: [], answers: [] } };
        return undefined;
      },
    });
    held = next;
    lastNow = now;
    return projections;
  };
}

interface Held {
  db: ReadModelDb;
  board: BoardProjection;
  opsMemo: ReturnType<typeof createOpsProjectionMemo>;
  recent: RecentActivityCache;
  /** The build whose board stage is ingesting: the recent feed classifies each row with its plan and gateway. */
  feed?: BoardDeps;
  generation: number;
  planKey: string;
  githubKey: string;
  gateway: ReturnType<typeof snapshotGithub>;
  at: number;
  probe?: NowHostProbe;
  healthAt: number;
  decisionsKey: string;
  nextSnoozeWakeAt?: number;
}

/** What one assembled body was built from, so the shadow's legacy side reads that body's inputs and not a later build's. */
interface Shown {
  catalog?: BoardCatalogContext;
  plan: Plan;
  planKey: string;
  gateway: ReturnType<typeof snapshotGithub>;
  probe: NowHostProbe;
  /** When the build began: a rotation cut after it moved rows the live file then held. */
  builtMs: number;
  members: Record<string, string[]>;
  /** The rows the body's `spendTodayUsd` added. */
  spend: Array<[string, number]>;
  /** Each task's time the body's groups sorted it by. */
  sortedBy: Map<string, string | undefined>;
  /** Each queued pull request's `sweep.disposed` row the body's disposition came from. */
  disposedAt: Map<number, string | undefined>;
  /** The credit store and overrides the board projection read: files, so legacy replays them rather than reading later ones. */
  credit: ReturnType<BoardProjection["creditRead"]>;
}

const dayCostMemo = new WeakMap<ReadonlyArray<Record<string, unknown>>, { generation: number; dayStartMs: number; rows: Array<[string, number]> }>();
let dayCostScans = 0;

/** How many day-cost scans this process has run: the W1-T6253 tests' counting seam. */
export function dayCostScanCount(): number {
  return dayCostScans;
}

/** The day's cost rows `computeGlanceSpend` adds into `spendTodayUsd`. W1-T6253: a rows array whose owner registers a
 *  generation is scanned once per (generation, UTC day); any other array is scanned on every call. */
const dayCostRows = (rows: ReadonlyArray<Record<string, unknown>>, nowMs: number): Array<[string, number]> => {
  const window = utcDayWindowMs(nowMs);
  const generation = ledgerGenerationOf(rows);
  const held = generation === undefined ? undefined : dayCostMemo.get(rows);
  if (held && held.generation === generation && held.dayStartMs === window[0]) return held.rows.slice();
  dayCostScans++;
  const scanned = windowCostRows(rows, ...window);
  if (generation !== undefined) dayCostMemo.set(rows, { generation, dayStartMs: window[0], rows: scanned });
  return scanned.slice();
};

/** The legacy side of one shadow sample (view-shadow.ts): what /now shows today, in the view's shape. */
export interface NowShadowLegacy {
  data: NowViewData;
  asOfMs: number;
  /** The live file's oldest row: GET /v1/status sees nothing older (ruling Q1's legacy horizon). */
  horizonMs?: number;
  members: Record<string, { legacy: string[]; view: string[] }>;
  sums: Record<string, ShadowSum>;
  /** The task window's paths, computed only from the board groups. */
  derived: Record<string, string[]>;
  rows: LegacyRows;
  orderRows: LegacyRows;
  sortKeys: Record<string, Record<string, ShadowLatest>>;
  from: Record<string, ShadowLatest>;
  inputs: { plan: string; probeAt: string; builtAt: string; windows: Record<"board" | "probe" | "spend", LegacyWindowRead> };
}

/**
 * How far before its build legacy's board and PR queue read rotations. A disposition is decided by each
 * pull request's newest `sweep.disposed`, and rotation archives every unacted one while keeping an older
 * acted one live (PR #8495, 23:36Z). MEASURED on core 2026-10-02: the gap between one PR's rows is p50
 * 7.8 min and p90 47 min; an hour is 9 rotations, 2.7 MB, 3,055 rows. An older row is legacy_horizon.
 */
export const NOW_LEGACY_ROW_WINDOW_MS = 60 * 60_000;

/** What one window of legacy's read covered: from when, the rotations it opened, and any it could not read. */
export interface LegacyWindowRead {
  from: string;
  rotations: string[];
  unread: string[];
}

const UNOPENED = { rows: [], torn: 0, tornLines: [] };

/**
 * Every row the live file held at some instant in `[fromMs, toMs]`, stamped no later than `toMs`, each once
 * and in time order. A rotation holds only rows the live file held until its cut, so the live file and the
 * rotations cut after `fromMs` are that set; an earlier one is not opened. Rows are deduped by their exact
 * line, as the projector keys them, so a row in both rotation forms counts once.
 */
function ledgerRowsOver(ledgerDir: string, window: { fromMs: number; toMs: number }, live: ReadonlyArray<Row>, memo: LedgerRotationMemoPass): { rows: Row[]; read: LegacyWindowRead } {
  const rotations: string[] = [];
  const union = readLedgerUnionRecordsSync(ledgerDir, {
    readLiveRecords: () => live,
    rotationRecords: (entry, parse) => {
      if (Date.parse(rotationStampIso(basename(entry.path)) ?? "") <= window.fromMs) return UNOPENED;
      rotations.push(basename(entry.path));
      return memo.rotationRecords(entry, parse);
    },
  });
  const at = (row: Row): string => (typeof row.ts === "string" ? row.ts : "");
  const rows = (union.rows as Row[]).filter((row) => !(Date.parse(at(row)) > window.toMs)).sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0));
  return { rows, read: { from: fixedClock(window.fromMs).iso(), rotations, unread: union.unread.map((path) => basename(path)) } };
}


/**
 * W1-T13476: of the `github_app.token_refresh_failed` and `github_app.token_refreshed` rows, keeps only the one
 * status-board's `deriveOperatorItems` picks for each step. A refreshed row with a non-string, missing or empty `ts`
 * leaves its scan state unset, so the next refreshed row replaces it. Every other row passes unchanged and in order.
 * The token fallback reads only those two rows, and site's rotations
 * held 3.4 M failed refreshes from 2026-11-10, so one decisions build parsed 774 MB of gate digests (34.7 s).
 */
export function keepNewestTokenRefreshRows<R extends Record<string, unknown>>(rows: R[]): R[] {
  const newest = new Map<unknown, R>();
  for (const row of rows) {
    if (row.step !== TOKEN_REFRESH_FAILED_STEP && row.step !== TOKEN_REFRESHED_STEP) continue;
    const held = newest.get(row.step);
    const heldTs = typeof held?.ts === "string" ? held.ts : undefined;
    const rowTs = typeof row.ts === "string" ? row.ts : undefined;
    if (!held || (row.step === TOKEN_REFRESHED_STEP && !heldTs) || tsIsNewer(rowTs, heldTs)) newest.set(row.step, row);
  }
  if (newest.size === 0) return rows;
  const kept = new Set(newest.values());
  return rows.filter((row) => (row.step !== TOKEN_REFRESH_FAILED_STEP && row.step !== TOKEN_REFRESHED_STEP) || kept.has(row));
}
/** status-board's `isNewer`: an unparseable `a` is never newer; an unparseable `b` makes any parseable `a` newer. */
const tsIsNewer = (a: unknown, b: unknown): boolean => {
  const pa = typeof a === "string" ? Date.parse(a) : Number.NaN;
  if (!Number.isFinite(pa)) return false;
  const pb = typeof b === "string" ? Date.parse(b) : Number.NaN;
  return !Number.isFinite(pb) || pa > pb;
};
/** The `now` view as the read-model worker materializes it: one body per instance, keyed `instance=<name>`. */
/** W1-T18973: whether the next build of this instance's board has a long read of facts ahead: other code saved it, or its last
 *  load ended partway (W1-T20493). */
export const nowBoardIsOld = (db: ReadModelDb): boolean => savedBoardIsOld(db, savedRecentActivity.code()) || savedBoardTrails(db);

export function createNowView(opts: NowViewOptions): {
  name: string;
  version: number;
  materialize(ctx: NowViewContext): Array<{ key: string; data: NowViewData; sources: ViewSource[] }>;
  prepare(ctx: NowViewContext, more: () => boolean): boolean;
  stages(ctx: NowViewContext): Record<string, number> | undefined;
  legacy(key: string, now: number, view: unknown): NowShadowLegacy | undefined;
  /** W1-T18574: saves each held board's fold, for the lane that is about to sleep. */
  save(): void;
  /** W1-T9403: each held board projection, by instance: the rows it keeps and their source bytes. */
  heldSizes(): Record<string, { rows: number; keptBytes?: number; entries?: number; bytes?: number; unsized?: string; unit?: string; bytes_basis?: string }>;
  perInstance: true;
  readPaced: true;
} {
  const clock = opts.clock ?? systemClock;
  const holds = createViewHoldBook();
  const log = opts.log ?? (() => {});
  const core = opts.coreInstance ?? opts.instances[0]?.name;
  const byName = new Map(opts.instances.map((i) => [i.name, i]));
  const held = new Map<string, Held>();
  /** Keyed by the very `data` object a body published: a build in flight advances `held`, never a published body's inputs. */
  const shown = new WeakMap<NowViewData, Shown>();
  /** Per instance, the rotations legacy's windows read, each parsed once: a sample reads only the live file and any new cut. */
  const legacyMemos = new Map<string, { rows: LedgerRotationMemo; costs: LedgerRotationMemo }>();
  const retentionReported = new Map<string, string>();
  const planCache = new Map<string, { key: string; plan: Plan }>();
  const readPlan = opts.readPlan ?? ((instance: NowInstance): Plan => {
    const path = nowPlanPath(instance);
    if (!path) throw new NowViewError(`instance ${instance.name} names no repository, so it has no plan`);
    return instance.name === core ? threadPlan(path) : nowInstancePlan(path, instance.repo);
  });
  const planKey = (instance: NowInstance): string => {
    const path = nowPlanPath(instance);
    const publicKey = path ? planStamp(path) + threadPlanPin(path) : "none";
    const revision = opts.catalogs?.revision(instance.ledgerDir);
    return revision && revision !== "off" ? `${publicKey}:ops:${revision}` : publicKey;
  };
  const github = opts.github ?? ((instance: NowInstance) => {
    const [owner, repo] = (instance.repo ?? "/").split("/");
    return snapshotGithub(dirname(instance.ledgerDir), owner!, repo!, clock, opts.readBoardSnapshot ? { read: opts.readBoardSnapshot } : {});
  });
  const githubKey = (instance: NowInstance): string => {
    if (opts.github) return "injected";
    const [owner, repo] = (instance.repo ?? "/").split("/");
    return snapshotGeneration(dirname(instance.ledgerDir), owner!, repo!);
  };
  const probeHost = (instance: NowInstance, isCore: boolean): NowHostProbe => defaultProbeHost(instance, isCore, clock, opts.hostProbe);
  const listGrilling = opts.listGrilling ?? ((instance: NowInstance) => listFeedback(instance.feedbackRoot!));
  const dependencyGates = opts.dependencyGates ?? nowDependencyVerificationGates;
  const feedbackListings = new Map<string, { key: string; entries: FeedbackEntry[] }>();
  const reconciledFeedback = new Map<string, { key: string; entries: FeedbackEntry[] }>();
  const dependencySources = new Map<string, { db: ReadModelDb; key: string; sources: HumanGateSource[] }>();
  // W1-T13940: each instance's shared answer evidence, read from where the last build stopped.
  const answerEvidence = new Map<string, () => SharedAnswerEvidence>();
  const feedbackKey = (instance: NowInstance): string => instance.name === core && instance.feedbackRoot
    ? JSON.stringify([feedbackFileIdentities(feedbackDir(instance.feedbackRoot)), feedbackFileIdentities(queuedFeedbackDir(dirname(instance.ledgerDir)))]) : "none";
  const feedbackAge = opts.feedbackAgeObservation ? measureFeedbackAge(opts.feedbackAgeObservation.roots, opts.feedbackAgeObservation.window) : undefined;
  /** Core's feedback dir and question store, so an answer landing in either re-materializes at once. NOT the
   *  live ledger's mtime: every ledger row the pin and reviewer gates read already advances the projector
   *  generation `step` keys on, so the mtime only added serve's own diagnostic rows as a rebuild cause. */
  const decisionsKey = (instance: NowInstance, feedback: string): string => {
    const path = nowPlanPath(instance);
    const root = path ? dirname(dirname(path)) : undefined;
    const stateRoot = dirname(instance.ledgerDir);
    const answers = mtimeOf(sharedAnswersPath(join(instance.ledgerDir, LEDGER_FILENAME))) ?? "-";
    const stores = `${instance.name === core && instance.feedbackRoot ? `${feedback}:${mtimeOf(questionStorePath(instance.feedbackRoot)) ?? "-"}` : "none"}:${answers}`;
    const markers = [deployImageManualPath, deployAutoPath, deployMarkerPath].map((path) => mtimeOf(path(stateRoot)) ?? "-").join(":");
    return `${stores}:${root ? `${mtimeOf(ratificationsPath(root)) ?? "-"}:${mtimeOf(policyPath(root)) ?? "-"}` : "none"}:${markers}`;
  };
  /** Bump this version whenever the pin/reviewer or operator step set changes. */
  const gateReducerVersion = "2";
  const isPinReviewerRow = (row: Record<string, unknown>): boolean => row.step === "rung.unratified" || row.step === "daemon.boot" ||
    row.step === "daemon.freshness_not_stale" || row.step === "review.post_refused" || typeof row.step === "string" && row.step.startsWith("review.stale_reviewer_");
  const operatorSteps = /cost\.anomaly|daemon\.image_drift|daemon\.boot|github_app\.token_refresh/;
  const isOperatorRow = (row: Record<string, unknown>): boolean => typeof row.step === "string" && operatorSteps.test(row.step);
  const gateLinePattern = /rung\.unratified|daemon\.boot|daemon\.freshness_not_stale|review\.post_refused|review\.stale_reviewer_|cost\.anomaly|daemon\.image_drift|github_app\.token_refresh/;
  const reduceGateRows = (rows: Array<Record<string, unknown>>) => keepNewestTokenRefreshRows(rows.filter((row) => isPinReviewerRow(row) || isOperatorRow(row)));
  /** W1-T16514: the rotation bytes a build's day-spend and gate reads share, so a cold build reads each archive once;
   *  released when its decisions stage ends. A rotation is immutable once named; the live file and digests pass through. */
  const rotationBytes = new Map<string, Buffer>();
  const rotationFs: typeof realLedgerFs = { ...realLedgerFs, readFileSync: (path) => {
    if (rotationStampIso(basename(path)) === undefined || path.endsWith(".json")) return realLedgerFs.readFileSync(path);
    const bytes = rotationBytes.get(path) ?? realLedgerFs.readFileSync(path);
    rotationBytes.set(path, bytes);
    return bytes;
  } };
  /** W1-T16514: today's cost rows from every rotation of the day, as GET /v1/status and the cost governor read them (the
   *  board's rows are only what the projector has ingested). It takes their holder, so it shares their rotation digests. */
  const dayRows = createLedgerDayRowsReader(LEDGER_DAY_ROWS_HOLDER, rotationFs);
  const gateMemos = new Map<string, ReturnType<typeof createLedgerRotationMemo>>();
  const gateRows = new Map<string, Array<Record<string, unknown>>>();
  /** The gate rows of one decisions build: complete, or the last complete read's rows with `complete: false`. */
  const gateLedger = (instance: NowInstance): { complete: boolean; rows: Array<Record<string, unknown>> } => {
    const memo = gateMemos.get(instance.name) ?? createLedgerRotationMemo(reduceGateRows, { holder: "now.gate" });
    gateMemos.set(instance.name, memo);
    const pass = memo.pass({ parseMissing: true });
    const digests = ledgerRotationDigests(instance.ledgerDir, reduceGateRows, { holder: "now.gate", reducerVersion: gateReducerVersion }, rotationFs);
    const read = readLedgerUnionRecordsSync(instance.ledgerDir, { refuseIncomplete: true, pattern: gateLinePattern,
      rotationRecords: (entry, parse) => pass.rotationRecords(entry, () => {
        const archived = digests.rotationRecords(entry, parse);
        const tornLines = archived.tornLines.filter((line) => gateLinePattern.test(line));
        return { ...archived, torn: tornLines.length, tornLines };
      }) }, rotationFs);
    pass.complete();
    // W1-T14341: a row only when the digests did something; a build the memo answered would log itself into the ledger it reads.
    const counts = digests.counts();
    if (counts.hits + counts.parsed + counts.writeFailed + counts.pruned > 0) log("read_model.now_gate_digests", { instance: instance.name, ...counts });
    const complete = read.ok && read.liveFileRead && read.torn === 0 && read.unclassified.length === 0;
    const rows = keepNewestTokenRefreshRows(read.rows);
    if (complete) {
      gateRows.set(instance.name, rows);
      holds.account(`now:gate-rows@${instance.name}`, rows, rows.length, "rows");
    }
    return { complete, rows: complete ? rows : gateRows.get(instance.name) ?? rows };
  };
  const pinReviewerSources = (instance: NowInstance, nowMs: number, ledger: { complete: boolean; rows: Array<Record<string, unknown>> }): HumanGateSource[] => {
    const complete = ledger.complete;
    let pins: Ratifications | undefined;
    let policy: PolicyValues | undefined;
    let pinReason: string | undefined;
    const path = nowPlanPath(instance);
    try {
      if (!path) throw new NowViewError("instance names no repository for ratification pins");
      const root = dirname(dirname(path));
      const pinPath = ratificationsPath(root);
      try {
        const raw: unknown = parseYaml(readFileSync(pinPath, "utf8"));
        if (!Array.isArray(raw) || raw.some((entry) => !entry || typeof entry.rung !== "string" || typeof entry.operationHash !== "string")) {
          throw new NowViewError("ratification pin table has unreadable rows");
        }
        pins = new Map(raw.map((entry) => [entry.rung, {
          rung: entry.rung, operationHash: entry.operationHash,
          ratifiedAt: typeof entry.ratifiedAt === "string" ? entry.ratifiedAt : "",
          ratifiedBy: typeof entry.ratifiedBy === "string" ? entry.ratifiedBy : "",
        }]));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        pins = new Map();
      }
      policy = opts.readPinPolicy ? opts.readPinPolicy(instance) : loadPolicy(policyPath(root)).values;
    } catch (error) {
      const reason = `cannot read current ratification source: ${String((error as Error).message)}`;
      pinReason = reason;
    }
    return projectPinReviewerGates({ instance: instance.name, state: complete ? "complete" : "partial",
      ...(!complete ? { reason: "pin/reviewer ledger source is missing, unreadable or incomplete" } : {}),
      rows: ledger.rows.filter(isPinReviewerRow), pins, policy, pinReason,
      nowMs, freshnessBudgetMs: NOW_DAEMON_SILENT_MS });
  };
  /** W1-T5374: NEEDS ME's operator items through status-board's own producers, classified by their real action route. */
  const operatorItemsOf = (instance: NowInstance, nowMs: number, ledger: { complete: boolean; rows: Array<Record<string, unknown>> }): OperatorItemProjection => {
    const complete = ledger.complete;
    const rows = ledger.rows.filter(isOperatorRow);
    const stateRoot = dirname(instance.ledgerDir);
    const unreadable: string[] = [];
    const present = (path: string): boolean | undefined => {
      try {
        statSync(path);
        return true;
      } catch (error) {
        // ENOENT is the marker's real absence; any other failure is unknown, named, and never read as absent.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        const reason = `${basename(path)}: ${(error as Error).message}`;
        unreadable.push(reason);
        return undefined;
      }
    };
    const deploy: DeployMarkerReading = { imageRecycleManual: present(deployImageManualPath(stateRoot)),
      autoMode: present(deployAutoPath(stateRoot)), requested: present(deployMarkerPath(stateRoot)) };
    if (unreadable.length > 0) deploy.reason = unreadable.join("; ");
    return projectOperatorItemGates({ instance: instance.name, state: complete ? "complete" : "partial",
      ...(!complete ? { reason: "operator-item ledger source is missing, unreadable or incomplete" } : {}),
      items: { ...deriveOperatorItems(rows, undefined), uncreditedBuilds: undefined },
      uncreditedReason: "the now view's board snapshot does not read uncredited builds; rmd status renders them",
      bootTimes: rows.flatMap((row) => row.step === "daemon.boot" && typeof row.ts === "string" ? [row.ts] : []),
      deploy, nowMs, freshnessBudgetMs: NOW_DAEMON_SILENT_MS });
  };
  /** One instance's open decisions: grill and task questions from core's stores, escalations from its own board. */
  const decisionsOf = (instance: NowInstance, db: ReadModelDb, snapshot: BoardSnapshot, rows: ReadonlyArray<Row>, index: LedgerIndex, now: number, statusGithub: GitHub, plan: Plan | undefined, keys: NowBuild["keys"], generation: number, catalog?: BoardCatalogContext): NowDecisionsData => {
    const reasons: NonNullable<NowViewData["decisionsReasons"]> = {};
    const lap = decisionsLap(instance.name);
    const handled = index.byStep.get("panel.escalation_marked_handled") ?? [];
    const openIssues = new Set(snapshot.tasks.filter((task) => task.needsHuman).map((task) => task.escalationIssueUrl));
    const earliestSnooze = handled.reduce((earliest, row) => {
      if (row.disposition !== "snoozed_until" || typeof row.issue_url !== "string" || !openIssues.has(row.issue_url)
        || typeof row.snoozed_until !== "string" || !(Date.parse(row.snoozed_until) > now) || typeof row.ts !== "string") return earliest;
      const at = Date.parse(row.ts);
      return Number.isFinite(at) ? Math.min(earliest, at) : earliest;
    }, Infinity);
    // Dedup observations are identity-only in the projector. Read them from the ledger since an active snooze.
    const deduped = Number.isFinite(earliestSnooze) ? readLedgerUnionRecordsSync(instance.ledgerDir, {
      since: fixedClock(earliestSnooze).iso(), step: "escalation.deduped", pattern: /escalation\.deduped/,
      where: (row) => typeof row.issue_url === "string" && openIssues.has(row.issue_url),
    }, rotationFs).rows : [];
    const snoozeRows = [...handled, ...(index.byStep.get("escalation.issue_opened") ?? []), ...deduped];
    const snoozed: SnoozedEscalation[] = [];
    const all = escalationDecisions(instance.name, snapshot.tasks, escalationClasses(rows), instance.name === core,
      { rows: snoozeRows, nowMs: now, snoozed });
    const feedbackLap = decisionsLap(instance.name, "feedback");
    let feedbackEntries: FeedbackEntry[] = [];
    let storeLines: readonly unknown[] = [];
    let storeSkipped: string | undefined;
    const facts = answerFacts(db);
    const factAnswer = answeredByFact(facts);
    // The held list decides from the evidence the daemon's dispatch check decides from, never a checkout path.
    // Only a held candidate needs that evidence, so an instance with none attests its empty held list.
    const heldCandidates = ((catalog?.plan ?? plan)?.tasks ?? []).some((task) => task.needs_input !== undefined && task.status === "queued");
    const ledgerPath = join(instance.ledgerDir, LEDGER_FILENAME);
    if (heldCandidates && !answerEvidence.has(ledgerPath)) answerEvidence.set(ledgerPath, sharedAnswerEvidence(ledgerPath));
    const evidence: SharedAnswerEvidence = heldCandidates ? answerEvidence.get(ledgerPath)!() : { lines: [], rows: () => [] };
    if (instance.name !== core) {
      reasons.grill = "feedback questions live in core only";
      reasons.task_question = "the question store core answers is core's own";
    } else if (!instance.feedbackRoot) {
      reasons.grill = reasons.task_question = "no feedback root is configured";
    } else {
      try {
        // W1-T5730: the landing queue overlays the checkout, so a queued answer leaves the list and a queue-only grill joins it.
        const cached = feedbackListings.get(instance.name);
        let listed = cached?.key === keys.feedback ? cached.entries : listGrilling(instance);
        feedbackLap("list");
        if (cached?.key !== keys.feedback) {
          try {
            listed = overlayQueuedFeedbackEntries(listed, dirname(instance.ledgerDir));
            feedbackListings.set(instance.name, { key: keys.feedback, entries: listed });
          } catch (error) {
            const reason = `the landing queue is unreadable, so queued feedback is not shown: ${(error as Error).message}`;
            reasons.grill = reason;
          }
        }
        feedbackLap("overlay");
        const key = JSON.stringify([keys.feedback, keys.github]);
        const reconciled = reconciledFeedback.get(instance.name);
        feedbackEntries = !reasons.grill && reconciled?.key === key ? reconciled.entries : projectReconciledFeedback(listed, statusGithub);
        if (!reasons.grill) reconciledFeedback.set(instance.name, { key, entries: feedbackEntries });
        feedbackLap("reconcile");
        all.push(...grillDecisions(instance.name, feedbackEntries));
      } catch (error) {
        reasons.grill = `the feedback store is unreadable: ${(error as Error).message}`;
      }
      const store = readQuestionStore(instance.feedbackRoot);
      if ("reason" in store) reasons.task_question = store.reason;
      else {
        storeLines = store.lines;
        if (store.skipped) storeSkipped = `the question store has ${store.skipped} malformed line(s)`;
      }
    }
    // A held task is one decision carrying its plan question, on every instance whose plan is loaded; its store QUESTION lines fold into it.
    // The daemon holds over the combined plan: an ops-catalog task is held too, its question kept private.
    // Answered from the live rows, the published answers, the indexed facts and serve's store; an answer the daemon cannot see is published.
    let publishFailed: string | undefined;
    const answered = (taskId: string): boolean => {
      const live = [...answerRecords(evidence.rows(taskId), taskId), ...answerRecords(evidence.lines, taskId)];
      const own = [...facts(taskId), ...answerRecords(instance.name === core ? storeLines : [], taskId)];
      if (evidence.answersUnreadable === undefined && evidence.ledgerUnreadable === undefined) publishFailed ??= publishAnswers(ledgerPath, own, [...live]);
      return live.length + own.length > 0;
    };
    const held = heldTaskDecisions(instance.name, (catalog?.plan ?? plan)?.tasks ?? [], answered, catalog?.opsIds, instance.name === core);
    // A failed publish leaves dispatch holding a task the Inbox counts as answered, so the held list is partial.
    const heldPartial = [evidence.partial, publishFailed].filter((reason) => reason !== undefined).join("; ") || undefined;
    const heldIds = new Set(held.map((decision) => decision.taskId));
    if (instance.name === core && instance.feedbackRoot && !reasons.task_question) {
      all.push(...taskQuestionDecisions(instance.name, storeLines as QuestionStoreLine[], factAnswer, snapshot.tasks).filter((decision) => !heldIds.has(decision.taskId)));
    }
    all.push(...held);
    lap("feedback");
    const escalationUnknown = snapshot.github_unreachable || !snapshot.prQueue.complete || snapshot.tasks.some((task) => task.escalationUnverified);
    const sources: HumanGateSource[] = [{
      name: "escalations", instance: instance.name, state: escalationUnknown ? "partial" : "complete",
      ...(escalationUnknown ? { reason: "GitHub escalation state could not be completely verified" } : {}),
      gates: all.filter((decision) => decision.kind === "escalation" || decision.kind === "manual_approval").map(decisionGate),
    }];
    if (instance.name === core) {
      const feedback = projectFeedbackGates({ instance: instance.name, entries: feedbackEntries, now, rows, age: feedbackAge, unavailableReason: reasons.grill });
      sources.push(feedback);
      // The question reader counts the malformed lines it skips: complete only when it skipped none.
      const partial = reasons.task_question ?? storeSkipped ?? heldPartial ?? ((catalog?.plan ?? plan) ? undefined : "no plan was read, so held tasks are unknown");
      sources.push({ name: "task-questions", instance: instance.name, state: reasons.task_question ? "unavailable" : partial ? "partial" : "complete",
        ...(partial ? { reason: partial } : {}),
        gates: all.filter((decision) => decision.kind === "task_question").map(decisionGate) });
    } else if (plan) {
      sources.push({ name: "held-tasks", instance: instance.name, state: heldPartial ? "partial" : "complete",
        ...(heldPartial ? { reason: heldPartial } : {}), gates: held.map(decisionGate) });
    }
    const changeManagementUnknown = snapshot.github_unreachable || !snapshot.prQueue.complete || !!snapshot.blockedPrsUnverifiedReason;
    sources.push(projectChangeManagementGates({
      instance: instance.name, state: changeManagementUnknown ? "partial" : "complete",
      ...(changeManagementUnknown ? { reason: snapshot.blockedPrsUnverifiedReason ?? snapshot.prQueue.unavailableReason ?? "GitHub PR state could not be completely verified" } : {}),
      actions: nowActions(snapshot, rows),
    }));
    const dependencyKey = JSON.stringify([keys.plan, generation, keys.github]);
    let dependencies = dependencySources.get(instance.name);
    if (!dependencies || dependencies.db !== db || dependencies.key !== dependencyKey) {
      dependencies = { db, key: dependencyKey, sources: dependencyGates({ instance: instance.name, ...(instance.repo ? { repo: instance.repo } : {}), plan, rows, index, github: statusGithub, snapshot }) };
      dependencySources.set(instance.name, dependencies);
    }
    sources.push(...dependencies.sources);
    lap("dependencies");
    const ledger = gateLedger(instance);
    lap("ledger");
    sources.push(...pinReviewerSources(instance, now, ledger));
    // Only the gate source joins this body; every record stays on rmd status's NEEDS ME block, unchanged.
    sources.push(operatorItemsOf(instance, now, ledger).source);
    const humanGates = projectHumanGates(sources);
    const capped = capDecisions(all);
    const shown = shownHumanGates(humanGates, capped.decisions.map((decision) => ({ instance: decision.instance, ...decisionGate(decision) })));
    const needsYou = consumeHumanGateCounts(humanGates, { shown });
    lap("gates");
    return { ...capped, humanGates, needsYou, ...(snoozed.length ? { snoozed } : {}), ...(Object.keys(reasons).length > 0 ? { decisionsReasons: reasons } : {}) };
  };
  const behindMemo = new Map<string, { heads?: string; result?: PlanBehind }>();
  const planBehind = opts.planBehind ?? ((instance: NowInstance): PlanBehind => {
    const path = nowPlanPath(instance);
    if (!path) return { reason: `instance ${instance.name} names no repository, so it has no plan` };
    const memo = behindMemo.get(instance.name) ?? {};
    behindMemo.set(instance.name, memo);
    return gitPlanBehind(path, memo);
  });

  /** One instance's build in flight: each stage is one prepare step, and its partial state waits here across ticks. */
  interface NowBuild {
    db: ReadModelDb;
    lease?: ReadModelLease;
    state: NowSlotState;
    now: number;
    stage: number;
    keys: { plan: string; github: string; feedback: string; decisions: string };
    plan?: Plan;
    catalog?: BoardCatalogContext;
    gateway?: ReturnType<typeof snapshotGithub>;
    h?: Held;
    rows?: ReadonlyArray<Row>;
    /** W1-T9436: the board's index over `rows`, released with the build. */
    index?: LedgerIndex;
    /**
     * W1-T9458: the projector's newest row when the board stage caught up. `state` is the live slot state, which
     * moves on while later stages run, so the body's ledger source is stamped with this: what its board read.
     */
    boardNewestTs?: string | null;
    snapshot?: BoardSnapshot;
    snapshotLedger?: BoardSnapshotLedger;
    /** W1-T16514: the day's cost rows the snapshot's `spendTodayUsd` added. */
    spend?: Array<[string, number]>;
    /** W1-T14398: each task's newest changed row time of any step, from the store's `task_activity` projection. */
    activity?: ReadonlyMap<string, string>;
    decisions?: NowDecisionsData;
    body?: { key: string; data: NowViewData; sources: ViewSource[] };
  }
  const builds = new Map<string, NowBuild>();
  /** W1-T14586: per instance, its failing build's class, error and back-off; one entry never paces another instance. */
  const failed = new Map<string, { class: "unmounted" | "plan-unreadable" | "build-failed"; error: string; failures: number; firstAtMs: number; retryAtMs: number; planKey: string; mounted: boolean }>();
  const failureKey = (instance: NowInstance): string => {
    try {
      return planKey(instance);
    } catch (error) {
      // deliberate: an unkeyable plan is a key of its own, so a key that reads again ends the back-off.
      return `unkeyed:${(error as Error).message}`;
    }
  };
  /** Each instance's stage timings since its last `prepare`, for the worker's `read_model.slow_view` row. */
  const ran = new Map<string, Record<string, number>>();
  /** The `decisions` stage's parts as `decisions.<part>` stages, each the ms since the previous lap: a cold or slow
   *  decisions build (p99 27 s on 2026-10-06) is then attributed to its part, not only to the stage. */
  const decisionsLap = (name: string, prefix = "decisions"): ((part: string) => void) => {
    let last = clock.now();
    return (part) => {
      const at = clock.now();
      (ran.get(name) ?? ran.set(name, {}).get(name)!)[`${prefix}.${part}`] = at - last;
      last = at;
    };
  };
  const ledgerPathOf = (instance: NowInstance): string => join(instance.ledgerDir, LEDGER_FILENAME);
  const depsOf = (instance: NowInstance, b: NowBuild) => ({
    plan: b.plan!, ledgerPath: ledgerPathOf(instance), github: b.gateway!.github, readLedger: () => b.rows as Array<Record<string, unknown>>, now: () => clock.now(),
  });
  /** The stages of one build, in order; the plan parse (about 1 s on core) is a stage of its own. A stage
   *  returning false is not done: the next step resumes it (a cold `board` ingests one chunk per step). */
  const STAGES: ReadonlyArray<[string, (instance: NowInstance, b: NowBuild) => void | false]> = [
    ["plan", (instance, b) => {
      const cachedPlan = planCache.get(instance.name);
      b.plan = cachedPlan?.key === b.keys.plan ? cachedPlan.plan : readPlan(instance);
      planCache.set(instance.name, { key: b.keys.plan, plan: b.plan });
      b.catalog = opts.catalogs ? opts.catalogs.current(b.plan, instance.ledgerDir)
        : serveBoardCatalogs({ plan: b.plan, ledgerPath: ledgerPathOf(instance) });
      if (cachedPlan?.plan !== b.plan) holds.account(`now:plan@${instance.name}`, b.plan.tasks, b.plan.tasks.length, "tasks");
    }],
    ["github", (instance, b) => {
      const h = held.get(instance.name);
      b.gateway = h && h.db === b.db && h.githubKey === b.keys.github ? h.gateway : github(instance);
    }],
    ["board", (instance, b) => {
      const name = instance.name;
      let h = held.get(name);
      // One projection per store, kept across snapshot re-saves: the gateway is swapped in, and a change in what the
      // snapshot holds re-derives only the tasks whose GitHub reads it moved (W1-T6016). Behind the lease it persists,
      // so a restart reuses it.
      if (!h || h.db !== b.db) {
        const board = createBoardProjection({
          db: b.db, ...(b.lease ? { lease: b.lease } : {}), ledgerPath: ledgerPathOf(instance), readPlan: () => planCache.get(name)!.plan, clock, instance: name,
          // The held gateway, read per derive: a value here pinned the store's first gateway and its snapshot for the store's life (E33).
          get github() { return held.get(name)!.gateway.github; },
          // When this moves, each task's own GitHub reads are replayed against the new gateway (W1-T6016).
          githubGeneration: () => { const g = held.get(name)!; return g.gateway.content ?? g.githubKey; },
          log: (step, extra) => log(step, { instance: name, ...extra }),
          ...(opts.boardIngestChunkRows ? { ingestChunkRows: opts.boardIngestChunkRows } : {}),
          ...(opts.boardInternStrings === false ? { internStrings: false } : {}),
          ...opts.boardOptions,
          // W1-T9436: the recent feed takes each row once as the board reads it; the board's rows now drop rows.
          onIngest: (fresh) => {
            const g = held.get(name);
            if (g?.feed) feedRecentActivity(g.feed, g.recent, fresh);
          },
          // W1-T18574: the feed is folded from the same rows, so it is saved and resumed with them.
          resume: { code: savedRecentActivity.code(), save: () => savedRecentActivity.save(held.get(name)!.recent), load: (saved) => savedRecentActivity.load(held.get(name)!.recent, saved) },
        });
        h = { db: b.db, board, opsMemo: createOpsProjectionMemo(), recent: savedRecentActivity.create(), generation: -1, planKey: b.keys.plan, githubKey: b.keys.github, gateway: b.gateway!, at: b.now, healthAt: Number.NEGATIVE_INFINITY, decisionsKey: b.keys.decisions };
        held.set(name, h);
      }
      Object.assign(h, { githubKey: b.keys.github, gateway: b.gateway, feed: depsOf(instance, b) });
      const update = h.board.update({ force: true, readerNowMs: b.now });
      // W1-T14410: the board stage's parts as `board.<part>` stages.
      const timed = ran.get(name) ?? ran.set(name, {}).get(name)!;
      for (const [part, ms] of Object.entries(update.phases ?? {})) timed[`board.${part}`] = (timed[`board.${part}`] ?? 0) + ms;
      if (!update.caughtUp) return false;
      // A plan that changed without a new row still names its tasks' retained entries: onIngest is not called for no rows.
      feedRecentActivity(h.feed!, h.recent, []);
      b.boardNewestTs = b.state.newestTs;
      b.h = h;
      const rows = h.board.rows();
      b.rows = opts.wrapBoardRows ? opts.wrapBoardRows(rows) : rows;
      b.index = h.board.index(b.rows);
      const ledger = h.board.snapshotLedger;
      if (opts.wrapBoardRows && opts.boardOptions?.keepEveryRow) {
        // The retention census observes the same wrapped row objects in both the full array and the snapshot buckets.
        const wrapped = b.rows;
        const byRow = new Map(rows.map((row, at) => [row, wrapped[at]!]));
        const observed = (row: Row): Row => byRow.get(row)!;
        b.snapshotLedger = { ...ledger, prRows: () => ledger.prRows().map(observed), glanceRows: (now) => ledger.glanceRows(now).map(observed) };
      } else {
        b.snapshotLedger = ledger;
      }
    }],
    ["snapshot", (instance, b) => {
      const h = b.h!;
      const projections = h.board.projections();
      const { github, projectionKey } = b.gateway!;
      // Persisted projections remain public-only. Private rows are derived solely for this
      // whitelisted body, from its captured observation rather than a later asynchronous reply.
      b.snapshot = computeBoardSnapshot({ ...depsOf(instance, b), ledgerIndex: b.index! },
        { catalog: b.catalog ?? null, reuseProjection: (task) => projections.get(task.id), lap: decisionsLap(instance.name, "snapshot"),
          snapshotLedger: b.snapshotLedger!,
          ...(projectionKey !== undefined ? { projectCatalog: (deps, catalog) => h.opsMemo(deps, catalog, projectionKey, github) } : {}) });
      // W1-T16514: the day's spend is summed over every rotation of today, not over the board's rows. An unchanged ledger
      // returns the same frozen array, so registering it keeps the day-cost scan once per ledger state (W1-T6253).
      const spendAt = clock.now();
      const today = dayRows(instance.ledgerDir, spendAt).rows;
      noteLedgerGeneration(today, 0);
      b.spend = dayCostRows(today, spendAt);
      b.snapshot.spend.spendTodayUsd = b.spend.reduce((total, [, cost]) => total + cost, 0);
      // The fact store keeps only the steps a reader decides on; a task's newest row of any step is legacy's sort time.
      // The projection skips a sweep repeat as `changedActivityByTask` does, so the assemble stage dates the shown tasks by it too.
      const activity = b.activity = readTaskActivity(b.db);
      for (const t of b.snapshot.tasks) {
        // An ops row is publicOpsTaskFields' whitelist (W1-T12211): no join may add a field, or a sort key, to it.
        if (t.catalog === "ops") continue;
        const at = activity.get(t.taskId);
        if (at) t.lastActivityAt = at;
      }
    }],
    ["probe", (instance, b) => {
      const h = b.h!;
      if (h.probe && b.now - h.healthAt < NOW_HOST_PROBE_MS) return;
      h.probe = probeHost(instance, instance.name === core);
      h.healthAt = b.now;
    }],
    ["decisions", (instance, b) => {
      b.decisions = decisionsOf(instance, b.db, b.snapshot!, b.rows!, b.index!, b.now, b.h!.gateway.github, b.plan, b.keys, b.state.generation, b.catalog);
      rotationBytes.clear();
    }],
    ["assemble", (instance, b) => {
      const { h, snapshot, rows, now, state } = b as Required<NowBuild>;
      const data = assembleNowView({ instance: instance.name, snapshot, rows, plan: b.plan!, recent: recentActivityEntries(h.recent, 20), health: h.probe!.health, decisions: b.decisions!, nowMs: now, ...(b.activity!.size > 0 ? { activity: b.activity! } : {}) });
      const nextSnoozeWakeAt = b.decisions!.snoozed?.reduce((earliest, item) => Math.min(earliest, Date.parse(item.snoozedUntil)), Infinity);
      Object.assign(h, { generation: state.generation, planKey: b.keys.plan, at: now, decisionsKey: b.keys.decisions, nextSnoozeWakeAt });
      shown.set(data, { catalog: b.catalog, plan: b.plan!, planKey: b.keys.plan, gateway: b.gateway!, probe: h.probe!, builtMs: now, members: nowCountMembers(snapshot.tasks), spend: b.spend!,
        sortedBy: new Map(snapshot.tasks.map((t) => [t.taskId, t.lastActivityAt])), disposedAt: new Map(snapshot.prQueue.rows.map((r) => [r.prNumber, r.observedAt])), credit: h.board.creditRead() });
      const sources: ViewSource[] = [
        // A row the projector ingested after the board stage is not in this body: its asOf must not claim it, or the
        // shadow's gap window (view asOf, legacy asOf] misses that row and calls the lag real (W1-T9458).
        ...(opts.ledgerSource ? [opts.ledgerSource({ ...state, newestTs: b.boardNewestTs !== undefined ? b.boardNewestTs : state.newestTs }, now)] : []),
        judgeSource({ name: `github:${instance.name}`, ...b.gateway!.source }, now),
        planSource(`plan:${instance.name}`, planBehind(instance), now),
        ...(snapshot.opsCatalog ? [judgeSource({ name: `plan:ops:${instance.name}`, kind: "plan", instance: instance.name,
          asOf: snapshot.opsCatalog.outcome === "ok" ? snapshot.opsCatalog.observedAt : null,
          state: snapshot.opsCatalog.outcome === "ok" ? "fresh" : "unavailable",
          ...(snapshot.opsCatalog.outcome === "unreadable" ? { reason: snapshot.opsCatalog.reason } : {}),
        }, now)] : []),
        judgeSource({ name: `host-probe:${instance.name}`, asOf: h.probe!.sampledAt, state: "fresh" }, now),
      ];
      b.body = { key: `instance=${encodeURIComponent(instance.name)}`, data, sources };
    }],
  ];

  /**
   * Advances one instance's build while `more()` allows, starting one only when it is due. True once
   * there is nothing left to do for it: its body is ready, or no build was due.
   */
  function step(instance: NowInstance, entry: { state: NowSlotState; db: ReadModelDb; lease?: ReadModelLease }, now: number, more: () => boolean, resumed?: true): boolean {
    let b = builds.get(instance.name);
    if (b && b.db !== entry.db) b = undefined;
    if (!b) {
      const feedback = feedbackKey(instance);
      const keys = { plan: planKey(instance), github: githubKey(instance), feedback, decisions: decisionsKey(instance, feedback) };
      const h = held.get(instance.name);
      const due = !h || h.db !== entry.db || h.generation !== entry.state.generation || h.planKey !== keys.plan || h.githubKey !== keys.github
        || h.decisionsKey !== keys.decisions || now >= (h.nextSnoozeWakeAt ?? Infinity) || now - h.at >= NOW_REFRESH_MS || resumed === true;
      if (!due) return true;
      b = { db: entry.db, ...(entry.lease ? { lease: entry.lease } : {}), state: entry.state, now, stage: 0, keys };
      builds.set(instance.name, b);
    }
    while (b.stage < STAGES.length) {
      if (!more()) return false;
      const [stage, run] = STAGES[b.stage]!;
      const started = clock.now();
      const done = run(instance, b) !== false;
      const ms = clock.now() - started;
      const timed = ran.get(instance.name) ?? ran.set(instance.name, {}).get(instance.name)!;
      timed[stage] = (timed[stage] ?? 0) + ms;
      if (ms > NOW_SLOW_STAGE_MS) log("read_model.now_slow_stage", { instance: instance.name, stage, ms });
      if (done) b.stage++;
    }
    const episode = failed.get(instance.name);
    if (episode) {
      failed.delete(instance.name);
      log("read_model.now_view_recovered", { instance: instance.name, class: episode.class, failures: episode.failures, failingForMs: now - episode.firstAtMs });
    }
    return true;
  }

  /** Each held instance this view builds for, with its store; a step that throws drops that build and is logged. */
  function eachInstance(ctx: NowViewContext, run: (instance: NowInstance, entry: { state: NowSlotState; db: ReadModelDb; lease?: ReadModelLease }) => void): void {
    const mode = effectiveViewMode(ctx.switches?.views[NOW_VIEW_NAME], undefined);
    if (mode !== "shadow" && mode !== "serve") return;
    for (const { state, db, lease } of ctx.instances) {
      const instance = byName.get(state.instance);
      if (!instance || !db || state.lease !== "held") continue;
      const prior = failed.get(instance.name);
      const seen = prior && { planKey: failureKey(instance), mounted: existsSync(instance.ledgerDir) };
      if (prior && seen && ctx.now < prior.retryAtMs && seen.planKey === prior.planKey && seen.mounted === prior.mounted) continue;
      try {
        run(instance, { state, db, ...(lease ? { lease } : {}) });
      } catch (error) {
        const stage = builds.get(instance.name)?.stage;
        builds.delete(instance.name);
        rotationBytes.clear();
        const message = (error as Error).message;
        const at = seen ?? { planKey: failureKey(instance), mounted: existsSync(instance.ledgerDir) };
        const kind = !at.mounted ? "unmounted" : stage === 0 ? "plan-unreadable" : "build-failed";
        if (prior && prior.class === kind && prior.error === message) {
          prior.failures += 1;
          Object.assign(prior, at, { retryAtMs: ctx.now + Math.min(NOW_REFRESH_MS * 2 ** (prior.failures - 1), NOW_FAILED_BACKOFF_CAP_MS) });
        } else {
          failed.set(instance.name, { class: kind, error: message, failures: 1, firstAtMs: ctx.now, retryAtMs: ctx.now + NOW_REFRESH_MS, ...at });
          log("read_model.now_view_failed", { instance: state.instance, error: message, class: kind, retryAfterMs: NOW_REFRESH_MS,
            ...(kind === "unmounted" ? { action: SERVE_MOUNT_ACTION } : {}) });
        }
      }
    }
  }

  return {
    name: NOW_VIEW_NAME,
    version: NOW_VIEW_VERSION,
    perInstance: true,
    // ~4.8 s a core build, due on every ledger generation: rebuilt at full cadence only while someone reads it.
    readPaced: true,
    /**
     * The shadow comparator's legacy side for one key, over the plan, GitHub snapshot and probe the compared
     * body was built from: GET /v1/status's board and PR queue over the rows the instance's live file held in
     * the hour before the build, its day's spend over the day's, and a host probe AT THE VIEW'S PROBE TIME over
     * the rows the live file held then ({@link ledgerRowsOver}). The gauges are the ones that probe captured: a
     * comparison makes no `gh` or statfs call of its own. Actions, recent and decisions have
     * no separate legacy computation and are carried from the view. The task window is derived from the
     * groups, the day's spend is paired row by row, and the rows read go along as evidence.
     */
    legacy(key, now, view) {
      const name = decodeURIComponent(key.replace(/^instance=/, ""));
      const instance = byName.get(name);
      const mine = view as NowViewData;
      const built = shown.get(mine);
      if (!instance || !built || !key.startsWith("instance=")) return undefined;
      const ledgerPath = join(instance.ledgerDir, LEDGER_FILENAME);
      const probeMs = Date.parse(built.probe.sampledAt);
      const memo = legacyMemos.get(name) ?? legacyMemos.set(name, {
        rows: createLedgerRotationMemo((r) => r, { holder: "now.legacy.rows" }),
        costs: createLedgerRotationMemo((r) => r.filter((row) => typeof row.cost_usd === "number"), { holder: "now.legacy.costs" }),
      }).get(name)!;
      const [rowsPass, costsPass] = [memo.rows.pass({ parseMissing: true }), memo.costs.pass({ parseMissing: true })];
      const live = readLedgerLines(ledgerPath);
      // Each computation reads the rows the live file held over the window it evaluates, up to the body's build.
      const board = ledgerRowsOver(instance.ledgerDir, { fromMs: built.builtMs - NOW_LEGACY_ROW_WINDOW_MS, toMs: built.builtMs }, live, rowsPass);
      const probeLive = opts.hostProbe?.readLive?.(ledgerPath) ?? live;
      const probed = ledgerRowsOver(instance.ledgerDir, { fromMs: probeMs, toMs: probeMs }, probeLive, rowsPass);
      // A row appended after the probe's read can carry an earlier stamp (a pulse stamped to the second, 2026-10-02 05:32Z site),
      // so with no cut since, legacy reads the very prefix the probe read rather than the rows stamped by its instant.
      const probeRows = probed.read.rotations.length === 0 && built.probe.liveRows !== undefined ? probeLive.slice(0, built.probe.liveRows) : probed.rows;
      const spent = ledgerRowsOver(instance.ledgerDir, { fromMs: utcDayWindowMs(built.builtMs)[0], toMs: built.builtMs }, live, costsPass);
      rowsPass.complete();
      costsPass.complete();
      memo.rows.reportRetention(instance.ledgerDir, name, log);
      memo.costs.reportRetention(instance.ledgerDir, name, log);
      const retention = { rows: memo.rows.retention(), costs: memo.costs.retention() };
      holds.known(`now:legacy-rows@${name}`, retention.rows.rows, memo.rows.approxBytes());
      holds.known(`now:legacy-costs@${name}`, retention.costs.rows, memo.costs.approxBytes());
      const retentionKey = JSON.stringify(retention);
      if (retentionReported.get(name) !== retentionKey) {
        retentionReported.set(name, retentionKey);
        log("read_model.now_legacy_retention", { instance: name, ...retention });
      }
      const rows = board.rows;
      const deps = { plan: built.plan, ledgerPath, github: built.gateway.github, readLedger: () => rows, now: () => now,
        readCreditStore: () => built.credit.credit, readCreditOverrideFile: () => built.credit.overrides };
      const snapshot = computeBoardSnapshot(deps, { catalog: built.catalog ?? null });
      // Seed each PR from its preceding fact, independent of the view's order (W1-T19961).
      const previousSweeps: Row[] = [];
      const seenPrs = new Set<number>();
      const db = held.get(name)?.db;
      const preceding = db?.prepare(`SELECT body FROM fact WHERE step = 'sweep.disposed' AND ts_ms < ?
        AND json_extract(body, '$.pr_number') = ? ORDER BY ts_ms DESC, seq DESC LIMIT 1`);
      for (const row of rows) {
        if (row.step !== "sweep.disposed" || typeof row.pr_number !== "number" || seenPrs.has(row.pr_number)) continue;
        seenPrs.add(row.pr_number);
        const at = typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN;
        if (!Number.isFinite(at)) continue;
        const prior = preceding?.get(at, row.pr_number);
        if (prior) previousSweeps.push(JSON.parse(String(prior.body)) as Row);
      }
      const activity = changedActivityByTask(rows, previousSweeps);
      for (const task of snapshot.tasks) {
        const at = activity.get(task.taskId);
        if (at && task.catalog !== "ops") task.lastActivityAt = at;
        else delete task.lastActivityAt;
      }
       const decisions: NowDecisionsData = { decisions: mine.decisions, ...(mine.snoozed ? { snoozed: mine.snoozed } : {}), ...(mine.decisionsMore ? { decisionsMore: mine.decisionsMore } : {}), ...(mine.decisionsReasons ? { decisionsReasons: mine.decisionsReasons } : {}), ...(mine.humanGates ? { humanGates: mine.humanGates } : {}), ...(mine.needsYou ? { needsYou: mine.needsYou } : {}) };
      const legacy = assembleNowView({ instance: name, snapshot, rows, plan: built.plan, recent: [], health: mine.health, decisions, nowMs: now, activity });
      legacy.board.spendTodayUsd = deriveDayCostUsd(spent.rows, built.builtMs);
      const captured = built.probe.health;
      const atProbe = { readLive: () => probeRows, rateLimit: () => captured.rateLimitRemaining, diskFree: () => captured.diskFreeBytes };
      const health = defaultProbeHost(instance, name === core, fixedClock(probeMs), atProbe).health;
      const oldest = rows.map((row) => (typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN)).filter(Number.isFinite).sort((a, b) => a - b)[0];
      const theirs = nowCountMembers(snapshot.tasks);
      const groups = Object.keys(legacy.board.groups).map((group) => `board.groups.${group}`);
      const [shownMine, shownTheirs] = [new Set(mine.board.tasks.map((t) => t.taskId)), new Set(legacy.board.tasks.map((t) => t.taskId))];
      const windowed = [...new Set([...shownMine, ...shownTheirs])].filter((id) => shownMine.has(id) !== shownTheirs.has(id));
      const row = (id: string, at: string | undefined): string | null => (at ? `${id}#${at}` : null);
      const keys = Object.fromEntries(snapshot.tasks.map((t) => [t.taskId, { legacy: row(t.taskId, t.lastActivityAt), view: row(t.taskId, built.sortedBy.get(t.taskId)) }]));
      // Rotation keeps a pull request's one acted disposition per head and archives the newer unacted ones,
      // so the live file can decide a disposition from a row the view's newer one superseded (#8495, 23:36Z).
      const disposedAt = new Map(snapshot.prQueue.rows.map((r) => [r.prNumber, r.observedAt]));
      const prs = [...new Set([...disposedAt.keys(), ...built.disposedAt.keys()])].map((pr) => [pr, `prQueue.rows[prNumber=${pr}]`] as const);
      const from = Object.fromEntries(prs.map(([pr, path]) => [`${path}.disposition`, { legacy: row(String(pr), disposedAt.get(pr)), view: row(String(pr), built.disposedAt.get(pr)) }]));
      return {
        data: { ...mine, board: legacy.board, prQueue: legacy.prQueue, health },
        asOfMs: now,
        members: Object.fromEntries(Object.entries(theirs).map(([path, ids]) => [path, { legacy: ids, view: built.members[path] ?? [] }])),
        sums: { "board.spendTodayUsd": { legacy: dayCostRows(spent.rows, built.builtMs), view: built.spend } },
        derived: {
          "board.taskProjection.returned": groups,
          "board.taskProjection.complete": [...groups, "board.taskProjection.total"],
          ...Object.fromEntries(windowed.map((id) => [`board.tasks[taskId=${id}]`, groups])),
          ...Object.fromEntries(prs.map(([, path]) => [`${path}.queueClass`, [`${path}.disposition`]])),
        },
        rows: legacyRowIndex([...new Set([...rows, ...spent.rows])]),
        orderRows: legacyRowIndex(rows),
        sortKeys: Object.fromEntries(groups.map((path) => [path, keys])),
        from,
        inputs: {
          plan: built.planKey, probeAt: built.probe.sampledAt, builtAt: fixedClock(built.builtMs).iso(), probeRows: probeRows.length,
          windows: { board: board.read, probe: probed.read, spend: spent.read },
        },
        ...(oldest !== undefined ? { horizonMs: oldest } : {}),
      };
    },
    /** W1-T5066: one bounded step per stage per instance; the worker builds no body until every stage is done. */
    prepare(ctx, more) {
      for (const { state } of ctx.instances) ran.delete(state.instance);
      let done = true;
      eachInstance(ctx, (instance, entry) => void (done = step(instance, entry, ctx.now, more, ctx.resumed) && done));
      return done;
    },
    /** `ReadModelView.stages`: each stage's ms `step` ran for `ctx`'s instances since their last `prepare` (one worker call),
     *  which the worker names in `read_model.slow_view`, so a slow build's dominant stage reads below NOW_SLOW_STAGE_MS. */
    stages(ctx) {
      const out = Object.assign({}, ...ctx.instances.map(({ state }) => ran.get(state.instance) ?? {})) as Record<string, number>;
      return Object.keys(out).length > 0 ? out : undefined;
    },
    save() {
      for (const h of held.values()) h.board.save();
    },
    heldSizes() {
      const maps = { instances: byName, "held-state": held, "legacy-memo-index": legacyMemos, "retention-signatures": retentionReported,
        "plan-index": planCache, "feedback-listings": feedbackListings, "reconciled-feedback": reconciledFeedback,
        "dependency-sources": dependencySources, "gate-memo-index": gateMemos, "gate-row-index": gateRows, "behind-memo": behindMemo, builds, stages: ran,
        "failed-builds": failed };
      for (const [name, map] of Object.entries(maps)) if (map.size) holds.unsized(`now:${name}`, map.size,
        "map values include shared inputs, handles or separately named payloads; exclusive bytes unavailable", "keys");
      else holds.forget(`now:${name}`);
      if (held.size || builds.size) holds.unsized("now:shown", 1, "one WeakMap of paired bodies; live key count and retained bytes unavailable", "container");
      if (feedbackAge) holds.unsized("now:feedback-age", 1, "shared feedback evidence; exclusive bytes unavailable", "container");
      // `rows` remains a count alias for old board readers; `unit` distinguishes keys/containers from fact rows.
      const named = Object.fromEntries(Object.entries(holds.read()).map(([name, size]) => [name, { ...size, rows: size.entries }]));
      return { ...named, ...Object.fromEntries([...held].map(([instance, h]) => [instance, h.board.size()])) };
    },
    /** Takes each finished build's body; an instance with none in flight is built here in one go, as a caller with no `prepare` expects. */
    materialize(ctx) {
      const out: Array<{ key: string; data: NowViewData; sources: ViewSource[] }> = [];
      eachInstance(ctx, (instance, entry) => {
        step(instance, entry, ctx.now, () => true, ctx.resumed);
        const body = builds.get(instance.name)?.body;
        builds.delete(instance.name);
        if (body) out.push(body);
      });
      return out;
    },
  };
}

/**
 * A gauge rounded down to two significant figures: exact below 100, and coarser the more there is to
 * spare (4,321 reads 4,300; 87 reads 87). An exact reading moved the ETag on every 60 s probe.
 */
export function twoSignificantFigures(n: number): number {
  if (n < 100) return n;
  const step = 10 ** (Math.floor(Math.log10(n)) - 1);
  return Math.floor(n / step) * step;
}

/**
 * Disk and daemon heartbeat from the instance's own state dir; the rate limit only for core, whose token serve holds.
 * The daemon's last poll is NOT a gauge: it moves on every poll, so `data` says only whether the daemon is polling,
 * and names the absolute time of its last poll once it went silent (a time that then stops moving).
 */
export function defaultProbeHost(instance: NowInstance, isCore: boolean, clock: Clock = systemClock, deps: NonNullable<NowViewOptions["hostProbe"]> = {}): NowHostProbe {
  const now = clock.now();
  const reasons: Record<string, string> = {};
  const diskFreeBytes = (deps.diskFree ?? readDiskFreeBytes)(instance.ledgerDir);
  if (diskFreeBytes === undefined) reasons.diskFreeBytes = `statfs of ${instance.ledgerDir} failed`;
  const live = (deps.readLive ?? readLedgerLines)(join(instance.ledgerDir, LEDGER_FILENAME));
  const poll = deriveLastPoll(live);
  const silentAfterMs = Math.max(NOW_DAEMON_SILENT_MS, NOW_DAEMON_SILENT_CADENCES * poll.pollIntervalMs);
  const daemon: NowDaemonPoll = !poll.lastPollTs
    ? { state: "silent", reason: "no daemon.* row in the instance's live ledger" }
    : now - Date.parse(poll.lastPollTs) > silentAfterMs
      ? { state: "silent", at: poll.lastPollTs, reason: `no daemon.* row for over ${silentAfterMs / 60_000} min` }
      : { state: "polling" };
  const rateLimitRemaining = isCore ? (deps.rateLimit ?? readGhRateLimitRemaining)() : undefined;
  if (!isCore) reasons.rateLimitRemaining = "serve holds core's GitHub token only; this instance's daemon spends its own";
  else if (rateLimitRemaining === undefined) reasons.rateLimitRemaining = "gh api rate_limit did not answer";
  const health: NowHealth = {
    ...(diskFreeBytes !== undefined ? { diskFreeBytes: twoSignificantFigures(diskFreeBytes) } : {}),
    ...(rateLimitRemaining !== undefined ? { rateLimitRemaining: twoSignificantFigures(rateLimitRemaining) } : {}),
    daemon,
    ...(Object.keys(reasons).length > 0 ? { reasons } : {}),
  };
  return { sampledAt: fixedClock(now).iso(), health, liveRows: live.length };
}
