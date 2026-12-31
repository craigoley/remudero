import { interventionShareLine, latestInterventionShareRow, readInterventionShareRows } from "./operator-interventions.js";
/**
 * `rmd status` read model (W1-T279/W1-T280; MASTER-PLAN §7/§5D).
 * Text, JSON and the console's Now tab share {@link StatusBoardModel} from {@link buildStatusBoard}.
 * FALSIFIER: test/status-board.test.ts. Incident record: docs/forensics/status-board.md.
 * Local facts use files, ledger and injected process queries; `origin/main` is resolved without fetching.
 * GitHub decorates through one batch: failures set `unknownReason`, never throw or imply healthy zeros.
 * Render existing fleet-control/deployer/inflight-lock/daemon/status/sweep/config facts; invent no sensors.
 * Next-action policy tables use the first matching `{applies, action}` row; no match means no advice.
 */

import { execFileSync } from "node:child_process";
import { isQueueDispatchRunStart, queueDispatchRunStarts } from "./ledger.js";
// Keep DEFAULT fs and call-time lookups: non-configurable ESM named bindings defeat spies.
// Why: the TOCTOU-race test — docs/forensics/status-board.md
import fs from "node:fs";
import { dirname, join } from "node:path";
import { readBoardCatalogs, publicOpsTaskFields, type BoardCatalogContext } from "./serve-plan-reload.js";
import type { OpsCatalogApi } from "./ops-catalog-source.js";
import { hostname } from "node:os";
import {
  detectDaemonCrashLoop,
  DEFAULT_CRASHLOOP_WINDOW,
  type CrashLoopVerdict,
  type CrashLoopWindow,
  type DaemonBootTimestamp,
  type DaemonStopReason,
} from "./daemon.js";
import { COST_ANOMALY_STEP } from "./cost-anomaly.js";
import { IMAGE_DRIFT_STEP } from "./image-drift.js";
import { TOKEN_REFRESHED_STEP, TOKEN_REFRESH_FAILED_STEP } from "./github-app.js";
import {
  aggregateCacheHitTotals,
  aggregateLearningsInjection,
  cacheHitRatio,
  formatCacheHitFigure,
  type CacheHitGrain,
  type CacheHitTotals,
  type LearningsInjectionTotals,
} from "./digest.js";
import { deployAutoPath, deployFailedAlertPath, sameCommit } from "./deployer.js";
import { dispatchClaimRef, dispatchClaimAgeMs, readDispatchClaimAnchor, staleDispatchClaimEscalations, type DispatchClaimObservation, type DispatchClaimEscalation } from "./dispatch-claim.js";
import {
  checkOperatorMessage,
  type OperatorMessage,
  type OperatorMessageCheckResult,
  type OperatorMessagePart,
} from "./operator-message.js";
import { fixedClock } from "./clock.js";
import { defaultIsPidAlive } from "./drain-lock.js";
import { describeActorEvidence } from "./actor-evidence.js";
import {
  IDLE_REASON_ID_CAP, resolveReleases, runBranchTaskIds, runnableCandidateIds, runnableCandidates, tallyDispatchFilters, workflowPaths,
  type DispatchFilterReason, type MergedSet,
} from "./drain.js";
import { heldDependencyRoots, type HeldDependencyRoot } from "./held-dependency-roots.js";
import {
  drainNowFilePath,
  pauseFilePath,
  pendingKicks,
  quietHoursFilePath,
  readSharedPause,
  realSharedPauseGitDeps,
  sharedPauseRef,
  stopFilePath,
  type SharedPauseRead,
} from "./fleet-control.js";
import { HOST_LOCK_SILENT_STEP, hostLockSilence, isHostWrittenLock, readInflightLock, type InflightLockInfo } from "./inflight-lock.js";
import { classifyGlobalArtifactRefusal } from "./learnings.js";
import { DEFAULT_SUPERVISOR_INTERVAL_S } from "./launchd.js";
import {
  classifyProposal,
  createAnchorGrepCache,
  gitGrepAnchorTrue,
  gitGrepAnchorTrueAsync,
  ledgerProposalVerdicts,
  parseDraftCache,
  parseProposalRegistry,
  PROPOSAL_VERDICT_STEPS,
  refusalReason,
  warmAnchorGrepCache,
  warmedAnchorGrep,
  type DraftCache,
  type EvidenceAnchor,
  type InboxClassification,
  type Proposal,
  type ReadinessContext,
  releasedHumanTaskPredicate,
  askTaskPlan,
} from "./inbox.js";
import { loadPlan, type MergedResolver, type Plan, type RetirementReason, type Task } from "./plan.js";
import { escalationAgeDays, machineFamily, MACHINE_JUDGE_UNANSWERED_WITHDRAW_DAYS, readOperatorReleaseRecords } from "./machine-filing-judge.js";
import { automergeHoldFromLedger, describeHoldSetter, holdClaimMismatch, type AutomergeHold, type MergeHoldActor } from "./review.js";
import {
  buildLedgerIndex,
  type LedgerIndex,
  DEFAULT_MAX_TASK_DISPATCHES,
  dispatchesWithoutNewOwnedPr,
  ESCALATION_SIGNAL_STEPS,
  isDispatchBreakerTripped,
  projectPlan,
  PROJECTION_STEP_READS,
  type DeriveDeps,
  type GhFailureReason,
  type GitHub,
  type LedgerReader,
  type StatusProjection,
  readLedgerUnionBounded,
  readSelectorShadowUnreplayable,
  SELECTOR_SHADOW_UNREPLAYABLE_LEDGER_STEP,
  STATUS_BOARD_WINDOW_MS,
  type SelectorShadowUnreplayable,
  SERVE_KEEPS_CREDITS_IN_MEMORY,
} from "./status.js";
import { taskCardRuns } from "./task-card.js";
import { latestSpendPerMergedRow, renderSpendPerMergedLine, SPEND_PER_MERGED_DAILY_STEP, type LatestSpendPerMerged } from "./spend-per-merged.js";
import { colourEnabled, paint, sectionRule } from "./tty.js";

export type ServiceName = "daemon" | "serve" | "deploy-supervisor";

export type LivenessSensor = "launchd" | "process-table";

/** `"daemon"`/`"serve"` are RESIDENT (launchd `KeepAlive`), so `running: false` means dead. For the INTERVAL
 *  `"deploy-supervisor"` it is also normal rest between ticks, which a binary render cannot tell apart (W1-T301). */
export type ServiceKind = "resident" | "interval";

export function serviceKind(service: ServiceName): ServiceKind {
  return service === "deploy-supervisor" ? "interval" : "resident";
}

/** One LIVENESS row. `bootedAt`/`bootedAgeMs`/`headSha` are `"daemon"`-only — the one service logging a `daemon.boot`
 *  heartbeat (W1-T126); `serve` shows "unknown", never a fabricated zero.
 *  `tickAt`/`tickAgeMs`/`tickStep`/`lastExitCode`/`overdueThresholdMs` are `"deploy-supervisor"`-only. */
export interface ServiceLivenessRow {
  service: ServiceName;
  running: boolean;
  pid: number | null;
  /** False only when launchctl cannot be asked (W1-T2450), not when it answers "not loaded".
   *  Defaults true; {@link livenessState} checks it FIRST so absent sensors render "unknown". */
  sensed?: boolean;
  /** Which host-local sensor answered this row. A process-table answer is weaker than launchd's service-identity read. */
  sensor?: LivenessSensor;
  bootedAt?: string;
  bootedAgeMs?: number;
  headSha?: string;
  /** Timestamp of the most recent `deploy.*` ledger line ("deploy-supervisor" only). */
  tickAt?: string;
  /** `now - tickAt`, clamped to >= 0 ("deploy-supervisor" only). */
  tickAgeMs?: number;
  /** The latest tick's ledger step name, e.g. `"deploy.skip"` / `"deploy.ok"` — informational only; failure is judged
   *  by {@link ServiceLivenessRow.lastExitCode}, not this. */
  tickStep?: string;
  /** `launchctl list`'s `Status` column for the job's last completed run — `0` healthy, nonzero a real exit failure,
   *  `undefined` unknown (never bootstrapped, or the query failed). */
  lastExitCode?: number;
  /** Overdue bound from the INSTALLED unit's `StartInterval`, so plist edits cannot desync it.
   *  Falls back to {@link SUPERVISOR_TICK_OVERDUE_MS}. */
  overdueThresholdMs?: number;
}

/** The states a row can be in. Resident services report `"running"`/`"stopped"`/`"unknown"`; interval services add
 *  `"idle"` and `"overdue"`. `"unknown"` (W1-T2450) means the sensor could not be asked at all, never a fabricated
 *  `"stopped"`. */
export type LivenessState = "running" | "stopped" | "idle" | "overdue" | "unknown";

/** Fallback for {@link ServiceLivenessRow.overdueThresholdMs} when the installed unit's `StartInterval` cannot be read
 *  — 3x the plist's default pace, so one or two slow ticks do not false-positive and a quiet supervisor does. */
export const SUPERVISOR_TICK_OVERDUE_MS = DEFAULT_SUPERVISOR_INTERVAL_S * 3 * 1000;

/** Classify one row into its {@link LivenessState}. A pure function of the row alone — its own overdue threshold
 *  included — so the renderer, `--json` and the LIVENESS table derive one state from identical facts. */
export function livenessState(row: ServiceLivenessRow): LivenessState {
  if (row.running) return "running";
  // W1-T2450: sensor absence wins BEFORE either service kind infers a state.
  if (row.sensed === false) return "unknown";
  if (serviceKind(row.service) === "resident") return "stopped";
  // Interval: failed exits and never-observed ticks are overdue, never healthy idle.
  if (row.lastExitCode !== undefined && row.lastExitCode !== 0) return "overdue";
  const overdueMs = row.overdueThresholdMs ?? SUPERVISOR_TICK_OVERDUE_MS;
  if (row.tickAgeMs === undefined || row.tickAgeMs > overdueMs) return "overdue";
  return "idle";
}

/** The running daemon's boot sha against a LOCAL (no-fetch) read of `origin/main`, through W1-T126's own `sameCommit`
 *  (deployer.ts) and never a second comparison. `"unknown"` when either side could not be resolved. */
export type StaleFlag = { status: "unknown" } | { status: "fresh" } | { status: "stale"; headSha: string; originSha: string };

export interface LivenessSection {
  services: ServiceLivenessRow[];
  headVsOriginMain: StaleFlag;
  crashLoop: CrashLoopVerdict;
  nextAction?: string;
}

/** One active LATCH — only PRESENT markers become a row (an absent marker is not news). */
export interface LatchRow {
  name: string;
  ageMs?: number;
  consequence: string;
  /** Superseded advice on a retained `DEPLOY_FAILED` record; healthy deploys unlink it, but until
   *  then it may name a head origin/main passed. Why: #1639 — docs/forensics/status-board.md */
  superseded?: string;
}

export interface LatchesSection {
  rows: LatchRow[];
  nextAction?: string;
}

/** The newest `daemon.summary` ledger line, read back loosely (never re-typed against `DaemonSummary`'s strict
 *  `DaemonStopReason` union — a future stop reason this board doesn't yet know about must still render, not vanish). */
export interface LastCycleSummary {
  attempted: string[];
  merged: string[];
  stopReason: string;
  stopDetail?: string;
  costUsd: number;
  ticks: number;
}

export interface LastCycleSection {
  found: boolean;
  summary?: LastCycleSummary;
  ts?: string;
  ageMs?: number;
  /** Newest `daemon.*` activity STRICTLY AFTER cycle closure (loop stop), avoiding a stale abnormal
   *  stop. Why: the 524-summary census — docs/forensics/status-board.md */
  supersededByTs?: string;
  /** Age of {@link supersededByTs}, for the renderer. */
  supersededAgeMs?: number;
  nextAction?: string;
}

// ── BLOCKERS BY CLASS (W1-T280) — each class in its OWN vocabulary, never a generic "blocked"
// bucket: the board mints no taxonomy the named-reason and breaker signals do not already carry ──

/** The streak dispatch-circuit-breaker (status.ts's `isDispatchBreakerTripped`) tripped for this task — the SAME signal
 *  drain.ts and daemon.ts gate on, never re-implemented. `resetNote` names its own reset, a fresh owned PR; there is no
 *  timed reset. */
export interface CircuitBrokenBlocker {
  kind: "circuit_broken";
  taskId: string;
  dispatchCount: number;
  maxDispatches: number;
  resetNote: string;
}

/** This task's last dispatch was flagged INDETERMINATE (the ledger's `dispatch.indeterminate` line) — a PURE ledger
 *  read, rendered whatever GitHub does. `ghWindowNote` is enriched with the classified failure reason when a reachable
 *  gateway confirms it is STILL indeterminate; "the gateway could not decide" never reads as "the task is broken". */
export interface IndeterminateBlocker {
  kind: "indeterminate";
  taskId: string;
  ghWindowNote: string;
}

/** An open PR sweep.ts's `runSweep` already disposed into a non-progressing class — RENDERS the vocabulary its
 *  `sweep.disposed` line minted (W1-T186). `reason` reads "reason not named", never a blank. */
export interface BlockedPrBlocker {
  kind: "blocked_pr";
  taskId?: string;
  prNumber: number;
  prUrl?: string;
  disposition: string;
  reason: string;
}

/** A plan-declared `status: "blocked"` task carrying a `retirement` ruling (W1-T1287) — the PLAN's vocabulary, never
 *  one this board mints. Without it there is no row. FALSIFIER: test/retirement-reaches-its-reader.test.ts */
export interface RetiredBlocker {
  kind: "retired";
  taskId: string;
  reason: string;
}

/** W1-T12316: a lock a host process wrote, whose run is silent past the measured bound. Only host-side code can free it. */
export interface HostLockSilentBlocker {
  kind: "host_lock_silent";
  taskId: string;
  runId: string;
  silentMs: number;
  boundMs: number;
}

export type BlockerRow = CircuitBrokenBlocker | IndeterminateBlocker | BlockedPrBlocker | RetiredBlocker | HostLockSilentBlocker;

/** `circuit_broken` and `indeterminate` are PURE ledger reads, always present in full. `blocked_pr` (W1-T306) is a
 *  claim about NOW, re-derived against live merge state every render, never replayed from `sweep.disposed`. Why:
 *  decoration means "unverified" here — docs/forensics/status-board.md */
export interface BlockersSection {
  rows: BlockerRow[];
  /** Set ONLY when the ledger holds a `sweep.disposed` "not progressing" line whose live GitHub state could NOT be
   *  checked this cycle (W1-T306 design (4); W1-T309: not gated on `plan`). Those entries are withheld rather than
   *  printed as current. */
  blockedPrsUnverifiedReason?: string;
  nextAction?: string;
}

// ── QUEUE HEAD (W1-T280) — the next dispatchables, each carrying its attempt count and observed
// per-cycle cost. BINDS THE DISPATCHER'S OWN `hasPushedRunBranch` PREDICATE (W1-T1205), so a task
// dispatch would refuse is named in `refused` rather than vanishing from this surface ───────────

export interface QueueHeadRow {
  taskId: string;
  title: string;
  /** status.ts's `dispatchesWithoutNewOwnedPr` — the SAME streak count the circuit breaker itself trips on, so this
   *  row's number and BLOCKERS' `circuit_broken` class can never disagree about what "close to tripping" means. */
  attempts: number;
  /** True once `attempts` is at or near the streak breaker's threshold, so a perpetual-attempt task is read in one
   *  second, before the next dispatch trips it. Why: the four-re-dispatch incident — docs/forensics/status-board.md */
  perpetual: boolean;
  /** The most recent costed run's `cost_usd` (task-card.ts's `taskCardRuns`) — present only when `perpetual` is true,
   *  so repeated spend cannot stay invisible. */
  observedPerCycleCostUsd?: number;
}

/** One task `runnableCandidates` (drain.ts) REFUSED, with its reason, so the row is named here rather than vanishing
 *  with no trace beyond a ledger row. `reason` carries the full union; this derivation pushes only two literals onto
 *  it. */
export interface QueueHeadRefusedRow {
  taskId: string;
  title: string;
  /** W1-T2415: the {@link DispatchFilterReason} union PLUS `"circuit-broken"`, widened HERE and nowhere else — the
   *  breaker arrives through `onCircuitBreak`. Why: what a seventh union arm would have moved —
   *  docs/forensics/status-board.md */
  reason: DispatchFilterReason | "circuit-broken";
  /** Present ONLY on a `"circuit-broken"` row (W1-T2415): dispatch count, the bound compared against, and the breaker's
   *  own reset condition — {@link CircuitBrokenBlocker}'s three facts through the same helpers, so the surfaces cannot
   *  disagree. */
  dispatchCount?: number;
  maxDispatches?: number;
  resetNote?: string;
}

export interface QueueHeadSection {
  rows: QueueHeadRow[];
  /** Tasks the dispatcher's OWN eligibility chain (`isDispatchEligible`, drain.ts) refuses for a reason this board can
   *  name (W1-T1205) — never a second, silent list, and bound to the SAME `hasPushedRunBranch` predicate so `rows`
   *  cannot advertise a task dispatch would refuse. Capped at {@link IDLE_REASON_ID_CAP}. Why: why the other reasons
   *  are not duplicated — docs/forensics/status-board.md */
  refused: QueueHeadRefusedRow[];
  /** How many `"run-branch-already-pushed"` exclusions {@link refused} could not name because it hit {@link
   *  IDLE_REASON_ID_CAP} — `0` when none dropped. A count, never a silent cap, as drain.ts's
   *  `IdleReasonBucket.truncated` already does. */
  refusedTruncated: number;
  /** Present when dispatch eligibility (merge state) could not be resolved — no reachable GitHub gateway, so nothing
   *  here would be trustworthy enough to print as "next up". */
  unknownReason?: string;
  /** W1-T450: eligible candidates render identically whether about to dispatch or untouched for an hour, so a daemon
   *  failing every pass looks calm. Present ONLY when `rows` is non-empty AND the newest `run.start` is older than
   *  {@link QueueHeadStall.boundMs}; an empty queue is honest idle and an unreadable cadence is an unknown, so both
   *  stay silent. */
  stall?: QueueHeadStall;
  nextAction?: string;
}

/** Names both halves of the stall: how many candidates, and how long since anything dispatched. NOT A GATE — this only
 *  ever backs a rendered line and a next action; nothing reading it may block or refuse a dispatch. */
export interface QueueHeadStall {
  /** `rows.length` at render time — repeated here so the rendered line is self-contained. */
  candidateCount: number;
  /** `now - lastDispatchTs`, clamped to >= 0. */
  sinceMs: number;
  /** The newest `run.start` line's own `ts`, across every task — task-id-agnostic like {@link
   *  distinctDispatchedTaskIds}: "nothing dispatched" means no task anywhere, not just one of today's candidates. */
  lastDispatchTs: string;
  /** The staleness bound THIS HOST'S OWN observed dispatch cadence licenses (design (iii)) — never a guessed round
   *  figure. See {@link boundDerivation} for how it was computed. */
  boundMs: number;
  /** States the derivation beside the constant, so an operator never has to trust a bare number. */
  boundDerivation: string;
}

// ── OPERATOR BUILDS (W1-T13159) — every queued task dispatch leaves for a person because its `files:`
// name a workflow file. QUEUE HEAD names only what sits at its head; this list is in full ─────────

export interface OperatorBuildRow {
  taskId: string;
  /** Absent when the record declares none; such a task sorts last, as dispatch sorts it. */
  priority?: number;
  workflowPaths: string[];
  /** Absent when the record carries no filing time: rendered as unknown, never as a fresh filing. */
  filedAt?: string;
  ageMs?: number;
  /** `reservation` is the instant the task's id was reserved; `origin` is only the date in its `origin:`. */
  ageSource?: "reservation" | "origin";
}

export interface OperatorBuildsSection {
  rows: OperatorBuildRow[];
  /** Tasks with a workflow path whose merge credit could not be read, so they may be built already. */
  creditUnread: string[];
  /** Every held task of the ops catalog, oldest id first. W1-T12211 lets only the id and the title onto this board: not the
   *  paths, not the priority, and no order that would show one. Absent when that catalog was not read. */
  opsRows?: Array<{ taskId: string; title: string }>;
  opsUnreadableReason?: string;
  unknownReason?: string;
  nextAction?: string;
}

// ── INBOX (W1-T280) — ready/not-ready COUNTS from inbox.ts's own InboxState; `rmd inbox`
// remains the detail surface, this board only summarizes ─────────────────────────────────────

export interface InboxSection {
  readyCount: number;
  notReadyCount: number;
  /** inbox.ts's `refusalReason` for the FIRST not-ready proposal only (registry order) — the board summarizes, it does
   *  not replace `rmd inbox`. */
  headNotReadyReason?: string;
  /** Present when classification could not be resolved — no reachable GitHub gateway for the dep-merged predicate, or
   *  no plan/tasks.yaml to resolve dependency ids against. */
  unknownReason?: string;
  nextAction?: string;
}

// ── HEADROOM (W1-T280) — the newest `daemon.headroom` telemetry line PLUS enforcement on/off
// from the SAME switch the daemon reads ────────────────────────────────────────────────────────

export interface HeadroomTelemetry {
  window: string;
  percentUsed: number;
  limitPct: number;
  resetsAt?: string;
  /** The daemon's own "governor disabled — telemetry only" note (config.ts ruling fb-1784894405468-a4153e), carried
   *  verbatim when the ledger line has one. */
  note?: string;
}

export interface HeadroomSection {
  found: boolean;
  telemetry?: HeadroomTelemetry;
  ts?: string;
  ageMs?: number;
  /** config.ts's `resolveHeadroomEnabled` — the SAME switch the daemon reads, never a second derivation. Present
   *  unconditionally: this is a LOCAL config read, never gated on GitHub. */
  enforced: boolean;
  /** The newest `daemon.headroom.degraded` line in the window — the governor saying it CANNOT READ usage and has
   *  stopped dispatching. Without it `found: false` covers both "not ticked yet" and a permanent park. Why: why one
   *  line suffices and survives rotation — docs/forensics/status-board.md */
  degraded?: HeadroomDegraded;
  nextAction?: string;
}

/** The governor's "I cannot read usage" signal, read off the newest `daemon.headroom.degraded`. */
export interface HeadroomDegraded {
  /** `consecutive_unreadable` — how many consecutive probe misses at that tick. */
  consecutiveUnreadable?: number;
  /** `poll_interval_ms` — the tick spacing, so duration is derivable without more lines. */
  pollIntervalMs?: number;
  /** That line's own `ts`. */
  ts?: string;
  /** `nowMs - ts`, when both parse — how stale the blindness report itself is. */
  ageMs?: number;
}

/** W1-T929: the cache-hit ratio per run and per task class over the SAME ledger window every other section opened, via
 *  digest.ts's {@link aggregateCacheHitTotals}. ONE traversal, so board and digest cannot disagree on which lines
 *  count. */
export interface CacheHitSection {
  found: boolean;
  totals?: CacheHitTotals;
}

/** W1-T4939 IDLE LANE — build-lane minutes spent idle while work existed, by cause, summed over the `lane.idle_summary`
 *  rows (hourly, plus the partial rows a daemon exit flushes) whose window ended in the last 24 hours. */
export interface IdleLaneSection {
  found: boolean;
  /** The look-back this section sums over. */
  windowHours: number;
  rows: number;
  /** Rows a daemon exit flushed before their hour closed (`partial: true`). */
  partialRows: number;
  idleMinutes: number;
  /** Only causes with a non-zero total appear. */
  minutesByCause: Record<string, number>;
  largestCause: string | null;
}

/** W1-T940: learnings-injection drop pressure over the SAME ledger window, via digest.ts's {@link
 *  aggregateLearningsInjection} — ONE traversal. `found: false` renders explicit absence, never a fabricated `dropped:
 *  0`. */
export interface LearningsInjectionSection {
  found: boolean;
  totals?: LearningsInjectionTotals;
}

/** W1-T931 COST-ANOMALY SENTINEL — one un-dismissed `cost.anomaly` row (cost-anomaly.ts's `recordCostAnomalies`): a run
 *  costing more than `multiplier` times its task CLASS's median. REPORTS ONLY, per the header's own rule. */
export interface CostAnomalyRow {
  runId: string;
  taskId: string;
  taskClass: string;
  costUsd: number;
  medianCostUsd: number;
  multiplier: number;
  sampleSize: number;
  /** The `cost.anomaly` ledger line's own `ts`, when present. */
  ts?: string;
  /** W1-T5374: the money fields the row did not carry, which read 0 above; a reader says unknown, never $0.00. */
  unknown?: Array<"cost_usd" | "median_cost_usd">;
}

/** W1-T1021 IMAGE DRIFT — the newest un-dismissed `daemon.image_drift` row: a baked path changed on `main` AFTER the
 *  running image was built, so no mount-side restart can pick it up. Names both shas. */
export interface ImageDriftRow {
  buildSha: string;
  bakedSha: string;
  /** The `daemon.image_drift` ledger line's own `ts`, when present. */
  ts?: string;
}

/** W1-T1000003 — a merge hold engaged by an OPERATOR (review.ts's `automergeHoldFromLedger`). NOT a blocker: a hold is
 *  the operator's own standing refusal, so it renders in the escalation surface and is never re-derived from check or
 *  review fields. */
export interface MergeHeldRow {
  /** Absent for a FLEET-scoped hold (no `pr_number` on the ledger row) — applies to every open request, not one.
   *  Present for a PR-scoped hold, naming the held request. */
  prNumber?: number;
  /** Opportunistic enrichment from the same `automerge.hold_engaged` row's `task_id`, "latest wins" — never the fact
   *  deciding whether the hold stands ({@link automergeHoldFromLedger} alone). Absent for a fleet-scoped hold. */
  taskId?: string;
  /** Who engaged the hold — {@link AutomergeHold.by}, carried through unchanged. */
  by: string;
  /** Why — {@link AutomergeHold.reason}, carried through unchanged; never a reason this board invents from a check or
   *  review field. */
  reason: string;
  /** W1-T7721 — the writer-gathered actor ({@link AutomergeHold.actor}); absent on rows older than the field. */
  actor?: MergeHoldActor;
  /** W1-T7721 — true when the actor contradicts the claimed `by` (an agent wrote a row naming someone else). */
  claimMismatch?: boolean;
  /** W1-T7721 — `by` plus who really set it, e.g. "Craig Oley (claimed); written by agent session …". */
  setter?: string;
}

/** THE FLEET IS RUNNING ON THE FALLBACK TOKEN RIGHT NOW — the newest `github_app.token_refresh_failed` is newer than
 *  the newest `github_app.token_refreshed`, so `refreshInstallationToken` left `process.env.GH_TOKEN` as found and
 *  every `gh` spawn since bills the PERSONAL token. A CURRENT-STATE read: a failure followed by a success is the system
 *  working. */
export interface TokenFallbackRow {
  /** Why the last exchange failed, verbatim off the row (`exchange timed out`, `exchange rejected: 403`, …). */
  reason: string;
  /** When that failure was recorded. */
  ts?: string;
  /** When the last SUCCESSFUL refresh was, if there has ever been one — absent means never. */
  lastOkTs?: string;
}

/** W1-T2392: one merged BUILD naming a task in its own prose that no credit surface claimed. WARN, NEVER CREDIT — a
 *  task credited wrongly is never built at all, worse than one credited late; this row changes no disposition. */
export interface UncreditedBuildRow {
  /** The task whose build merged uncredited. */
  taskId: string;
  /** The merged PR that names it in prose. */
  prNumber: number;
  prUrl: string;
  /** Which prose surface carried the id — a reader told "title" for a body-named build looks in the wrong half of it.
   *  Why: measured, 14 of 19 name it in the BODY only — docs/forensics/status-board.md */
  namedIn: "title" | "body";
}

/** W1-T9043: one filer family's parked filings. `ageDays` counts from the pinned escalation; `null` is a record the
 *  judge has not escalated yet (no escalate ruling, or an unreadable `judged_at`), never 0. */
export interface ParkedFamilyDigest {
  family: string;
  records: { id: string; ageDays: number | null }[];
}

/** NEEDS ME — the board's own escalation surface, distinct from `rmd serve`'s HTML "Needs me" panel, which is
 *  task-escalation-driven. A future sentinel is a new field here, not a new section. */
export interface NeedsMeSection {
  dispatchClaims?: DispatchClaimEscalation[];
  dispatchClaimsUnknownReason?: string;
  /** Queued machine filings still parked for a person or the ratified judge. Unknown when merge or
   *  durable release state cannot be read; a missing gateway never becomes a reassuring zero. */
  parkedProposals?: { count?: number; taskIds: string[]; unknownReason?: string };
  /** W1-T9043: the same parked filings rolled into one digest, every record grouped by its filer family with its
   *  age since escalation. Absent exactly when `parkedProposals` is unknown. */
  parkedDigest?: ParkedFamilyDigest[];
  costAnomaly: CostAnomalyRow[];
  imageDrift?: ImageDriftRow;
  /** W1-T1000003: currently-standing operator merge holds — empty (never `undefined`) when none stand, so the quiet
   *  case renders no row at all (design (iii)). */
  mergeHeld: MergeHeldRow[];
  /** W1-T2392: merged builds no credit surface claimed. EMPTY (never `undefined`) when none. Why: measured, 84 of 103
   *  recent builds ARE credited — docs/forensics/status-board.md */
  uncreditedBuilds: UncreditedBuildRow[];
  /** The standing App-token fallback, if one stands — absent when the last refresh succeeded, so a healthy fleet
   *  renders no row. */
  tokenFallback?: TokenFallbackRow;
  /** W1-T4192: dependency roots only a person can move, with the tasks each one holds. EMPTY when none; ABSENT when
   *  merge state could not be read, because an unknown is not a quiet board. */
  heldRoots?: HeldDependencyRoot[];
}

export interface StatusBoardModel {
  opsCatalog?: { outcome: "unreadable"; reason: string; observedAt: string }
    | { outcome: "ok"; observedAt: string; rows: Array<ReturnType<typeof publicOpsTaskFields> & { status: Task["status"]; indeterminate?: true }> };
  generatedAt: string;
  repositoryMaintenance?: RepositoryMaintenanceStatus[];
  liveness: LivenessSection;
  latches: LatchesSection;
  /** W1-T3381: `cadenceMarkerRows` judged against `CADENCE_MARKERS` — the judge's own seat on the
   *  model, so a stale or never-fired rung reaches the rendered board rather than only the pure
   *  function's return value. */
  cadence: CadenceSection;
  lastCycle: LastCycleSection;
  blockers: BlockersSection;
  queueHead: QueueHeadSection;
  /** W1-T13159. Optional as `idleLane` is; `buildStatusBoard` always sets it. */
  operatorBuilds?: OperatorBuildsSection;
  inbox: InboxSection;
  headroom: HeadroomSection;
  cacheHit: CacheHitSection;
  learningsInjection: LearningsInjectionSection;
  /** W1-T4939. Optional so a model assembled before this section existed still renders; `buildStatusBoard` always sets it. */
  idleLane?: IdleLaneSection;
  restartCost?: RestartCostSection;
  interventionShare?: string;
  interventionShareDaily?: Record<string, unknown>;
  spendPerMerged?: LatestSpendPerMerged;
  /** Selector-shadow misses left unfiled in the window, with the newest reason. ABSENT when none. Read-only. */
  selectorShadowUnreplayable?: SelectorShadowUnreplayable;
  needsMe: NeedsMeSection;
}

export interface RepositoryMaintenanceStatus {
  repo: string;
  outcome: string;
  reason: string;
  durationMs?: number;
  looseBefore?: number;
  looseAfter?: number;
  bytesBefore?: number;
  bytesAfter?: number;
  nextRetry?: number;
  lastSuccess?: number;
  lastFailure?: number;
  retryPending: boolean;
  gcLogVerdict: string;
}

export function repositoryMaintenanceStatus(lines: readonly Record<string, unknown>[]): RepositoryMaintenanceStatus[] {
  const latest = new Map<string, RepositoryMaintenanceStatus>();
  for (const row of lines) {
    if (!String(row.step).startsWith("repository_maintenance.")) continue;
    const repo = String(row.repo ?? "unknown");
    latest.set(repo, { repo, outcome: String(row.outcome ?? "unknown"), reason: String(row.reason ?? "unknown"),
      durationMs: row.duration_ms as number | undefined,
      looseBefore: row.loose_before as number | undefined, looseAfter: row.loose_after as number | undefined,
      bytesBefore: row.bytes_before as number | undefined, bytesAfter: row.bytes_after as number | undefined,
      nextRetry: row.next_retry as number | undefined, lastSuccess: row.last_success as number | undefined,
      lastFailure: row.last_failure as number | undefined, retryPending: row.retry_pending === true,
      gcLogVerdict: String(row.gc_log_after ?? row.gc_log_before ?? "unknown"),
    });
  }
  return [...latest.values()];
}

// ── Deps ─────────────────────────────────────────────────────────────────────────────────────

export interface StatusBoardDeps {
  opsCatalogApi?: OpsCatalogApi;
  opsBoardCatalog?: BoardCatalogContext;
  /** Per-service running/pid, plus the last run's exit code for `"deploy-supervisor"`. `launchctl` lives at the CLI
   *  layer (Rule 16), so this is required with no default in lib/. `lastExitCode` is `undefined` when unknown, never a
   *  fabricated `0`; `sensed` (W1-T2450) is `false` iff `launchctl` could not be invoked at all. */
  queryService: (service: ServiceName) => {
    running: boolean;
    pid: number | null;
    lastExitCode?: number;
    sensed?: boolean;
    sensor?: LivenessSensor;
  };
  /** The checkout to compare against `origin/main` (the daemon's own repoRoot). */
  repoDir: string;
  /** The deploy-supervisor's OWN installed `StartInterval` (seconds), read from the unit on disk so an install-time
   *  override cannot desync the overdue threshold. Defaults to {@link DEFAULT_SUPERVISOR_INTERVAL_S}: no plist read, no
   *  throw, from lib/. */
  resolveSupervisorIntervalS?: () => number | undefined;
  /** Ledger reader; defaults to status.ts's real `readLedgerLines`. */
  readLedger?: LedgerReader;
  /** LOCAL (no-fetch) resolution of `origin/main`'s sha — offline-safe by construction. Defaults to `git rev-parse
   *  origin/main` in `repoDir`; returns `undefined`, never throws, when it cannot be resolved. */
  resolveOriginMainSha?: (repoDir: string) => string | undefined;
  /** Clock; defaults to `Date.now`. Injectable so a test can assert an exact age. */
  now?: () => number;
  /** Crash-loop window/threshold; defaults to daemon.ts's `DEFAULT_CRASHLOOP_WINDOW`. */
  crashLoopWindow?: CrashLoopWindow;
  /** Pid-liveness probe for inflight-lock rows; defaults to drain-lock.ts's real check. */
  isPidAlive?: (pid: number) => boolean;

  // ── W1-T280 (DERIVED half) ────────────────────────────────────────────────────────────────

  /** Local (offline) `plan/tasks.yaml` read — the DAG QUEUE HEAD and INBOX resolve against. `undefined`, never a throw,
   *  when unreadable, degrading those two to a stated `unknownReason`. BLOCKERS needs no plan at all. */
  plan?: Plan;
  /** The batched GitHub gateway (status.ts's `buildBatchedGithub`) backing QUEUE HEAD's eligibility and INBOX's
   *  dep-merged predicate — read ONCE per render, never per row. Omitted or failing degrades exactly those two to a
   *  stated `unknownReason`; every other section is unaffected. */
  github?: GitHub;
  /** Local (no-network) evidence-anchor grep for INBOX; defaults to inbox.ts's `gitGrepAnchorTrue(repoDir,
   *  "origin/main", anchor)`. */
  grepAnchorTrue?: (anchor: EvidenceAnchor) => boolean;
  /** Async INBOX reader used by served renders; defaults to gitGrepAnchorTrueAsync. */
  grepAnchorTrueAsync?: (anchor: EvidenceAnchor) => Promise<boolean>;
  /** `state/inbox-proposals.json` reader; defaults to the real file under `root`, parsed by inbox.ts's own
   *  fail-soft-to-empty `parseProposalRegistry`. */
  readProposalRegistry?: () => Proposal[];
  /** `state/inbox-drafts.json` reader; defaults to the real file under `root`, parsed by inbox.ts's own
   *  fail-soft-to-empty `parseDraftCache`. */
  readDraftCache?: () => DraftCache;
  /** The headroom-governor switch (config.ts's `resolveHeadroomEnabled`) — a config read, injected like `queryService`
   *  rather than re-derived in lib/ (Rule 16). Omitted falls back to the product default (`true`), never a fabricated
   *  "off". */
  resolveHeadroomEnabled?: () => boolean;
  /** W1-T3381: `plan/policy.yaml`'s `minIntervalMinutes` for a {@link CadenceMarkerDef.policyKey} — a config read,
   *  injected like `resolveHeadroomEnabled` rather than re-derived in lib/ (Rule 16). Omitted falls every marker back
   *  to {@link CADENCE_DEFAULT_INTERVAL_MINUTES}, the conservative (can only under-report) direction. */
  resolveCadenceIntervalMinutes?: (policyKey: string) => number | undefined;
  /** Max rows QUEUE HEAD and BLOCKERS' blocked-PR class each show; defaults to 5. */
  queueHeadLimit?: number;
  /** W1-T1205: raw `git ls-remote --heads origin 'run-*'` output, parsed by drain.ts's {@link runBranchTaskIds} into
   *  the SAME `hasPushedRunBranch` predicate the dispatcher binds; QUEUE HEAD needs its own reader because this is a
   *  separate, unbatched call site. Live, no-fetch, git PROTOCOL. Returns `""`, never throws. */
  readPushedRunBranches?: (repoDir: string) => string;
  /** W1-T2264: read of the fleet-wide shared PAUSE hold (`sharedPauseRef`) — a git ref the file-sourced latch loop
   *  cannot see. Exactly ONE `git ls-remote`, never `checkSharedPause`, whose local-first fold would duplicate the
   *  local PAUSE row. Returns `"unreachable"`, never `"absent"`, when origin cannot be reached. */
  readSharedPauseState?: (repoDir: string) => SharedPauseRead;
  /** W1-T2270: read of every held per-task dispatch claim (`refs/rmd-dispatch/<taskId>`), the namespace STATIC_LATCHES
   *  cannot see. `decideDispatchClaimRelease` refuses a timed expiry because a stranded claim is "a visible ref an
   *  operator can drop"; this read makes that true. ONE `git ls-remote`; `{status: "unreachable"}` is never "no claim
   *  held". */
  readDispatchClaims?: (repoDir: string) => DispatchClaimsRead;
  localHost?: string;
}

// ── origin/main (local, no fetch) ───────────────────────────────────────────────────────────

function defaultResolveOriginMainSha(repoDir: string): string | undefined {
  try {
    const sha = execFileSync("git", ["-C", repoDir, "rev-parse", "origin/main"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

/** Real default for {@link StatusBoardDeps.readPushedRunBranches} — see that field's own doc. */
function defaultReadPushedRunBranches(repoDir: string): string {
  try {
    return execFileSync("git", ["-C", repoDir, "ls-remote", "--heads", "origin", "run-*"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).toString();
  } catch {
    return "";
  }
}

/** Real default for {@link StatusBoardDeps.readSharedPauseState}. GUARDED ON `.git` EXISTING FIRST, so a `repoDir` that
 *  is not a checkout reads `"absent"`; a real checkout that cannot reach `origin` still reads `"unreachable"`. */
function defaultReadSharedPauseState(repoDir: string): SharedPauseRead {
  if (!fs.existsSync(join(repoDir, ".git"))) return "absent";
  return readSharedPause(realSharedPauseGitDeps(repoDir));
}

/** W1-T2270: every held `refs/rmd-dispatch/<taskId>` claim via exactly ONE `git ls-remote` — {@link
 *  defaultReadSharedPauseState}'s cost profile over a namespace. `"unreachable"` on a nonzero exit: a failed read is
 *  never `"clear"`. Anchor metadata is read at that exact SHA; an unreadable age stays unknown. */
export type DispatchClaimsRead =
  | { readonly status: "clear" }
  | { readonly status: "held"; readonly claims: ReadonlyArray<DispatchClaimObservation> }
  | { readonly status: "unreachable" };

/** Every `refs/rmd-dispatch/<taskId>` line off the `ls-remote`, parsed the same split-on-tab way {@link
 *  runBranchTaskIds} parses its own sweep — a malformed or unrelated line is skipped rather than thrown. */
function parseDispatchClaimLsRemote(output: string): ReadonlyArray<{ taskId: string; holder: string }> {
  const prefix = dispatchClaimRef(""); // "refs/rmd-dispatch/" — the SAME builder the reserver uses
  const out: Array<{ taskId: string; holder: string }> = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const [sha, ref] = line.split("\t");
    if (!sha || !ref || !ref.startsWith(prefix)) continue;
    const taskId = ref.slice(prefix.length);
    if (taskId) out.push({ taskId, holder: sha });
  }
  return out;
}

/** Real default for {@link StatusBoardDeps.readDispatchClaims}. Guarded on `.git` existing first, like {@link
 *  defaultReadSharedPauseState}: no repo here means no remote could exist to be unreachable. */
function defaultReadDispatchClaims(repoDir: string): DispatchClaimsRead {
  if (!fs.existsSync(join(repoDir, ".git"))) return { status: "clear" };
  let stdout: string;
  try {
    stdout = execFileSync("git", ["-C", repoDir, "ls-remote", "origin", `${dispatchClaimRef("")}*`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).toString();
  } catch {
    return { status: "unreachable" };
  }
  const claims = parseDispatchClaimLsRemote(stdout);
  return claims.length ? { status: "held", claims: claims.map((claim) => ({
    ...claim,
    ...readDispatchClaimAnchor(claim.holder, {
      run: (args) => {
        try {
          return { status: 0, stdout: execFileSync("git", ["-C", repoDir, ...args], {
            encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
          }), stderr: "" };
        } catch (error) {
          const failure = error as { status?: number; stderr?: string | Buffer; message?: string };
          return { status: failure.status ?? 1, stdout: "", stderr: String(failure.stderr ?? failure.message ?? error) };
        }
      },
    }),
  })) } : { status: "clear" };
}

// ── Ledger derivation ────────────────────────────────────────────────────────────────────────

interface BootInfo {
  ts?: string;
  headSha?: string;
  /** Every `daemon.boot` line ({@link detectDaemonCrashLoop} sorts internally), each carrying why the boot before it
   *  ended (W1-T2450). One preceded by a `daemon.summary` with `stopReason: "stale"` was a FRESHNESS restart, tagged so
   *  routine restarts are told from crashes. */
  allBoots: DaemonBootTimestamp[];
}

function deriveDaemonBoots(lines: ReadonlyArray<Record<string, unknown>>): BootInfo {
  let bestTs: string | undefined;
  let bestParsed = -Infinity;
  let bestHeadSha: string | undefined;
  // W1-T2450: every `daemon.summary` line's `ts`/`stopReason`, gathered in the SAME pass and paired to each boot by
  // nearest-preceding timestamp, never input order — a rotation union is not guaranteed chronological.
  const summaries: { ms: number; stopReason?: string }[] = [];
  const bootLines: { ts: string; ms: number; headSha?: string }[] = [];
  for (const line of lines) {
    const ts = typeof line.ts === "string" ? line.ts : undefined;
    const parsed = ts ? Date.parse(ts) : NaN;
    if (line.step === "daemon.summary") {
      if (Number.isFinite(parsed)) summaries.push({ ms: parsed, stopReason: typeof line.stopReason === "string" ? line.stopReason : undefined });
      continue;
    }
    if (line.step !== "daemon.boot") continue;
    if (ts) bootLines.push({ ts, ms: parsed, headSha: typeof line.head_sha === "string" ? line.head_sha : undefined });
    if (!Number.isFinite(parsed) || parsed < bestParsed) continue;
    bestParsed = parsed;
    bestTs = ts;
    bestHeadSha = typeof line.head_sha === "string" ? line.head_sha : undefined;
  }
  summaries.sort((a, b) => a.ms - b.ms);
  const allBoots: DaemonBootTimestamp[] = bootLines.map((boot) => {
    if (!Number.isFinite(boot.ms)) return { ts: boot.ts };
    let nearest: { ms: number; stopReason?: string } | undefined;
    for (const s of summaries) {
      if (s.ms >= boot.ms) break; // summaries is ascending: the first non-earlier one ends the search
      nearest = s;
    }
    return nearest?.stopReason === "stale" ? { ts: boot.ts, priorExitReason: "freshness" } : { ts: boot.ts };
  });
  return { ts: bestTs, headSha: bestHeadSha, allBoots };
}

/** The newest `daemon.*` activity strictly after `sinceTs` — prefix-matched exactly as `deriveLastPoll`
 *  (daemon-health.ts) matches, NEVER on a step name. Why: the ten hours LAST CYCLE stayed pinned —
 *  docs/forensics/status-board.md */
function newestDaemonActivityAfter(
  lines: ReadonlyArray<Record<string, unknown>>,
  sinceTs: string | undefined,
): string | undefined {
  if (!sinceTs) return undefined;
  const since = Date.parse(sinceTs);
  if (!Number.isFinite(since)) return undefined;
  let bestTs: string | undefined;
  let best = -Infinity;
  for (const line of lines) {
    const step = typeof line.step === "string" ? line.step : undefined;
    if (!step || !step.startsWith("daemon.")) continue;
    const ts = typeof line.ts === "string" ? line.ts : undefined;
    const parsed = ts ? Date.parse(ts) : NaN;
    if (!Number.isFinite(parsed) || parsed <= since || parsed < best) continue;
    best = parsed;
    bestTs = ts;
  }
  return bestTs;
}

function deriveLastCycle(lines: ReadonlyArray<Record<string, unknown>>): { ts?: string; summary?: LastCycleSummary } {
  let bestTs: string | undefined;
  let bestParsed = -Infinity;
  let bestSummary: LastCycleSummary | undefined;
  for (const line of lines) {
    if (line.step !== "daemon.summary") continue;
    const ts = typeof line.ts === "string" ? line.ts : undefined;
    const parsed = ts ? Date.parse(ts) : NaN;
    if (!Number.isFinite(parsed) || parsed < bestParsed) continue;
    bestParsed = parsed;
    bestTs = ts;
    bestSummary = {
      attempted: Array.isArray(line.attempted) ? (line.attempted as unknown[]).filter((x): x is string => typeof x === "string") : [],
      merged: Array.isArray(line.merged) ? (line.merged as unknown[]).filter((x): x is string => typeof x === "string") : [],
      stopReason: typeof line.stopReason === "string" ? line.stopReason : "unknown",
      stopDetail: typeof line.stopDetail === "string" ? line.stopDetail : undefined,
      costUsd: typeof line.costUsd === "number" ? line.costUsd : 0,
      ticks: typeof line.ticks === "number" ? line.ticks : 0,
    };
  }
  return { ts: bestTs, summary: bestSummary };
}

interface SupervisorTick {
  ts?: string;
  step?: string;
}

/** The latest `deploy.*` ledger line — every `rmd deploy-run` cycle logs exactly one, so this is the supervisor's
 *  recency heartbeat, read as {@link deriveDaemonBoots} reads the daemon's. Failure comes from `launchctl list`'s exit
 *  code, never a step name. */
function deriveSupervisorTick(lines: ReadonlyArray<Record<string, unknown>>): SupervisorTick {
  let bestTs: string | undefined;
  let bestParsed = -Infinity;
  let bestStep: string | undefined;
  for (const line of lines) {
    const step = typeof line.step === "string" ? line.step : undefined;
    if (!step || !step.startsWith("deploy.")) continue;
    const ts = typeof line.ts === "string" ? line.ts : undefined;
    const parsed = ts ? Date.parse(ts) : NaN;
    if (!Number.isFinite(parsed) || parsed < bestParsed) continue;
    bestParsed = parsed;
    bestTs = ts;
    bestStep = step;
  }
  return { ts: bestTs, step: bestStep };
}

// ── LATCHES table (DATA — a marker added later is a row, not a branch) ─────────────────────────

function readJsonMarker(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null; // absent, or present-but-unparseable — either way, no extra detail to show
  }
}

/** AGE for a marker file: prefer its own `requestedAt`/`at` JSON field; fall back to the file's mtime (e.g.
 *  DEPLOY_AUTO, a bare touch file with no JSON body at all). */
function markerAgeMs(path: string, json: Record<string, unknown> | null, nowMs: number): number | undefined {
  const iso = typeof json?.requestedAt === "string" ? json.requestedAt : typeof json?.at === "string" ? json.at : undefined;
  const parsed = iso ? Date.parse(iso) : NaN;
  if (Number.isFinite(parsed)) return Math.max(0, nowMs - parsed);
  try {
    return Math.max(0, nowMs - fs.statSync(path).mtimeMs);
  } catch {
    return undefined;
  }
}

/** Read a cadence marker only after the existence check. The board's blocked-PR projection uses
 * a sentinel root, where every cadence marker is intentionally absent. */
function cadenceMarkerAgeMs(path: string, nowMs: number): number | undefined {
  if (!fs.existsSync(path)) return undefined;
  return markerAgeMs(path, readJsonMarker(path), nowMs);
}

interface StaticLatchDef {
  name: string;
  path: (root: string) => string;
  consequence: (json: Record<string, unknown> | null) => string;
  /** Optional: why this latch's instruction no longer applies — see {@link LatchRow.superseded}. */
  superseded?: (json: Record<string, unknown> | null, originMainSha?: string) => string | undefined;
}

/** What a DEPLOY_FAILED latch actually MEANS, branched on the `kind` the deployer wrote. THE TWO KINDS MUST NOT SHARE A
 *  SENTENCE: the dirty-tree arm returns before `pullFf`, so nothing is pulled or reset, and only the health-check arm
 *  rolls back. An unrecognised `kind` renders NEITHER — asserting one of two incompatible facts on no evidence is the
 *  defect. The deployer's message is appended VERBATIM on every arm. */
export function deployFailedConsequence(json: Record<string, unknown> | null): string {
  const kind = typeof json?.kind === "string" ? json.kind : undefined;
  const failedHead = typeof json?.failedHead === "string" ? json.failedHead.slice(0, 12) : undefined;
  const rawMessage = typeof json?.message === "string" ? json.message : undefined;
  // The old default asserted a health-check failure, which is the same unfounded claim one level down — a message-less
  // alert says only that a deploy failed.
  const message = rawMessage ?? "no message recorded";
  const detail = `(${message}${failedHead ? `; failed head ${failedHead}` : ""})`;

  if (kind === "dirty-tree-conflict") {
    return (
      `the fast-forward was REFUSED and nothing was deployed — the checkout was NOT pulled or reset ` +
      `and the daemon is still on the head it already had; the named files are uncommitted local ` +
      `changes in the install checkout ${detail}`
    );
  }
  if (kind === "health-check-rollback") {
    return `the checkout was rolled back — the daemon is running the PRIOR head ${detail}`;
  }
  return (
    `a deploy failed and the alert does not record WHICH kind — it may have been rolled back or ` +
    `refused before pulling; check the deploy.* ledger rows rather than assuming either ${detail}`
  );
}

/** Ordered by operational urgency — also the order rows render in (most-actionable first). */
// W1-T3236: cadence markers detect silent periodic rungs even while the fleet runs normally.
// The latch table watches operator levers, not cadence. Skipping an absent latch is correct;
// skipping an absent cadence marker would hide a rung that never fired.

/** One periodic rung's marker, and the policy interval its own cadence is paced by. */
export interface CadenceMarkerDef {
  /** The rung, as an operator names it. */
  name: string;
  /** Marker filename under `<root>/state`. */
  file: string;
  /** `plan/policy.yaml` key whose `minIntervalMinutes` paces this rung, when one exists. */
  policyKey?: string;
  /** W1-T3755's sibling defect: a rung whose OWN period is fixed in code rather than in policy
   *  declares it here. Such a rung MAY NOT RELY ON THE FALLBACK — see
   *  {@link CADENCE_DEFAULT_INTERVAL_MINUTES}, whose conservatism holds only for rungs faster than
   *  a day. Checked by {@link cadenceDefsMisjudgedByFallback}, not left to a comment. */
  intervalMinutes?: number;
  /** The service that writes this marker, when its liveness is available on this board. */
  writer?: ServiceName;
}

/** Primary stale bound: three of the rung's own intervals allow a missed fire.
 * A global age would flag healthy slow rungs and miss dead fast ones. */
export const CADENCE_STALE_INTERVALS = 3;

/** Fallback pacing for a rung whose interval `plan/policy.yaml` does not declare. A DAY, which is
 *  longer than every declared interval, so an undeclared rung is judged conservatively and this
 *  default can only ever under-report. */
export const CADENCE_DEFAULT_INTERVAL_MINUTES = 24 * 60;

/** Seven days in minutes — the weekly docket's own period. */
export const SEVEN_DAYS_MINUTES = 7 * 24 * 60;

/** The nine markers periodic rungs write. DATA — a rung added later is a row, not a branch. */
export const CADENCE_MARKERS: readonly CadenceMarkerDef[] = [
  { name: "retro", file: "last-retro.json", policyKey: "retro" },
  { name: "measurement-cadence", file: "last-measurement-cadence.json", policyKey: "measurementCadence" },
  { name: "digest-cadence", file: "last-digest-cadence.json", policyKey: "digestCadence" },
  { name: "board-review", file: "last-board-review.json", policyKey: "boardReview" },
  { name: "wipe-test-cadence", file: "last-wipe-test-cadence.json", policyKey: "wipeTestCadence" },
  { name: "ci-learning-cadence", file: "last-ci-learning-cadence.json", policyKey: "ciLearningCadence" },
  { name: "auto-triage", file: "last-auto-triage.json", policyKey: "autoTriage" },
  // Match feedbackDocketDue's SEVEN_DAYS_MS: the daily fallback falsely marked this weekly rung stale.
  // Live-board observation: 2026-09-18 (96 of 168 healthy hours flagged).
  { name: "feedback-docket", file: "last-feedback-docket.json", intervalMinutes: SEVEN_DAYS_MINUTES },
  { name: "last-seen", file: "last-seen.json", writer: "serve" },
];

/** FOUR STATES. `fresh`, `stale`, `never` and `writer-stopped` are different operator actions:
 *  reporting a never-fired rung as stale sends someone hunting a regression in a rung with no
 *  history, and SKIPPING it — what the latch loop does with an absent file — reports a dead rung as
 *  nothing at all. */
export type CadenceMarkerState = "fresh" | "stale" | "never" | "writer-stopped";

export interface CadenceMarkerRow {
  name: string;
  state: CadenceMarkerState;
  /** Age of the marker's own timestamp; absent when the marker is. */
  ageMs?: number;
  /** The interval this row was judged against, in minutes — so a reader can see WHY it is stale. */
  intervalMinutes: number;
  /** What an operator should take from it. */
  consequence: string;
}

/** W1-T3381: the seat on {@link StatusBoardModel} `cadenceMarkerRows`' judgment reaches — a
 *  `CadenceMarkerRow[]` had a producer and a proof suite (W1-T3236) and no field to land in, so
 *  every acceptance proof passed against the pure function directly and none of them could have
 *  noticed a rung going quiet on the board an operator actually reads. */
export interface CadenceSection {
  rows: CadenceMarkerRow[];
}

/** Judge markers purely from injected ages, intervals and writer observations.
 * Missing/unparseable ages always mean `never`, regardless of current writer liveness.
 * Undeclared intervals use {@link CADENCE_DEFAULT_INTERVAL_MINUTES}. Only stale markers may
 * become `writer-stopped`, requiring a positive stopped observation; unsensed is not stopped.
 * Unnamed or unobserved writers retain the original three-state judgment. */
/** Find undeclared intervals whose real periods exceed {@link CADENCE_DEFAULT_INTERVAL_MINUTES}.
 * The fallback's "can only ever under-report" promise fails for slower rungs: a weekly rung
 * gets 72h grace for a 168h cadence. {@link cadenceDefsMisjudgedByFallback} exposes that mismatch. */
export function cadenceDefsMisjudgedByFallback(
  defs: readonly CadenceMarkerDef[],
  realPeriodMinutesFor: (def: CadenceMarkerDef) => number | undefined,
): string[] {
  return defs
    .filter((def) => {
      if (def.intervalMinutes !== undefined) return false;
      const real = realPeriodMinutesFor(def);
      return real !== undefined && real > CADENCE_DEFAULT_INTERVAL_MINUTES;
    })
    .map((def) => def.name);
}

export function cadenceMarkerRows(
  markers: readonly CadenceMarkerDef[],
  readMarkerAgeMs: (def: CadenceMarkerDef) => number | undefined,
  intervalMinutesFor: (def: CadenceMarkerDef) => number | undefined,
  writerStateFor?: (writer: ServiceName) => LivenessState,
): CadenceMarkerRow[] {
  return markers.map((def) => {
    const intervalMinutes = def.intervalMinutes ?? intervalMinutesFor(def) ?? CADENCE_DEFAULT_INTERVAL_MINUTES;
    const ageMs = readMarkerAgeMs(def);
    if (ageMs === undefined) {
      // `never` describes marker history, independent of the writer's current liveness.
      return {
        name: def.name,
        state: "never",
        intervalMinutes,
        consequence: `no ${def.file} has ever been written — this rung has never fired, which is not the same as overdue`,
      };
    }
    const budgetMs = intervalMinutes * 60_000 * CADENCE_STALE_INTERVALS;
    if (ageMs <= budgetMs) {
      return { name: def.name, state: "fresh", ageMs, intervalMinutes, consequence: `advanced within ${CADENCE_STALE_INTERVALS} of its own intervals` };
    }
    // Suppress a stale verdict only for a positively stopped writer, never an unsensed one.
    // A deliberately stopped service cannot advance its marker; a running service should.
    if (def.writer && writerStateFor?.(def.writer) === "stopped") {
      return {
        name: def.name,
        state: "writer-stopped",
        ageMs,
        intervalMinutes,
        consequence: `writer is not running (${def.writer}) — no cadence is expected`,
      };
    }
    return {
      name: def.name,
      state: "stale",
      ageMs,
      intervalMinutes,
      consequence:
        `${def.file} has not advanced in ${Math.floor(ageMs / 3_600_000)}h against a ${intervalMinutes}-minute cadence ` +
        `(${CADENCE_STALE_INTERVALS} intervals allowed) — the rung is firing and failing, or not firing`,
    };
  });
}

const STATIC_LATCHES: readonly StaticLatchDef[] = [
  {
    name: "DEPLOY_FAILED",
    path: deployFailedAlertPath,
    consequence: (json) => deployFailedConsequence(json),
    // THE DEPLOYER'S OWN RETRY TEST, REUSED RATHER THAN RESTATED. `decideDeployTrigger` refuses an auto-retry only
    // while `originMain === lastFailedHead`, so past that head the supervisor retries by itself. One `sameCommit` call:
    // advice and machinery cannot disagree.
    superseded: (json, originMainSha) => {
      const failedHead = typeof json?.failedHead === "string" ? json.failedHead : undefined;
      if (!failedHead || !originMainSha) return undefined; // cannot tell ⇒ the instruction stands
      if (sameCommit(originMainSha, failedHead)) return undefined; // still the head to deploy
      return `origin/main has moved past the failed head — the supervisor retries on its own; nothing to re-deploy`;
    },
  },
  {
    name: "STOP",
    path: stopFilePath,
    consequence: (json) => {
      const reason = typeof json?.reason === "string" ? json.reason : undefined;
      return (
        `the running drain/daemon halts within one tick${reason ? ` (${reason})` : ""}` +
        ` — one-shot, auto-clears when that run ends`
      );
    },
  },
  {
    name: "PAUSE",
    path: pauseFilePath,
    consequence: (json) => {
      const reason = typeof json?.reason === "string" ? json.reason : undefined;
      return `no new task spawns until \`rmd resume\`${reason ? ` (${reason})` : ""} — any in-flight task still completes; actor: ${describeActorEvidence(json?.actor_evidence)}`;
    },
  },
  {
    name: "QUIET_HOURS",
    path: quietHoursFilePath,
    consequence: () => "new daemon dispatch is deferred while sweeps and in-flight work keep completing",
  },
  {
    name: "DEPLOY_AUTO",
    path: deployAutoPath,
    consequence: () => "the supervisor auto-deploys any new origin/main HEAD once health-checked, without a manual `rmd deploy`",
  },
];

function buildLatchRows(
  root: string,
  nowMs: number,
  isPidAlive: (pid: number) => boolean,
  // A pre-bound thunk (the caller has already closed over `deps.repoDir`), mirroring `isPidAlive` above, so a test can
  // inject any three-way answer without needing a real repo checkout.
  readSharedPauseState: () => SharedPauseRead,
  // APPENDED LAST and optional, so no positional caller shifts. `undefined` (origin/main unresolvable) claims NO
  // supersession and the instruction stands — an unreadable answer must never silence a real failure.
  originMainSha?: string,
  // W1-T2270: same pre-bound-thunk shape and same appended-last convention as above. Omitted reads as `{status:
  // "clear"}`, matching a repo that has never taken a dispatch claim.
  readDispatchClaims: () => DispatchClaimsRead = () => ({ status: "clear" }),
  // W1-T2446: same appended-last convention — the merge credit the held-claim row's text asserted away rather than
  // consulted. It only stops that row claiming "no landed work observed" for a merged task. Omitted reads as `() =>
  // false`.
  isMerged: MergedSet = () => false,
): LatchRow[] {
  const rows: LatchRow[] = [];

  for (const def of STATIC_LATCHES) {
    const path = def.path(root);
    if (!fs.existsSync(path)) continue;
    const json = readJsonMarker(path);
    rows.push({
      name: def.name,
      ageMs: markerAgeMs(path, json, nowMs),
      consequence: def.consequence(json),
      superseded: def.superseded?.(json, originMainSha),
    });
  }

  // Shared cross-host PAUSE hold (W1-T2264) — `refs/rmd-pause/hold`, a git ref every row above is blind to, read via
  // ONE `ls-remote`. Since W1-T7727 only `rmd pause --fleet` writes it (a plain `rmd pause` holds one instance's local
  // flag). LOCAL FIRST: this instance's own PAUSE row already says it is held, so the fleet-wide row appears once that
  // flag is gone; the gate (checkSharedPause) reads the same order.
  if (!rows.some((r) => r.name === "PAUSE")) {
    const sharedPause = readSharedPauseState();
    if (sharedPause === "held") {
      rows.push({
        name: "SHARED_PAUSE",
        consequence:
          `no new task spawns fleet-wide until \`rmd resume --fleet\` clears ${sharedPauseRef()} — ` +
          "any in-flight task still completes",
      });
    } else if (sharedPause === "unreachable") {
      // Q3: unreachable means dispatch held; report uncertainty, never "clear" or a confirmed hold.
      rows.push({
        name: "SHARED_PAUSE",
        consequence:
          `cannot reach origin to read ${sharedPauseRef()} — holding rather than dispatching ` +
          "optimistically (an unreachable remote is never read as clear)",
      });
    }
  }

  // W1-T2270: expose refs/rmd-dispatch/<taskId>, outside STATIC_LATCHES. Cross-host liveness is
  // undecidable; `decideDispatchClaimRelease` leaves another lane's claim to an OPERATOR.
  const dispatchClaims = readDispatchClaims();
  if (dispatchClaims.status === "held") {
    for (const { taskId, holder, identity, metadataError } of dispatchClaims.claims) {
      // W1-T2446: consult this render's merge projection before claiming no landed work;
      // dropping the claim remains the operator's decision.
      rows.push({
        name: `dispatch-claim:${taskId}`,
        ageMs: dispatchClaimAgeMs(identity, nowMs),
        consequence: (isMerged(taskId)
          ? `${taskId}'s dispatch claim ${dispatchClaimRef(taskId)} is held (holder ${holder}) — ${taskId} ` +
            `is credited MERGED, so this claim is stale, not live-guarded work: drop it with ` +
            `git push origin :${dispatchClaimRef(taskId)}`
          : `${taskId}'s dispatch claim ${dispatchClaimRef(taskId)} is held (holder ${holder}) with no ` +
            `landed work observed — a new dispatch of ${taskId} is refused until an operator drops it: ` +
            `git push origin :${dispatchClaimRef(taskId)}`) +
          (metadataError ? ` — age unknown: ${metadataError}` : ""),
      });
    }
  } else if (dispatchClaims.status === "unreachable") {
    // Q3 fail-closed: a failed claim read is undetermined, never a clear fleet.
    rows.push({
      name: "DISPATCH_CLAIMS",
      consequence:
        `cannot reach origin to read held dispatch claims (${dispatchClaimRef("")}*) — undetermined, ` +
        "not clear: a task may be silently stranded on another lane's unreleased claim and this board " +
        "cannot yet tell which",
    });
  }

  // LIVE locks only, matching run-task.ts's liveInflightRuns; dead pids are stale debris.
  const inflightDir = join(root, "state", "inflight");
  try {
    for (const entry of fs.readdirSync(inflightDir)) {
      if (!entry.endsWith(".lock")) continue;
      const taskId = entry.slice(0, -".lock".length);
      const info = readInflightLock(inflightDir, taskId);
      if (!info || !isPidAlive(info.pid)) continue;
      const parsed = Date.parse(info.startedAt);
      rows.push({
        name: `inflight:${taskId}`,
        ageMs: Number.isFinite(parsed) ? Math.max(0, nowMs - parsed) : undefined,
        consequence: `a run of ${taskId} is in flight (pid ${info.pid}, run ${info.run_id}) — a second dispatch of the same task is refused until this releases`,
      });
    }
  } catch {
    // no state/inflight dir yet — nothing in flight
  }

  // Pending kicks — the console's "Run now" marker, one per queued task id.
  for (const kick of pendingKicks(root)) {
    const parsed = Date.parse(kick.requestedAt);
    rows.push({
      name: `kick:${kick.taskId}`,
      ageMs: Number.isFinite(parsed) ? Math.max(0, nowMs - parsed) : undefined,
      consequence: `${kick.taskId} will be dispatched at the daemon's next poll, if runnable`,
    });
  }

  // drain-now: PEEK ONLY; only the daemon may consume the request this board reports.
  const drainNowPath = drainNowFilePath(root);
  if (fs.existsSync(drainNowPath)) {
    const json = readJsonMarker(drainNowPath);
    rows.push({
      name: "drain-now",
      ageMs: markerAgeMs(drainNowPath, json, nowMs),
      consequence: "the daemon runs one dispatch cycle immediately at its next poll",
    });
  }

  return rows;
}

// ── NEXT ACTION tables (policy as data — rule 2) ────────────────────────────────────────────────

interface NextActionRule<TCtx> {
  applies: (ctx: TCtx) => boolean;
  action: (ctx: TCtx) => string;
}

function pickNextAction<TCtx>(rules: readonly NextActionRule<TCtx>[], ctx: TCtx): string | undefined {
  for (const rule of rules) {
    if (rule.applies(ctx)) return rule.action(ctx);
  }
  return undefined;
}

interface LivenessCtx {
  services: ServiceLivenessRow[];
  headVsOriginMain: StaleFlag;
  crashLoop: CrashLoopVerdict;
}

const LIVENESS_NEXT_ACTIONS: readonly NextActionRule<LivenessCtx>[] = [
  {
    // Incident (b): a crash-loop must read as a named condition, never "queue not processing".
    applies: (ctx) => ctx.crashLoop.breached,
    action: (ctx) =>
      `crash-loop: ${ctx.crashLoop.windowBoots.length} boots in the last ${Math.round(ctx.crashLoop.windowMs / 60_000)}m — investigate the boot cause before restarting anything`,
  },
  {
    applies: (ctx) => ctx.headVsOriginMain.status === "stale",
    action: (ctx) => {
      const s = ctx.headVsOriginMain as { status: "stale"; headSha: string; originSha: string };
      return (
        `the daemon is running stale code (${s.headSha.slice(0, 12)} vs origin/main ${s.originSha.slice(0, 12)})` +
        ` — \`rmd deploy\` to fast-forward + restart at the next idle gap`
      );
    },
  },
  {
    // W1-T3759: name missing daemon.boot head_sha; `rmd deploy` also skips without it.
    // Apply after real staleness, before no-sensor/stopped rules. canCompareHeadVsOrigin admits
    // running or unsensed daemons: missing head evidence differs from missing service evidence.
    applies: (ctx) => {
      const row = ctx.services.find((s) => s.service === "daemon");
      return (
        ctx.headVsOriginMain.status === "unknown" &&
        row !== undefined &&
        row.headSha === undefined &&
        livenessState(row) !== "stopped" &&
        livenessState(row) !== "unknown"
      );
    },
    action: () =>
      "unknown running head — no `daemon.boot` head_sha is on record, so head vs origin/main " +
      "cannot be judged; `rmd deploy` cannot clear this (it skips for the same missing record) " +
      "— the gap is in the boot record, not in the code needing a deploy",
  },
  {
    // A daemon row reading `"unknown"` must never be advised on as a `"stopped"` one — `rmd up` is nonsense
    // for a process this panel could not sense. Checked BEFORE the `"stopped"` rule so the unknown case wins.
    applies: (ctx) => {
      const row = ctx.services.find((s) => s.service === "daemon");
      return row !== undefined && livenessState(row) === "unknown";
    },
    action: () =>
      "no liveness sensor on this host — daemon/deploy-supervisor liveness cannot be read here",
  },
  {
    applies: (ctx) => {
      const row = ctx.services.find((s) => s.service === "daemon");
      return row !== undefined && livenessState(row) === "stopped";
    },
    action: () => "the daemon is not running — `rmd up` (or `rmd daemon ...`) to resume the fleet",
  },
  {
    // deploy-supervisor is a periodic one-shot: `running: false` between ticks is its NORMAL rest state, so this fires
    // only once a tick is actually overdue or failing.
    applies: (ctx) => {
      const row = ctx.services.find((s) => s.service === "deploy-supervisor");
      return row !== undefined && livenessState(row) === "overdue";
    },
    action: (ctx) => {
      const row = ctx.services.find((s) => s.service === "deploy-supervisor")!;
      return row.lastExitCode !== undefined && row.lastExitCode !== 0
        ? `deploy-supervisor's last run exited ${row.lastExitCode} — check state/logs/supervisor.err.log`
        : "deploy-supervisor has missed its interval — check it is loaded (`launchctl print gui/$UID/com.remudero.supervisor`) and state/logs/supervisor.err.log";
    },
  },
];

const LATCHES_NEXT_ACTIONS: readonly NextActionRule<LatchesSection>[] = [
  {
    // Incident (a): DEPLOY_FAILED must never sit invisible again. `!r.superseded` IS THE FIX — a row whose failed head
    // origin/main has passed needs no action, so the row stays and the instruction goes.
    applies: (ctx) => ctx.rows.some((r) => r.name === "DEPLOY_FAILED" && !r.superseded),
    action: () => "inspect state/DEPLOY_FAILED and re-deploy once fixed (`rmd deploy`)",
  },
  {
    applies: (ctx) => ctx.rows.some((r) => r.name === "STOP"),
    action: () => "STOP is set — no action needed unless unexpected; it auto-clears when the halted run ends",
  },
  {
    // W1-T2264: this row can be a hold ANOTHER host set, so — unlike PAUSE below — it never names the releasing action.
    // The row's own consequence already names the ref and the remedy.
    applies: (ctx) => ctx.rows.some((r) => r.name === "SHARED_PAUSE"),
    action: () => "a cross-host hold may be affecting dispatch beyond this host — see the SHARED_PAUSE row above before assuming it is local",
  },
  {
    // W1-T2270: same reasoning as SHARED_PAUSE above — never names the releasing action itself, and this covers both
    // the confirmed-held rows and the single unreachable-remote row.
    applies: (ctx) => ctx.rows.some((r) => r.name.startsWith("dispatch-claim:") || r.name === "DISPATCH_CLAIMS"),
    action: () =>
      "a per-task dispatch claim may be stranding a task on another lane — see the dispatch-claim row(s) above for the ref and holder to drop",
  },
  {
    applies: (ctx) => ctx.rows.some((r) => r.name === "PAUSE"),
    action: () => "no new work will dispatch — `rmd resume` when ready to continue",
  },
];

const LAST_CYCLE_NEXT_ACTIONS: readonly NextActionRule<LastCycleSection>[] = [
  {
    applies: (ctx) => ctx.found && ctx.summary?.stopReason === "blocked" && !ctx.supersededByTs,
    action: (ctx) => `the last cycle stopped BLOCKED${ctx.summary?.stopDetail ? ` — ${ctx.summary.stopDetail}` : ""} — resolve the blocking task before the next cycle`,
  },
  {
    applies: (ctx) => ctx.found && ctx.summary?.stopReason === "error" && !ctx.supersededByTs,
    action: (ctx) => `the last cycle stopped on an unexpected ERROR${ctx.summary?.stopDetail ? ` — ${ctx.summary.stopDetail}` : ""} — check the ledger around this run`,
  },
];

// ── W1-T280 helpers — plan/GitHub read (once) ───────────────────────────────────────────────

function tryLoadDefaultPlan(repoDir: string): Plan | undefined {
  try {
    return loadPlan(join(repoDir, "plan", "tasks.yaml"));
  } catch {
    return undefined; // no tasks.yaml at repoDir (offline checkout, test fixture, ...) — never a throw
  }
}

function readTextFileIfExists(path: string): string | undefined {
  try {
    return fs.readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** ONE batched projection pass over the whole plan (status.ts's `projectPlan`, which fetches GitHub once and shares it)
 *  — the single remote read backing QUEUE HEAD's eligibility, INBOX's dep-merged predicate and BLOCKERS'
 *  `indeterminate` class. Returns a stated `unknownReason` instead: never a throw, never a per-row fetch. */
function projectPlanOnce(
  plan: Plan | undefined,
  github: GitHub | undefined,
  ledgerPath: string,
  lines: Array<Record<string, unknown>>,
  now: () => number,
  ledgerIndex?: LedgerIndex,
): { projections?: Map<string, StatusProjection>; unknownReason?: string } {
  if (!plan) return { unknownReason: "plan/tasks.yaml is unreadable — dispatch eligibility cannot be resolved" };
  if (!github) return { unknownReason: "no GitHub gateway configured for this read" };
  const deriveDeps: DeriveDeps = { ledgerPath, github, readLedger: () => lines, now,
    // W1-T19304: a report never saves a merge credit: it can rest on a file list the report did not read.
    writeCreditStore: SERVE_KEEPS_CREDITS_IN_MEMORY, ...(ledgerIndex ? { ledgerIndex } : {}) };
  let projections: Map<string, StatusProjection> | undefined;
  try {
    projections = projectPlan(plan, deriveDeps);
  } catch (e) {
    return { unknownReason: `GitHub projection failed unexpectedly (${String((e as Error)?.message ?? e)})` };
  }
  if (github.readFailed?.()) {
    const reason = github.readFailureReason?.() ?? "unknown";
    return { unknownReason: `GitHub gateway unreachable (${reason})` };
  }
  return { projections };
}

// ── BLOCKERS BY CLASS derivation ────────────────────────────────────────────────────────────

/** Every distinct task id the ledger has EVER dispatched, from its own `run.start` history — no plan needed here.
 *  W1-T2335: {@link deriveCircuitBrokenBlockers} consults the plan separately; this enumeration is unaffected. */
function distinctDispatchedTaskIds(lines: Array<Record<string, unknown>>): string[] {
  const ids = new Set<string>();
  for (const line of lines) {
    // W1-T2383 rank 3: QUEUE dispatches only. A triage or retro `run.start` names an id no dispatch will ever take —
    // see `isQueueDispatchRunStart`'s own doc for the two ids this measurably spared.
    if (isQueueDispatchRunStart(line) && typeof line.task_id === "string") ids.add(line.task_id);
  }
  return [...ids];
}

/** Every `run.start` line's own `ts`, oldest first — the SAME scan {@link distinctDispatchedTaskIds} makes, keeping the
 *  timestamps it discards. An unparseable row is skipped rather than allowed to corrupt a derived cadence. */
function dispatchRunStarts(lines: Array<Record<string, unknown>>): Array<{ ts: string; parsed: number }> {
  const out: Array<{ ts: string; parsed: number }> = [];
  // W1-T13249: and a run its dispatch claim refused before spend is not one either (`queueDispatchRunStarts`).
  for (const line of queueDispatchRunStarts(lines)) {
    // W1-T2383 rank 3: QUEUE dispatches only — this cadence's own doc calls the bound "the longest observed gap between
    // DISPATCHES", and a lane run is not one.
    const ts = typeof line.ts === "string" ? line.ts : undefined;
    const parsed = ts !== undefined ? Date.parse(ts) : NaN;
    if (ts !== undefined && Number.isFinite(parsed)) out.push({ ts, parsed });
  }
  out.sort((a, b) => a.parsed - b.parsed);
  return out;
}

/** How much this module multiplies the longest OBSERVED inter-dispatch gap to get the QUEUE HEAD staleness bound — the
 *  factor {@link SUPERVISOR_TICK_OVERDUE_MS} already applies. 3x the worst gap this host produced beats a guessed round
 *  figure. */
const QUEUE_HEAD_STALL_MULTIPLIER = 3;

interface DispatchCadence {
  /** The newest `run.start` seen, when any was — present even with only one ever recorded. */
  newestTs?: string;
  /** Present only once at least TWO dispatches have been observed and they didn't all land at the same instant — with
   *  fewer, there is no gap to learn a cadence from at all. */
  boundMs?: number;
  boundDerivation?: string;
}

/** Derives the QUEUE HEAD staleness bound from THIS HOST'S OWN `run.start` history, never a constant. Fewer than two
 *  dispatches, or all at one instant, leaves it undefined. W1-T1047: EXPORTED for `rmd doctor`. */
export function deriveDispatchCadence(lines: Array<Record<string, unknown>>): DispatchCadence {
  const dispatches = dispatchRunStarts(lines);
  if (dispatches.length === 0) return {};
  const newest = dispatches[dispatches.length - 1]!;
  if (dispatches.length < 2) return { newestTs: newest.ts };
  let maxGapMs = 0;
  for (let i = 1; i < dispatches.length; i++) {
    maxGapMs = Math.max(maxGapMs, dispatches[i]!.parsed - dispatches[i - 1]!.parsed);
  }
  if (maxGapMs <= 0) return { newestTs: newest.ts }; // every dispatch at the same instant — no gap to learn from
  return {
    newestTs: newest.ts,
    boundMs: maxGapMs * QUEUE_HEAD_STALL_MULTIPLIER,
    boundDerivation: `${QUEUE_HEAD_STALL_MULTIPLIER}x the longest observed gap between dispatches on this host (${formatAgeMs(maxGapMs)} over ${dispatches.length} run.start rows)`,
  };
}

/** W1-T2415: ONE wording for the breaker's own reset condition, shared by the BLOCKERS class and the QUEUE HEAD refusal
 *  row. Extracted rather than copied — two surfaces describing one breaker in two sentences is how they drift. */
function circuitBreakerResetNote(taskId: string, dispatchCount: number): string {
  return `resets only on a fresh owned PR for ${taskId} — ${dispatchCount}/${DEFAULT_MAX_TASK_DISPATCHES} dispatches since the last one`;
}

/** W1-T2335: skips a task `isDispatchEligible` (drain.ts) already refuses two guards earlier — plan-declared `status:
 *  "blocked"`, and a task the projection credits MERGED. Neither input changes a dispatch decision, so the row returns
 *  the moment the task is dispatchable. W1-T2383: EXPORTED so the queue-dispatch guard is provable. */
export function deriveCircuitBrokenBlockers(
  lines: Array<Record<string, unknown>>,
  plan: Plan | undefined,
  projections: Map<string, StatusProjection> | undefined,
  // W1-T6253: buildStatusBoard's one index for the whole board; omitted, this section builds its own.
  shared?: LedgerIndex,
): CircuitBrokenBlocker[] {
  const out: CircuitBrokenBlocker[] = [];
  // W1-T3523's orphan predicate needs the ledger's newest timestamp. Build the shared index once
  // for this whole board section rather than re-scanning the complete ledger for each task.
  const index = shared ?? buildLedgerIndex(lines);
  for (const taskId of distinctDispatchedTaskIds(lines)) {
    if (!isDispatchBreakerTripped(lines, taskId, DEFAULT_MAX_TASK_DISPATCHES, index)) continue;
    const planTask = plan?.tasks.find((t) => t.id === taskId);
    if (planTask?.status === "blocked") continue; // dispatch will never take it — plan already excludes it
    if (projections?.get(taskId)?.merged) continue; // landed since — no longer news (mirrors deriveIndeterminateBlockers)
    const dispatchCount = dispatchesWithoutNewOwnedPr(lines, taskId, index);
    out.push({
      kind: "circuit_broken",
      taskId,
      dispatchCount,
      maxDispatches: DEFAULT_MAX_TASK_DISPATCHES,
      resetNote: circuitBreakerResetNote(taskId, dispatchCount),
    });
  }
  return out;
}

/** The newest `dispatch.indeterminate` line per task id — a PURE ledger read, never gated on GitHub. Skips a task the
 *  projection confirms MERGED. `ghWindowNote` is enriched when the projection agrees it is still indeterminate, never
 *  blank. */
function deriveIndeterminateBlockers(
  lines: Array<Record<string, unknown>>,
  projections: Map<string, StatusProjection> | undefined,
): IndeterminateBlocker[] {
  const out: IndeterminateBlocker[] = [];
  const seen = new Set<string>();
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.step !== "dispatch.indeterminate" || typeof line.task_id !== "string") continue;
    const taskId = line.task_id;
    if (seen.has(taskId)) continue; // only the NEWEST occurrence per task
    seen.add(taskId);
    if (projections?.get(taskId)?.merged) continue; // landed since — no longer news
    const p = projections?.get(taskId);
    const ghWindowNote =
      p?.indeterminate && p.unavailableReason
        ? `the GitHub read could not decide (${p.unavailableReason}${p.githubUnobservableSince ? `, unobservable since ${p.githubUnobservableSince}` : ""}) — a gateway window, not a claim that the task itself is broken`
        : "flagged indeterminate at its last dispatch attempt (ledger: dispatch.indeterminate) — a gateway/ledger window, not a claim that the task itself is broken";
    out.push({ kind: "indeterminate", taskId, ghWindowNote });
  }
  return out;
}

/** sweep.ts's `runSweep` dispositions meaning "not progressing" — the vocabulary sweep.ts minted (W1-T186), never a
 *  second taxonomy. `"mergeable"`/`"post-review"`/`"dep-review"`/`"wait"` are in-progress states, not blockers. */
const BLOCKED_PR_DISPOSITIONS: ReadonlySet<string> = new Set(["blocked-fixable", "blocked-ambiguous", "conflicted", "stale"]);

/** The newest `sweep.disposed` line per PR number, filtered to the not-progressing dispositions — a PURE ledger read
 *  with no live-state opinion. Callers re-derive it against live state, or use the raw count only to say what they
 *  withheld. */
function rawBlockedPrCandidates(lines: Array<Record<string, unknown>>): BlockedPrBlocker[] {
  const latestByPr = new Map<number, Record<string, unknown>>();
  for (const line of lines) {
    if (line.step !== "sweep.disposed") continue;
    if (typeof line.pr_number !== "number") continue;
    latestByPr.set(line.pr_number, line);
  }
  const rows: BlockedPrBlocker[] = [];
  for (const [prNumber, line] of latestByPr) {
    const disposition = typeof line.disposition === "string" ? line.disposition : undefined;
    if (!disposition || !BLOCKED_PR_DISPOSITIONS.has(disposition)) continue;
    const taskId = typeof line.task_id === "string" && line.task_id !== "SWEEP" ? line.task_id : undefined;
    const reason = typeof line.reason === "string" && line.reason.trim().length > 0 ? line.reason : "reason not named";
    rows.push({
      kind: "blocked_pr",
      taskId,
      prNumber,
      prUrl: typeof line.pr_url === "string" ? line.pr_url : undefined,
      disposition,
      reason,
    });
  }
  rows.sort((a, b) => {
    const tsA = typeof latestByPr.get(a.prNumber)?.ts === "string" ? (latestByPr.get(a.prNumber)!.ts as string) : "";
    const tsB = typeof latestByPr.get(b.prNumber)?.ts === "string" ? (latestByPr.get(b.prNumber)!.ts as string) : "";
    return tsB.localeCompare(tsA); // newest-disposed first
  });
  return rows;
}

/** {@link rawBlockedPrCandidates} RE-DERIVED against LIVE GitHub state (W1-T306 design (2): merge state is the
 *  authority) — a DIRECT `github.prByRef(row.prNumber)` on each candidate's OWN PR number, never a task's {@link
 *  StatusProjection}, which needs no plan and so honours {@link StatusBoardDeps.plan}'s claim. Called only once
 *  `github` is confirmed reachable. Why: the W1-T309 multi-dispatch seam — docs/forensics/status-board.md */
function deriveBlockedPrBlockers(candidates: BlockedPrBlocker[], github: GitHub, limit: number): BlockedPrBlocker[] {
  const isSettled = (prNumber: number): boolean => {
    const pr = github.prByRef(prNumber);
    return pr !== null && (pr.state.toUpperCase() === "MERGED" || pr.state.toUpperCase() === "CLOSED");
  };
  return candidates.filter((row) => !isSettled(row.prNumber)).slice(0, limit);
}

/** Human-readable label per {@link RetirementReason} — the plan's enum value doubles as the identifier, but the board
 *  renders this prose beside it so W1-T1287 acceptance 4 reads as a sentence, not a bare token. */
const RETIREMENT_REASON_LABELS: Record<RetirementReason, string> = {
  retired: "retired by operator ruling",
  closed: "closed unbuilt — resolved without being built",
  withdrawn: "withdrawn by the operator",
};

/** Plan-declared `status: "blocked"` tasks carrying a `retirement` ruling (W1-T1287) — a PURE plan read. Every other
 *  blocked task contributes no row, unchanged from before this field; Q3(ix) pins that in both directions. */
function deriveRetiredBlockers(plan: Plan | undefined): RetiredBlocker[] {
  if (!plan) return [];
  const out: RetiredBlocker[] = [];
  for (const t of plan.tasks) {
    if (t.status !== "blocked" || t.retirement === undefined) continue;
    out.push({ kind: "retired", taskId: t.id, reason: RETIREMENT_REASON_LABELS[t.retirement] });
  }
  return out;
}

export interface BlockedPrSections {
  blockedPrs: BlockedPrBlocker[];
  blockedPrsUnverifiedReason?: string;
  mergeHeld: MergeHeldRow[];
}

/** W1-T6267: derive the sections both boards consume without latches, queue work or process reads. */
export function deriveBlockedPrSections(
  lines: Array<Record<string, unknown>>,
  github?: GitHub,
  limit = 5,
): BlockedPrSections {
  let blockedPrs: BlockedPrBlocker[] = [];
  let blockedPrsUnverifiedReason: string | undefined;
  const raw = rawBlockedPrCandidates(lines);
  if (raw.length > 0) {
    // W1-T309: gated on `github` alone, never on `projections`/`plan` — a missing plan must not withhold this class
    // when GitHub is perfectly reachable, since it needs no plan at all.
    if (github && !github.readFailed?.()) {
      // Live GitHub state IS reachable this cycle: re-derive against it, exactly as design (2).
      blockedPrs = deriveBlockedPrBlockers(raw, github, limit);
    } else {
      // W1-T306 design (4), DEGRADE HONESTLY: merge state cannot be read this cycle, and printing the raw ledger
      // dispositions would replay HISTORY as CURRENT. Withhold the class and say so.
      const reason = !github ? "no GitHub gateway configured for this read" : (github.readFailureReason?.() ?? "unknown");
      blockedPrsUnverifiedReason = `${raw.length} blocked-PR ledger ${raw.length === 1 ? "entry" : "entries"} could not be checked against live GitHub state (${reason}) — withheld rather than replay possibly-stale history as current`;
    }
  }
  return { blockedPrs, blockedPrsUnverifiedReason, mergeHeld: deriveMergeHeld(lines) };
}

function readHostWrittenLocks(inflightDir: string, myHost: string): Array<{ taskId: string; lock: InflightLockInfo }> {
  const out: Array<{ taskId: string; lock: InflightLockInfo }> = [];
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(inflightDir);
  } catch {
    return out; // no state/inflight dir yet: no lock, no blocker
  }
  for (const entry of entries.filter((name) => name.endsWith(".lock")).sort()) {
    const taskId = entry.slice(0, -".lock".length);
    const lock = readInflightLock(inflightDir, taskId);
    if (lock && isHostWrittenLock(lock, myHost)) out.push({ taskId, lock });
  }
  return out;
}

function deriveHostLockSilentBlockers(
  locks: ReadonlyArray<{ taskId: string; lock: InflightLockInfo }>, lines: ReadonlyArray<Record<string, unknown>>, nowMs: number,
): HostLockSilentBlocker[] {
  const out: HostLockSilentBlocker[] = [];
  for (const { taskId, lock } of locks) {
    const silence = hostLockSilence(lock, lines, nowMs);
    if (silence.silent && silence.boundMs !== undefined) {
      out.push({ kind: "host_lock_silent", taskId, runId: lock.run_id, silentMs: silence.silentMs, boundMs: silence.boundMs });
    }
  }
  return out;
}

function deriveBlockers(
  plan: Plan | undefined,
  lines: Array<Record<string, unknown>>,
  projections: Map<string, StatusProjection> | undefined,
  { blockedPrs, blockedPrsUnverifiedReason }: BlockedPrSections,
  index: LedgerIndex,
  hostLocks: HostLockSilentBlocker[],
): BlockersSection {
  const circuitBroken = deriveCircuitBrokenBlockers(lines, plan, projections, index);
  const indeterminate = deriveIndeterminateBlockers(lines, projections);
  const retired = deriveRetiredBlockers(plan);
  const rows: BlockerRow[] = [...circuitBroken, ...indeterminate, ...blockedPrs, ...retired, ...hostLocks];
  const section: BlockersSection = { rows, blockedPrsUnverifiedReason };
  section.nextAction = pickNextAction(BLOCKERS_NEXT_ACTIONS, section);
  return section;
}

const BLOCKERS_NEXT_ACTIONS: readonly NextActionRule<BlockersSection>[] = [
  {
    applies: (ctx) => ctx.rows.some((r): r is CircuitBrokenBlocker => r.kind === "circuit_broken"),
    action: (ctx) => {
      const r = ctx.rows.find((row): row is CircuitBrokenBlocker => row.kind === "circuit_broken")!;
      return `${r.taskId}'s dispatch circuit is broken — ${r.resetNote}; investigate before it re-dispatches again`;
    },
  },
  {
    applies: (ctx) => ctx.rows.some((r): r is BlockedPrBlocker => r.kind === "blocked_pr"),
    action: (ctx) => {
      const r = ctx.rows.find((row): row is BlockedPrBlocker => row.kind === "blocked_pr")!;
      return `PR #${r.prNumber} is blocked (${r.disposition}): ${r.reason}`;
    },
  },
  {
    applies: (ctx) => ctx.rows.some((r): r is IndeterminateBlocker => r.kind === "indeterminate"),
    action: (ctx) => {
      const r = ctx.rows.find((row): row is IndeterminateBlocker => row.kind === "indeterminate")!;
      return `${r.taskId}'s GitHub read is indeterminate — ${r.ghWindowNote}`;
    },
  },
  {
    applies: (ctx) => ctx.blockedPrsUnverifiedReason !== undefined,
    action: (ctx) => `blocked-PR ledger entries are unverified — ${ctx.blockedPrsUnverifiedReason}`,
  },
];

// ── QUEUE HEAD derivation ────────────────────────────────────────────────────────────────────

/** One dispatch away from the streak breaker's own threshold — "at or near" per the design's own wording, so a
 *  perpetual-attempt task is flagged BEFORE it trips and forces an escalation, not only after. */
const PERPETUAL_ATTEMPT_THRESHOLD = DEFAULT_MAX_TASK_DISPATCHES - 1;

/** W1-T1047: EXPORTED so `rmd doctor` can call it with a LOCALLY-derived merged set. The `!projections ||
 *  ghUnknownReason` bail below is why a network outage blanks the stall check; doctor supplies local projections
 *  instead. */
export function deriveQueueHead(
  plan: Plan | undefined,
  lines: Array<Record<string, unknown>>,
  projections: Map<string, StatusProjection> | undefined,
  ghUnknownReason: string | undefined,
  limit: number,
  nowMs: number,
  // W1-T1205: OPTIONAL and TRAILING, so every existing caller — doctorCommand's deliberately network-free call among
  // them — keeps its byte-identical no-exclusion behaviour. `buildStatusBoard` supplies the one real reader.
  hasPushedRunBranch?: (taskId: string) => boolean,
  shared?: LedgerIndex,
): QueueHeadSection {
  if (!plan || !projections || ghUnknownReason) {
    const section: QueueHeadSection = {
      rows: [],
      refused: [],
      refusedTruncated: 0,
      unknownReason: ghUnknownReason ?? "plan/tasks.yaml is unreadable",
    };
    section.nextAction = pickNextAction(QUEUE_HEAD_NEXT_ACTIONS, section);
    return section;
  }
  // Keep the per-task breaker callbacks below O(task rows), including W1-T3523's
  // ledger-derived orphan clock. Rebuilding this index inside each callback made /v1/status
  // cross its production-corpus wall-clock bound.
  const index = shared ?? buildLedgerIndex(lines);
  const isMerged: MergedSet = (id) => projections.get(id)?.merged === true;
  const isIndeterminate = (id: string) => projections.get(id)?.indeterminate === true;
  const isCircuitTripped = (id: string) => isDispatchBreakerTripped(lines, id, DEFAULT_MAX_TASK_DISPATCHES, index);
  // W1-T1205 (design (i)): binds the SAME `hasPushedRunBranch` predicate the real dispatcher applies, so this
  // selector's eligible set can never drift wider than the dispatcher's own. `refused` names the exclusion rather than
  // letting the task vanish, capped exactly as `tallyDispatchFilters`'s buckets are.
  const refused: QueueHeadRefusedRow[] = [];
  let refusedTotal = 0;
  // ONE cap and ONE counter for every reason that reaches this list, so W1-T1205's `IDLE_REASON_ID_CAP` bound and its
  // `refusedTruncated` count keep meaning what they meant when only one reason could reach it.
  const pushRefused = (row: QueueHeadRefusedRow): void => {
    refusedTotal++;
    if (refused.length < IDLE_REASON_ID_CAP) refused.push(row);
  };
  const candidates = runnableCandidates(plan, isMerged, limit, {
    isIndeterminate,
    isCircuitTripped,
    hasPushedRunBranch,
    // W1-T2415: explain breaker refusals already excluded from rows; eligibility stays unchanged.
    onCircuitBreak: (task) => {
      const dispatchCount = dispatchesWithoutNewOwnedPr(lines, task.id, index);
      pushRefused({
        taskId: task.id,
        title: task.title,
        reason: "circuit-broken",
        dispatchCount,
        maxDispatches: DEFAULT_MAX_TASK_DISPATCHES,
        // The SAME wording `deriveCircuitBrokenBlockers` renders, so the two surfaces cannot drift into two
        // descriptions of one breaker.
        resetNote: circuitBreakerResetNote(task.id, dispatchCount),
      });
    },
    onFiltered: (task, reason) => {
      // Scoped to this one reason — see `QueueHeadSection.refused`'s own doc for why the other `DispatchFilterReason`s
      // are deliberately not duplicated onto this surface.
      if (reason !== "run-branch-already-pushed") return;
      pushRefused({ taskId: task.id, title: task.title, reason });
    },
  });
  const refusedTruncated = Math.max(0, refusedTotal - refused.length);
  const rows: QueueHeadRow[] = candidates.map((t) => {
    const attempts = dispatchesWithoutNewOwnedPr(lines, t.id, index);
    const perpetual = attempts >= PERPETUAL_ATTEMPT_THRESHOLD;
    const row: QueueHeadRow = { taskId: t.id, title: t.title, attempts, perpetual };
    if (perpetual) {
      const runs = taskCardRuns(lines as Array<Record<string, unknown>>, t.id);
      const lastCosted = [...runs].reverse().find((r) => r.costUsd !== undefined);
      if (lastCosted) row.observedPerCycleCostUsd = lastCosted.costUsd;
    }
    return row;
  });
  const section: QueueHeadSection = { rows, refused, refusedTruncated };
  // W1-T450: candidates present AND no run.start newer than the observed-cadence bound is a stall. Never computed when
  // `rows` is empty, so the honest "nothing dispatchable" state cannot grow a stall it does not deserve.
  if (rows.length > 0) {
    const cadence = deriveDispatchCadence(lines);
    const lastDispatchParsed = cadence.newestTs !== undefined ? Date.parse(cadence.newestTs) : NaN;
    if (cadence.boundMs !== undefined && cadence.boundDerivation !== undefined && Number.isFinite(lastDispatchParsed)) {
      const sinceMs = Math.max(0, nowMs - lastDispatchParsed);
      if (sinceMs > cadence.boundMs) {
        section.stall = {
          candidateCount: rows.length,
          sinceMs,
          lastDispatchTs: cadence.newestTs!,
          boundMs: cadence.boundMs,
          boundDerivation: cadence.boundDerivation,
        };
      }
    }
  }
  section.nextAction = pickNextAction(QUEUE_HEAD_NEXT_ACTIONS, section);
  return section;
}

const QUEUE_HEAD_NEXT_ACTIONS: readonly NextActionRule<QueueHeadSection>[] = [
  { applies: (ctx) => ctx.unknownReason !== undefined, action: (ctx) => `queue head is unknown — ${ctx.unknownReason}` },
  {
    // W1-T450: eligible work sitting with ZERO dispatches for longer than this host's own observed cadence licenses —
    // the "a daemon failing every pass looks calm" falsifier. NOT A GATE: this rule only ever picks a line to print.
    applies: (ctx) => ctx.stall !== undefined,
    action: (ctx) => {
      const s = ctx.stall!;
      return (
        `${s.candidateCount} candidate(s) eligible but nothing has dispatched in ${formatAgeMs(s.sinceMs)}` +
        ` (bound ${formatAgeMs(s.boundMs)} — ${s.boundDerivation}) — confirm the daemon is actually ticking,` +
        ` not just running, before assuming these are about to dispatch`
      );
    },
  },
  {
    applies: (ctx) => ctx.rows.some((r) => r.perpetual),
    action: (ctx) => {
      const r = ctx.rows.find((row) => row.perpetual)!;
      const cost = r.observedPerCycleCostUsd !== undefined ? `~$${r.observedPerCycleCostUsd.toFixed(2)}/cycle` : "an unknown per-cycle cost";
      return `${r.taskId} has re-dispatched ${r.attempts} times with nothing new merged (${cost}) — investigate before it trips the circuit breaker`;
    },
  },
  {
    // W1-T1205 (rationale (4)): PERMANENT, not transient — GitHub deletes a head branch on MERGE but not on CLOSE, so
    // one left after an unmerged close never clears. W1-T2415: SCOPED, after handing run-branch advice to a breaker
    // refusal.
    applies: (ctx) => ctx.refused.some((r) => r.reason === "run-branch-already-pushed"),
    action: (ctx) => {
      const branchRefused = ctx.refused.filter((r) => r.reason === "run-branch-already-pushed");
      const r = branchRefused[0]!;
      const additional = branchRefused.length - 1 + ctx.refusedTruncated;
      const more = additional > 0 ? ` (+${additional} more)` : "";
      return `${r.taskId}${more} has a run branch already pushed to origin — dispatch will refuse it until that branch is gone (see \`rmd reap-branches\`)`;
    },
  },
  {
    // W1-T2415: LAST, so it never displaces a rule above — the breaker is a standing state, not a stall or a
    // re-dispatch burning spend now. Names the reset condition, because nothing here resets a breaker.
    applies: (ctx) => ctx.refused.some((r) => r.reason === "circuit-broken"),
    action: (ctx) => {
      const broken = ctx.refused.filter((r) => r.reason === "circuit-broken");
      const r = broken[0]!;
      const more = broken.length > 1 ? ` (+${broken.length - 1} more)` : "";
      return `${r.taskId}${more} is refused by the dispatch circuit breaker — ${r.resetNote ?? "it resets only on a fresh owned PR"}`;
    },
  },
];

/** EXPORTED for test only, as {@link renderQueueHeadBlock} already is. W1-T2637: lets a test prove both rules above stay reason-scoped for a `refused` reason the derivation cannot produce today; `deriveQueueHead`'s own scope guard is unchanged. */ export function pickQueueHeadNextAction(section: QueueHeadSection): string | undefined { return pickNextAction(QUEUE_HEAD_NEXT_ACTIONS, section); }

// ── INBOX derivation ─────────────────────────────────────────────────────────────────────────

/** When a task was filed, read from its own record: the board reads no git history. A reservation hand-off note ends its
 *  branch name in the epoch at which the id was reserved; failing that, `origin:` often ends in the finding's date. */
function recordFilingTime(task: Task, nowMs: number): Pick<OperatorBuildRow, "filedAt" | "ageMs" | "ageSource"> {
  const reservedAt = /reservation hand-off: \S*-(\d{13}) -> /.exec(task.note ?? "")?.[1];
  const at = reservedAt !== undefined ? Number(reservedAt) : Date.parse(/\d{4}-\d{2}-\d{2}$/.exec(task.origin ?? "")?.[0] ?? "");
  if (!Number.isFinite(at) || at > nowMs) return {};
  return { filedAt: fixedClock(at).iso(), ageMs: nowMs - at, ageSource: reservedAt !== undefined ? "reservation" : "origin" };
}

/** Runs the dispatcher's own eligibility chain over the queued tasks that name a workflow file, and lists what its
 *  filter tally holds as `operator-build`. A task held for another reason first (a dispatch hold, an unreleased
 *  `verify: human`) is not waiting for a build yet, so it is not listed. */
function deriveOperatorBuilds(
  plan: Plan | undefined,
  projections: ReadonlyMap<string, StatusProjection> | undefined,
  unknownReason: string | undefined,
  releasedIds: ReadonlySet<string>,
  catalog: BoardCatalogContext | undefined,
  nowMs: number,
): OperatorBuildsSection {
  if (!plan || !projections) return { rows: [], creditUnread: [], unknownReason: unknownReason ?? "merge state is unavailable" };
  const tally = tallyDispatchFilters();
  const candidates = plan.tasks.filter((t) => t.status === "queued" && workflowPaths(t).length > 0);
  runnableCandidateIds({ tasks: candidates, byId: plan.byId }, (id) => projections.get(id)?.merged === true, {
    releasedIds, isCreditIndeterminate: (id) => projections.get(id)?.indeterminate === true, onFiltered: tally.onFiltered,
  });
  const declined = tally.all();
  const held = new Set(declined["operator-build"]);
  const isOps = (id: string) => catalog?.opsIds.has(id) === true;
  const rows = candidates.filter((t) => held.has(t.id) && !isOps(t.id)).map((t): OperatorBuildRow => ({
    taskId: t.id, ...(t.priority === undefined ? {} : { priority: t.priority }), workflowPaths: workflowPaths(t), ...recordFilingTime(t, nowMs),
  }));
  // Ids are minted in order, so between two tasks of unknown age the lower number is the older.
  const byNumber = (a: number, b: number) => (a === b ? 0 : a - b);
  const byId = (a: { taskId: string }, b: { taskId: string }) => a.taskId.localeCompare(b.taskId, "en", { numeric: true });
  rows.sort((a, b) => byNumber(a.priority ?? Infinity, b.priority ?? Infinity) || byNumber(b.ageMs ?? -1, a.ageMs ?? -1) || byId(a, b));
  const opsRows = candidates.filter((t) => held.has(t.id) && isOps(t.id)).map(publicOpsTaskFields).map(({ taskId, title }) => ({ taskId, title })).sort(byId);
  return {
    rows,
    creditUnread: declined["credit-indeterminate"],
    ...(catalog?.outcome === "ok" ? { opsRows } : {}),
    ...(catalog?.outcome === "unreadable" ? { opsUnreadableReason: catalog.reason } : {}),
    ...(rows[0] ? { nextAction: `build ${rows[0].taskId} by hand, or move its workflow edit to its own task so the fleet can build the rest` } : {}),
  };
}

function deriveInbox(
  plan: Plan | undefined,
  lines: Array<Record<string, unknown>>,
  projections: Map<string, StatusProjection> | undefined,
  ghUnknownReason: string | undefined,
  readProposalRegistry: () => Proposal[],
  readDraftCache: () => DraftCache,
  grepAnchorTrue: (a: EvidenceAnchor) => boolean,
  opsCatalog?: { plan: Plan; projections: Map<string, StatusProjection> },
): InboxSection {
  if (!plan || !projections || ghUnknownReason) {
    const section: InboxSection = { readyCount: 0, notReadyCount: 0, unknownReason: ghUnknownReason ?? "plan/tasks.yaml is unreadable" };
    section.nextAction = pickNextAction(INBOX_NEXT_ACTIONS, section);
    return section;
  }
  const proposals = readProposalRegistry();
  const drafts = readDraftCache();
  // W1-T15492: an ask for an ops-catalog task is judged on that task, as serve's Inbox judges it.
  const askPlan = askTaskPlan(plan, proposals, () => opsCatalog?.plan);
  const askProjections = opsCatalog?.projections ?? projections;
  // W1-T510: `askProjections` carries one entry per task of the plan it projects, so an id absent from it is absent
  // from `askPlan.byId`, which fails via `unmetDependencies`'s `!d` branch first. `=== true` is never an
  // absent-as-unmerged conflation.
  const isMerged: MergedResolver = (t) => askProjections.get(t.id)?.merged === true;
  const depsUnobservable = (taskId: string): GhFailureReason | undefined => {
    const p = askProjections.get(taskId);
    return p?.indeterminate === true ? (p.unavailableReason ?? "unknown") : undefined;
  };
  const ctx: ReadinessContext = {
    retirement: p => p.automaticRetirement ? { unknown: "Source-qualified lifecycle required; use the owned Inbox census" } : undefined,
    plan: askPlan,
    isMerged,
    depsUnobservable,
    grepAnchorTrue,
    openProposalIds: new Set(proposals.map((p) => p.id)),
    isRatified: ledgerProposalVerdicts(lines).isRatified,
    isReleasedHumanTask: releasedHumanTaskPredicate(askPlan, lines),
  };
  const classifications: InboxClassification[] = proposals.map((p) => classifyProposal(p, drafts[p.id], ctx));
  const readyCount = classifications.filter((c) => c.state === "ready").length;
  const notReadyCount = classifications.length - readyCount;
  const headNotReady = classifications.find((c) => c.state !== "ready");
  const section: InboxSection = {
    readyCount,
    notReadyCount,
    headNotReadyReason: headNotReady ? refusalReason(headNotReady) : undefined,
  };
  section.nextAction = pickNextAction(INBOX_NEXT_ACTIONS, section);
  return section;
}

const INBOX_NEXT_ACTIONS: readonly NextActionRule<InboxSection>[] = [
  { applies: (ctx) => ctx.unknownReason !== undefined, action: (ctx) => `inbox readiness is unknown — ${ctx.unknownReason}` },
  { applies: (ctx) => ctx.readyCount > 0, action: (ctx) => `${ctx.readyCount} proposal(s) ready — \`rmd approve <id>\`` },
  {
    applies: (ctx) => ctx.notReadyCount > 0 && ctx.headNotReadyReason !== undefined,
    action: (ctx) => `next proposal not ready: ${ctx.headNotReadyReason}`,
  },
];

// ── HEADROOM derivation ──────────────────────────────────────────────────────────────────────

function deriveHeadroomLatest(lines: Array<Record<string, unknown>>): { ts?: string; telemetry?: HeadroomTelemetry } {
  let bestTs: string | undefined;
  let bestParsed = -Infinity;
  let best: HeadroomTelemetry | undefined;
  for (const line of lines) {
    if (line.step !== "daemon.headroom") continue;
    const ts = typeof line.ts === "string" ? line.ts : undefined;
    const parsed = ts ? Date.parse(ts) : NaN;
    if (!Number.isFinite(parsed) || parsed < bestParsed) continue;
    bestParsed = parsed;
    bestTs = ts;
    best = {
      window: typeof line.window === "string" ? line.window : "unknown window",
      percentUsed: typeof line.percent_used === "number" ? line.percent_used : 0,
      limitPct: typeof line.limit_pct === "number" ? line.limit_pct : 0,
      resetsAt: typeof line.resets_at === "string" ? line.resets_at : undefined,
      note: typeof line.note === "string" ? line.note : undefined,
    };
  }
  return { ts: bestTs, telemetry: best };
}

/** The newest `daemon.headroom.degraded` line — the blind-governor signal. Same max-by-parsed-`ts` shape as {@link
 *  deriveHeadroomLatest}: an exact match on the dotted CHILD step, never its parent, and parsed timestamps, never
 *  ledger order. */
function deriveHeadroomDegraded(
  lines: Array<Record<string, unknown>>,
  nowMs: number,
): HeadroomDegraded | undefined {
  let bestParsed = -Infinity;
  let best: HeadroomDegraded | undefined;
  for (const line of lines) {
    if (line.step !== "daemon.headroom.degraded") continue;
    const ts = typeof line.ts === "string" ? line.ts : undefined;
    const parsed = ts ? Date.parse(ts) : NaN;
    if (!Number.isFinite(parsed) || parsed < bestParsed) continue;
    bestParsed = parsed;
    best = {
      consecutiveUnreadable: typeof line.consecutive_unreadable === "number" ? line.consecutive_unreadable : undefined,
      pollIntervalMs: typeof line.poll_interval_ms === "number" ? line.poll_interval_ms : undefined,
      ts,
      ageMs: Math.max(0, nowMs - parsed),
    };
  }
  return best;
}

const RESTART_DAYS = STATUS_BOARD_WINDOW_MS / 86_400_000;
const EXIT_STEP_CAUSE = {
  "daemon.freshness_exit": "freshness",
  daemon_selfrestart_for_freshness: "freshness",
  "daemon.heap_pressure_exit": "heap",
  "daemon.memory_exit": "memory",
  "daemon.signal_exit": "signal",
  "daemon.stop": "stop",
} as const;
const EXIT_SUMMARY_CAUSE = {
  stopped: "stop",
  blocked: "blocked",
  max_reached: "stop",
  error: "error",
  stale: "freshness",
  heap_pressure: "heap",
  idle_starved: "idle_starved",
} as const satisfies Record<DaemonStopReason, string>;
const RESTART_STEPS = ["daemon.boot", "daemon.boot_first_dispatch", "daemon.summary", ...Object.keys(EXIT_STEP_CAUSE)];
const RESTART_HISTORY_NEEDLES = [...RESTART_STEPS, SPEND_PER_MERGED_DAILY_STEP].map((step) => JSON.stringify(step));

/** W1-T19269: the prefixes under which the board reads every row. `daemon.` is not one: only its newest row is read by prefix. */
const BOARD_STEP_PREFIXES = ["deploy.", "repository_maintenance."] as const;
/** W1-T19269: every step a section reads by name. Rows naming a plan task are kept whatever their step. A section that
 *  starts to read another step adds it here, or it reads none of its rows. */
const BOARD_STEPS: ReadonlySet<string> = new Set([
  ...RESTART_STEPS, SPEND_PER_MERGED_DAILY_STEP, SELECTOR_SHADOW_UNREPLAYABLE_LEDGER_STEP, ...PROJECTION_STEP_READS,
  ...ESCALATION_SIGNAL_STEPS, ...PROPOSAL_VERDICT_STEPS, "daemon.headroom", "daemon.headroom.degraded", "dispatch.indeterminate",
  "sweep.disposed", "lane.idle_summary", "learnings.injected", "automerge.hold_engaged", "automerge.hold_released",
  COST_ANOMALY_STEP, IMAGE_DRIFT_STEP, TOKEN_REFRESHED_STEP, TOKEN_REFRESH_FAILED_STEP,
]);
/** Whether some section reads rows of `step` by its name or prefix. */
export function boardReadsStep(step: string): boolean {
  return BOARD_STEPS.has(step) || BOARD_STEP_PREFIXES.some((prefix) => step.startsWith(prefix));
}

const BOARD_ROW_FIELD = /"(ts|step|run_id|task_id|task)"\s*:\s*"([^"\\]*)"/g;
const TASK_ID_SHAPE = /-T\d/;

/** W1-T19269: picks the ledger lines the board parses. The window held 8 million rows and 5 GB of text on 2026-12-27, and
 *  parsing all of it ran `rmd status` out of a 7 GB heap; about one row in eight is read by any section.
 *  A line is parsed when it names a plan task or a task-shaped id, has a step in {@link boardReadsStep}, is a model call
 *  with token counts, or is the newest row, or newest `daemon.` row, met so far. A line it cannot judge is parsed.
 *  The host-lock check compares every run's row times, so those are held as numbers: `runTimeRows` gives it stand-ins. */
export function boardRowFilter(planTaskIds: ReadonlySet<string>, locks: ReadonlyArray<{ lock: InflightLockInfo }>): {
  keep: (line: string) => boolean;
  runTimeRows: () => Array<Record<string, unknown>>;
} {
  let newestMs = -Infinity;
  let newestDaemonMs = -Infinity;
  const timesByRun = new Map<string, number[]>();
  const keep = (line: string): boolean => {
    let ts: string | undefined;
    let step: string | undefined;
    let runId: string | undefined;
    let repeated = false;
    let read = false;
    for (const [, field, value] of line.matchAll(BOARD_ROW_FIELD)) {
      if (field === "ts") { repeated ||= ts !== undefined; ts = value; }
      else if (field === "run_id") { repeated ||= runId !== undefined; runId = value; }
      else if (field === "step") { repeated ||= step !== undefined; step = value; read ||= boardReadsStep(value!); }
      else read ||= planTaskIds.has(value!) || TASK_ID_SHAPE.test(value!);
    }
    if (repeated) {
      // A nested object repeats a field, so only the parsed row says which value is the row's own.
      let row: Record<string, unknown> | null;
      try {
        row = JSON.parse(line) as Record<string, unknown> | null;
      } catch {
        // deliberate: a torn line is kept, so the ledger reader parses it too and counts it as torn.
        return true;
      }
      ts = typeof row?.ts === "string" ? row.ts : undefined;
      step = typeof row?.step === "string" ? row.step : undefined;
      runId = typeof row?.run_id === "string" ? row.run_id : undefined;
    }
    const ms = ts === undefined ? NaN : Date.parse(ts);
    if (Number.isFinite(ms)) {
      if (ms >= newestMs) { newestMs = ms; read = true; }
      if (step?.startsWith("daemon.") && ms >= newestDaemonMs) { newestDaemonMs = ms; read = true; }
      if (locks.length > 0 && runId !== undefined && step !== HOST_LOCK_SILENT_STEP) {
        const times = timesByRun.get(runId);
        if (times) times.push(ms);
        else timesByRun.set(runId, [ms]);
      }
    }
    return read || step === undefined || !line.trimEnd().endsWith("}") ||
      (line.includes('"tokens"') && line.includes('"model"') && line.includes('"effort"'));
  };
  /** The two rows with the widest gap of any run, and the newest row of each lock's run: all the check uses. */
  const runTimeRows = (): Array<Record<string, unknown>> => {
    let widest: [number, number] | undefined;
    for (const times of timesByRun.values()) {
      times.sort((a, b) => a - b);
      for (let i = 1; i < times.length; i++) {
        if (widest === undefined || times[i]! - times[i - 1]! > widest[1] - widest[0]) widest = [times[i - 1]!, times[i]!];
      }
    }
    const row = (run_id: string, ms: number) => ({ run_id, ts: fixedClock(ms).iso() });
    return [
      ...(widest ?? []).map((ms) => row("widest gap of any run", ms)),
      ...locks.flatMap(({ lock }) => (timesByRun.get(lock.run_id) ?? []).slice(-1).map((ms) => row(lock.run_id, ms))),
    ];
  };
  return { keep, runTimeRows };
}
interface RestartCostSection {
  bootsPerDay: number | null;
  byCause: Record<string, number>;
  firstDispatchP50Ms: number | null;
}

function restartExitCause(row: Record<string, unknown>): string | undefined {
  if (row.step === "daemon.summary") {
    const reason = row.stopReason;
    return typeof reason === "string" && Object.hasOwn(EXIT_SUMMARY_CAUSE, reason)
      ? EXIT_SUMMARY_CAUSE[reason as DaemonStopReason] : undefined;
  }
  return typeof row.step === "string" && Object.hasOwn(EXIT_STEP_CAUSE, row.step)
    ? EXIT_STEP_CAUSE[row.step as keyof typeof EXIT_STEP_CAUSE] : undefined;
}

function deriveRestartCost(lines: ReadonlyArray<Record<string, unknown>>, nowMs: number): RestartCostSection {
  if ("present" in lines && lines.present === false) return { bootsPerDay: null, byCause: {}, firstDispatchP50Ms: null };
  const sinceMs = nowMs - STATUS_BOARD_WINDOW_MS;
  const records = lines.flatMap((row) => {
    if (typeof row.step !== "string" || !RESTART_STEPS.includes(row.step) || typeof row.ts !== "string") return [];
    const ms = Date.parse(row.ts);
    return Number.isFinite(ms) && ms <= nowMs ? [{ row, ms }] : [];
  }).sort((a, b) => a.ms - b.ms);
  let priorBootSeen = false;
  let priorRun: string | undefined;
  let exit: string | undefined;
  let boots = 0;
  const bootRuns = new Set<string>();
  const startTimes = new Map<string, number>();
  const byCause: Record<string, number> = {};
  for (const { row, ms } of records) {
    if (row.step === "daemon.boot") {
      if (ms >= sinceMs) {
        // Attribute the boot to the preceding process's durable exit row. Unflushed kills
        // have no such row and remain unknown; never accept a fixture-only boot field.
        const cause = exit ?? "unknown";
        byCause[cause] = (byCause[cause] ?? 0) + 1;
        boots++;
        if (typeof row.run_id === "string") bootRuns.add(row.run_id);
      }
      priorBootSeen = true;
      priorRun = typeof row.run_id === "string" ? row.run_id : undefined;
      exit = undefined;
    } else if (row.step !== "daemon.boot_first_dispatch" && (priorRun === undefined || row.run_id === priorRun)) {
      const cause = restartExitCause(row);
      if (cause !== undefined && (row.step !== "daemon.summary" || exit === undefined)) exit = cause;
    }
  }
  for (const { row, ms } of records) {
    if (row.step !== "daemon.boot_first_dispatch" || ms < sinceMs ||
        typeof row.first_run_start_ms !== "number" || !Number.isFinite(row.first_run_start_ms) || row.first_run_start_ms < 0) continue;
    const bootAt = typeof row.boot_at === "string" ? Date.parse(row.boot_at) : NaN;
    const key = typeof row.run_id === "string" ? row.run_id : String(bootAt);
    if (typeof row.run_id === "string" ? !bootRuns.has(row.run_id) : !(bootAt >= sinceMs && bootAt <= nowMs)) continue;
    if (!startTimes.has(key)) startTimes.set(key, row.first_run_start_ms);
  }
  const times = [...startTimes.values()].sort((a, b) => a - b);
  const upperMiddle = Math.floor(times.length / 2);
  const lowerMiddle = Math.floor((times.length - 1) / 2);
  return { bootsPerDay: priorBootSeen ? boots / RESTART_DAYS : null, byCause,
    firstDispatchP50Ms: times.length ? (times[upperMiddle]! + times[lowerMiddle]!) / 2 : null };
}

function renderRestartCost(section: RestartCostSection): string {
  const rate = section.bootsPerDay === null ? "unknown" : section.bootsPerDay.toFixed(2);
  const causes = Object.entries(section.byCause).map(([cause, count]) => `${cause} ${count}`).join(", ");
  const dispatch = section.firstDispatchP50Ms === null ? "unknown" : formatAgeMs(section.firstDispatchP50Ms);
  return `boots/day (${RESTART_DAYS}d): ${rate}${causes ? ` [${causes}]` : ""} · boot to first dispatch p50: ${dispatch}`;
}

const IDLE_LANE_STATUS_WINDOW_HOURS = 24;

/** W1-T4939: sum the `lane.idle_summary` rows whose window closed within the last day, by cause. A row is placed by its
 *  own `window_end_ms` (falling back to `ts`); one with neither, or a non-finite figure, is skipped, never counted as 0. */
function deriveIdleLane(lines: ReadonlyArray<Record<string, unknown>>, nowMs: number): IdleLaneSection {
  const sinceMs = nowMs - IDLE_LANE_STATUS_WINDOW_HOURS * 3_600_000;
  const minutesByCause: Record<string, number> = {};
  let rows = 0;
  let partialRows = 0;
  for (const line of lines) {
    if (line.step !== "lane.idle_summary") continue;
    const endMs = typeof line.window_end_ms === "number" ? line.window_end_ms : typeof line.ts === "string" ? Date.parse(line.ts) : NaN;
    if (!Number.isFinite(endMs) || endMs < sinceMs || endMs > nowMs) continue;
    const byCause = line.minutes_by_cause;
    if (typeof byCause !== "object" || byCause === null) continue;
    rows++;
    if (line.partial === true) partialRows++;
    for (const [cause, minutes] of Object.entries(byCause)) {
      if (typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0) minutesByCause[cause] = (minutesByCause[cause] ?? 0) + minutes;
    }
  }
  let idleMinutes = 0;
  let largestCause: string | null = null;
  for (const cause of Object.keys(minutesByCause)) {
    minutesByCause[cause] = Math.round(minutesByCause[cause]! * 100) / 100;
    idleMinutes += minutesByCause[cause]!;
    if (largestCause === null || minutesByCause[cause]! > minutesByCause[largestCause]!) largestCause = cause;
  }
  return {
    found: rows > 0,
    windowHours: IDLE_LANE_STATUS_WINDOW_HOURS,
    rows,
    partialRows,
    idleMinutes: Math.round(idleMinutes * 100) / 100,
    minutesByCause,
    largestCause,
  };
}

function deriveHeadroom(lines: Array<Record<string, unknown>>, nowMs: number, enforced: boolean): HeadroomSection {
  const { ts, telemetry } = deriveHeadroomLatest(lines);
  const tsParsed = ts ? Date.parse(ts) : NaN;
  const section: HeadroomSection = {
    found: telemetry !== undefined,
    telemetry,
    ts,
    ageMs: Number.isFinite(tsParsed) ? Math.max(0, nowMs - tsParsed) : undefined,
    enforced,
    degraded: deriveHeadroomDegraded(lines, nowMs),
  };
  section.nextAction = pickNextAction(HEADROOM_NEXT_ACTIONS, section);
  return section;
}

/** The two `automerge.hold_*` ledger steps {@link deriveMergeHeld} reads. */
const AUTOMERGE_HOLD_ENGAGED_STEP = "automerge.hold_engaged";
const AUTOMERGE_HOLD_RELEASED_STEP = "automerge.hold_released";

/** No real GitHub PR is numbered this — used ONLY to ask {@link automergeHoldFromLedger} whether a FLEET-scoped hold
 *  (no `pr_number`) stands, since a PR-scoped row can never match a number that does not exist. */
const MERGE_HELD_FLEET_SENTINEL_PR = -1;

/** W1-T1000003: the newest `automerge.hold_engaged` row's `task_id`, scoped as {@link automergeHoldFromLedger} scopes.
 *  ENRICHMENT ONLY — whether the hold still stands is that reader's decision alone. */
function latestHoldTaskId(lines: ReadonlyArray<Record<string, unknown>>, prNumber: number): string | undefined {
  let taskId: string | undefined;
  for (const l of lines) {
    if (l.step !== AUTOMERGE_HOLD_ENGAGED_STEP) continue;
    const scopedToThisPr = typeof l.pr_number !== "number" || l.pr_number === prNumber;
    if (!scopedToThisPr) continue;
    if (typeof l.task_id === "string" && l.task_id) taskId = l.task_id;
  }
  return taskId;
}

/** W1-T1000003 — the hold row(s) this board renders, keyed on {@link automergeHoldFromLedger} ALONE, never re-derived
 *  from check or review fields. One row per PR a hold ever named, present only while still held; a fleet-wide hold
 *  renders one row naming no PR. */
function mergeHeldFields(hold: AutomergeHold): Pick<MergeHeldRow, "by" | "reason" | "actor" | "claimMismatch" | "setter"> {
  return {
    by: hold.by,
    reason: hold.reason,
    ...(hold.actor ? { actor: hold.actor } : {}),
    claimMismatch: holdClaimMismatch(hold),
    setter: describeHoldSetter(hold),
  };
}

function deriveMergeHeld(lines: ReadonlyArray<Record<string, unknown>>): MergeHeldRow[] {
  const prNumbers = new Set<number>();
  for (const l of lines) {
    if (l.step !== AUTOMERGE_HOLD_ENGAGED_STEP && l.step !== AUTOMERGE_HOLD_RELEASED_STEP) continue;
    if (typeof l.pr_number === "number") prNumbers.add(l.pr_number);
  }
  const rows: MergeHeldRow[] = [];
  for (const prNumber of [...prNumbers].sort((a, b) => a - b)) {
    const hold = automergeHoldFromLedger(lines, prNumber);
    if (!hold) continue;
    rows.push({ prNumber, taskId: latestHoldTaskId(lines, prNumber), ...mergeHeldFields(hold) });
  }
  if (prNumbers.size === 0) {
    // No PR-scoped hold row was ever recorded, so a currently-standing hold can only be fleet-scoped. A real PR number
    // always accompanies a PR-scoped row, so a sentinel no PR is ever numbered can only match a fleet-wide row.
    const fleetHold = automergeHoldFromLedger(lines, MERGE_HELD_FLEET_SENTINEL_PR);
    if (fleetHold) rows.push(mergeHeldFields(fleetHold));
  }
  return rows;
}

/** W1-T9043: every parked filing grouped by family (sorted by name), oldest escalation first, not-yet-escalated last. */
function parkedFamilyDigest(parked: readonly Task[], nowMs: number): ParkedFamilyDigest[] {
  const byFamily = new Map<string, ParkedFamilyDigest["records"]>();
  for (const task of parked) {
    const ageDays = task.risk_ruling?.action === "escalate" ? escalationAgeDays(task, nowMs) : null;
    const family = machineFamily(task);
    byFamily.set(family, [...(byFamily.get(family) ?? []), { id: task.id, ageDays }]);
  }
  const order = (a: ParkedFamilyDigest["records"][number], b: ParkedFamilyDigest["records"][number]) =>
    (b.ageDays ?? -1) - (a.ageDays ?? -1) || a.id.localeCompare(b.id);
  return [...byFamily].sort(([a], [b]) => a.localeCompare(b)).map(([family, records]) => ({ family, records: records.sort(order) }));
}

function deriveNeedsMe(
  lines: ReadonlyArray<Record<string, unknown>>,
  mergeHeld: MergeHeldRow[],
  projections: Map<string, StatusProjection> | undefined,
  plan: Plan | undefined,
  operatorReleasedIds: ReadonlySet<string>,
  releaseReadError: string | undefined,
  nowMs: number,
): NeedsMeSection {
  let parkedDigest: ParkedFamilyDigest[] | undefined;
  const parkedProposals: NonNullable<NeedsMeSection["parkedProposals"]> =
    !plan || !projections || releaseReadError
      ? { taskIds: [], unknownReason: releaseReadError ?? (!plan ? "plan is unreadable" : "merge state is unavailable") }
      : (() => {
          const parked = plan.tasks.filter((task) =>
            task.author_class === "machine" && task.verify === "human" && task.status === "queued" &&
            projections.get(task.id)?.merged === false && !operatorReleasedIds.has(task.id),
          );
          parkedDigest = parkedFamilyDigest(parked, nowMs);
          const taskIds = parked.map((task) => task.id).sort();
          return { count: taskIds.length, taskIds };
        })();
  const { costAnomaly, imageDrift, tokenFallback, uncreditedBuilds } = deriveOperatorItems(lines, projections);

  // W1-T4192: read merge state off the SAME projections, so a held root is never judged on a second derivation.
  const heldRoots =
    plan && projections ? heldDependencyRoots(plan, (id) => projections.get(id)?.merged === true) : undefined;

  return {
    parkedProposals,
    ...(parkedDigest ? { parkedDigest } : {}),
    costAnomaly,
    imageDrift,
    mergeHeld,
    uncreditedBuilds,
    ...(tokenFallback ? { tokenFallback } : {}),
    ...(heldRoots ? { heldRoots } : {}),
  };
}

/** W1-T5374: NEEDS ME's four operator-item producers, exported so the now view's human-gate adapter classifies the
 *  SAME rows this board renders rather than a second derivation of them. */
export function deriveOperatorItems(
  lines: ReadonlyArray<Record<string, unknown>>,
  projections: ReadonlyMap<string, StatusProjection> | undefined,
): Pick<NeedsMeSection, "costAnomaly" | "imageDrift" | "tokenFallback" | "uncreditedBuilds"> {
  // W1-T931: this board's read of `cost.anomaly` rows — never a re-derivation of the detector's math, which lives in
  // cost-anomaly.ts. DEDUPED BY `run_id`, LAST ONE WINS.
  // Why: the concurrent-write risk — docs/forensics/status-board.md
  const byRunId = new Map<string, CostAnomalyRow>();
  for (const l of lines) {
    if (l.step !== COST_ANOMALY_STEP) continue;
    const runId = typeof l.run_id === "string" ? l.run_id : undefined;
    if (!runId) continue;
    const ts = typeof l.ts === "string" ? l.ts : undefined;
    const existing = byRunId.get(runId);
    if (existing && !isNewer(ts, existing.ts)) continue;
    const unknown = (["cost_usd", "median_cost_usd"] as const).filter((field) => typeof l[field] !== "number");
    byRunId.set(runId, {
      runId,
      taskId: typeof l.task_id === "string" ? l.task_id : "?",
      taskClass: typeof l.task_class === "string" ? l.task_class : "unknown",
      costUsd: typeof l.cost_usd === "number" ? l.cost_usd : 0,
      medianCostUsd: typeof l.median_cost_usd === "number" ? l.median_cost_usd : 0,
      multiplier: typeof l.multiplier === "number" ? l.multiplier : 0,
      sampleSize: typeof l.sample_size === "number" ? l.sample_size : 0,
      ts,
      ...(unknown.length > 0 ? { unknown } : {}),
    });
  }
  const costAnomaly = [...byRunId.values()].sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));

  // W1-T1021: the NEWEST `daemon.image_drift` line, the same "latest wins" read `isNewer` gives above — a drift finding
  // is a point-in-time comparison, so an older row never outranks a fresher.
  let imageDrift: ImageDriftRow | undefined;
  for (const l of lines) {
    if (l.step !== IMAGE_DRIFT_STEP) continue;
    const buildSha = typeof l.build_sha === "string" ? l.build_sha : undefined;
    const bakedSha = typeof l.baked_sha === "string" ? l.baked_sha : undefined;
    if (!buildSha || !bakedSha) continue;
    const ts = typeof l.ts === "string" ? l.ts : undefined;
    if (imageDrift && !isNewer(ts, imageDrift.ts)) continue;
    imageDrift = { buildSha, bakedSha, ts };
  }

  // THE STANDING APP-TOKEN FALLBACK. Two "latest wins" scans over the SAME `lines`, compared: the fallback stands iff
  // the newest failure is newer than the newest success. `isNewer` gives the never-succeeded case for free.
  let lastFail: { reason: string; ts?: string } | undefined;
  let lastOkTs: string | undefined;
  for (const l of lines) {
    const ts = typeof l.ts === "string" ? l.ts : undefined;
    if (l.step === TOKEN_REFRESH_FAILED_STEP) {
      if (lastFail && !isNewer(ts, lastFail.ts)) continue;
      lastFail = { reason: typeof l.reason === "string" ? l.reason : "unstated", ts };
    } else if (l.step === TOKEN_REFRESHED_STEP) {
      if (lastOkTs && !isNewer(ts, lastOkTs)) continue;
      lastOkTs = ts;
    }
  }
  const tokenFallback =
    lastFail && isNewer(lastFail.ts, lastOkTs)
      ? { reason: lastFail.reason, ...(lastFail.ts ? { ts: lastFail.ts } : {}), ...(lastOkTs ? { lastOkTs } : {}) }
      : undefined;

  // W1-T2392: READ, never re-derive. `deriveStatus` already decided this per task and put it on the projection; this
  // walks the SAME map, so no second plan pass. Sorted by task id so the block is stable between renders.
  const uncreditedBuilds: UncreditedBuildRow[] = [];
  for (const [taskId, p] of projections ?? []) {
    const w = p.uncreditedBuild;
    if (!w) continue;
    uncreditedBuilds.push({ taskId, prNumber: w.prNumber, prUrl: w.prUrl, namedIn: w.namedIn });
  }
  uncreditedBuilds.sort((a, b) => a.taskId.localeCompare(b.taskId));

  return { costAnomaly, imageDrift, uncreditedBuilds, ...(tokenFallback ? { tokenFallback } : {}) };
}

function readOperatorReleaseRecordsForBoard(root: string, plan: Plan | undefined, lines: ReadonlyArray<Record<string, unknown>>): { ids: ReadonlySet<string>; reason?: string } {
  try {
    // The resolver takes text and reads this step alone, so no other row is written out and parsed again.
    const approvals = lines.filter(line => line.step === "ratify.approved").map(line => JSON.stringify(line));
    const releases = resolveReleases({ readLedgerLines: () => approvals,
      readDurableReleases: () => readOperatorReleaseRecords(join(root, "state")) }, plan);
    const error = releases.durableUnreadable ?? releases.ledgerUnreadable;
    return { ids: releases.ids, ...(error === undefined ? {} : { reason: `operator release state is unreadable (${error})` }) };
  } catch (error) {
    return {
      ids: new Set(),
      reason: `operator release state is unreadable (${String((error as Error)?.message ?? error)})`,
    };
  }
}

/** Is `a` strictly newer than `b`, by PARSED timestamp? An absent or unparseable `b` — no successful read ever recorded
 *  — makes `a` newer, which is the parked-since-boot case. An absent `a` is never newer. */
function isNewer(a: string | undefined, b: string | undefined): boolean {
  const pa = a ? Date.parse(a) : NaN;
  if (!Number.isFinite(pa)) return false;
  const pb = b ? Date.parse(b) : NaN;
  return !Number.isFinite(pb) || pa > pb;
}

/** `consecutive_unreadable` × `poll_interval_ms`, rendered — how long the governor has been blind. Omitted when either
 *  field is absent: a duration guessed from one would be a fabricated number on a stalled-fleet surface. */
function blindForClause(d: HeadroomDegraded): string {
  if (typeof d.consecutiveUnreadable !== "number" || typeof d.pollIntervalMs !== "number") return "";
  const mins = Math.round((d.consecutiveUnreadable * d.pollIntervalMs) / 60_000);
  return ` — blind for about ${mins}m (${d.consecutiveUnreadable} consecutive unreadable probes)`;
}

const HEADROOM_NEXT_ACTIONS: readonly NextActionRule<HeadroomSection>[] = [
// ABOVE `!ctx.found`, AND THAT ORDER IS THE FIX. A parked daemon writes no `daemon.headroom` row ever, so it lands in
// `!found` beside one that has simply not ticked, and the rung below reported the reassuring case for both.
  {
  // ONLY WHEN THE BLINDNESS IS THE LATEST WORD. A successful probe resumes dispatch, but the 30-minute window often
  // still holds the old degraded line, so firing on presence alone would call a RECOVERED governor blind.
    applies: (ctx) => ctx.degraded !== undefined && isNewer(ctx.degraded.ts, ctx.ts),
    action: (ctx) =>
      `headroom governor is BLIND — usage unreadable beyond its allowance, so the daemon is idling and dispatching NOTHING` +
      `${blindForClause(ctx.degraded!)}. It does not recover on its own until a probe succeeds; ` +
      `check the usage probe, or set \`headroom.enabled: false\` to proceed on absent telemetry`,
  },
  { applies: (ctx) => !ctx.found, action: () => "no headroom telemetry yet — it appears after the daemon's first tick" },
  { applies: (ctx) => !ctx.enforced, action: () => "headroom governor is OFF — telemetry only, dispatch is never throttled on it" },
  {
    applies: (ctx) => ctx.found && ctx.enforced && (ctx.telemetry?.percentUsed ?? 0) >= (ctx.telemetry?.limitPct ?? 100),
    action: (ctx) => `headroom at/over its ${ctx.telemetry?.limitPct}% ceiling — dispatch is throttled until ${ctx.telemetry?.resetsAt ?? "the next reset"}`,
  },
];

// ── buildStatusBoard — the ONE read model ───────────────────────────────────────────────────────

/** W1-T11128: warm every INBOX anchor via {@link gitGrepAnchorTrueAsync} before building the board.
 * Serve avoids synchronous greps; failures/timeouts rethrow at the original sync read site.
 * Injected grepAnchorTrue still wins; {@link buildStatusBoard} keeps the CLI's sync contract. */
export async function buildStatusBoardAsync(root: string, ledgerPath: string, deps: StatusBoardDeps): Promise<StatusBoardModel> {
  const catalog = await readBoardCatalogs(() => deps.plan ?? tryLoadDefaultPlan(deps.repoDir), dirname(ledgerPath), deps.opsCatalogApi);
  if (catalog !== undefined) deps = { ...deps, ...(catalog.publicPlan === undefined ? {} : { plan: catalog.publicPlan }), opsBoardCatalog: catalog };
  if (deps.grepAnchorTrue) return buildStatusBoard(root, ledgerPath, deps);
  const readRegistry = deps.readProposalRegistry ?? (() => parseProposalRegistry(readTextFileIfExists(join(root, "state", "inbox-proposals.json"))));
  const ref = "origin/main";
  const cache = createAnchorGrepCache();
  // #16432: share one registry snapshot so newly added anchors cannot escape warming into sync grep.
  // Failed reads warm nothing and rethrow from the board's INBOX read.
  let snapshot: { proposals: ReturnType<typeof readRegistry> } | { error: unknown };
  try {
    snapshot = { proposals: readRegistry() };
  } catch (error) {
    // Carried, not erased: the board's registry read below rethrows this exact error.
    snapshot = { error };
  }
  const anchors: EvidenceAnchor[] = "proposals" in snapshot ? snapshot.proposals.flatMap((p) => p.evidenceAnchors) : [];
  const answers = new Map<string, boolean>();
  const failures = await warmAnchorGrepCache(cache, ref, anchors, async (r, anchor) => {
    const answer = await (deps.grepAnchorTrueAsync?.(anchor) ?? gitGrepAnchorTrueAsync(deps.repoDir, r, anchor));
    answers.set(JSON.stringify([anchor.pattern, anchor.path ?? null]), answer);
    return answer;
  });
  return buildStatusBoard(root, ledgerPath, {
    ...deps,
    readProposalRegistry: () => {
      if ("error" in snapshot) throw snapshot.error;
      return snapshot.proposals;
    },
    // Classification may reset a full cache; this render's async answers survive that reset and overflow.
    grepAnchorTrue: (anchor) => warmedAnchorGrep(cache, ref, failures, anchor,
      (_r, a) => answers.get(JSON.stringify([a.pattern, a.path ?? null]))!),
  });
}

export function buildStatusBoard(root: string, ledgerPath: string, deps: StatusBoardDeps): StatusBoardModel {
  const now = deps.now ?? Date.now;
  const nowMs = now();
  // Read rotations: rotateLedger can shed unretained steps completely from readLedgerLines' one
  // file. Seek the three measured steps; every rung takes the NEWEST row.
  // Why: 0 live `daemon.summary` rows against 524 in rotations — docs/forensics/status-board.md
  // A host whose usage reads work writes no `daemon.headroom.degraded`, so its read runs to the end of the window.
  let stoppedEarly = false;
  const plan = deps.plan ?? tryLoadDefaultPlan(deps.repoDir);
  const catalog = deps.opsBoardCatalog;
  const hostWrittenLocks = readHostWrittenLocks(join(root, "state", "inflight"), deps.localHost ?? hostname());
  const rowFilter = boardRowFilter(new Set([...(plan?.tasks ?? []), ...(catalog?.plan?.tasks ?? [])].map((task) => task.id)), hostWrittenLocks);
  const readLedger =
    deps.readLedger ??
    ((ledgerPath: string) =>
      readLedgerUnionBounded(ledgerPath, {
        keep: rowFilter.keep,
        satisfied: (stepsSeen) =>
          (stoppedEarly = stepsSeen.has("daemon.summary") &&
          stepsSeen.has("daemon.headroom.degraded") &&
          stepsSeen.has("dispatch.indeterminate")),
      }));
  const resolveOriginMainSha = deps.resolveOriginMainSha ?? defaultResolveOriginMainSha;
  const crashLoopWindow = deps.crashLoopWindow ?? DEFAULT_CRASHLOOP_WINDOW;
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const readSharedPauseState = deps.readSharedPauseState ?? defaultReadSharedPauseState;
  const readDispatchClaims = deps.readDispatchClaims ?? defaultReadDispatchClaims;

  const lines = readLedger(ledgerPath);
  const boots = deriveDaemonBoots(lines);
  const lastCycleRaw = deriveLastCycle(lines);
  const supervisorTick = deriveSupervisorTick(lines);

  // ── LIVENESS ──
  const services: ServiceLivenessRow[] = (["daemon", "serve", "deploy-supervisor"] as const).map((service) => {
    const q = deps.queryService(service);
    // W1-T2450: default sensed=true preserves older deps bundles' implicit-sensor behavior.
    const row: ServiceLivenessRow = { service, running: q.running, pid: q.pid, sensed: q.sensed ?? true, sensor: q.sensor };
    if (service === "daemon") {
      row.bootedAt = boots.ts;
      const parsed = boots.ts ? Date.parse(boots.ts) : NaN;
      row.bootedAgeMs = Number.isFinite(parsed) ? Math.max(0, nowMs - parsed) : undefined;
      row.headSha = boots.headSha;
    } else if (service === "deploy-supervisor") {
      row.tickAt = supervisorTick.ts;
      const parsed = supervisorTick.ts ? Date.parse(supervisorTick.ts) : NaN;
      row.tickAgeMs = Number.isFinite(parsed) ? Math.max(0, nowMs - parsed) : undefined;
      row.tickStep = supervisorTick.step;
      row.lastExitCode = q.lastExitCode;
      const intervalS = deps.resolveSupervisorIntervalS?.() ?? DEFAULT_SUPERVISOR_INTERVAL_S;
      row.overdueThresholdMs = intervalS * 3 * 1000;
    }
    return row;
  });

  // W1-T3241: suppress boot-sha comparison only for a POSITIVELY stopped daemon. An absent
  // launchd sensor (`sensed === false`) cannot establish it stopped; git remains answerable.
  const daemonRow = services.find((s) => s.service === "daemon")!;
  const canCompareHeadVsOrigin = daemonRow.running || daemonRow.sensed === false;
  // Resolve once for staleness and LATCHES' DEPLOY_FAILED judgment, even when the daemon is down.
  const originSha = resolveOriginMainSha(deps.repoDir);
  let headVsOriginMain: StaleFlag = { status: "unknown" };
  if (canCompareHeadVsOrigin && boots.headSha && originSha) {
    headVsOriginMain = sameCommit(boots.headSha, originSha) ? { status: "fresh" } : { status: "stale", headSha: boots.headSha, originSha };
  }

  const crashLoop = detectDaemonCrashLoop(boots.allBoots, crashLoopWindow);

  const livenessCtx: LivenessCtx = { services, headVsOriginMain, crashLoop };
  const liveness: LivenessSection = {
    services,
    headVsOriginMain,
    crashLoop,
    nextAction: pickNextAction(LIVENESS_NEXT_ACTIONS, livenessCtx),
  };

  // W1-T2446: share the merge-credit projection with LATCHES to correct held-claim text.
  // W1-T6253: one index for the projection and both sections, and none at all while the rows' generation is unchanged.
  const ledgerIndex = buildLedgerIndex(lines);
  const { projections: catalogProjections, unknownReason: ghUnknownReason } = projectPlanOnce(catalog?.plan ?? plan, deps.github, ledgerPath, lines, now, ledgerIndex);
  // Legacy sections consume the public plan only. Private projections reach only the explicit field whitelist.
  const projections = catalogProjections === undefined || catalog === undefined ? catalogProjections
    : new Map([...catalogProjections].filter(([id]) => plan?.byId.has(id)));
  const isMerged: MergedSet = (id) => catalogProjections?.get(id)?.merged === true;
  const opsCatalog: StatusBoardModel["opsCatalog"] = catalog === undefined ? undefined
    : catalog.outcome === "unreadable" ? { outcome: "unreadable", reason: catalog.reason, observedAt: catalog.observedAt }
    : { outcome: "ok", observedAt: catalog.observedAt, rows: (catalog.plan?.tasks ?? []).filter(t => catalog.opsIds.has(t.id)).map(t => {
      const projection = catalogProjections?.get(t.id);
      return { ...publicOpsTaskFields(t), status: projection?.status ?? t.status,
        ...(projection === undefined || projection.indeterminate ? { indeterminate: true as const } : {}) };
    }) };

  // ── LATCHES ──
  const dispatchClaims = readDispatchClaims(deps.repoDir);
  const rows = buildLatchRows(root, nowMs, isPidAlive, () => readSharedPauseState(deps.repoDir), originSha, () =>
    dispatchClaims, isMerged,
  );
  const latchesSection: LatchesSection = { rows, nextAction: undefined };
  latchesSection.nextAction = pickNextAction(LATCHES_NEXT_ACTIONS, latchesSection);

  // CADENCE (W1-T3381): cadenceMarkerRows reuses LATCHES' marker reads and injected intervals;
  // stay PURE over deps, never add a second plan/policy.yaml loader in lib/.
  const resolveCadenceIntervalMinutes = deps.resolveCadenceIntervalMinutes ?? (() => undefined);
  const cadenceSection: CadenceSection = {
    rows: cadenceMarkerRows(
      CADENCE_MARKERS,
      (def) => {
        const path = join(root, "state", def.file);
        return cadenceMarkerAgeMs(path, nowMs);
      },
      (def) => (def.policyKey ? resolveCadenceIntervalMinutes(def.policyKey) : undefined),
      (writer) => livenessState(services.find((service) => service.service === writer)!),
    ),
  };

  // ── LAST CYCLE ──
  const lastCycleTsParsed = lastCycleRaw.ts ? Date.parse(lastCycleRaw.ts) : NaN;
  const lastCycle: LastCycleSection = {
    found: lastCycleRaw.summary !== undefined,
    summary: lastCycleRaw.summary,
    ts: lastCycleRaw.ts,
    ageMs: Number.isFinite(lastCycleTsParsed) ? Math.max(0, nowMs - lastCycleTsParsed) : undefined,
  };
  // W1-T279: activity SINCE closure supersedes this historical cycle's advice.
  lastCycle.supersededByTs = newestDaemonActivityAfter(lines, lastCycle.ts);
  const supersededParsed = lastCycle.supersededByTs ? Date.parse(lastCycle.supersededByTs) : NaN;
  lastCycle.supersededAgeMs = Number.isFinite(supersededParsed) ? Math.max(0, nowMs - supersededParsed) : undefined;
  lastCycle.nextAction = pickNextAction(LAST_CYCLE_NEXT_ACTIONS, lastCycle);

  // W1-T280/W1-T2446: reuse plan/projections/ghUnknownReason already derived for LATCHES.
  const queueHeadLimit = deps.queueHeadLimit ?? 5;

  const blockedPrSections = deriveBlockedPrSections(lines, deps.github, queueHeadLimit);
  const hostLocks = deriveHostLockSilentBlockers(hostWrittenLocks, deps.readLedger ? lines : rowFilter.runTimeRows(), nowMs);
  const blockers = deriveBlockers(plan, lines, projections, blockedPrSections, ledgerIndex, hostLocks);
  // W1-T1205: dispatcher-equivalent hasPushedRunBranch; ONE unbatched sweep per render.
  const readPushedRunBranches = deps.readPushedRunBranches ?? defaultReadPushedRunBranches;
  const pushedRunBranchIds = runBranchTaskIds(readPushedRunBranches(deps.repoDir));
  const queueHead = deriveQueueHead(plan, lines, projections, ghUnknownReason, queueHeadLimit, nowMs, (id) =>
    pushedRunBranchIds.has(id), ledgerIndex,
  );
  const operatorReleases = readOperatorReleaseRecordsForBoard(root, plan, lines);
  // A release counts only against the plan that holds its task, so the ops tasks' releases need the composed plan.
  const buildReleases = catalog?.plan === undefined ? operatorReleases : readOperatorReleaseRecordsForBoard(root, catalog.plan, lines);
  const operatorBuilds = deriveOperatorBuilds(catalog?.plan ?? plan, catalogProjections, ghUnknownReason, buildReleases.ids, catalog, nowMs);
  const grepAnchorTrue = deps.grepAnchorTrue ?? ((a: EvidenceAnchor) => gitGrepAnchorTrue(deps.repoDir, "origin/main", a));
  const readProposalRegistry =
    deps.readProposalRegistry ?? (() => parseProposalRegistry(readTextFileIfExists(join(root, "state", "inbox-proposals.json"))));
  const readDraftCache = deps.readDraftCache ?? (() => parseDraftCache(readTextFileIfExists(join(root, "state", "inbox-drafts.json"))));
  const inbox = deriveInbox(plan, lines, projections, ghUnknownReason, readProposalRegistry, readDraftCache, grepAnchorTrue,
    catalog?.outcome === "ok" && catalog.plan && catalogProjections ? { plan: catalog.plan, projections: catalogProjections } : undefined);
  const headroom = deriveHeadroom(lines, nowMs, (deps.resolveHeadroomEnabled ?? (() => true))());

  // W1-T929: CACHE HIT folds the shared lines window, without another ledger read.
  const cacheHitTotals = aggregateCacheHitTotals(lines);
  const cacheHit: CacheHitSection = { found: cacheHitTotals !== undefined, totals: cacheHitTotals };

  // W1-T940: LEARNINGS INJECTION folds the same window, without another ledger read.
  const learningsInjectionTotals = aggregateLearningsInjection(lines);
  const learningsInjection: LearningsInjectionSection = {
    found: learningsInjectionTotals !== undefined,
    totals: learningsInjectionTotals,
  };

  // ── W1-T4939: IDLE LANE — the same `lines` window, one more pure fold, no second ledger read. ──
  const idleLane = deriveIdleLane(lines, nowMs);
  // A read that reached the end of the window already holds every row the next two sections read.
  const wholeWindow = deps.readLedger !== undefined || !stoppedEarly;
  const history = wholeWindow ? lines : readLedgerUnionBounded(ledgerPath, {
    keep: (line) => RESTART_HISTORY_NEEDLES.some((quotedStep) => line.includes(quotedStep)),
  });
  const interventionRows = readInterventionShareRows(dirname(ledgerPath));
  const interventionShare = interventionShareLine(interventionRows, nowMs);
  const interventionShareDaily = latestInterventionShareRow(interventionRows);
  const spendPerMerged = latestSpendPerMergedRow(history);
  const restartCost = deriveRestartCost(history, nowMs);
  const selectorShadowUnreplayable = readSelectorShadowUnreplayable(ledgerPath, { nowMs, rows: wholeWindow ? lines : undefined });

  // W1-T931: NEEDS ME is another pure fold of that window, without another ledger read.
  const needsMe = deriveNeedsMe(lines, blockedPrSections.mergeHeld, projections, plan, operatorReleases.ids, operatorReleases.reason, nowMs);
  needsMe.dispatchClaims = staleDispatchClaimEscalations(
    dispatchClaims.status === "held" ? dispatchClaims.claims : [], nowMs, deps.localHost ?? hostname(),
  );
  if (dispatchClaims.status === "unreachable") needsMe.dispatchClaimsUnknownReason = "claim state is unreadable; escalation recovery is unconfirmed";
  else if (dispatchClaims.status === "held" && dispatchClaims.claims.some((claim) => !claim.identity)) {
    needsMe.dispatchClaimsUnknownReason = "claim age is unknown; stale-claim escalation recovery is unconfirmed";
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    ...(opsCatalog === undefined ? {} : { opsCatalog }),
    repositoryMaintenance: repositoryMaintenanceStatus(lines),
    liveness,
    latches: latchesSection,
    cadence: cadenceSection,
    lastCycle,
    blockers,
    queueHead,
    operatorBuilds,
    inbox,
    headroom,
    cacheHit,
    learningsInjection,
    idleLane,
    restartCost,
    interventionShare,
    ...(interventionShareDaily ? { interventionShareDaily } : {}),
    ...(spendPerMerged ? { spendPerMerged } : {}),
    ...(selectorShadowUnreplayable ? { selectorShadowUnreplayable } : {}),
    needsMe,
  };
}

// ── renderStatusBoardText — the TEXT renderer, projecting the SAME model `--json` emits ──────────

/** The width every one of the ten section rules below was already hand-typed at — measured, not assumed. Pinned rather
 *  than wired to `terminalWidth()`; `sectionRule` never paints, so byte-identical-when-off holds with colour on. */
const SECTION_RULE_WIDTH = 57;

/** One line: how many selector-shadow misses went unfiled in the window, and why the newest did. */
function renderSelectorShadowUnreplayable(section: SelectorShadowUnreplayable): string {
  return `selector shadow: ${section.count} miss${section.count === 1 ? "" : "es"} not filed in the last ${STATUS_BOARD_WINDOW_MS / 86_400_000}d — newest: ${section.newestReason}`;
}

function formatAgeMs(ms: number | undefined): string {
  if (ms === undefined) return "unknown";
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d${h}h`;
  if (h > 0) return `${h}h${m}m`;
  if (m > 0) return `${m}m${sec}s`;
  return `${sec}s`;
}

function shortSha(sha: string | undefined): string {
  return sha ? sha.slice(0, 12) : "unknown";
}

/** Render one row's {@link LivenessState} — the THREE-way text that replaced a binary render collapsing an interval
 *  service's healthy rest and a dead one into one "not running" line (W1-T301). `enabled` defaults to `false`. */
function renderLivenessState(s: ServiceLivenessRow, enabled = false): string {
  const sensor = s.sensor === "process-table" ? "process table" : s.sensor;
  const sensorSuffix = sensor ? `; sensor: ${sensor}` : "";
  switch (livenessState(s)) {
    case "running":
      return paint.ok(`running (pid ${s.pid ?? "unknown"}${sensorSuffix})`, enabled);
    case "stopped":
      return paint.bad(`not running${sensorSuffix}`, enabled);
    case "unknown":
      // Names true sensor absence, vs the interval branch's own "no tick observed yet" below,
      // which only ever fires once a sensor DID answer.
      return paint.dim("unknown — no liveness sensor on this host", enabled);
    case "idle":
      return paint.ok(`idle — last tick ${s.tickAt ? `${formatAgeMs(s.tickAgeMs)} ago` : "unknown"} (${s.tickStep ?? "unknown"})`, enabled);
    case "overdue":
      return paint.bad(
        s.lastExitCode !== undefined && s.lastExitCode !== 0
          ? `overdue — last exit code ${s.lastExitCode}${s.tickAt ? ` (${formatAgeMs(s.tickAgeMs)} ago)` : ""}`
          : `overdue — ${s.tickAt ? `last tick ${formatAgeMs(s.tickAgeMs)} ago, no fresher one since` : "no tick observed yet"}`,
        enabled,
      );
  }
}

/** `enabled` (colour on/off) defaults to `false`, so pre-existing single-argument callers keep exactly today's bytes.
 *  `paint` only ever WRAPS a word this function already printed, and byte-identical-when-off is asserted directly. */
function renderLivenessBlock(l: LivenessSection, enabled = false): string[] {
  const out = [sectionRule("LIVENESS", SECTION_RULE_WIDTH)];
  for (const s of l.services) {
    const bootPart =
      s.service === "daemon" ? ` — boot ${s.bootedAt ? `${formatAgeMs(s.bootedAgeMs)} ago` : "unknown"} (${shortSha(s.headSha)})` : "";
    out.push(`${s.service.padEnd(16)}: ${renderLivenessState(s, enabled)}${bootPart}`);
  }
  const stale = l.headVsOriginMain;
  out.push(
    `head vs origin/main : ${
      stale.status === "unknown"
        ? paint.dim("unknown", enabled)
        : stale.status === "fresh"
          ? paint.ok("fresh", enabled)
          : paint.bad(`STALE (${shortSha(stale.headSha)} vs ${shortSha(stale.originSha)})`, enabled)
    }`,
  );
  out.push(
    `crash-loop           : ${
      l.crashLoop.breached
        ? paint.bad(`BREACHED (${l.crashLoop.windowBoots.length} boots in ${Math.round(l.crashLoop.windowMs / 60_000)}m)`, enabled)
        : paint.ok("clear", enabled)
    }`,
  );
  if (l.nextAction) out.push(`next action: ${l.nextAction}`);
  return out;
}

function renderLatchesBlock(latches: LatchesSection): string[] {
  const out = [sectionRule("LATCHES", SECTION_RULE_WIDTH)];
  if (!latches.rows.length) {
    out.push("no active latches");
  } else {
    for (const r of latches.rows) out.push(`${r.name}, ${formatAgeMs(r.ageMs)} — ${r.consequence}`);
  }
  if (latches.nextAction) out.push(`next action: ${latches.nextAction}`);
  return out;
}

/** W1-T3381: the RENDERED half of `cadenceMarkerRows`' judgment — every row it returns lands as a line here, `never`
 *  included (an absent marker is a row, not a skip; see {@link cadenceMarkerRows}'s own doc). */
function renderCadenceBlock(cadence: CadenceSection): string[] {
  const out = [sectionRule("CADENCE", SECTION_RULE_WIDTH)];
  if (!cadence.rows.length) {
    out.push("no cadence markers tracked");
  } else {
    for (const r of cadence.rows) {
      const age = r.state === "never" ? "never fired" : r.state === "writer-stopped" ? "writer not running" : `${formatAgeMs(r.ageMs)} ago`;
      out.push(`${r.name}, ${r.state} (${age}) — ${r.consequence}`);
    }
  }
  return out;
}

function renderLastCycleBlock(lc: LastCycleSection): string[] {
  // "LAST CLOSED CYCLE", not "LAST CYCLE": a cycle is written only when the loop STOPS, so this row is always an
  // ending.
  // Why: the old header implied a currency it never had — docs/forensics/status-board.md
  const out = [sectionRule("LAST CLOSED CYCLE", SECTION_RULE_WIDTH)];
  if (!lc.found || !lc.summary) {
    out.push("no cycle recorded");
  } else {
    const s = lc.summary;
    out.push(`attempted : ${s.attempted.length ? s.attempted.join(", ") : "(none)"}`);
    out.push(`merged    : ${s.merged.length ? s.merged.join(", ") : "(none)"}`);
    out.push(`stopped   : ${s.stopReason}${s.stopDetail ? ` — ${s.stopDetail}` : ""}`);
    out.push(`cost      : notional $${s.costUsd.toFixed(4)}`);
    out.push(`ticks     : ${s.ticks}`);
    out.push(`closed    : ${formatAgeMs(lc.ageMs)} ago`);
    if (lc.supersededByTs) {
      out.push(`superseded: the daemon has run since — newest activity ${formatAgeMs(lc.supersededAgeMs)} ago`);
    }
  }
  if (lc.nextAction) out.push(`next action: ${lc.nextAction}`);
  return out;
}

function renderBlockersBlock(b: BlockersSection): string[] {
  const out = [sectionRule("BLOCKERS BY CLASS", SECTION_RULE_WIDTH)];
  const circuitBroken = b.rows.filter((r): r is CircuitBrokenBlocker => r.kind === "circuit_broken");
  const blockedPrs = b.rows.filter((r): r is BlockedPrBlocker => r.kind === "blocked_pr");
  const indeterminate = b.rows.filter((r): r is IndeterminateBlocker => r.kind === "indeterminate");
  const retired = b.rows.filter((r): r is RetiredBlocker => r.kind === "retired");
  const hostLocks = b.rows.filter((r): r is HostLockSilentBlocker => r.kind === "host_lock_silent");
  if (
    circuitBroken.length === 0 &&
    blockedPrs.length === 0 &&
    indeterminate.length === 0 &&
    retired.length === 0 &&
    hostLocks.length === 0 &&
    !b.blockedPrsUnverifiedReason
  ) {
    out.push("no blockers");
  }
  for (const r of circuitBroken) out.push(`circuit-broken : ${r.taskId} — ${r.resetNote}`);
  for (const r of blockedPrs) out.push(`blocked PR     : #${r.prNumber}${r.taskId ? ` (${r.taskId})` : ""} [${r.disposition}] — ${r.reason}`);
  for (const r of indeterminate) out.push(`indeterminate  : ${r.taskId} — ${r.ghWindowNote}`);
  for (const r of retired) out.push(`retired        : ${r.taskId} — ${r.reason}`);
  for (const r of hostLocks) {
    out.push(`host_lock_silent: ${r.taskId} run ${r.runId} — silent ${formatAgeMs(r.silentMs)}, past the bound ${formatAgeMs(r.boundMs)}; ` +
      "a host process wrote this lock, so only the host janitor or a person on the host can free it");
  }
  if (b.blockedPrsUnverifiedReason) out.push(`blocked PR     : unverified — ${b.blockedPrsUnverifiedReason}`);
  if (b.nextAction) out.push(`next action: ${b.nextAction}`);
  return out;
}

/** W1-T2637: a label table, exhaustive BY CONSTRUCTION — one wording per {@link QueueHeadRefusedRow.reason} member, keyed as a `Record` so the type-checker names any arm left without a sentence. Replaces a two-way ternary; only run-branch and breaker rows reach it today, both byte-identical to before. */ const QUEUE_HEAD_REFUSAL_WORDING: Record<QueueHeadRefusedRow["reason"], (r: QueueHeadRefusedRow) => string> = {
  "circuit-broken": (r) => `dispatch circuit breaker tripped — ${r.resetNote ?? `${r.dispatchCount}/${r.maxDispatches} dispatches with no new owned PR`}`,
  "run-branch-already-pushed": () => "run branch already pushed to origin", "already-merged": () => "already merged", "verify-not-auto": () => "verify is not auto",
  blocked: () => "blocked", retired: () => "retired", "unmet-deps": () => "dependencies not yet met", "continued-this-pass": () => "continued this pass",
  // W1-T988: this table is exhaustive BY CONSTRUCTION, so a new DispatchFilterReason must carry a wording here or the
  // type-checker refuses. Names the daemon's target so the row says WHY.
  "foreign-repo": () => "belongs to another repo than this daemon targets",
  // W1-T2675 — a BLIND SPOT, never a verdict: the merge credit could not be read, so the task is held rather than
  // rebuilt. The entry follows the comma directly, because the exhaustiveness test matches a key only after a brace or
  // a comma.
  "credit-indeterminate": () => "merge credit could not be read — held rather than rebuilt",
  "held-pre-dispatch-refusal": () => "same pre-dispatch refusal was already escalated — awaiting a changed task contract",
  "operator-build": () => "edits a .github/workflows/ file the fleet App cannot push — needs an operator build",
  "status-done-without-credit": () => "record says done or merged but its id has no merged credit — held; close it as blocked with a retirement",
  held: () => "on a deliberate dispatch hold" };

/** EXPORTED for test only, the visibility `deriveCircuitBrokenBlockers` already carries, so a test can assert what an
 *  operator actually READS. `enabled` defaults to `false`, so colour is opt-in and only `renderStatusBoardText` passes
 *  `true`. */
export function renderQueueHeadBlock(q: QueueHeadSection, enabled = false): string[] {
  const out = [sectionRule("QUEUE HEAD", SECTION_RULE_WIDTH)];
  if (q.unknownReason) {
    out.push(`unknown — ${q.unknownReason}`);
  } else if (q.rows.length === 0 && q.refused.length === 0) {
    out.push(paint.dim("nothing dispatchable", enabled));
  } else {
    if (q.rows.length === 0) out.push(paint.dim("nothing dispatchable", enabled));
    for (const r of q.rows) {
      const cost = r.observedPerCycleCostUsd !== undefined ? `, ~$${r.observedPerCycleCostUsd.toFixed(4)}/cycle` : "";
      const flag = r.perpetual ? ` — PERPETUAL (attempts ${r.attempts}${cost})` : ` (attempts ${r.attempts})`;
      out.push(`${r.taskId} — ${r.title}${flag}`);
    }
    if (q.stall) {
      out.push(
        paint.warn(
          `STALL: ${q.stall.candidateCount} candidate(s), nothing dispatched in ${formatAgeMs(q.stall.sinceMs)}` +
            ` (bound ${formatAgeMs(q.stall.boundMs)} — ${q.stall.boundDerivation})`,
          enabled,
        ),
      );
    }
    // W1-T1205 (design (ii)): what dispatch is REFUSING, named — never silently absent from a list that only ever
    // showed what it would take.
    for (const r of q.refused) {
      const why = QUEUE_HEAD_REFUSAL_WORDING[r.reason](r); // W1-T2637: table lookup, was a two-way ternary
      out.push(paint.warn(`REFUSED: ${r.taskId} — ${r.title} (${why})`, enabled));
    }
    if (q.refusedTruncated > 0) {
      out.push(paint.warn(`REFUSED: (+${q.refusedTruncated} more not shown)`, enabled));
    }
  }
  if (q.nextAction) out.push(`next action: ${q.nextAction}`);
  return out;
}

function renderOperatorBuildsBlock(o: OperatorBuildsSection): string[] {
  const out = [sectionRule("OPERATOR BUILDS", SECTION_RULE_WIDTH)];
  if (o.unknownReason) return [...out, `unknown — ${o.unknownReason}`];
  for (const r of o.rows) {
    const age = r.ageMs === undefined ? "filing age unknown" : `filed ${r.ageSource === "origin" ? "about " : ""}${formatAgeMs(r.ageMs)} ago`;
    out.push(`${r.taskId} — priority ${r.priority ?? "unset"}, ${age}: ${r.workflowPaths.join(", ")}`);
  }
  if (o.creditUnread.length > 0) out.push(`not judged, because the merge credit could not be read: ${o.creditUnread.join(", ")}`);
  if (o.opsRows?.length) {
    out.push(`ops catalog: ${o.opsRows.length} held, oldest id first. Their paths and priority are private (W1-T12211): read the task record, ` +
      "or the ledger's dispatch.operator_build_routed row for the paths");
    for (const r of o.opsRows) out.push(`${r.taskId} — ${r.title}`);
  }
  if (o.opsUnreadableReason) out.push(`ops catalog: unreadable (${o.opsUnreadableReason}), so its held tasks are not listed`);
  if (out.length === 1) out.push("no task is held for an operator build");
  if (o.nextAction) out.push(`next action: ${o.nextAction}`);
  return out;
}

function renderInboxBlock(i: InboxSection): string[] {
  const out = [sectionRule("INBOX", SECTION_RULE_WIDTH)];
  if (i.unknownReason) {
    out.push(`unknown — ${i.unknownReason}`);
  } else {
    out.push(`ready: ${i.readyCount}, not ready: ${i.notReadyCount}`);
    if (i.headNotReadyReason) out.push(`head not-ready reason: ${i.headNotReadyReason}`);
  }
  if (i.nextAction) out.push(`next action: ${i.nextAction}`);
  return out;
}

function renderHeadroomBlock(h: HeadroomSection): string[] {
  const out = [sectionRule("HEADROOM", SECTION_RULE_WIDTH)];
  out.push(`enforcement : ${h.enforced ? "ON" : "OFF"}`);
  if (!h.found || !h.telemetry) {
    out.push("no headroom telemetry yet");
  } else {
    const t = h.telemetry;
    out.push(`window      : ${t.window}`);
    out.push(`used        : ${t.percentUsed}% (limit ${t.limitPct}%)`);
    if (t.resetsAt) out.push(`resets at   : ${t.resetsAt}`);
    if (t.note) out.push(`note        : ${t.note}`);
    out.push(`age         : ${formatAgeMs(h.ageMs)} ago`);
  }
  if (h.nextAction) out.push(`next action: ${h.nextAction}`);
  return out;
}

/** Render one {@link CacheHitTotals} grain map (`byRun`/`byClass`) as one line, sorted by key. Formats via digest.ts's
 *  {@link formatCacheHitFigure} — the ONE formatting rule, shared rather than re-spelled here. */
function renderCacheHitGrains(grains: Record<string, CacheHitGrain>): string {
  return Object.keys(grains)
    .sort()
    .map((key) => `${key}=${formatCacheHitFigure(grains[key])}`)
    .join(", ");
}

/** Sum every {@link CacheHitGrain} in `byClass` into one board-wide total — `byClass` already partitions every call
 *  line in the window exactly once, so summing it rather than `byRun` can never double-count. */
function sumCacheHitGrains(byClass: Record<string, CacheHitGrain>): CacheHitGrain {
  return Object.values(byClass).reduce<CacheHitGrain>(
    (sum, g) => ({
      cacheRead: sum.cacheRead + g.cacheRead,
      input: sum.input + g.input,
      cacheCreation: sum.cacheCreation + g.cacheCreation,
      callLines: sum.callLines + g.callLines,
      coveredLines: sum.coveredLines + g.coveredLines,
    }),
    { cacheRead: 0, input: 0, cacheCreation: 0, callLines: 0, coveredLines: 0 },
  );
}

function renderCacheHitBlock(c: CacheHitSection): string[] {
  const out = [sectionRule("CACHE HIT", SECTION_RULE_WIDTH)];
  if (!c.found || !c.totals) {
    out.push("no cache-token data in this window");
    return out;
  }
  // ONE board-wide figure, off the SAME `cacheHitRatio` arithmetic digest.ts exports — called directly rather than via
  // a pre-rendered string, so this total is provably the digest's formula over this board's combined total.
  const overall = sumCacheHitGrains(c.totals.byClass);
  const overallRatio = cacheHitRatio(overall);
  const overallCoveragePct = overall.callLines > 0 ? Math.round((overall.coveredLines / overall.callLines) * 100) : 0;
  const overallFigure =
    overallRatio === undefined ? `UNKNOWN (coverage ${overallCoveragePct}%)` : `${(overallRatio * 100).toFixed(1)}% (coverage ${overallCoveragePct}%)`;
  out.push(`overall : ${overallFigure}`);
  const runs = Object.entries(c.totals.byRun)
    .map(([id, grain]) => ({ id, grain, startedAt: Number(id.match(/-(\d+)$/)?.[1] ?? -1) }))
    .sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id));
  const shownRuns = runs.slice(0, 10).map(({ id, grain }) => `${id}=${formatCacheHitFigure(grain)}`).join(", ");
  const omittedRuns = runs.length - 10;
  out.push(`by run  : ${shownRuns}${omittedRuns > 0 ? `, and ${omittedRuns} more` : ""}`);
  out.push(`by class: ${renderCacheHitGrains(c.totals.byClass)}`);
  return out;
}

/** W1-T940 — the drop-pressure lines: `matched`/`dropped`/`rows`, every distinct `budget_chars` value seen (not
 *  averaged, so a mid-window change stays visible), and any `global_refused_reason` named VERBATIM, never folded into
 *  `dropped`. W1-T1251 — of `loadGlobalArtifact`'s seven failure reasons one is the ruled-on §6-deferred-transport
 *  absence and six are real problems including the tamper signal, so `classifyGlobalArtifactRefusal` splits them onto
 *  the two lines below. */
function renderLearningsInjectionBlock(s: LearningsInjectionSection): string[] {
  const out = [sectionRule("LEARNINGS INJECTION", SECTION_RULE_WIDTH)];
  if (!s.found || !s.totals) {
    out.push("no injection rows in this window");
    return out;
  }
  const t = s.totals;
  out.push(`matched: ${t.matched}  dropped: ${t.dropped}  rows: ${t.rows}`);
  out.push(`budget_chars: ${t.budgetChars.length ? t.budgetChars.join(", ") : "unknown"}`);
  const reasons = Object.keys(t.globalRefusedReasons).sort();
  const genuineRefusals = reasons.filter((r) => classifyGlobalArtifactRefusal(r) === "refused");
  const designedAbsences = reasons.filter((r) => classifyGlobalArtifactRefusal(r) === "absent");
  const renderReasons = (rs: string[]) => (rs.length ? rs.map((r) => `${r} (${t.globalRefusedReasons[r]})`).join(", ") : "none");
  out.push(`global artifact refused: ${renderReasons(genuineRefusals)}`);
  out.push(`global artifact deferred (§6 transport not yet provisioned): ${renderReasons(designedAbsences)}`);
  return out;
}

/** W1-T4939: the idle-lane account as the operator reads it — total, then each cause largest first. An empty window says
 *  so rather than printing a zero that would read as "the lanes were never idle". */
function renderIdleLaneBlock(i: IdleLaneSection): string[] {
  const out = [sectionRule("IDLE LANE", SECTION_RULE_WIDTH)];
  if (!i.found) {
    out.push(`no idle-lane summary rows in the last ${i.windowHours} hours`);
    return out;
  }
  out.push(`idle minutes (${i.windowHours}h): ${i.idleMinutes}  rows: ${i.rows} (${i.partialRows} partial)`);
  const causes = Object.keys(i.minutesByCause).sort((a, b) => i.minutesByCause[b]! - i.minutesByCause[a]! || a.localeCompare(b));
  out.push(causes.length ? causes.map((c) => `${c}: ${i.minutesByCause[c]}`).join("  ") : "no idle minute in these rows");
  return out;
}

/** W1-T5374: one anomaly money field as rendered: unknown when the row did not carry it, never a verified $0.00. */
export function costAnomalyUsd(row: CostAnomalyRow, field: "cost_usd" | "median_cost_usd"): string {
  if (row.unknown?.includes(field)) return "unknown";
  return `$${(field === "cost_usd" ? row.costUsd : row.medianCostUsd).toFixed(2)}`;
}

/** W1-T9043: the rolled-up digest of parked filings — one line per family naming every record with its age since
 *  escalation, then what silence does: re-asked, then withdrawn, never released. */
function renderParkedDigest(digest: readonly ParkedFamilyDigest[]): string[] {
  if (digest.length === 0) return [];
  const age = (d: number | null) => (d === null ? "not yet escalated" : `${d}d`);
  return [
    ...digest.map((f) => `  ${f.family} (${f.records.length}): ${f.records.map((r) => `${r.id} ${age(r.ageDays)}`).join(", ")}`),
    `  an escalation unanswered for ${MACHINE_JUDGE_UNANSWERED_WITHDRAW_DAYS}d is withdrawn by the judge in its own PR, never released or approved`,
  ];
}

/** W1-T931 — one line per un-dismissed `cost.anomaly` row, naming the run, its class, its cost and the median exceeded.
 *  W1-T1021 adds an image-drift row naming both shas. `nothing needs you` only when NEITHER has anything to report. */
function renderNeedsMeBlock(n: NeedsMeSection): string[] {
  const out = [sectionRule("NEEDS ME", SECTION_RULE_WIDTH)];
  const parked = n.parkedProposals;
  const otherSignalsQuiet =
    n.costAnomaly.length === 0 &&
    !n.imageDrift &&
    n.mergeHeld.length === 0 &&
    n.uncreditedBuilds.length === 0 &&
    !n.tokenFallback &&
    (n.dispatchClaims ?? []).length === 0 &&
    !n.dispatchClaimsUnknownReason &&
    (n.heldRoots ?? []).length === 0;
  if (otherSignalsQuiet && (!parked || parked.count === 0) && parked?.unknownReason === undefined) {
    out.push("nothing needs you");
    return out;
  }
  if (parked?.unknownReason) {
    if (otherSignalsQuiet) out.push("nothing needs you from the other observed signals; proposal count is unresolved");
    out.push(`machine-authored proposals awaiting a ruling: unknown — ${parked.unknownReason}`);
  } else if ((parked?.count ?? 0) > 0) {
    const ids = parked!.taskIds.slice(0, 5);
    const remaining = parked!.taskIds.length - ids.length;
    out.push(
      `${parked!.count} machine-authored proposals awaiting a ruling: ${ids.join(", ")}` +
        (remaining > 0 ? ` (+${remaining} more, every one listed by family below)` : "") +
        ` — release one with \`rmd approve ${ids[0]}\` or let the ratified machine-filing judge rule`,
    );
    out.push(...renderParkedDigest(n.parkedDigest ?? []));
  }
  if (n.tokenFallback) {
    const since = n.tokenFallback.lastOkTs ? `last good refresh ${n.tokenFallback.lastOkTs}` : "no successful refresh on record";
    out.push(
      `token fallback : the App installation token refresh last FAILED (${n.tokenFallback.reason}) — ` +
        `GH_TOKEN was left as found, so gh calls are billing the personal token's buckets, not the ` +
        `installation's (${since})`,
    );
  }
  if (n.dispatchClaimsUnknownReason) out.push(`dispatch claims : unknown — ${n.dispatchClaimsUnknownReason}`);
  for (const claim of n.dispatchClaims ?? []) {
    out.push(`stale dispatch claim : ${claim.ref} (holder ${claim.holder}), age ${formatAgeMs(claim.ageMs)} — ` +
      `${claim.detail} ${claim.options[0]!.detail}`);
  }
  for (const r of n.mergeHeld) {
    const target = r.prNumber !== undefined ? `PR #${r.prNumber}${r.taskId ? ` (${r.taskId})` : ""}` : "the whole fleet";
    out.push(`merge held : ${target} — held by ${r.setter ?? r.by}: ${r.reason}`);
  }
  // W1-T2392: names the task, the PR and WHICH prose surface carried the id, and says what to do — a warning nobody can
  // act on is noise.
  for (const r of n.uncreditedBuilds) {
    out.push(
      `uncredited build : ${r.taskId} — merged ${r.prUrl} (#${r.prNumber}) names it in the ${r.namedIn}, ` +
        `but no credit surface claimed it; the task stays dispatchable until a trailer or a run-${r.taskId}-<epochMs> head credits it`,
    );
  }
  // W1-T4192: the one decision that releases a chain nothing else can move.
  for (const r of n.heldRoots ?? []) {
    out.push(
      `held root : ${r.rootId} (${r.hold}) holds ${r.stalled.length} task(s): ${r.stalled.join(", ")} — ` +
        `release, retire or rule on ${r.rootId} and they can dispatch`,
    );
  }
  for (const r of n.costAnomaly) {
    out.push(
      `cost.anomaly : ${r.taskId} (${r.runId}) [${r.taskClass}] ${costAnomalyUsd(r, "cost_usd")} vs class median ` +
        `${costAnomalyUsd(r, "median_cost_usd")} (>${r.multiplier}x, n=${r.sampleSize})`,
    );
  }
  if (n.imageDrift) {
    out.push(
      `image drift : running image built at ${n.imageDrift.buildSha} is missing a baked change at ` +
        `${n.imageDrift.bakedSha} (deploy/entrypoint.sh or deploy/Dockerfile) — dispatch a rebuild ` +
        `(.github/workflows/acr-build.yml, workflow_dispatch)`,
    );
  }
  return out;
}

// ── OPERATOR MESSAGE STANDARD — the board's presence projection (W1-T2806) ──────────────────────
// NORMATIVE: docs/operator-message-standard.md. Check four slots' PRESENCE, never truth,
// readability, length or vocabulary. Fail toward DELIVERY: hide, reorder or truncate no rows;
// one footer records missing slots. renderStatusBoardText is the standard's FIRST surface.
// Why: the surface the presence check never saw — docs/forensics/status-board.md

/** A board section as the presence check sees it: its label, and the slots it fills. */
export interface BoardSectionMessage {
  label: string;
  message: OperatorMessage;
}

/** Project one rendered section onto the four presence slots, reading only what the board ALREADY carries.
 *  `whatHappened` is the block's rendered body, absent when it rendered nothing. `whatIsAsked` is `nextAction`, left
 *  UNDEFINED rather than nulled: a healthy section and a table with a gap both return `undefined`, and part (iv) is
 *  about not reporting those as one fact. `consequenceOfInaction` has no board slot today — the gap this makes visible.
 */
export function projectBoardSection(
  label: string,
  renderedLines: readonly string[],
  nextAction: string | undefined,
): BoardSectionMessage {
  const body = renderedLines.slice(1).filter((line) => line.trim().length > 0);
  return {
    label,
    message: {
      speaker: label,
      whatHappened: body.length > 0 ? body.join("\n") : undefined,
      whatIsAsked: nextAction,
      consequenceOfInaction: undefined,
    },
  };
}

/** {@link checkOperatorMessage}, best-effort — mirrors escalate.ts's own wrapper. A checker failure must never reach
 *  the operator as a broken board, so this returns `undefined` and the caller omits the section from the footer. */
function checkBoardSectionSafe(message: OperatorMessage): OperatorMessageCheckResult | undefined {
  try {
    return checkOperatorMessage(message);
  } catch {
    // Deliberately UNDEFINED rather than a synthesised "incomplete": a section the checker could not read has not been
    // observed to be missing anything, and reporting the two as one fact is what part (iv) forbids.
    return undefined;
  }
}

/** ONE board-level footer naming which sections are structurally incomplete, or `undefined` when every section
 *  conforms. One line for the whole board: no section fills `consequenceOfInaction`, a fact constant across them. */
export function boardMessageFooter(sections: readonly BoardSectionMessage[]): string | undefined {
  const incomplete: { label: string; missing: OperatorMessagePart[] }[] = [];
  for (const section of sections) {
    const result = checkBoardSectionSafe(section.message);
    if (result && !result.ok) incomplete.push({ label: section.label, missing: result.missing });
  }
  if (incomplete.length === 0) return undefined;
  const parts = [...new Set(incomplete.flatMap((row) => row.missing))].sort();
  return (
    `_operator-message: ${incomplete.length} of ${sections.length} section(s) incomplete — ` +
    `missing ${parts.join(", ")} (${incomplete.map((row) => row.label).join(", ")}). ` +
    `Rendered in full regardless; see docs/operator-message-standard.md._`
  );
}

/** W1-T2826: guard {@link projectBoardSection} with the check; projecting outside the guard once
 *  broke the whole board. Return `undefined` for an unprojectable section. */
function projectBoardSectionSafe(
  label: string,
  renderedLines: readonly string[],
  section: unknown,
): BoardSectionMessage | undefined {
  try {
    return projectBoardSection(label, renderedLines, sectionNextAction(section));
  } catch {
    // Deliver the board despite conformance failure; omit the section from the footer denominator.
    return undefined;
  }
}

/** `nextAction` off a section that may or may not declare one — the board's sections are separate interfaces and only
 *  some carry the slot. */
function sectionNextAction(section: unknown): string | undefined {
  if (section === null || typeof section !== "object") return undefined;
  const value = (section as { nextAction?: unknown }).nextAction;
  return typeof value === "string" ? value : undefined;
}

/** The text projection of {@link StatusBoardModel} — every field comes off the model passed in, never a fresh read, so
 *  `--json` and the text output cannot disagree; the JSON path never calls this. `opts.colourEnabled` defaults to
 *  {@link colourEnabled}'s real env/TTY read, the ONE call site in this module that reads either. With colour disabled
 *  the output is BYTE-IDENTICAL to the pre-colour render. */
export function renderStatusBoardText(model: StatusBoardModel, opts: { colourEnabled?: boolean } = {}): string {
  const enabled = opts.colourEnabled ?? colourEnabled();
  // Each block renders into its own array so the presence projection can read what the reader actually sees. The join
  // below reproduces the previous concatenation line for line.
  const blocks: { label: string; section: unknown; rendered: string[] }[] = [
    ...(model.interventionShare === undefined ? [] : [{ label: "interventions", section: model.interventionShare, rendered: [model.interventionShare] }]),
    ...(model.opsCatalog === undefined ? [] : [{ label: "ops catalog", section: model.opsCatalog,
      rendered: model.opsCatalog.outcome === "unreadable" ? [`ops catalog: unreadable (${model.opsCatalog.reason})`]
        : [`ops catalog: ${model.opsCatalog.rows.length} task(s), observed ${model.opsCatalog.observedAt}`,
          ...model.opsCatalog.rows.map(row => `${row.taskId} [ops] ${row.status}${row.indeterminate ? " (unverified)" : ""}: ${row.title} — ${JSON.stringify(row.acceptance)}`)] }]),
    ...(model.repositoryMaintenance?.length ? [{ label: "repository maintenance", section: model.repositoryMaintenance,
      rendered: ["### repository maintenance", ...model.repositoryMaintenance.map((row) =>
        `${row.repo}: ${row.outcome} — ${row.reason}; gc log ${row.gcLogVerdict}; ` +
        `loose ${row.looseBefore ?? "unknown"} -> ${row.looseAfter ?? "unknown"}; ` +
        `duration ${row.durationMs ?? "unknown"}ms; retry ${row.retryPending ? row.nextRetry : "none"}; ` +
        `last success ${row.lastSuccess ?? "unknown"}; last failure ${row.lastFailure ?? "unknown"}`)] }] : []),
    { label: "liveness", section: model.liveness, rendered: renderLivenessBlock(model.liveness, enabled) },
    { label: "latches", section: model.latches, rendered: renderLatchesBlock(model.latches) },
    { label: "cadence", section: model.cadence, rendered: renderCadenceBlock(model.cadence) },
    { label: "last cycle", section: model.lastCycle, rendered: renderLastCycleBlock(model.lastCycle) },
    { label: "blockers", section: model.blockers, rendered: renderBlockersBlock(model.blockers) },
    { label: "queue head", section: model.queueHead, rendered: renderQueueHeadBlock(model.queueHead, enabled) },
    ...(model.operatorBuilds ? [{ label: "operator builds", section: model.operatorBuilds, rendered: renderOperatorBuildsBlock(model.operatorBuilds) }] : []),
    { label: "inbox", section: model.inbox, rendered: renderInboxBlock(model.inbox) },
    { label: "headroom", section: model.headroom, rendered: renderHeadroomBlock(model.headroom) },
    { label: "cache hit", section: model.cacheHit, rendered: renderCacheHitBlock(model.cacheHit) },
    {
      label: "learnings injection",
      section: model.learningsInjection,
      rendered: renderLearningsInjectionBlock(model.learningsInjection),
    },
    ...(model.idleLane ? [{ label: "idle lane", section: model.idleLane, rendered: renderIdleLaneBlock(model.idleLane) }] : []),
    ...(model.restartCost ? [{ label: "restart cost", section: model.restartCost, rendered: [renderRestartCost(model.restartCost)] }] : []),
    ...(model.spendPerMerged ? [{ label: "spend per merged", section: model.spendPerMerged,
      rendered: [renderSpendPerMergedLine(model.spendPerMerged, Date.parse(model.generatedAt))] }] : []),
    ...(model.selectorShadowUnreplayable ? [{ label: "selector shadow", section: model.selectorShadowUnreplayable,
      rendered: [renderSelectorShadowUnreplayable(model.selectorShadowUnreplayable)] }] : []),
    { label: "needs me", section: model.needsMe, rendered: renderNeedsMeBlock(model.needsMe) },
  ];
  const lines: string[] = [`### rmd status — ${model.generatedAt}`, ""];
  blocks.forEach((block, index) => {
    lines.push(...block.rendered);
    if (index < blocks.length - 1) lines.push("");
  });
  // The footer is the LAST thing appended and the only line this can add, so a board is never withheld on a check.
  // W1-T2826: the projection runs INSIDE the guard now; previously it ran here, where nothing caught it.
  const footer = boardMessageFooter(
    blocks
      .map((block) => projectBoardSectionSafe(block.label, block.rendered, block.section))
      .filter((section): section is BoardSectionMessage => section !== undefined),
  );
  if (footer) lines.push("", footer);
  return lines.join("\n");
}
