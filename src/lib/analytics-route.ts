import { readRoutingDailyStatus } from "./routing-daily-status.js";
import { goalObservationFromRow, type GoalObservation } from "./goals.js";
/**
 * lib/analytics-route.ts — `GET /v1/analytics`: the per-instance aggregate answering the
 * operator's four analytics questions the ledger could not answer before W1-T477 (see
 * plan/tasks.d/W1-T477-analytics-collect-then-serve.yaml for the full rationale):
 *
 *   1. How often is each command called?      — `cli.invoked` rows (run-task.ts's `main()`)
 *   2. What worker types are generated?        — the `lane` field now on every lane log-closure
 *   3. Wall-clock per task run?                 — `run.start` → `verdict` joins, already ledgered
 *   4. Wall-clock per worker call?               — `worker_duration_ms` (worker.ts's WorkerResult)
 *
 * THE READER DISCIPLINE (design note iii): this module reads through
 * {@link ledgerRotationEntries}'s union — every rotation on disk PLUS the live file — never the
 * live file alone. `readLedgerLines` (status.ts) stays single-file BY DESIGN at dozens of other
 * decision sites; this route is deliberately NOT one of them, because a single-file read here
 * would undercount by the same 3.1x this task's rationale measured elsewhere (ledger-grep.ts's
 * own module doc). Unlike `resolveLedgerUnion` (ledger-grep.ts), a state dir with ZERO rotations
 * is not a refusal here: `resolveLedgerUnion`'s zero-archive verdict exists so `rmd ledger-grep`
 * can distinguish "no matches" from "no archives were even read" for an AUDIT. A freshly
 * provisioned instance legitimately has zero rotations (rotation triggers at
 * `LEDGER_ROTATION_CEILING_BYTES`, MASTER-PLAN §9) and still has a real, readable live file — this
 * route reports what it can read, honestly, rather than erroring on the common early-instance
 * case (design note iv: "N=1 today").
 *
 * DEDUPE IS ON THE FULL RAW LINE, never a derived key like `ts+task_id` — that key collapsed
 * genuinely distinct SIMULTANEOUS rows sharing a pseudo task id (e.g. two different `DAEMON`
 * steps stamped the same millisecond), which is the "collapsed-deferral hazard" this task's
 * rationale names. A rotation union naturally re-observes the same physical line more than once
 * (a line written to the live file before a rotation, then archived) — full-line dedupe collapses
 * THAT case correctly (one event, one row) while leaving two DIFFERENT rows that merely share a
 * timestamp uncollapsed.
 *
 * UNMEASURED-BEFORE, NEVER ZERO (design note ii). `cli.invoked` and `worker_duration_ms` are
 * BRAND NEW signals this task adds — every line ledgered before it exists carries neither. A
 * corpus with no `cli.invoked` row at all renders `invocationsUnmeasuredBefore`, not an empty
 * `{}`: an empty object reads as "zero calls, ever", which the operator's own brief opens with as
 * the false-refutation shape to avoid (two fleets, one coincident total of 30). The worker
 * count/cost breakdown (question 2) and the task-duration join (question 3) both predate this
 * task and are NOT marked unmeasured — they render real numbers, with an honest "unknown"/
 * "no_terminal" bucket for the rows that were always going to be incomplete (a governor merge
 * with no verdict row, a retro/triage run with no run.start at all — see this module's own
 * derivation functions).
 *
 * CROSS-INSTANCE (design note iv): N=1 — this route answers ONLY this host's own ledger. No row
 * leaves the host; nothing here ships raw lines outward (that is W1-T425's redaction lane, out of
 * scope). A hosted portfolio polls each cell's own `/v1/analytics` through the relay
 * (`runRelayClient`, W1-T431, already forwards the whole console REST+SSE surface outbound-only)
 * once W1-T433's second cell exists — this shard deliberately does not build that consumer.
 */

import { closeSync, existsSync, fsyncSync, fstatSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { performance } from "node:perf_hooks";
import { SHARE_ENV, Worker, isMainThread, parentPort, threadId, workerData } from "node:worker_threads";
import { bundledWorkerUrl } from "./child-entry-argv.js";
import { threadName } from "./thread-names.js";
import { appendLedger, isQueueDispatchRunStart, MAX_RETAINED_LINES_PER_STEP } from "./ledger.js";
import { LEDGER_CARRIED_PREFIX_SUFFIX, LEDGER_FILENAME } from "./ledger-path.js";
import { LEDGER_COLD_STORE_DIRNAME } from "./ledger-compact.js";
import { readLedgerColdSupersededNames } from "./ledger-cold-index.js";
import {
  buildAnalyticsTimeSeries,
  createHistoricalSeriesAccumulator,
  endedBeforeWorkerAssignmentNote,
  type HistoricalSeriesAccumulator,
  type LedgerTimeSeries,
} from "./analytics-timeseries.js";
import { endedBeforeWorkerAssignment } from "./non-worker-verdict.js";
import {
  buildAnalyticsBreakdowns,
  createAnalyticsBreakdownAccumulator,
  type AnalyticsBreakdownAccumulator,
  type AnalyticsBreakdownDimension,
  type AnalyticsDrilldownRow,
} from "./analytics-breakdowns.js";
import type { Route } from "./service.js";
import { sendJson } from "./panel-actions.js";
import { fingerprintLedgerLine, ledgerFileRangeDigests, ledgerRotationEntries, openLedgerUnion, type LedgerMalformedRowFinding } from "./ledger-union.js";
import { systemClock, type Clock } from "./clock.js";
import { cacheHitRatio, type CacheHitTokens } from "./digest.js";
import {
  adaptOperatorAgentCapacityRows, emptyOperatorAgentCapacityFold, finishOperatorAgentCapacity, foldOperatorAgentCapacityRow,
  type OperatorAgentCapacityFold, type OperatorAgentCapacityLedgerRow, type OperatorAgentCapacitySignal,
} from "./operator-agent-capacity.js";
import {
  adaptOperatorDecisionRows, emptyOperatorDecisionFold, finishOperatorDecisions, foldOperatorDecisionRow,
  type OperatorDecisionFold, type OperatorDecisionLedgerRow, type OperatorAgentDecisionSignal,
} from "./operator-agent-decisions.js";
import {
  adaptOperatorAgentProofRows, emptyOperatorAgentProofFold, finishOperatorAgentProof, foldOperatorAgentProofRow,
  type OperatorAgentProofFold, type OperatorAgentProofLedgerRow, type OperatorAgentProofSignal,
} from "./operator-agent-proof.js";
import { adaptVerdictCalibrationReport, type OperatorAgentTaskOutcomeSignal } from "./operator-agent-outcomes.js";
import {
  selectOperatorAgentMemoryRow,
  type OperatorAgentMemoryLedgerRow,
  type OperatorAgentMemorySnapshot,
} from "./operator-agent.js";
import { verdictCalibrationReport } from "./verdict-calibration.js";
import { adaptLiveAnalyticsMetrics, emptyLiveAnalyticsMetrics, type LiveAnalyticsMetrics } from "./analytics-live-metrics.js";
import {
  accumulateUsageLine,
  buildUsageProjection,
  USAGE_PROJECTION_VERSION,
  LEGACY_USAGE_PROJECTION_VERSION,
  usageTelemetryState,
  claudeModelAliasesAt,
  withCanonicalModels,
  withLiveProviderWindows,
  type UsageProjection,
  type UsageTelemetryState,
} from "./usage-telemetry.js";
import {
  BENCHMARK_QUALITY_VERSION,
  deriveBenchmarkEvidence,
  unavailableBenchmarkEvidence,
  type BenchmarkAssignmentEvidence,
  type BenchmarkEvidenceSnapshot,
  type BenchmarkSourceQuality,
  type BenchmarkTerminalEvidence,
} from "./benchmark-evidence.js";
import { ABILITY_MAP_VERSION, abilityObservation, fitAbilityMap, unavailableAbilityMap, type AbilityMap, type AbilityObservation } from "./ability-map.js";
import { buildEvalCard, EVAL_CARD_VERSION, emptyEvalCardEvidence, type EvalCardEvidence, type EvalCardTrial } from "./eval-card.js";
import {
  emptyWorkIntegrityFold, finishWorkIntegrity, foldWorkIntegrityRow, unavailableWorkIntegrity, WORK_INTEGRITY_VERSION,
  workIntegrityFoldFromJson, workIntegrityFoldToJson, workIntegrityRow, type WorkIntegrity, type WorkIntegrityFold,
} from "./work-integrity.js";
import {
  emptyJudgeVerdictFold,
  fileJudgeLabelStore,
  finishJudgeCalibration,
  foldJudgeVerdictRow,
  judgeVerdictFoldFromJson,
  judgeVerdictFoldToJson,
  JUDGE_CALIBRATION_VERSION,
  judgeCalibrationRow,
  loadJudgeLabels,
  unavailableJudgeCalibration,
  type JudgeCalibration,
  type JudgeLabelsInput,
  type JudgeLabelStore,
  type JudgeVerdictFold,
} from "./judge-calibration.js";
import { isCashSpendProducer, notionalSpendUsd, spendAmountUsd, spendRoleOf } from "./spend-rows.js";
import {
  ROUTING_POOL_VERSION,
  buildRoutingPoolProjection,
  readRoutingPoolSnapshot,
  unavailableRoutingPool,
  type RoutingPoolSnapshot,
} from "./model-pool.js";

/** One (lane, model) bucket of question 2 — worker counts and cost by lane/model. */
export interface WorkerLaneModelBucket {
  lane: string;
  model: string;
  count: number;
  totalCostUsd: number;
  unpricedCostRows?: number;
}

/** One run's wall-clock (question 3) — a `run.start`→`verdict` join for one `run_id`. */
export interface TaskDurationEntry {
  runId: string;
  taskId: string;
  durationMs: number;
}

/** One lane's worker-call duration distribution (question 4), once `worker_duration_ms` exists. */
export interface WorkerDurationLaneBucket {
  lane: string;
  count: number;
  totalDurationMs: number;
  avgDurationMs: number;
}

/**
 * One bounded model-routing aggregate. `assignments` records the pre-execution policy decision;
 * terminal counters and measurements stay zero until a durable worker result joins that decision.
 * This deliberately never exposes prompts, account labels, raw capacity responses, or ledger
 * excerpts through the analytics route.
 */
export interface RoutingTelemetryBucket {
  provider: string;
  assignedModel: string;
  taskType: string;
  routingRule: string;
  assignments: number;
  terminalResults: number;
  successes: number;
  failures: number;
  totalTokens: number;
  totalDurationMs: number;
  totalCostUsd: number;
  unpricedCostRows?: number;
  notionalCostUsd?: number;
  unpricedNotionalRows?: number;
  fallbackReasons: Array<{ reason: string; count: number }>;
}

/** One UTC-day point for the operator's token-per-terminal-result efficiency trend. */
export interface RoutingTelemetryDay {
  day: string;
  terminalResults: number;
  totalTokens: number;
  totalCostUsd: number;
  unpricedCostRows?: number;
  notionalCostUsd?: number;
  unpricedNotionalRows?: number;
}

/**
 * The routing-v1 aggregate consumes the assignment/terminal evidence that already exists in the
 * ledger. It intentionally distinguishes an assignment with no terminal receipt from a completed
 * call, because treating the former as a failed or zero-cost call would manufacture evidence.
 */
export interface RoutingTelemetrySnapshot {
  version: "routing-v1";
  /** No retained assignment event means the dashboard has no routing sample; it is not a zero. */
  evidenceState: "observed" | "not-collected-in-retained-ledger";
  assignmentsObserved: number;
  terminalResultsObserved: number;
  terminalResultsWithoutAssignment: number;
  assignmentsWithoutTerminalResult: number;
  buckets: RoutingTelemetryBucket[];
  daily: RoutingTelemetryDay[];
  /** Step-up receipts emitted when the normal worker tier could not finish the work. */
  stepUps: {
    total: number;
    byStep: Array<{ step: StepUpStep; count: number }>;
    byTargetModel: Array<{ model: string; count: number }>;
    byServedArm: StepUpArm[];
  };
  /** Frontier preference outcomes, including the selected provider/model after a bypass. */
  preferenceOutcomes: Array<{
    preferredProvider: string;
    selectedProvider: string;
    selectedModel: string;
    outcome: "kept" | "bypassed";
    reason?: string;
    count: number;
  }>;
}

/** W1-T4024 — cash-lane dollars over one named trailing window. */
export interface CashSpendWindow {
  name: "7d" | "30d";
  days: number;
  fromDay: string;
  toDay: string;
  usd: number;
  rows: number;
  unpricedRows?: number;
  /** FALSE when the window starts before the oldest retained day, or covers a day restored from a
   *  checkpoint that predates cash collection. A compacting ledger must never read as a falling spend. */
  complete: boolean;
  reason?: string;
}

export interface CashSpendSnapshot {
  state: "observed" | "not-collected";
  unit: "usd";
  asOf: string | null;
  coverage: string;
  windows: CashSpendWindow[];
  reason?: string;
}

const CASH_SPEND_WINDOWS: ReadonlyArray<{ name: CashSpendWindow["name"]; days: number }> = [
  { name: "7d", days: 7 },
  { name: "30d", days: 30 },
];

const CASH_SPEND_COVERAGE =
  "cash-attributed producer receipts, including Inbox drafting, recon and review; excludes missing provider attribution and subscription costs; not an invoice";

export function notCollectedCashSpend(reason: string): CashSpendSnapshot {
  return { state: "not-collected", unit: "usd", asOf: null, coverage: CASH_SPEND_COVERAGE, windows: [], reason };
}

/** Sum cash-lane dollars over each named window ending on `nowIso`'s UTC day. PURE. */
function cashSpend(history: CheckpointHistoryState, nowIso: string): CashSpendSnapshot {
  const end = Date.parse(nowIso);
  if (!Number.isFinite(end)) return notCollectedCashSpend("no as-of instant to anchor a window");
  const observed = [...history.days.entries()].filter(([, bucket]) => bucket.observed).map(([day]) => day).sort();
  const oldest = observed[0];
  const toDay = utcDayFromTimestamp(end);
  const windows = CASH_SPEND_WINDOWS.map(({ name, days }): CashSpendWindow => {
    const fromDay = utcDayFromTimestamp(end - (days - 1) * CHECKPOINT_DAY_MS);
    let usd = 0;
    let rows = 0;
    let unpricedRows = 0;
    let uncollected = 0;
    for (const [day, bucket] of history.days) {
      if (day < fromDay || day > toDay) continue;
      usd += bucket.cashUsd ?? 0;
      rows += bucket.cashRows ?? 0;
      unpricedRows += bucket.cashUnpricedRows ?? 0;
      if (bucket.observed && bucket.cashCollected !== true) uncollected += 1;
    }
    const startsBeforeHistory = oldest === undefined || fromDay < oldest;
    const reason = oldest === undefined
      ? "no ledger history is retained"
      : startsBeforeHistory
        ? `window starts ${fromDay}, before the oldest retained day ${oldest}`
        : uncollected > 0
          ? `${uncollected} day(s) in the window were restored from a checkpoint that predates cash collection`
          : undefined;
    return {
      name,
      days,
      fromDay,
      toDay,
      usd: Math.round(usd * 1e6) / 1e6,
      rows,
      unpricedRows,
      complete: !startsBeforeHistory && uncollected === 0,
      ...(reason ? { reason } : {}),
    };
  });
  return { state: "observed", unit: "usd", asOf: nowIso, coverage: CASH_SPEND_COVERAGE, windows };
}

/** W1-T4024 — THE SECOND, SMALL, VERSIONED PROJECTION THE CONSOLE FETCHES BESIDE console-v1.
 *
 *  WHY NOT GROW console-v1. Measured on the live snapshot 2026-09-22, console-v1 is already 100,489
 *  bytes — 77% of the console's 128 KB response cap — almost all of it the operator-agent block,
 *  whose four detail arrays sit at their 100-item cap. Adding the series and provider blocks
 *  (~14 KB) would leave ~13 KB of margin under a limit that, when crossed, makes the console refuse
 *  the WHOLE response and blank the entire analytics page. A separate projection keeps both small,
 *  leaves console-v1 (and W1-T3884's contract) byte-identical, and isolates failure: operator-agent
 *  growth can no longer blank headroom, nor the reverse. Same path, so no route or relay change. */
export const CONSOLE_SIGNALS_PROJECTION_VERSION = "console-signals-v1";

export interface ConsoleSignalsProjection {
  version: typeof CONSOLE_SIGNALS_PROJECTION_VERSION;
  asOf: string | null;
  /** The same bounded series the full snapshot serves — the trend cards' only source. */
  timeSeries: LedgerTimeSeries[];
  /** Live, merged at request time exactly as the full snapshot merges it. */
  queue: LiveAnalyticsMetrics["queue"];
  provider: LiveAnalyticsMetrics["provider"];
  spend: { cash: CashSpendSnapshot };
  routingTelemetry: RoutingTelemetrySnapshot;
}

export function buildConsoleSignalsProjection(base: AnalyticsSnapshot, live: LiveAnalyticsMetrics): ConsoleSignalsProjection {
  return {
    version: CONSOLE_SIGNALS_PROJECTION_VERSION,
    asOf: base.asOf,
    timeSeries: base.timeSeries,
    queue: live.queue,
    provider: live.provider,
    spend: base.spend ?? { cash: notCollectedCashSpend("snapshot predates cash collection; awaiting first refresh") },
    routingTelemetry: base.routingTelemetry,
  };
}

/** `GET /v1/analytics`'s body — the four questions, one field group each. */
export interface AnalyticsSnapshot {
  /** `null` until this process has completed its first ledger-union refresh. */
  asOf: string | null;
  /** Carried in the payload so the N=1/no-redaction scope note travels with the data — see this
   *  module's header, design note iv. */
  measures: string;
  /** Question 1: invocation counts per verb, from `cli.invoked` rows. */
  goalObservations?: GoalObservation[];
  invocationsByVerb: Record<string, number>;
  /** Present iff no `cli.invoked` row exists anywhere in the corpus — this signal predates
   *  collection (W1-T477); an empty `invocationsByVerb` here would misread as "zero calls". */
  invocationsUnmeasuredBefore?: string;
  /** Question 2: worker counts and cost, grouped by lane (`"unknown"` for a pre-W1-T477 row that
   *  carries no `lane` field) and model. */
  workersByLaneModel: WorkerLaneModelBucket[];
  costAccounting?: { pricedUsd: number; unpricedRows: number; state: "complete" | "uncertain" };
  /** Question 3: per-run wall-clock, `run.start`→`verdict` joins that resolved. */
  taskDurationsMs: TaskDurationEntry[];
  /** Question 3's explicit no-terminal bucket — a `run.start` with no matching `verdict` line
   *  (a gate-side merge, a run that never reached a terminal) is COUNTED here, never dropped. */
  noTerminalTaskCount: number;
  /** W1-T16743: runs whose verdict ended them before any worker was assigned. They are left out of
   *  {@link taskDurationsMs} and the console's runs-completed figure and counted here instead. Absent
   *  when none were seen (the cold snapshot, or a corpus with no such run). */
  endedBeforeWorkerAssignmentCount?: number;
  /** Question 4: worker-call duration, grouped by lane. */
  workerDurationsByLane: WorkerDurationLaneBucket[];
  /** Present iff no line anywhere carries `worker_duration_ms` — see
   *  {@link invocationsUnmeasuredBefore}'s doc for the same discipline applied here. */
  workerDurationsUnmeasuredBefore?: string;
  /** W1-T3623: the console-v1 catalog projection, folded from the same accumulator pass as the
   *  four questions above — see {@link ConsoleV1Projection}'s doc for the contract-gap this
   *  closes. */
  consoleV1: ConsoleV1Projection;
  /** Bounded routing policy/receipt attribution for the operator console. */
  routingTelemetry: RoutingTelemetrySnapshot;
  benchmarkEvidence: BenchmarkEvidenceSnapshot;
  /** Current process-owned queue/provider signals; historical trends remain explicitly uncollected. */
  queue: LiveAnalyticsMetrics["queue"];
  provider: LiveAnalyticsMetrics["provider"];
  /** Five bounded ledger-backed series; queue and provider trends remain live-only. */
  timeSeries: LedgerTimeSeries[];
  /** W1-T4024 — money, in dollars, never mixed with subscription utilisation. */
  spend: { cash: CashSpendSnapshot };
  usage?: UsageProjection;
  legacyUsage?: UsageProjection;
  /** W1-T5055: the token terms `cache.reuse` is the ratio of, so instances merge by summing them. Non-enumerable: never on the wire. */
  cacheReuseTokens?: CacheHitTokens;
  abilityMap?: AbilityMap;
  workIntegrity?: WorkIntegrity;
  judgeCalibration?: JudgeCalibration;
  /** Outcome and work-category dimensions built from terminal run evidence. */
  dimensions: AnalyticsBreakdownDimension[];
  /** Flat rows for console drilldown views, derived from the same bounded dimensions. */
  drilldowns: AnalyticsDrilldownRow[];
  /**
   * Process-owned durable operator-agent memory. This property is deliberately non-enumerable so
   * it remains available to serve-owned routes without becoming a second public analytics wire
   * contract or leaking ledger-backed agent history through GET /v1/analytics.
   */
  operatorAgentMemory: OperatorAgentMemorySnapshot;
}

/** A console-v1 metric's provenance, carried explicitly because the console renders it and
 *  cannot infer it from the number alone (W1-T3623 acceptance iii): `"observed"` is a direct
 *  ledger count/measurement, `"provider_reported"` is copied off the SDK result envelope
 *  untouched (worker.ts's `TokenUsage` doc), `"modeled"` is this projection's own arithmetic
 *  over observed/provider-reported inputs (a ratio or a summed cost). */
export type ConsoleV1MeasurementClass = "observed" | "provider_reported" | "modeled";

/** The projection version BOTH sides must agree names the same metric set — see
 *  {@link resolveConsoleV1Projection}. A bump here is a breaking-shape change. */
export const CONSOLE_V1_PROJECTION_VERSION = "console-v1";

/** THE CONSOLE-V1 CATALOG (W1-T3623): the exact metric keys the operator console's analytics
 *  page asks `/v1/analytics` for — `runs.completed`, `tokens.total`, `cache.reuse`,
 *  `cost.modeled.usd`, `duration.p50.ms`, `queue.pending`. Before this task the daemon answered
 *  with a disjoint set (`invocationsByVerb`, `workersByLaneModel`, …) under the SAME version
 *  string; this array is the one place both this module and its test import the catalog from, so
 *  the two can never drift apart silently again. */
export const CONSOLE_V1_METRIC_KEYS = [
  "runs.completed",
  "tokens.total",
  "cache.reuse",
  "cost.modeled.usd",
  "duration.p50.ms",
  "queue.pending",
] as const;

export type ConsoleV1MetricKey = (typeof CONSOLE_V1_METRIC_KEYS)[number];

/** One console-v1 metric. `value` is `null` — NEVER `0` — when this instance genuinely has
 *  nothing to report, mirroring this module's own UNMEASURED-BEFORE discipline (see the module
 *  header); `notCollectedReason` is present iff `value` is `null`. */
export interface ConsoleV1Metric {
  key: ConsoleV1MetricKey;
  class: ConsoleV1MeasurementClass;
  value: number | null;
  notCollectedReason?: string;
}

/** The operator-agent evidence families carried beside the existing console-v1 metric catalog. */
export interface OperatorAgentProjection {
  version: "operator-agent-v1";
  proof: OperatorAgentProofSignal;
  outcomes: OperatorAgentTaskOutcomeSignal;
  decisions: OperatorAgentDecisionSignal;
  capacity: OperatorAgentCapacitySignal;
}

/** `GET /v1/analytics`'s console-v1 projection — the catalog the console's own analytics page
 *  reads. `version` travels WITH the payload (design note, W1-T3623 acceptance iv) so a caller
 *  naming a version this instance does not emit can be REFUSED by {@link
 *  resolveConsoleV1Projection} instead of silently rendered an empty dashboard, which is exactly
 *  how both sides drifted apart the first time: a version string incremented independently on
 *  each side is not a contract. */
export interface ConsoleV1Projection {
  version: string;
  asOf: string | null;
  metrics: ConsoleV1Metric[];
  operatorAgent: OperatorAgentProjection;
}

export interface OperatorAgentProjectionInputs {
  proofRows?: readonly OperatorAgentProofLedgerRow[];
  decisionRows?: readonly OperatorDecisionLedgerRow[];
  capacityRows?: readonly OperatorAgentCapacityLedgerRow[];
  outcomes?: OperatorAgentTaskOutcomeSignal;
}

function emptyOperatorAgentProjection(): OperatorAgentProjection {
  return {
    version: "operator-agent-v1",
    proof: adaptOperatorAgentProofRows([]),
    outcomes: adaptVerdictCalibrationReport(verdictCalibrationReport([], "")),
    decisions: adaptOperatorDecisionRows([]),
    capacity: adaptOperatorAgentCapacityRows([]),
  };
}

/** Compose independently measured signals without allowing a missing producer to become zero. */
export function buildOperatorAgentProjection(inputs: OperatorAgentProjectionInputs = {}): OperatorAgentProjection {
  return {
    version: "operator-agent-v1",
    proof: adaptOperatorAgentProofRows(inputs.proofRows ?? []),
    outcomes: inputs.outcomes ?? adaptVerdictCalibrationReport(verdictCalibrationReport([], "")),
    decisions: adaptOperatorDecisionRows(inputs.decisionRows ?? []),
    capacity: adaptOperatorAgentCapacityRows(inputs.capacityRows ?? []),
  };
}

/** Carried in the payload rather than hardcoded client-side — mirrors account-usage.ts's
 *  `USAGE_SCOPE_NOTE` convention. */
export const ANALYTICS_SCOPE_NOTE =
  "this instance only — no ledger rows leave the host (W1-T425 redaction reservations untouched)";

/** The date W1-T477 landed — the constant the two `*UnmeasuredBefore` fields render, since an
 *  UNMEASURED-BEFORE marker without a date is just a word. */
export const ANALYTICS_COLLECTION_STARTED_AT = "2026-08-14";

/** Refresh cost posture: a scan reaching the safety ceiling occupies at most 12% of one core
 * when the next scan is not armed until this delay AFTER settlement. */
export const ANALYTICS_REFRESH_INTERVAL_MS = 15 * 60_000;
/**
 * W1-T13174: how often a cache writes its checkpoint to disk. The fold resumes from the in-memory checkpoint
 * between writes; the file is only a cache creation's (a boot's, or a shed's) resume point, and an older one
 * still resumes correctly from its own source offsets. MEASURED 2026-11-16: the core checkpoint was 79 MB and
 * written after each of ~12 refreshes an hour on serve's main thread, the top frame of stalls up to 34.5 s.
 */
export const ANALYTICS_CHECKPOINT_WRITE_INTERVAL_MS = 60 * 60_000;

/** BACKSTOP: a reduction may not consume a long-lived serve process beyond this point. */
export const ANALYTICS_REFRESH_TIMEOUT_MS = 120_000;

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Every raw number {@link buildConsoleV1Metrics} needs — every field here is already computed by
 *  this module's own accumulator pass EXCEPT `queuePending`, which is `/v1/status`'s own live
 *  `counts.queued` and genuinely outside a ledger-union read (this route reads PAST events, not
 *  current daemon state). `queuePending` stays optional so a future task can thread it in as a
 *  dep without reshaping this function; `undefined` here renders NOT COLLECTED, never a
 *  fabricated `0` — see this module's header for why that distinction is load-bearing. */
export interface ConsoleV1ProjectionInputs {
  runsCompleted: number;
  tokensTotal: number;
  cacheReuseTokens: CacheHitTokens;
  costModeledUsd: number;
  taskDurationsMs: readonly number[];
  queuePending?: number;
  operatorAgent?: OperatorAgentProjection;
}

/** Nearest-rank p50 (`sorted[floor((n-1)/2)]`) — `undefined`, never `0`, on an empty sample: a
 *  percentile of zero observations has no value, not a zero one. */
function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

/**
 * THE CONSOLE-V1 CATALOG, EMITTED (W1-T3623): folds {@link ConsoleV1ProjectionInputs} into every
 * key {@link CONSOLE_V1_METRIC_KEYS} names, each carrying its {@link ConsoleV1MeasurementClass}.
 * `cache.reuse` reuses digest.ts's OWN {@link cacheHitRatio} — the sole cache-hit arithmetic in
 * this codebase (W1-T929) — rather than re-deriving a second opinion of the same ratio, and
 * inherits its `undefined`-on-zero-denominator discipline verbatim (NOT COLLECTED, never a
 * fabricated 0% hit rate).
 */
export function buildConsoleV1Metrics(inputs: ConsoleV1ProjectionInputs): ConsoleV1Metric[] {
  const cacheReuse = cacheHitRatio(inputs.cacheReuseTokens);
  const durationP50 = median(inputs.taskDurationsMs);
  return [
    { key: "runs.completed", class: "observed", value: inputs.runsCompleted },
    { key: "tokens.total", class: "provider_reported", value: inputs.tokensTotal },
    cacheReuse === undefined
      ? {
          key: "cache.reuse",
          class: "modeled",
          value: null,
          notCollectedReason: "no worker call in this corpus carries a usable token envelope yet",
        }
      : { key: "cache.reuse", class: "modeled", value: cacheReuse },
    { key: "cost.modeled.usd", class: "modeled", value: inputs.costModeledUsd },
    durationP50 === undefined
      ? {
          key: "duration.p50.ms",
          class: "observed",
          value: null,
          notCollectedReason: "no run.start/verdict pair has resolved yet",
        }
      : { key: "duration.p50.ms", class: "observed", value: durationP50 },
    inputs.queuePending === undefined
      ? {
          key: "queue.pending",
          class: "observed",
          value: null,
          notCollectedReason: "queue depth is /v1/status's own live counter, not read by this projection",
        }
      : { key: "queue.pending", class: "observed", value: inputs.queuePending },
  ];
}

/** Wraps {@link buildConsoleV1Metrics} with the version/asOf envelope the console's catalog
 *  expects on the wire. */
export function buildConsoleV1Projection(asOf: string | null, inputs: ConsoleV1ProjectionInputs): ConsoleV1Projection {
  return {
    version: CONSOLE_V1_PROJECTION_VERSION,
    asOf,
    metrics: buildConsoleV1Metrics(inputs),
    operatorAgent: inputs.operatorAgent ?? emptyOperatorAgentProjection(),
  };
}

export type ConsoleV1ProjectionResolution =
  | { ok: true; projection: ConsoleV1Projection }
  | { ok: false; error: "unsupported_projection_version"; requestedVersion: string; supportedVersion: string };

/**
 * VERSION REFUSAL (W1-T3623 acceptance iv): a caller naming a projection version this instance
 * does not emit is REFUSED — never silently handed today's shape under that caller's version
 * string. That silent mismatch is exactly the failure this task exists to close: two sides each
 * called their own disjoint shape "console-v1" and neither found out. `requestedVersion`
 * undefined (no opinion from the caller) resolves to THIS instance's own version, never a
 * refusal.
 */
export function resolveConsoleV1Projection(
  snapshot: Pick<AnalyticsSnapshot, "consoleV1">,
  requestedVersion?: string,
): ConsoleV1ProjectionResolution {
  const version = requestedVersion ?? CONSOLE_V1_PROJECTION_VERSION;
  if (version !== CONSOLE_V1_PROJECTION_VERSION) {
    return {
      ok: false,
      error: "unsupported_projection_version",
      requestedVersion: version,
      supportedVersion: CONSOLE_V1_PROJECTION_VERSION,
    };
  }
  return { ok: true, projection: snapshot.consoleV1 };
}

interface AnalyticsAccumulator {
  goalObservations?: GoalObservation[];
  invocationsByVerb: Record<string, number>;
  invocationsMeasured: boolean;
  workersByKey: Map<string, WorkerLaneModelBucket>;
  producedSpendUsd: number;
  unpricedSpendRows?: number;
  startsByRun: Map<string, { ts: number; taskId: string; order: number }>;
  runSequence: number;
  foldedEndedBeforeWorker: number;
  verdictsByRun: Map<string, { ts: number; endedBeforeWorker: boolean }>;
  workerDurationsByLane: Map<string, { count: number; totalMs: number }>;
  workerDurationsMeasured: boolean;
  /** W1-T3623: token totals off every worker/brain-plane line's `tokens` envelope
   *  (worker.ts's `workerLedgerFields`) — the SAME lines already discriminated by `model !==
   *  undefined` above, so this adds no new pass over the corpus. */
  tokensTotal: CacheHitTokens & { output: number };
  routingTelemetry: RoutingTelemetryAccumulator;
  usage: UsageTelemetryState;
  /** The operator-agent evidence adapters' folds, and the newest memory rows. */
  operatorAgentFolds: OperatorAgentFolds;
  operatorAgentRows: { memory: OperatorAgentMemoryLedgerRow[] };
  historicalSeries: HistoricalSeriesAccumulator;
  breakdowns: AnalyticsBreakdownAccumulator;
  checkpointHistory: CheckpointHistoryState;
  checkpointBreakdowns: CheckpointBreakdownState;
  checkpointHydrated: boolean;
  workIntegrity: WorkIntegrityFold;
  judgeCalibration: JudgeVerdictFold;
}

type OperatorAgentFolds = { proof: OperatorAgentProofFold; decisions: OperatorDecisionFold; capacity: OperatorAgentCapacityFold };

type CheckpointHistoryBucket = {
  completedTasks?: Array<TaskDurationEntry & { order: number }>;
  observed: boolean;
  completedRuns: number;
  /** W1-T12154: runs that ended before a worker was assigned, counted apart from completed runs and durations.
   *  Optional because checkpoints written before W1-T12154 restore buckets without it. */
  endedBeforeWorkerAssignment?: number;
  tokensTotal: number;
  cacheRead: number;
  inputTokens: number;
  cacheCreation: number;
  costUsd: number;
  unpricedCostRows?: number;
  cashUnpricedRows?: number;
  durationsMs: number[];
  /** W1-T4024 — cash-lane money folded into this day. Optional because checkpoints written before
   *  W1-T4024 restore buckets without it; see `cashCollected`. */
  cashUsd?: number;
  cashRows?: number;
  /** TRUE only on a bucket this version CREATED. A bucket restored from an older checkpoint lacks it,
   *  so a window touching that day reports itself incomplete instead of silently undercounting. */
  cashCollected?: boolean;
};

type CheckpointHistoryState = {
  days: Map<string, CheckpointHistoryBucket>;
  starts: Map<string, number>;
  /** W1-T12154: the runs whose `worker.assignment` this fold has seen. */
  assigned: Set<string>;
  /** FALSE once restored from a checkpoint written before W1-T12154, or from one a fold so restored wrote: a run
   *  absent from `assigned` is then unseen, not unassigned. */
  assignedFromStart: boolean;
};

type CheckpointTerminal = { verdict?: string; success?: boolean; endedBeforeWorker: boolean };

type CheckpointBreakdownState = {
  foldedOutcomes: Record<string, number>;
  starts: Set<string>;
  terminals: Map<string, CheckpointTerminal>;
  startsWithoutRunId: number;
  terminalsWithoutRunId: number;
  workCategories: Map<string, number>;
};

const CHECKPOINT_VERSION = 2 as const;
const CHECKPOINT_FILENAME = ".analytics-console-v1.checkpoint.json";
/** A budgeted scan's partial fold: never the checkpoint, whose snapshot a booting serve publishes. */
const PROGRESS_FILENAME = ".analytics-console-v1.progress.json";
/** What a boot shows of the checkpoint beside it ({@link readBootSnapshot}). */
const BOOT_FILENAME = ".analytics-console-v1.boot.json";
const CHECKPOINT_HISTORY_BUCKETS = 30;
const CHECKPOINT_DAY_MS = 24 * 60 * 60 * 1000;
const CHECKPOINT_SUCCESS_VERDICTS = new Set(["merged", "already_satisfied"]);

/** Eight bytes end a gzip file: CRC-32 and content length. */
const GZIP_TRAILER_BYTES = 8;

/** One rotation as a checkpoint saw it. `contentCheck` is absent for a plain file and in checkpoints from before it. */
interface AnalyticsArchiveIdentity { name: string; size: number; mtimeMs: number; contentCheck?: string }

type AnalyticsCheckpointSource = {
  archives: AnalyticsArchiveIdentity[];
  live: { size: number; mtimeMs: number; ino?: number } | null;
  lastArchive: string | null;
  liveOffset: number;
  liveAnchor?: LiveAnchor;
};

/** The live file read: inode, carried prefix, and digest of the bytes before `liveOffset` past that prefix. */
export type LiveAnchor = { ino: number; prefixBytes: number; prefixSha256: string; tailBytes: number; tailSha256: string };

type LivePosition = { liveStartOffset: number; rotationStart?: { name: string; offset: number } };

const LIVE_ANCHOR_TAIL_BYTES = 4096;

type AnalyticsCheckpointState = {
  goalObservations?: GoalObservation[];
  goalAccountingVersion?: 1;
  invocationsByVerb: Record<string, number>;
  invocationsMeasured: boolean;
  workersByLaneModel: WorkerLaneModelBucket[];
  producedSpendUsd: number;
  unpricedSpendRows?: number;
  startsByRun: Array<[string, { ts: number; taskId: string; order?: number }]>;
  runSequence?: number;
  foldedEndedBeforeWorker?: number;
  /** A bare number is a legacy entry (or an unflagged verdict): it reads as not ended before a worker. */
  verdictsByRun: Array<[string, number | { ts: number; endedBeforeWorker: boolean }]>;
  workerDurationsByLane: Array<[string, { count: number; totalMs: number }]>;
  workerDurationsMeasured: boolean;
  tokensTotal: CacheHitTokens & { output: number };
  routingTelemetry: {
    folded?: FoldedRouting;
    benchmarkVersion?: typeof BENCHMARK_QUALITY_VERSION;
    pricingVersion?: 1;
    benchmarkCounters?: {
      assignmentRowsSeen: number;
      terminalRowsSeen: number;
      invalidAssignmentRows: number;
      terminalsWithoutAssignmentId: number;
      duplicateAssignmentRows: number;
      duplicateTerminalRows: number;
      latestSourceAt: string | null;
    };
    malformedSources?: Array<[string, { form: "gzip" | "plain" | "live"; count: number; firstRowOrdinal: number; lastRowOrdinal: number }]>;
    taskTypesByRun: Array<[string, string]>;
    taskClassesByRun?: Array<[string, string]>;
    risksByRun?: Array<[string, string]>;
    assignmentsById: Array<[string, RoutingAssignment]>;
    attemptsByAssignmentId?: Array<[string, RoutingTerminalReceipt]>;
    terminalsByAssignmentId: Array<[string, RoutingTerminalReceipt]>;
    pendingTerminalsByAssignmentId: Array<[string, RoutingTerminalReceipt]>;
    buckets: Array<Omit<RoutingTelemetryBucketState, "fallbackReasons"> & { fallbackReasons: Array<[string, number]> }>;
    days: RoutingTelemetryDay[];
    /** Optional so checkpoints written before W1-T4062 remain readable. */
    stepUps?: Array<{ step: StepUpStep; model: string; count: number }>;
    servedStepUps?: StepUpArm[];
    pendingStepUps?: Array<[string, StepUpStep[]]>;
    /** Optional so checkpoints written before W1-T4062 remain readable. */
    preferenceOutcomes?: Array<{
      preferredProvider: string;
      selectedProvider: string;
      selectedModel: string;
      outcome: "kept" | "bypassed";
      reason?: string;
      count: number;
    }>;
  };
  operatorAgentRows: {
    /** Optional for checkpoints written before W1-T4001; the other three are rows a checkpoint before folds kept. */
    memory?: OperatorAgentMemoryLedgerRow[];
    proof?: OperatorAgentProofLedgerRow[];
    decisions?: OperatorDecisionLedgerRow[];
    capacity?: OperatorAgentCapacityLedgerRow[];
  };
  operatorAgentFolds?: OperatorAgentFolds;
  history: {
    days: Array<[string, CheckpointHistoryBucket]>;
    starts: Array<[string, number]>;
    /** W1-T12154: optional because checkpoints written before it carry no assigned runs. */
    assigned?: string[];
    /** W1-T12154: TRUE on a fold that began from a checkpoint without `assigned`, so its set misses runs assigned
     *  before it; kept on every later checkpoint until a scan starts from zero. */
    assignedIncomplete?: true;
  };
  usage?: UsageTelemetryState;
  breakdowns: {
    foldedOutcomes?: Record<string, number>;
    starts: string[];
    terminals: Array<[string, Partial<CheckpointTerminal>]>;
    startsWithoutRunId: number;
    terminalsWithoutRunId: number;
    workCategories: Array<[string, number]>;
  };
  workIntegrityRows?: Array<Record<string, unknown>>;
  judgeCalibrationRows?: Array<Record<string, unknown>>;
  workIntegrityFold?: Record<string, unknown>;
  judgeCalibrationFold?: Record<string, unknown>;
};

export interface AnalyticsCheckpoint {
  version: typeof CHECKPOINT_VERSION;
  source: AnalyticsCheckpointSource;
  tail: Array<{ step: string; fingerprint: string }>;
  state: AnalyticsCheckpointState;
  snapshot: AnalyticsSnapshot;
}

/** Where a scan can pick up: a complete checkpoint, or the progress a budgeted scan persisted. */
export interface AnalyticsResumePoint {
  version: typeof CHECKPOINT_VERSION;
  source: AnalyticsCheckpointSource;
  tail: Array<{ step: string; fingerprint: string }>;
  state: AnalyticsCheckpointState;
  /** Progress only: rotations an earlier leg could not read, so the finished fold still says so. */
  unreadRotations?: number;
}

/** How a scan was served, for the refresh's ledger rows: the evidence a stuck refresh needs. */
export interface AnalyticsScanReport {
  mode: "resume" | "continue" | "full";
  reason?: string;
  progressRefused?: string;
  rotationsRead: number;
  rotationsRemaining: number;
}

type RoutingAssignment = {
  runId?: string;
  id: string;
  provider: string;
  model: string;
  selectedModel: string;
  requestedModel?: string;
  effort?: string;
  taskClass?: string;
  risk?: string;
  taskType: string;
  taskId?: string;
  role?: string;
  routingRule: string;
  preferenceBypassed: boolean;
  preferredProvider?: string;
  preferenceBypassReason?: string;
};

/** The minimum terminal receipt needed for aggregation. Raw terminal ledger rows can carry
 * stderr excerpts, so the streaming accumulator never retains them while waiting for a join. */
type RoutingTerminalReceipt = {
  success?: boolean;
  tokens: number;
  tokensMeasured: boolean;
  durationMs?: number;
  costUsd?: number;
  notionalCostUsd?: number;
  billingMode?: "api" | "subscription";
  servedModel?: string;
  capabilityFallback: boolean;
  day?: string;
};

type RoutingTelemetryBucketState = Omit<RoutingTelemetryBucket, "fallbackReasons"> & {
  fallbackReasons: Map<string, number>;
};

type FoldedRouting = {
  assignments: number;
  terminals: number;
  benchmark?: BenchmarkEvidenceSnapshot;
  ability: Array<[AbilityObservation, number]>;
  withoutTask: number;
  withoutOutcome: number;
};

function addBenchmarkTotals(target: BenchmarkEvidenceSnapshot, source: BenchmarkEvidenceSnapshot): void {
  for (const key of ["assignments", "joinedTerminalOutcomes", "assignmentsWithoutTerminal"] as const) target[key] += source[key];
  const add = (left: object, right: object): void => {
    for (const [key, value] of Object.entries(right)) {
      if (typeof value === "number") {
        const out = left as Record<string, number>;
        out[key] = out[key]! + value;
        if (key.endsWith("Usd")) out[key] = Math.round(out[key]! * 1e6) / 1e6;
      } else if (value !== null && typeof value === "object") add((left as Record<string, object>)[key]!, value);
    }
  };
  for (const key of ["outcomes", "modelEvidence", "coverage", "accounting"] as const) add(target[key], source[key]);
}

/** Day buckets retain published durations; totals retain outcomes. Only live joins need their input records. */
function boundCheckpointState(acc: AnalyticsAccumulator, nowIso: string): void {
  const now = Date.parse(nowIso);
  const cutoff = Date.parse(utcDayFromTimestamp(now)) - (CHECKPOINT_HISTORY_BUCKETS - 1) * CHECKPOINT_DAY_MS;
  for (const [id, verdict] of acc.verdictsByRun) {
    const start = acc.startsByRun.get(id);
    if (verdict.ts >= cutoff || (start && start.ts >= cutoff)) continue;
    if (start) {
      if (verdict.endedBeforeWorker) acc.foldedEndedBeforeWorker += 1;
      else {
        const bucket = checkpointHistoryBucket(acc.checkpointHistory, utcDayFromTimestamp(verdict.ts));
        (bucket.completedTasks ??= []).push({ runId: id, taskId: start.taskId, durationMs: Math.max(0, verdict.ts - start.ts), order: start.order });
      }
    }
    const terminal = acc.checkpointBreakdowns.terminals.get(id);
    if (terminal) {
      const outcome = terminal.endedBeforeWorker ? "ended-before-worker" : terminal.verdict
        ? CHECKPOINT_SUCCESS_VERDICTS.has(terminal.verdict) && terminal.success !== false ? "success" : "failure" : "unknown";
      const totals = acc.checkpointBreakdowns.foldedOutcomes;
      totals[outcome] = (totals[outcome] ?? 0) + 1;
    }
    acc.startsByRun.delete(id);
    acc.verdictsByRun.delete(id);
    acc.checkpointHistory.starts.delete(id);
    acc.checkpointHistory.assigned.delete(id);
    acc.checkpointBreakdowns.starts.delete(id);
    acc.checkpointBreakdowns.terminals.delete(id);
    acc.routingTelemetry.taskTypesByRun.delete(id);
    acc.routingTelemetry.taskClassesByRun.delete(id);
    acc.routingTelemetry.risksByRun.delete(id);
  }
  const routing = acc.routingTelemetry;
  const removed = routingTelemetryAccumulator();
  const completedCalls = new Set<string>();
  const ability = new Map(routing.folded.ability.map(([observation, count]) => [JSON.stringify(observation), { observation, count }]));
  for (const [id, assignment] of routing.assignmentsById) {
    if (assignment.runId && acc.checkpointHistory.starts.has(assignment.runId)) continue;
    const terminal = routing.terminalsByAssignmentId.get(id);
    const attempt = routing.attemptsByAssignmentId.get(id);
    // Unfinished runs were kept above; non-dispatch calls end at worker.attempt without a run verdict.
    const day = terminal?.day ?? attempt?.day;
    if (!day || Date.parse(day) >= cutoff) continue;
    removed.assignmentsById.set(id, assignment);
    if (assignment.runId) completedCalls.add(assignment.runId);
    if (terminal) removed.terminalsByAssignmentId.set(id, terminal);
    if (attempt) removed.attemptsByAssignmentId.set(id, attempt);
    const success = (terminal ?? attempt)?.success;
    if (!assignment.taskId) routing.folded.withoutTask += 1;
    else if (typeof success !== "boolean") routing.folded.withoutOutcome += 1;
    else {
      const observation = abilityObservation({ model: assignment.model, role: assignment.role ?? "unknown", task: assignment.taskId, recordedSuccess: success });
      const key = JSON.stringify(observation);
      const cell = ability.get(key) ?? { observation, count: 0 };
      cell.count += 1;
      ability.set(key, cell);
    }
    routing.assignmentsById.delete(id);
    routing.terminalsByAssignmentId.delete(id);
    routing.attemptsByAssignmentId.delete(id);
  }
  for (const assignment of routing.assignmentsById.values()) {
    if (assignment.runId) completedCalls.delete(assignment.runId);
  }
  for (const id of completedCalls) acc.checkpointHistory.assigned.delete(id);
  if (removed.assignmentsById.size > 0) {
    removed.benchmarkCounters.assignmentRowsSeen = removed.assignmentsById.size;
    const benchmark = snapshotBenchmarkEvidence(removed, nowIso);
    if (routing.folded.benchmark) addBenchmarkTotals(routing.folded.benchmark, benchmark);
    else routing.folded.benchmark = benchmark;
    routing.folded.assignments += removed.assignmentsById.size;
    routing.folded.terminals += removed.terminalsByAssignmentId.size;
    routing.folded.ability = [...ability.values()].map(({ observation, count }) => [observation, count]);
  }
}

type StepUpStep = "implement.step_up" | "fix.step_up";
type StepUpArm = { step: StepUpStep; provider: string; model: string | null; count: number };

interface RoutingTelemetryAccumulator {
  folded: FoldedRouting;
  taskTypesByRun: Map<string, string>;
  taskClassesByRun: Map<string, string>;
  risksByRun: Map<string, string>;
  sourceUnavailableReason?: "ledger-source-unreadable" | "ledger-source-missing" | "ledger-source-malformed" | "ledger-live-unreadable" | "ledger-live-torn-tail";
  malformedSources: Map<string, { form: "gzip" | "plain" | "live"; count: number; firstRowOrdinal: number; lastRowOrdinal: number }>;
  liveTornTailRows: number;
  benchmarkCounters: {
    assignmentRowsSeen: number;
    terminalRowsSeen: number;
    invalidAssignmentRows: number;
    terminalsWithoutAssignmentId: number;
    duplicateAssignmentRows: number;
    duplicateTerminalRows: number;
    latestSourceAt: string | null;
  };
  // Written once and never changed, so a checkpoint and the fold that resumes from it share these records.
  assignmentsById: Map<string, Readonly<RoutingAssignment>>;
  attemptsByAssignmentId: Map<string, Readonly<RoutingTerminalReceipt>>;
  terminalsByAssignmentId: Map<string, Readonly<RoutingTerminalReceipt>>;
  pendingTerminalsByAssignmentId: Map<string, Readonly<RoutingTerminalReceipt>>;
  bucketsByKey: Map<string, RoutingTelemetryBucketState>;
  daysByDay: Map<string, RoutingTelemetryDay>;
  stepUpsByKey: Map<string, { step: StepUpStep; model: string; count: number }>;
  servedStepUpsByArm: Map<string, StepUpArm>;
  pendingStepUpsByRun: Map<string, StepUpStep[]>;
  preferenceOutcomesByKey: Map<
    string,
    {
      preferredProvider: string;
      selectedProvider: string;
      selectedModel: string;
      outcome: "kept" | "bypassed";
      reason?: string;
      count: number;
    }
  >;
}

function routingTelemetryAccumulator(): RoutingTelemetryAccumulator {
  return {
    folded: { assignments: 0, terminals: 0, ability: [], withoutTask: 0, withoutOutcome: 0 },
    taskTypesByRun: new Map(),
    taskClassesByRun: new Map(),
    risksByRun: new Map(),
    malformedSources: new Map(),
    liveTornTailRows: 0,
    benchmarkCounters: {
      assignmentRowsSeen: 0,
      terminalRowsSeen: 0,
      invalidAssignmentRows: 0,
      terminalsWithoutAssignmentId: 0,
      duplicateAssignmentRows: 0,
      duplicateTerminalRows: 0,
      latestSourceAt: null,
    },
    assignmentsById: new Map(),
    attemptsByAssignmentId: new Map(),
    terminalsByAssignmentId: new Map(),
    pendingTerminalsByAssignmentId: new Map(),
    bucketsByKey: new Map(),
    daysByDay: new Map(),
    stepUpsByKey: new Map(),
    servedStepUpsByArm: new Map(),
    pendingStepUpsByRun: new Map(),
    preferenceOutcomesByKey: new Map(),
  };
}

function analyticsAccumulator(): AnalyticsAccumulator {
  return {
    goalObservations: [],
    invocationsByVerb: {},
    invocationsMeasured: false,
    workersByKey: new Map(),
    producedSpendUsd: 0,
    unpricedSpendRows: 0,
    startsByRun: new Map(),
    runSequence: 0,
    foldedEndedBeforeWorker: 0,
    verdictsByRun: new Map(),
    workerDurationsByLane: new Map(),
    workerDurationsMeasured: false,
    tokensTotal: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    routingTelemetry: routingTelemetryAccumulator(),
    usage: usageTelemetryState(),
    operatorAgentFolds: { proof: emptyOperatorAgentProofFold(), decisions: emptyOperatorDecisionFold(), capacity: emptyOperatorAgentCapacityFold() },
    operatorAgentRows: { memory: [] },
    historicalSeries: createHistoricalSeriesAccumulator(),
    breakdowns: createAnalyticsBreakdownAccumulator(),
    checkpointHistory: { days: new Map(), starts: new Map(), assigned: new Set(), assignedFromStart: true },
    checkpointBreakdowns: { foldedOutcomes: {}, starts: new Set(), terminals: new Map(), startsWithoutRunId: 0, terminalsWithoutRunId: 0, workCategories: new Map() },
    checkpointHydrated: false,
    workIntegrity: emptyWorkIntegrityFold(),
    judgeCalibration: emptyJudgeVerdictFold(),
  };
}

function checkpointDay(value: unknown): string | undefined {
  const raw = str(value);
  const parsed = raw === undefined ? NaN : Date.parse(raw);
  return Number.isFinite(parsed) ? utcDayFromTimestamp(parsed) : undefined;
}

function utcDayFromTimestamp(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function checkpointHistoryBucket(state: CheckpointHistoryState, day: string): CheckpointHistoryBucket {
  const existing = state.days.get(day);
  if (existing) return existing;
  const created: CheckpointHistoryBucket = {
    observed: false,
    completedRuns: 0,
    tokensTotal: 0,
    cacheRead: 0,
    inputTokens: 0,
    cacheCreation: 0,
    costUsd: 0,
    durationsMs: [],
    cashUsd: 0,
    cashRows: 0,
    cashCollected: true,
  };
  state.days.set(day, created);
  return created;
}

function checkpointTokenCounts(line: Record<string, unknown>): { total: number; input: number; cacheRead: number; cacheCreation: number } {
  const raw = line.tokens;
  if (!raw || typeof raw !== "object") return { total: 0, input: 0, cacheRead: 0, cacheCreation: 0 };
  const tokens = raw as Record<string, unknown>;
  const input = num(tokens.input) ?? 0;
  const output = num(tokens.output) ?? 0;
  const cacheRead = num(tokens.cacheRead) ?? 0;
  const cacheCreation = num(tokens.cacheCreation) ?? 0;
  return { total: input + output + cacheRead + cacheCreation, input, cacheRead, cacheCreation };
}

function captureCheckpointLine(acc: AnalyticsAccumulator, line: Record<string, unknown>): void {
  const day = checkpointDay(line.ts);
  if (day !== undefined) checkpointHistoryBucket(acc.checkpointHistory, day).observed = true;
  const step = str(line.step);
  const runId = str(line.run_id);
  const timestamp = Date.parse(str(line.ts) ?? "");
  if (step === "run.start" && runId && Number.isFinite(timestamp)) {
    const prior = acc.checkpointHistory.starts.get(runId);
    if (prior === undefined || timestamp < prior) acc.checkpointHistory.starts.set(runId, timestamp);
  }
  if (step === "worker.assignment" && runId) acc.checkpointHistory.assigned.add(runId);
  const endedBeforeWorker = step === "verdict" && runId !== undefined && endedBeforeWorkerAssignment(
    line,
    acc.checkpointHistory.assigned.has(runId) ? true : acc.checkpointHistory.assignedFromStart ? false : undefined,
  );
  if (step === "verdict" && runId && Number.isFinite(timestamp)) {
    const started = acc.checkpointHistory.starts.get(runId);
    if (started !== undefined && day !== undefined) {
      const bucket = checkpointHistoryBucket(acc.checkpointHistory, day);
      if (endedBeforeWorker) {
        bucket.endedBeforeWorkerAssignment = (bucket.endedBeforeWorkerAssignment ?? 0) + 1;
      } else {
        bucket.completedRuns += 1;
        bucket.durationsMs.push(Math.max(0, timestamp - started));
      }
    }
  }
  if (day !== undefined && str(line.model) !== undefined) {
    const bucket = checkpointHistoryBucket(acc.checkpointHistory, day);
    const tokens = checkpointTokenCounts(line);
    bucket.tokensTotal += tokens.total;
    bucket.inputTokens += tokens.input;
    bucket.cacheRead += tokens.cacheRead;
    bucket.cacheCreation += tokens.cacheCreation;
  }
  if (day !== undefined && spendRoleOf(line) === "produced") {
    const bucket = checkpointHistoryBucket(acc.checkpointHistory, day);
    const cost = spendAmountUsd(line);
    if (cost === undefined || cost < 0) bucket.unpricedCostRows = (bucket.unpricedCostRows ?? 0) + 1;
    else bucket.costUsd += cost;
  }

  // Count every explicitly cash-attributed producer, not just implementation. The original
  // selector excluded thousands of paid Inbox drafts; canonical spend roles still reject
  // restated verdict/anomaly costs even if a future producer gives them a provider label.
  if (day !== undefined && isCashSpendProducer(line)) {
    const bucket = checkpointHistoryBucket(acc.checkpointHistory, day);
    const cost = spendAmountUsd(line);
    if (cost === undefined || cost < 0) bucket.cashUnpricedRows = (bucket.cashUnpricedRows ?? 0) + 1;
    else bucket.cashUsd = (bucket.cashUsd ?? 0) + cost;
    bucket.cashRows = (bucket.cashRows ?? 0) + 1;
  }

  const breakdowns = acc.checkpointBreakdowns;
  if (step === "run.start") {
    const category = str(line.type);
    const key = category && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(category) ? category : "unknown";
    breakdowns.workCategories.set(key, (breakdowns.workCategories.get(key) ?? 0) + 1);
    if (runId) breakdowns.starts.add(runId);
    else breakdowns.startsWithoutRunId += 1;
  } else if (step === "verdict") {
    const terminal = {
      ...(str(line.verdict) ? { verdict: str(line.verdict) } : {}),
      ...(typeof line.success === "boolean" ? { success: line.success } : {}),
      endedBeforeWorker,
    };
    if (runId) breakdowns.terminals.set(runId, terminal);
    else breakdowns.terminalsWithoutRunId += 1;
  }
}

function checkpointMedian(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

function checkpointTimeSeries(state: CheckpointHistoryState, nowIso: string): LedgerTimeSeries[] {
  const definitions = [
    ["runs.completed", "Completed runs", "sum"],
    ["tokens.total", "Total tokens", "sum"],
    ["cache.reuse", "Cache reuse", "ratio"],
    ["cost.modeled.usd", "Modeled cost (USD)", "sum"],
    ["duration.p50.ms", "Run duration p50 (ms)", "p50"],
  ] as const;
  const end = Date.parse(`${checkpointDay(nowIso) ?? "1970-01-01"}T00:00:00.000Z`);
  const days = Array.from({ length: CHECKPOINT_HISTORY_BUCKETS }, (_, index) =>
    utcDayFromTimestamp(end - (CHECKPOINT_HISTORY_BUCKETS - index - 1) * CHECKPOINT_DAY_MS),
  );
  const pointFor = (day: string, id: string) => {
    const bucket = state.days.get(day);
    if (bucket === undefined || !bucket.observed) return { t: `${day}T00:00:00.000Z`, value: null, gap: true, note: "missing" };
    if (id === "runs.completed") {
      return { t: `${day}T00:00:00.000Z`, value: bucket.completedRuns, gap: false, ...endedBeforeWorkerAssignmentNote(bucket.endedBeforeWorkerAssignment ?? 0) };
    }
    if (id === "tokens.total") return { t: `${day}T00:00:00.000Z`, value: bucket.tokensTotal, gap: false };
    if (id === "cost.modeled.usd") return { t: `${day}T00:00:00.000Z`, value: bucket.costUsd, gap: false, unpricedRows: bucket.unpricedCostRows ?? 0, ...((bucket.unpricedCostRows ?? 0) > 0 ? { note: "known spend plus unpriced receipts; total uncertain" } : {}) };
    if (id === "cache.reuse") {
      const denominator = bucket.cacheRead + bucket.inputTokens + bucket.cacheCreation;
      return denominator > 0
        ? { t: `${day}T00:00:00.000Z`, value: bucket.cacheRead / denominator, gap: false }
        : { t: `${day}T00:00:00.000Z`, value: null, gap: true, note: "not-collected" };
    }
    const duration = checkpointMedian(bucket.durationsMs);
    return duration === undefined
      ? { t: `${day}T00:00:00.000Z`, value: null, gap: true, note: "not-collected" }
      : { t: `${day}T00:00:00.000Z`, value: duration, gap: false };
  };
  const window = `${days[0]}/${days.at(-1)}`;
  return definitions.map(([id, name, aggregation]) => {
    const points = days.map((day) => pointFor(day, id));
    return {
      id,
      name,
      window,
      bucketWidth: "1d",
      aggregation,
      coverage: points.some((point) => point.value !== null && point.value !== undefined) ? "observed" : "not-collected",
      points,
    };
  });
}

function checkpointBreakdowns(
  state: CheckpointBreakdownState,
  outcomes: OperatorAgentTaskOutcomeSignal | undefined,
): { dimensions: AnalyticsBreakdownDimension[]; drilldowns: AnalyticsDrilldownRow[] } {
  const counts = new Map<string, number>(Object.entries(state.foldedOutcomes));
  const add = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const runId of state.starts) {
    if (!state.terminals.has(runId)) add("missing-terminal-receipt");
  }
  for (let index = 0; index < state.startsWithoutRunId; index += 1) add("missing-terminal-receipt");
  for (let index = 0; index < state.terminalsWithoutRunId; index += 1) add("unknown");
  for (const terminal of state.terminals.values()) {
    if (terminal.endedBeforeWorker) add("ended-before-worker");
    else if (terminal.verdict) add(CHECKPOINT_SUCCESS_VERDICTS.has(terminal.verdict) && terminal.success !== false ? "success" : "failure");
    else add("unknown");
  }
  const endedBeforeWorker = counts.get("ended-before-worker") ?? 0;
  const outcomeDenominator = [...counts.entries()].reduce((sum, [key, value]) =>
    sum + (key === "ended-before-worker" ? 0 : value), 0);
  const outcomeBuckets = ["success", "failure", "missing-terminal-receipt", "unknown", "ended-before-worker"]
    .filter((key) => (counts.get(key) ?? 0) > 0)
    .map((key) => ({ key, label: key, count: counts.get(key)!, denominator: outcomeDenominator }));
  if (outcomes?.status === "measured") {
    const denominator = outcomes.armsClassified;
    for (const [key, count] of [
      ["reverted", outcomes.classes.reduce((sum, item) => sum + item.revertedCount, 0)],
      ["follow-up-fix", outcomes.classes.reduce((sum, item) => sum + item.followupFixedCount, 0)],
    ] as const) {
      if (count > 0) outcomeBuckets.push({ key, label: key, count, denominator });
    }
  }
  const categories = [...state.workCategories.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
  const bounded = categories.slice(0, 20);
  const overflow = categories.slice(20).reduce((sum, [, count]) => sum + count, 0);
  if (overflow > 0) bounded.push(["other", overflow]);
  const workDenominator = [...state.workCategories.values()].reduce((sum, value) => sum + value, 0);
  const categoryBuckets = bounded
    .filter(([, count]) => count > 0)
    .map(([key, count]) => ({ key, label: key, count, denominator: workDenominator }));
  const dimensions: AnalyticsBreakdownDimension[] = [
    { key: "outcome", label: "Outcome", state: outcomeDenominator + endedBeforeWorker > 0 ? "observed" : "empty", denominator: outcomeDenominator, buckets: outcomeBuckets },
    { key: "work-category", label: "Work category", state: workDenominator > 0 ? "observed" : "empty", denominator: workDenominator, buckets: categoryBuckets },
  ];
  return {
    dimensions,
    drilldowns: dimensions.flatMap((dimension) => dimension.buckets.slice(0, 40).map((bucket) => ({ ...bucket, dimension: dimension.key }))),
  };
}

const OPERATOR_AGENT_DECISION_STEPS = new Set([
  "panel.manual_approved",
  "panel.proposal_accepted",
  "panel.proposal_rejected",
  "panel.proposal_declined",
  "automerge.hold_engaged",
  "automerge.hold_released",
  "automerge.armed",
  "automerge.clean_status_direct_merge",
  "automerge.direct_merge_failed",
  "automerge.direct_merge_preflight_head_unavailable",
  "automerge.direct_merge_preflight_refused",
  "automerge.direct_merge_update_failed",
  "automerge.direct_merge_updated",
  "automerge.plan_pr_held",
  "automerge.rate_limited_rest_merge",
  "automerge.rate_limited_rest_merge_conflict",
  "automerge.rate_limited_rest_merge_refused",
  "automerge.rate_limited_rest_merge_retry",
]);

const OPERATOR_AGENT_CAPACITY_FIELDS = [
  "repo",
  "repository",
  "configured_capacity",
  "configured_pool_size",
  "worker_pool_size",
  "wip_limit",
  "admitted_lanes",
  "lane_budget",
  "active_workers",
  "queued_work",
  "queue_pending",
  "window_start",
  "measurement_start",
  "window_end",
  "measurement_end",
] as const;

const OPERATOR_AGENT_CAPACITY_OBSERVATION_FIELDS = OPERATOR_AGENT_CAPACITY_FIELDS.filter(
  (field) => field !== "repo" && field !== "repository",
);

/** Retain only the bounded fields the operator-agent adapters need; prompts and ledger excerpts
 * never enter the analytics snapshot's response path. */
type SelectedOperatorAgentRow =
  | { family: "memory"; row: OperatorAgentMemoryLedgerRow }
  | { family: "proof"; row: OperatorAgentProofLedgerRow }
  | { family: "decisions"; row: OperatorDecisionLedgerRow }
  | { family: "capacity"; row: OperatorAgentCapacityLedgerRow };

function operatorAgentRow(line: Record<string, unknown>): SelectedOperatorAgentRow | undefined {
  const memory = selectOperatorAgentMemoryRow(line);
  if (memory) return { family: "memory", row: memory };
  const step = str(line.step);
  if (step === "review.posted") {
    return { family: "proof", row: { step, task_id: line.task_id, proof_exec: line.proof_exec } };
  }
  if (step && OPERATOR_AGENT_DECISION_STEPS.has(step)) {
    return {
      family: "decisions",
      row: {
        step,
        task_id: line.task_id,
        task_class: line.task_class,
        task_type: line.task_type,
        class: line.class,
        origin: line.origin,
        actor: line.actor,
        by: line.by,
      },
    };
  }
  if (OPERATOR_AGENT_CAPACITY_OBSERVATION_FIELDS.some((field) => field in line)) {
    return {
      family: "capacity",
      row: Object.fromEntries(OPERATOR_AGENT_CAPACITY_FIELDS.map((field) => [field, line[field]])),
    };
  }
  return undefined;
}

function routingBucketFor(
  acc: RoutingTelemetryAccumulator,
  assignment: RoutingAssignment,
): RoutingTelemetryBucketState {
  const key = [assignment.provider, assignment.model, assignment.taskType, assignment.routingRule].join("\0");
  const existing = acc.bucketsByKey.get(key);
  if (existing) return existing;
  const created: RoutingTelemetryBucketState = {
    provider: assignment.provider,
    assignedModel: assignment.model,
    taskType: assignment.taskType,
    routingRule: assignment.routingRule,
    assignments: 0,
    terminalResults: 0,
    successes: 0,
    failures: 0,
    totalTokens: 0,
    totalDurationMs: 0,
    totalCostUsd: 0,
    unpricedCostRows: 0,
    notionalCostUsd: 0,
    unpricedNotionalRows: 0,
    fallbackReasons: new Map(),
  };
  acc.bucketsByKey.set(key, created);
  return created;
}

function tokensOnLine(line: Record<string, unknown>): number {
  const tokens = line.tokens;
  if (!tokens || typeof tokens !== "object") return 0;
  const value = tokens as Record<string, unknown>;
  return (num(value.input) ?? 0) + (num(value.output) ?? 0) + (num(value.cacheRead) ?? 0) + (num(value.cacheCreation) ?? 0);
}

function boundedRoutingRule(assignment: Record<string, unknown>): string {
  const routing = assignment.routing;
  if (!routing || typeof routing !== "object") return "unreported";
  const value = routing as Record<string, unknown>;
  const mode = str(value.mode) ?? "unreported";
  const selectionPath = str(value.selectionPath);
  return selectionPath ? `${mode}:${selectionPath}` : mode;
}

function abilityIdentity(line: Record<string, unknown>, runType: string | undefined): { taskId?: string; role?: string } {
  const lane = str(line.lane);
  const taskId = str(line.task_id);
  const role = lane ?? runType;
  return {
    ...(taskId && taskId !== lane?.toUpperCase() ? { taskId } : {}),
    ...(role ? { role } : {}),
  };
}

function snapshotAbilityMap(acc: RoutingTelemetryAccumulator): AbilityMap {
  const observations: AbilityObservation[] = [];
  for (const [observation, count] of acc.folded.ability) {
    for (let index = 0; index < count; index += 1) observations.push(observation);
  }
  const excluded = { withoutTask: acc.folded.withoutTask, withoutOutcome: acc.folded.withoutOutcome };
  for (const [id, assignment] of acc.assignmentsById) {
    const success = (acc.terminalsByAssignmentId.get(id) ?? acc.attemptsByAssignmentId.get(id))?.success;
    if (!assignment.taskId) excluded.withoutTask += 1;
    else if (typeof success !== "boolean") excluded.withoutOutcome += 1;
    else observations.push(abilityObservation({ model: assignment.model, role: assignment.role ?? "unknown", task: assignment.taskId, recordedSuccess: success }));
  }
  const map = observations.length > 0 ? fitAbilityMap(observations) : unavailableAbilityMap("no-joined-observations");
  return { ...map, excluded };
}

function routingAssignmentFromLine(acc: RoutingTelemetryAccumulator, line: Record<string, unknown>): RoutingAssignment | undefined {
  if (line.step !== "worker.assignment" || !line.worker_assignment || typeof line.worker_assignment !== "object") return undefined;
  const raw = line.worker_assignment as Record<string, unknown>;
  const selected = raw.selected;
  if (!selected || typeof selected !== "object") return undefined;
  const selection = selected as Record<string, unknown>;
  const id = str(raw.id);
  const provider = str(selection.provider);
  const model = str(selection.model);
  if (!id || !provider || !model) return undefined;
  const runId = str(line.run_id);
  const routing = raw.routing;
  const routingObject = routing && typeof routing === "object" ? (routing as Record<string, unknown>) : undefined;
  const capabilityPreference = routingObject?.capabilityPreference;
  // W1-T14373: a preference that stood aside for another provider's expiring budget did not govern the spawn; the
  // headroom auction drew it, so it is not preferred-provider routing.
  const preferredProvider =
    capabilityPreference && typeof capabilityPreference === "object" &&
      (capabilityPreference as Record<string, unknown>).stoodAside === undefined
      ? str((capabilityPreference as Record<string, unknown>).provider)
      : undefined;
  const preferenceBypass = routingObject?.preferenceBypass;
  const preferenceBypassed = Boolean(
    preferenceBypass,
  );
  const preferenceBypassReason =
    preferenceBypass && typeof preferenceBypass === "object"
      ? str((preferenceBypass as Record<string, unknown>).reason)
      : undefined;
  return {
    id,
    ...(runId ? { runId } : {}),
    provider,
    model,
    selectedModel: model,
    ...(str((raw.requested as Record<string, unknown> | undefined)?.model)
      ? { requestedModel: str((raw.requested as Record<string, unknown>).model) } : {}),
    ...(str(selection.effort) ? { effort: str(selection.effort) } : {}),
    ...(runId && acc.taskClassesByRun.has(runId) ? { taskClass: acc.taskClassesByRun.get(runId) } : {}),
    ...(runId && acc.risksByRun.has(runId) ? { risk: acc.risksByRun.get(runId) } : {}),
    taskType: (runId && acc.taskTypesByRun.get(runId)) ?? "unknown",
    ...abilityIdentity(line, runId ? acc.taskTypesByRun.get(runId) : undefined),
    routingRule: boundedRoutingRule(raw),
    preferenceBypassed,
    ...(preferredProvider ? { preferredProvider } : {}),
    ...(preferenceBypassReason ? { preferenceBypassReason } : {}),
  };
}

function accumulateRoutingDecision(acc: RoutingTelemetryAccumulator, assignment: RoutingAssignment): void {
  if (!assignment.preferredProvider) return;
  const outcome = assignment.preferenceBypassed ? "bypassed" : "kept";
  const key = [assignment.preferredProvider, assignment.provider, assignment.model, outcome, assignment.preferenceBypassReason ?? ""].join("\0");
  const current = acc.preferenceOutcomesByKey.get(key);
  if (current) {
    current.count += 1;
    return;
  }
  acc.preferenceOutcomesByKey.set(key, {
    preferredProvider: assignment.preferredProvider,
    selectedProvider: assignment.provider,
    selectedModel: assignment.model,
    outcome,
    ...(assignment.preferenceBypassReason ? { reason: assignment.preferenceBypassReason } : {}),
    count: 1,
  });
}

function accumulateStepUp(acc: RoutingTelemetryAccumulator, line: Record<string, unknown>): void {
  if (line.step !== "implement.step_up" && line.step !== "fix.step_up") return;
  const step = line.step;
  const runId = str(line.run_id);
  if (runId) {
    const pending = acc.pendingStepUpsByRun.get(runId);
    if (pending) pending.push(step);
    else acc.pendingStepUpsByRun.set(runId, [step]);
  }
  const model = str(line.to) ?? "unreported";
  const key = `${step}\0${model}`;
  const current = acc.stepUpsByKey.get(key);
  if (current) {
    current.count += 1;
    return;
  }
  acc.stepUpsByKey.set(key, { step, model, count: 1 });
}

function servePendingStepUps(acc: RoutingTelemetryAccumulator, assignment: RoutingAssignment): void {
  const { runId, provider, selectedModel: model } = assignment;
  if (!runId) return;
  const pending = acc.pendingStepUpsByRun.get(runId);
  if (!pending) return;
  acc.pendingStepUpsByRun.delete(runId);
  for (const step of pending) {
    const key = [step, provider, model].join("\0");
    const current = acc.servedStepUpsByArm.get(key);
    if (current) current.count += 1;
    else acc.servedStepUpsByArm.set(key, { step, provider, model, count: 1 });
  }
}

function routingTerminalReceipt(line: Record<string, unknown>): RoutingTerminalReceipt {
  const ts = str(line.ts);
  const rawTokens = line.tokens && typeof line.tokens === "object" ? line.tokens as Record<string, unknown> : undefined;
  const inputTokens = num(rawTokens?.input);
  const outputTokens = num(rawTokens?.output);
  const tokensMeasured = inputTokens !== undefined && inputTokens >= 0 && outputTokens !== undefined && outputTokens >= 0;
  const durationMs = num(line.worker_duration_ms);
  const costUsd = num(line.total_cost_usd);
  // Without provider attribution, a billed zero could be an unpriced subscription call.
  const notionalCostUsd = str(line.provider) === undefined ? undefined : notionalSpendUsd(line);
  const billingMode = line.billing_mode === "api" || line.billing_mode === "subscription" ? line.billing_mode : undefined;
  return {
    ...(typeof line.success === "boolean" ? { success: line.success } : {}),
    tokens: tokensOnLine(line),
    tokensMeasured,
    ...(durationMs !== undefined && durationMs >= 0 ? { durationMs } : {}),
    ...(costUsd !== undefined && costUsd >= 0 ? { costUsd } : {}),
    ...(notionalCostUsd !== undefined && notionalCostUsd >= 0 ? { notionalCostUsd } : {}),
    ...(billingMode ? { billingMode } : {}),
    ...(str(line.served_model) ? { servedModel: str(line.served_model) } : {}),
    capabilityFallback: Boolean(line.codex_capability_fallback && typeof line.codex_capability_fallback === "object"),
    ...(ts && Number.isFinite(Date.parse(ts)) ? { day: utcDayFromTimestamp(Date.parse(ts)) } : {}),
  };
}

function terminalFallbackReasons(assignment: RoutingAssignment, terminal: RoutingTerminalReceipt): string[] {
  const reasons: string[] = [];
  if (assignment.preferenceBypassed) reasons.push("provider-preference-bypass");
  if (terminal.capabilityFallback) reasons.push("capability-table-unavailable");
  const served = terminal.servedModel;
  if (served && served !== assignment.model) reasons.push("provider-served-different-model");
  return reasons;
}

function addRoutingNotional(
  aggregate: Pick<RoutingTelemetryDay, "notionalCostUsd" | "unpricedNotionalRows">,
  terminal: RoutingTerminalReceipt,
): void {
  if (terminal.notionalCostUsd === undefined) aggregate.unpricedNotionalRows = (aggregate.unpricedNotionalRows ?? 0) + 1;
  else aggregate.notionalCostUsd = (aggregate.notionalCostUsd ?? 0) + terminal.notionalCostUsd;
}

function restoreRoutingNotional(
  aggregate: Pick<RoutingTelemetryDay, "terminalResults" | "notionalCostUsd" | "unpricedNotionalRows">,
): void {
  // Older checkpoints predate price attribution. The billed sum cannot fill this gap.
  aggregate.notionalCostUsd ??= 0;
  aggregate.unpricedNotionalRows ??= aggregate.terminalResults;
}

function applyRoutingTerminal(
  acc: RoutingTelemetryAccumulator,
  assignment: RoutingAssignment,
  terminal: RoutingTerminalReceipt,
): void {
  const bucket = routingBucketFor(acc, assignment);
  bucket.terminalResults += 1;
  if (terminal.success === true) bucket.successes += 1;
  else if (terminal.success === false) bucket.failures += 1;
  bucket.totalTokens += terminal.tokens;
  bucket.totalDurationMs += terminal.durationMs ?? 0;
  if (terminal.costUsd === undefined) bucket.unpricedCostRows = (bucket.unpricedCostRows ?? 0) + 1;
  else bucket.totalCostUsd += terminal.costUsd;
  addRoutingNotional(bucket, terminal);
  for (const reason of terminalFallbackReasons(assignment, terminal)) {
    bucket.fallbackReasons.set(reason, (bucket.fallbackReasons.get(reason) ?? 0) + 1);
  }
  if (terminal.day) {
    const current: RoutingTelemetryDay = acc.daysByDay.get(terminal.day) ?? {
      day: terminal.day, terminalResults: 0, totalTokens: 0, totalCostUsd: 0, unpricedCostRows: 0,
      notionalCostUsd: 0, unpricedNotionalRows: 0,
    };
    current.terminalResults += 1;
    current.totalTokens += terminal.tokens;
    if (terminal.costUsd === undefined) current.unpricedCostRows = (current.unpricedCostRows ?? 0) + 1;
    else current.totalCostUsd += terminal.costUsd;
    addRoutingNotional(current, terminal);
    acc.daysByDay.set(terminal.day, current);
  }
}

function accumulateRoutingTelemetryLine(acc: RoutingTelemetryAccumulator, line: Record<string, unknown>): void {
  accumulateStepUp(acc, line);
  if (line.step === "run.start") {
    const runId = str(line.run_id);
    const taskType = str(line.type);
    if (runId && taskType) acc.taskTypesByRun.set(runId, taskType);
    const taskClass = str(line.task_class);
    const risk = str(line.risk);
    if (runId && taskClass) acc.taskClassesByRun.set(runId, taskClass);
    if (runId && risk) acc.risksByRun.set(runId, risk);
  }

  if (line.step === "worker.assignment" || line.step === "worker.attempt"
    || (line.step === "verdict" && (str(line.selection_assignment_id) || str(line.model)))) {
    const ts = str(line.ts);
    if (ts && Number.isFinite(Date.parse(ts)) && (!acc.benchmarkCounters.latestSourceAt || ts > acc.benchmarkCounters.latestSourceAt)) {
      acc.benchmarkCounters.latestSourceAt = ts;
    }
  }
  if (line.step === "worker.assignment") acc.benchmarkCounters.assignmentRowsSeen += 1;

  const assignment = routingAssignmentFromLine(acc, line);
  if (assignment) {
    servePendingStepUps(acc, assignment);
    if (acc.assignmentsById.has(assignment.id)) {
      acc.benchmarkCounters.duplicateAssignmentRows += 1;
      return;
    }
    acc.assignmentsById.set(assignment.id, assignment);
    routingBucketFor(acc, assignment).assignments += 1;
    accumulateRoutingDecision(acc, assignment);
    const pending = acc.pendingTerminalsByAssignmentId.get(assignment.id);
    if (pending) {
      acc.pendingTerminalsByAssignmentId.delete(assignment.id);
      acc.terminalsByAssignmentId.set(assignment.id, pending);
      applyRoutingTerminal(acc, assignment, pending);
    }
    return;
  }
  if (line.step === "worker.assignment") acc.benchmarkCounters.invalidAssignmentRows += 1;

  if (line.step === "worker.attempt") {
    acc.benchmarkCounters.terminalRowsSeen += 1;
    const assignmentId = str(line.selection_assignment_id);
    if (!assignmentId || line.assignment_observed === false) {
      acc.benchmarkCounters.terminalsWithoutAssignmentId += 1;
      return;
    }
    if (acc.attemptsByAssignmentId.has(assignmentId)) {
      acc.benchmarkCounters.duplicateTerminalRows += 1;
      return;
    }
    acc.attemptsByAssignmentId.set(assignmentId, routingTerminalReceipt(line));
    return;
  }

  // `workerLedgerFields` appears on intermediate worker rows such as `implement.done` as
  // well as on the run's final `verdict`. The assignment is a pre-execution policy fact, but
  // only the verdict names the terminal outcome. Treating the first intermediate row as the
  // receipt would turn a completed call into an `unreported` failure and discard its final
  // token/duration/cost envelope.
  if (line.step !== "verdict") return;
  const assignmentId = str(line.selection_assignment_id);
  if (!assignmentId && !str(line.model)) return;
  acc.benchmarkCounters.terminalRowsSeen += 1;
  if (!assignmentId) {
    acc.benchmarkCounters.terminalsWithoutAssignmentId += 1;
    return;
  }
  if (acc.terminalsByAssignmentId.has(assignmentId) || acc.pendingTerminalsByAssignmentId.has(assignmentId)) {
    acc.benchmarkCounters.duplicateTerminalRows += 1;
    return;
  }
  const terminal = routingTerminalReceipt(line);
  const selected = acc.assignmentsById.get(assignmentId);
  if (selected) {
    acc.terminalsByAssignmentId.set(assignmentId, terminal);
    applyRoutingTerminal(acc, selected, terminal);
  } else {
    acc.pendingTerminalsByAssignmentId.set(assignmentId, terminal);
  }
}

function snapshotRoutingTelemetry(acc: RoutingTelemetryAccumulator): RoutingTelemetrySnapshot {
  const stepUps = [...acc.stepUpsByKey.values()];
  const byStep = [...new Set(stepUps.map((row) => row.step))]
    .map((step) => ({ step, count: stepUps.filter((row) => row.step === step).reduce((total, row) => total + row.count, 0) }))
    .sort((left, right) => left.step.localeCompare(right.step));
  const byServedArm = [...acc.servedStepUpsByArm.values()].map((arm) => ({ ...arm }));
  for (const { step, count } of byStep) {
    const served = byServedArm.filter((arm) => arm.step === step).reduce((total, arm) => total + arm.count, 0);
    if (served < count) byServedArm.push({ step, provider: "unserved", model: null, count: count - served });
  }
  byServedArm.sort((left, right) => left.step.localeCompare(right.step) || left.provider.localeCompare(right.provider)
    || (left.model ?? "").localeCompare(right.model ?? ""));
  return {
    version: "routing-v1",
    evidenceState: acc.assignmentsById.size + acc.folded.assignments > 0 ? "observed" : "not-collected-in-retained-ledger",
    assignmentsObserved: acc.assignmentsById.size + acc.folded.assignments,
    terminalResultsObserved: acc.terminalsByAssignmentId.size + acc.folded.terminals,
    terminalResultsWithoutAssignment: acc.pendingTerminalsByAssignmentId.size,
    assignmentsWithoutTerminalResult: acc.assignmentsById.size + acc.folded.assignments - acc.terminalsByAssignmentId.size - acc.folded.terminals,
    buckets: [...acc.bucketsByKey.values()]
      .map((bucket) => ({
        ...bucket,
        fallbackReasons: [...bucket.fallbackReasons.entries()]
          .map(([reason, count]) => ({ reason, count }))
          .sort((left, right) => right.count - left.count || left.reason.localeCompare(right.reason)),
      }))
      .sort((left, right) => right.assignments - left.assignments || left.assignedModel.localeCompare(right.assignedModel)),
    daily: [...acc.daysByDay.values()].sort((left, right) => left.day.localeCompare(right.day)).slice(-30),
    stepUps: {
      total: stepUps.reduce((total, row) => total + row.count, 0),
      byStep,
      byTargetModel: [...new Set(stepUps.map((row) => row.model))]
        .map((model) => ({ model, count: stepUps.filter((row) => row.model === model).reduce((total, row) => total + row.count, 0) }))
        .sort((left, right) => right.count - left.count || left.model.localeCompare(right.model)),
      byServedArm,
    },
    preferenceOutcomes: [...acc.preferenceOutcomesByKey.values()].sort(
      (left, right) => right.count - left.count || left.preferredProvider.localeCompare(right.preferredProvider) || left.selectedModel.localeCompare(right.selectedModel),
    ),
  };
}

function snapshotBenchmarkEvidence(acc: RoutingTelemetryAccumulator, asOf: string): BenchmarkEvidenceSnapshot {
  const assignments: ReadonlyMap<string, BenchmarkAssignmentEvidence> = acc.assignmentsById;
  const allTerminals = new Map<string, BenchmarkTerminalEvidence>([
    ...acc.terminalsByAssignmentId, ...acc.pendingTerminalsByAssignmentId,
    ...acc.attemptsByAssignmentId,
  ]);
  const joinedTerminals = new Map<string, BenchmarkTerminalEvidence>();
  const unmatchedTerminals = new Map<string, BenchmarkTerminalEvidence>();
  for (const [id, receipt] of allTerminals) {
    (assignments.has(id) ? joinedTerminals : unmatchedTerminals).set(id, receipt);
  }
  const byForm: BenchmarkSourceQuality["byForm"] = { gzip: 0, plain: 0, live: 0 };
  for (const source of acc.malformedSources.values()) byForm[source.form] += source.count;
  const malformedRows = byForm.gzip + byForm.plain + byForm.live;
  const sourceQuality: BenchmarkSourceQuality | undefined = malformedRows > 0 || acc.liveTornTailRows > 0
    ? { malformedRows, malformedSources: acc.malformedSources.size, byForm, liveTornTailRows: acc.liveTornTailRows }
    : undefined;
  const result = deriveBenchmarkEvidence({
    assignments,
    joinedTerminals,
    unmatchedTerminals,
    ...acc.benchmarkCounters,
    asOf,
    latestSourceAt: acc.benchmarkCounters.latestSourceAt,
    ...(acc.sourceUnavailableReason ? { sourceUnavailableReason: acc.sourceUnavailableReason } : {}),
    ...(sourceQuality ? { sourceQuality } : {}),
  });
  if (result.state === "observed" && acc.folded.benchmark) addBenchmarkTotals(result, acc.folded.benchmark);
  return result;
}

function recordBenchmarkSourceFinding(acc: RoutingTelemetryAccumulator, finding: LedgerMalformedRowFinding): void {
  if (finding.kind === "live-torn-tail") {
    acc.liveTornTailRows += 1;
    return;
  }
  const current = acc.malformedSources.get(finding.path);
  if (current) {
    current.count += 1;
    current.lastRowOrdinal = finding.rowOrdinal;
  } else {
    acc.malformedSources.set(finding.path, { form: finding.form, count: 1,
      firstRowOrdinal: finding.rowOrdinal, lastRowOrdinal: finding.rowOrdinal });
  }
}

function finishBenchmarkSourceQuality(acc: RoutingTelemetryAccumulator, unreadArchives: number, unreadLive: number): void {
  if (unreadArchives > 0) acc.sourceUnavailableReason = "ledger-source-unreadable";
  else if (unreadLive > 0) acc.sourceUnavailableReason = "ledger-live-unreadable";
  else if (acc.malformedSources.size > 0) acc.sourceUnavailableReason = "ledger-source-malformed";
  else if (acc.liveTornTailRows > 0) acc.sourceUnavailableReason = "ledger-live-torn-tail";
}

/** Fold one logical ledger event into all four analytics questions in one pass. */
function accumulateAnalyticsLine(acc: AnalyticsAccumulator, line: Record<string, unknown>): void {
  acc.historicalSeries.add(line);
  acc.breakdowns.add(line);
  captureCheckpointLine(acc, line);
  const selectedOperatorAgentRow = operatorAgentRow(line);
  if (selectedOperatorAgentRow?.family === "memory") {
    acc.operatorAgentRows.memory.push(selectedOperatorAgentRow.row);
    if (acc.operatorAgentRows.memory.length > 2_000) {
      acc.operatorAgentRows.memory.splice(0, acc.operatorAgentRows.memory.length - 2_000);
    }
  } else if (selectedOperatorAgentRow?.family === "proof") foldOperatorAgentProofRow(acc.operatorAgentFolds.proof, selectedOperatorAgentRow.row);
  else if (selectedOperatorAgentRow?.family === "decisions") foldOperatorDecisionRow(acc.operatorAgentFolds.decisions, selectedOperatorAgentRow.row);
  else if (selectedOperatorAgentRow?.family === "capacity") foldOperatorAgentCapacityRow(acc.operatorAgentFolds.capacity, selectedOperatorAgentRow.row);

  // Assignment/terminal attribution is folded from this SAME union pass. It has its
  // own bounded, join-aware accumulator because an assignment is a policy fact and a terminal
  // row is an outcome fact; neither may be inferred from the other.
  accumulateRoutingTelemetryLine(acc.routingTelemetry, line);
  accumulateUsageLine(acc.usage, line);
  const workIntegrityLine = workIntegrityRow(line);
  if (workIntegrityLine) foldWorkIntegrityRow(acc.workIntegrity, workIntegrityLine);
  const judgeLine = judgeCalibrationRow(line);
  if (judgeLine) foldJudgeVerdictRow(acc.judgeCalibration, judgeLine);

  const goal = goalObservationFromRow(line);
  if (goal) {
    const existing = acc.goalObservations?.find((row) => row.goal_id === goal.goal_id);
    if (!existing || Date.parse(goal.ts) >= Date.parse(existing.ts)) acc.goalObservations =
      [...(acc.goalObservations ?? []).filter((row) => row.goal_id !== goal.goal_id), goal].slice(-1000);
  }
  if (line.step === "cli.invoked") {
    acc.invocationsMeasured = true;
    const verb = str(line.verb) ?? "(unknown)";
    acc.invocationsByVerb[verb] = (acc.invocationsByVerb[verb] ?? 0) + 1;
  }

  if (spendRoleOf(line) === "produced") {
    const cost = spendAmountUsd(line);
    if (cost === undefined || cost < 0) acc.unpricedSpendRows = (acc.unpricedSpendRows ?? 0) + 1;
    else acc.producedSpendUsd += cost;
  }

  const model = str(line.model);
  if (model !== undefined) {
    const lane = str(line.lane) ?? "unknown";
    const key = `${lane}\0${model}`;
    const bucket = acc.workersByKey.get(key) ?? { lane, model, count: 0, totalCostUsd: 0 };
    bucket.count += 1;
    if (spendRoleOf(line) === "produced") {
      const cost = spendAmountUsd(line);
      if (cost === undefined || cost < 0) bucket.unpricedCostRows = (bucket.unpricedCostRows ?? 0) + 1;
      else bucket.totalCostUsd += cost;
    }
    acc.workersByKey.set(key, bucket);

    // W1-T3623: `tokens` rides the SAME line as `model`/`total_cost_usd` (workerLedgerFields
    // spreads all three together) — no new discriminator, just new fields read off it.
    const tokens = line.tokens as Record<string, unknown> | undefined;
    if (tokens && typeof tokens === "object") {
      acc.tokensTotal.input += num(tokens.input) ?? 0;
      acc.tokensTotal.output += num(tokens.output) ?? 0;
      acc.tokensTotal.cacheRead += num(tokens.cacheRead) ?? 0;
      acc.tokensTotal.cacheCreation += num(tokens.cacheCreation) ?? 0;
    }
  }

  // W1-T2383 rank 3: only queue-dispatch `run.start` rows participate in this join; lane-specific
  // `*.start` rows do not become false no-terminal runs.
  if (isQueueDispatchRunStart(line) || line.step === "verdict") {
    const runId = str(line.run_id);
    const ts = typeof line.ts === "string" ? Date.parse(line.ts) : NaN;
    if (runId !== undefined && Number.isFinite(ts)) {
      if (line.step === "run.start") {
        const existing = acc.startsByRun.get(runId);
        if (!existing || ts < existing.ts) acc.startsByRun.set(runId, { ts, taskId: str(line.task_id) ?? "", order: existing?.order ?? acc.runSequence++ });
      } else {
        const existing = acc.verdictsByRun.get(runId);
        if (existing === undefined || ts > existing.ts) {
          const assigned = acc.checkpointHistory.assigned.has(runId) ? true : acc.checkpointHistory.assignedFromStart ? false : undefined;
          acc.verdictsByRun.set(runId, { ts, endedBeforeWorker: endedBeforeWorkerAssignment(line, assigned) });
        }
      }
    }
  }

  const durationMs = num(line.worker_duration_ms);
  if (durationMs !== undefined) {
    acc.workerDurationsMeasured = true;
    const lane = str(line.lane) ?? "unknown";
    const bucket = acc.workerDurationsByLane.get(lane) ?? { count: 0, totalMs: 0 };
    bucket.count += 1;
    bucket.totalMs += durationMs;
    acc.workerDurationsByLane.set(lane, bucket);
  }
}

export interface AnalyticsDeriveOptions {
  /** Optional host-side git calibration; the ledger reader cannot infer post-merge outcomes. */
  operatorAgentOutcomes?: OperatorAgentTaskOutcomeSignal;
  judgeLabels?: JudgeLabelsInput;
  judgeLabelStore?: JudgeLabelStore;
  progress?: AnalyticsResumePoint;
  /** Asked only when the given checkpoint is refused: the one on disk, when it is another. */
  savedCheckpoint?: () => AnalyticsCheckpoint | undefined;
  /** On the scan's clock: past this, stop at the next rotation boundary and return the progress. */
  yieldAtMs?: number;
}

function snapshotFromAccumulator(
  acc: AnalyticsAccumulator,
  nowIso: string,
  options: AnalyticsDeriveOptions = {},
): AnalyticsSnapshot {
  const completed = [...acc.checkpointHistory.days.values()].flatMap((bucket) => bucket.completedTasks ?? []);
  let noTerminalTaskCount = 0;
  let endedBeforeWorkerAssignmentCount = acc.foldedEndedBeforeWorker;
  for (const [runId, start] of acc.startsByRun) {
    const verdict = acc.verdictsByRun.get(runId);
    if (verdict === undefined) {
      noTerminalTaskCount += 1;
      continue;
    }
    if (verdict.endedBeforeWorker) {
      endedBeforeWorkerAssignmentCount += 1;
      continue;
    }
    completed.push({ runId, taskId: start.taskId, durationMs: Math.max(0, verdict.ts - start.ts), order: start.order });
  }
  const taskDurationsMs = completed.sort((a, b) => a.order - b.order).map(({ order: _order, ...entry }) => entry);

  const workersByLaneModel = [...acc.workersByKey.values()];
  const costModeledUsd = acc.producedSpendUsd;
  const tokensTotal =
    acc.tokensTotal.input + acc.tokensTotal.output + acc.tokensTotal.cacheRead + acc.tokensTotal.cacheCreation;

  const out: AnalyticsSnapshot = {
    asOf: nowIso,
    measures: ANALYTICS_SCOPE_NOTE,
    goalObservations: acc.goalObservations,
    invocationsByVerb: acc.invocationsByVerb,
    workersByLaneModel,
    costAccounting: { pricedUsd: costModeledUsd, unpricedRows: acc.unpricedSpendRows ?? 0, state: (acc.unpricedSpendRows ?? 0) > 0 ? "uncertain" : "complete" },
    taskDurationsMs,
    noTerminalTaskCount,
    ...(endedBeforeWorkerAssignmentCount > 0 ? { endedBeforeWorkerAssignmentCount } : {}),
    workerDurationsByLane: [...acc.workerDurationsByLane.entries()].map(([lane, value]) => ({
      lane,
      count: value.count,
      totalDurationMs: value.totalMs,
      avgDurationMs: value.totalMs / value.count,
    })),
    consoleV1: buildConsoleV1Projection(nowIso, {
      runsCompleted: taskDurationsMs.length,
      tokensTotal,
      cacheReuseTokens: acc.tokensTotal,
      costModeledUsd,
      taskDurationsMs: taskDurationsMs.map((entry) => entry.durationMs),
      operatorAgent: {
        version: "operator-agent-v1",
        proof: finishOperatorAgentProof(acc.operatorAgentFolds.proof),
        outcomes: options.operatorAgentOutcomes ?? adaptVerdictCalibrationReport(verdictCalibrationReport([], "")),
        decisions: finishOperatorDecisions(acc.operatorAgentFolds.decisions),
        capacity: finishOperatorAgentCapacity(acc.operatorAgentFolds.capacity),
      },
    }),
    routingTelemetry: snapshotRoutingTelemetry(acc.routingTelemetry),
    benchmarkEvidence: snapshotBenchmarkEvidence(acc.routingTelemetry, nowIso),
    ...emptyLiveAnalyticsMetrics(),
    timeSeries: acc.checkpointHydrated
      ? checkpointTimeSeries(acc.checkpointHistory, nowIso)
      : buildAnalyticsTimeSeries(acc.historicalSeries, nowIso),
    spend: { cash: cashSpend(acc.checkpointHistory, nowIso) },
    ...(acc.checkpointHydrated
      ? checkpointBreakdowns(acc.checkpointBreakdowns, options.operatorAgentOutcomes)
      : buildAnalyticsBreakdowns(acc.breakdowns, { operatorAgentOutcomes: options.operatorAgentOutcomes })),
    operatorAgentMemory: {
      state: "ready",
      asOf: nowIso,
      rows: acc.operatorAgentRows.memory.map((row) => ({ ...row })),
    },
  };
  attachUsageProjection(out, acc.usage);
  Object.defineProperty(out, "operatorAgentMemory", {
    value: out.operatorAgentMemory,
    enumerable: false,
    writable: false,
  });
  Object.defineProperty(out, "benchmarkEvidence", {
    value: out.benchmarkEvidence,
    enumerable: false,
    writable: false,
  });
  Object.defineProperty(out, "cacheReuseTokens", { value: { input: acc.tokensTotal.input, cacheRead: acc.tokensTotal.cacheRead, cacheCreation: acc.tokensTotal.cacheCreation }, enumerable: false, writable: false });
  Object.defineProperty(out, "abilityMap", { value: snapshotAbilityMap(acc.routingTelemetry), enumerable: false, writable: false });
  Object.defineProperty(out, "workIntegrity", { value: finishWorkIntegrity(acc.workIntegrity, { asOf: nowIso }), enumerable: false, writable: false });
  const judgeCalibration = finishJudgeCalibration(acc.judgeCalibration, {
    asOf: nowIso,
    labels: options.judgeLabels ?? { unavailable: "no-label-store-supplied" },
  });
  Object.defineProperty(out, "judgeCalibration", { value: judgeCalibration, enumerable: false, writable: false });
  if (!acc.invocationsMeasured) out.invocationsUnmeasuredBefore = ANALYTICS_COLLECTION_STARTED_AT;
  if (!acc.workerDurationsMeasured) out.workerDurationsUnmeasuredBefore = ANALYTICS_COLLECTION_STARTED_AT;
  return out;
}

/** The non-enumerable `cache.reuse` terms JSON left out of a checkpoint's snapshot, from the `state.tokensTotal` it
 *  was built from: the snapshot's own terms. A checkpoint without them restores none, never zeros. */
function restoreCacheReuseTokens(snapshot: AnalyticsSnapshot, state: Partial<AnalyticsCheckpointState>): AnalyticsSnapshot {
  const terms = state.tokensTotal;
  if (snapshot.cacheReuseTokens !== undefined || !terms || ![terms.input, terms.cacheRead, terms.cacheCreation].every(Number.isFinite)) return snapshot;
  Object.defineProperty(snapshot, "cacheReuseTokens", { value: { input: terms.input, cacheRead: terms.cacheRead, cacheCreation: terms.cacheCreation }, enumerable: false, writable: false });
  return snapshot;
}

function attachUsageProjection(snapshot: AnalyticsSnapshot, state: UsageTelemetryState | undefined): AnalyticsSnapshot {
  if (state === undefined) return snapshot;
  const usage = buildUsageProjection(state, snapshot.asOf, snapshot.spend?.cash);
  Object.defineProperty(snapshot, "usage", { value: usage, enumerable: false, writable: false });
  Object.defineProperty(snapshot, "legacyUsage", { value: buildUsageProjection(state, snapshot.asOf, snapshot.spend?.cash, LEGACY_USAGE_PROJECTION_VERSION), enumerable: false, writable: false });
  return snapshot;
}

/**
 * PURE aggregation — every input passed in, no filesystem/clock of its own (mirrors
 * account-usage.ts's `deriveAccountUsage`), so the whole thing is testable against a captured
 * line set. The real clock is supplied only at the route boundary below.
 */
export function deriveAnalyticsSnapshot(
  lines: ReadonlyArray<Record<string, unknown>>,
  nowIso: string,
  options: AnalyticsDeriveOptions = {},
): AnalyticsSnapshot {
  const accumulator = analyticsAccumulator();
  for (const line of lines) accumulateAnalyticsLine(accumulator, line);
  return snapshotFromAccumulator(accumulator, nowIso, options);
}

/** Fold an already-deduplicated stream without materialising its input. */
export async function deriveAnalyticsSnapshotFromStream(
  lines: AsyncIterable<Record<string, unknown>>,
  clock: Clock,
  signal?: AbortSignal,
  options: AnalyticsDeriveOptions = {},
): Promise<AnalyticsSnapshot> {
  const accumulator = analyticsAccumulator();
  for await (const line of lines) {
    signal?.throwIfAborted();
    accumulateAnalyticsLine(accumulator, line);
  }
  signal?.throwIfAborted();
  return snapshotFromAccumulator(accumulator, clock.iso(), options);
}

/**
 * Stream archive∪live into the aggregate the endpoint actually returns. Exact line replays are
 * held only for the same per-step window `rotateLedger` can carry into a later rotation; the
 * million-row corpus itself is never retained. Corrupt files remain best-effort through
 * `openLedgerUnion`, matching the former reader.
 */
export async function deriveAnalyticsSnapshotFromLedger(
  stateDir: string,
  clock: Clock,
  signal?: AbortSignal,
  options: AnalyticsDeriveOptions = {},
): Promise<AnalyticsSnapshot> {
  const acc = analyticsAccumulator();
  const source = checkpointSource(stateDir);
  if (source === undefined || (source.archives.length === 0 && source.live === null)) {
    acc.routingTelemetry.sourceUnavailableReason = "ledger-source-missing";
  }
  let unreadArchives = 0;
  let unreadLive = 0;
  for await (const line of openLedgerUnion(stateDir, {
    dedupeWindowPerStep: MAX_RETAINED_LINES_PER_STEP,
    signal,
    onUnreadArchive: () => { unreadArchives += 1; },
    onUnreadLive: () => { unreadLive += 1; },
    onMalformedRow: (finding) => recordBenchmarkSourceFinding(acc.routingTelemetry, finding),
  })) {
    signal?.throwIfAborted();
    accumulateAnalyticsLine(acc, line);
  }
  signal?.throwIfAborted();
  finishBenchmarkSourceQuality(acc.routingTelemetry, unreadArchives, unreadLive);
  return snapshotFromAccumulator(acc, clock.iso(), withJudgeLabels(stateDir, options));
}

function withJudgeLabels(stateDir: string, options: AnalyticsDeriveOptions): AnalyticsDeriveOptions {
  return { ...options, judgeLabels: options.judgeLabels ?? loadJudgeLabels(options.judgeLabelStore ?? fileJudgeLabelStore(stateDir)) };
}

function checkpointPath(stateDir: string): string {
  return join(stateDir, CHECKPOINT_FILENAME);
}

/** The last eight bytes of a gzip file: its own CRC-32 of the content and the content's length. */
function gzipContentCheck(path: string, size: number): string | undefined {
  if (!path.includes(".gz") || size < GZIP_TRAILER_BYTES) return undefined;
  const fd = openSync(path, "r");
  try {
    const trailer = Buffer.alloc(GZIP_TRAILER_BYTES);
    return readSync(fd, trailer, 0, GZIP_TRAILER_BYTES, size - GZIP_TRAILER_BYTES) === GZIP_TRAILER_BYTES ? trailer.toString("hex") : undefined;
  } finally {
    closeSync(fd);
  }
}

function checkpointSource(stateDir: string): AnalyticsCheckpointSource | undefined {
  try {
    const rotations = ledgerRotationEntries(readdirSync(stateDir), stateDir);
    const archives = rotations.map((entry) => {
      const stat = statSync(entry.path);
      const contentCheck = gzipContentCheck(entry.path, stat.size);
      return { name: basename(entry.path), size: stat.size, mtimeMs: stat.mtimeMs, ...(contentCheck !== undefined ? { contentCheck } : {}) };
    });
    const livePath = join(stateDir, LEDGER_FILENAME);
    const live = existsSync(livePath) ? statSync(livePath) : null;
    return {
      archives,
      live: live ? { size: live.size, mtimeMs: live.mtimeMs, ino: live.ino } : null,
      lastArchive: archives.at(-1)?.name ?? null,
      liveOffset: live?.size ?? 0,
    };
  } catch {
    // A missing or unreadable source manifest is an explicit non-resumable state; callers must
    // fall back to the full union rather than treating it as a healthy empty source.
    return undefined;
  }
}

/** The superseded store's names, plus the copies the cold index holds off the host (W1-T16507). */
function supersededArchiveNames(stateDir: string): Set<string> | undefined {
  const offHost = readLedgerColdSupersededNames(stateDir);
  try {
    return new Set([...readdirSync(join(stateDir, LEDGER_COLD_STORE_DIRNAME)), ...offHost]);
  } catch {
    // No cold store: a vanished archive is unexplained unless the index holds it, so the caller refuses to resume.
    return offHost.size > 0 ? offHost : undefined;
  }
}

/**
 * A merge may write its output over a source's own name, and copies that source into the cold store first. True when
 * such a copy is the very file `prior` describes: same name, size and content check. Its rows were read, and stay in
 * the merged files. A checkpoint from before the content check proves nothing, so it is refused as before.
 */
function mergeKeptCopyOf(stateDir: string, prior: AnalyticsArchiveIdentity, superseded: ReadonlySet<string>): boolean {
  if (prior.contentCheck === undefined) return false;
  for (let copy = 0, name = prior.name; superseded.has(name); copy += 1, name = `${prior.name}.${copy}`) {
    try {
      const path = join(stateDir, LEDGER_COLD_STORE_DIRNAME, name);
      const { size } = statSync(path);
      if (size === prior.size && gzipContentCheck(path, size) === prior.contentCheck) return true;
    } catch {
      // Reason: a copy that has left this host proves nothing here; the next copy, or the refusal, decides.
      continue;
    }
  }
  return false;
}

/** Why `previous` cannot resume against `current`. Compaction MOVES folded rotations to the cold store and
 *  names its output no later than its newest source, so `afterRotation` skips it; refusing that rescanned
 *  the whole corpus on every refresh, and each one timed out (2026-10-06). */
function checkpointSourceResumeRefusal(previous: AnalyticsCheckpointSource, current: AnalyticsCheckpointSource, stateDir: string): string | undefined {
  const last = previous.lastArchive;
  const unread = (name: string): boolean => last === null || name > last;
  if (current.live === null) {
    const same = previous.live === null && current.archives.length === previous.archives.length && current.archives.every((entry, index) => {
      const prior = previous.archives[index];
      return prior?.name === entry.name && prior.size === entry.size && prior.mtimeMs === entry.mtimeMs;
    });
    return same ? undefined : "live-missing";
  }
  const rotated = current.archives.some((entry) => unread(entry.name));
  if (previous.live !== null && current.live.size < previous.liveOffset && !rotated) return "live-truncated";
  const byName = new Map(current.archives.map((entry) => [entry.name, entry]));
  const missing: string[] = [];
  const rewritten: AnalyticsArchiveIdentity[] = [];
  for (const prior of previous.archives) {
    const entry = byName.get(prior.name);
    if (entry === undefined) missing.push(prior.name);
    else if (entry.size !== prior.size || entry.mtimeMs !== prior.mtimeMs) rewritten.push(prior);
  }
  if (missing.length === 0 && rewritten.length === 0) return undefined;
  const superseded = supersededArchiveNames(stateDir);
  if (rewritten.length > 0 && (superseded === undefined || !rewritten.every((prior) => mergeKeptCopyOf(stateDir, prior, superseded)))) return "archive-rewritten";
  if (superseded === undefined || !missing.every((name) => superseded.has(name))) return "archive-missing";
  // A compaction that consumed a rotation this fold never read put unread rows behind `afterRotation`.
  // A second copy of one name carries `.1`; it is the same archive, not a later one.
  if ([...superseded].some((name) => unread(name.replace(/\.gz\.\d+$/, ".gz")))) return "compaction-consumed-unread";
  return undefined;
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function carriedPrefixClaim(livePath: string): { bytes: number; sha256: string } | undefined {
  try {
    const carried = JSON.parse(readFileSync(`${livePath}${LEDGER_CARRIED_PREFIX_SUFFIX}`, "utf8")) as { bytes?: unknown; sha256?: unknown };
    return typeof carried.bytes === "number" && Number.isSafeInteger(carried.bytes) && carried.bytes > 0 && typeof carried.sha256 === "string"
      ? { bytes: carried.bytes, sha256: carried.sha256 } : undefined;
  } catch {
    // deliberate: no readable sidecar is the rotation's own "unknown prefix", which archives the whole file.
    return undefined;
  }
}

export function liveAnchor(stateDir: string, ino: number, offset: number): LiveAnchor | undefined {
  const livePath = join(stateDir, LEDGER_FILENAME);
  let fd: number;
  try {
    fd = openSync(livePath, "r");
  } catch {
    // deliberate: a live file gone since the read leaves no anchor, which the resume names as unanchored.
    return undefined;
  }
  try {
    if (fstatSync(fd).ino !== ino) return undefined;
    const read = (start: number, end: number): Buffer => {
      const bytes = Buffer.alloc(Math.max(0, end - start));
      return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, start));
    };
    const claim = carriedPrefixClaim(livePath);
    const prefixBytes = claim !== undefined && claim.bytes <= offset && sha256Hex(read(0, claim.bytes)) === claim.sha256 ? claim.bytes : 0;
    const tailStart = Math.max(prefixBytes, offset - LIVE_ANCHOR_TAIL_BYTES);
    const tail = read(tailStart, offset);
    if (tail.length !== offset - tailStart) return undefined;
    return {
      ino,
      prefixBytes,
      prefixSha256: prefixBytes > 0 ? claim!.sha256 : sha256Hex(Buffer.alloc(0)),
      tailBytes: tail.length,
      tailSha256: sha256Hex(tail),
    };
  } finally {
    closeSync(fd);
  }
}

/** A replaced live file's unread tail opens the first new rotation, at the offset less the carried prefix
 *  or (archived whole) at the offset, whichever the digests prove; the new live file then reads from 0. */
async function resumeLivePosition(previous: AnalyticsCheckpointSource, current: AnalyticsCheckpointSource, stateDir: string): Promise<LivePosition | string> {
  if (previous.live === null || current.live === null) return { liveStartOffset: 0 };
  const offset = previous.liveOffset;
  const last = previous.lastArchive;
  const rotations = current.archives.filter((entry) => last === null || entry.name > last);
  const anchor = previous.liveAnchor;
  if (anchor === undefined) {
    // A checkpoint written before the anchor existed: the old reading, only while nothing can have rotated.
    return rotations.length === 0 && current.live.size >= offset ? { liveStartOffset: offset } : "live-position-unanchored";
  }
  const livePath = join(stateDir, LEDGER_FILENAME);
  if (current.live.ino === anchor.ino) {
    const [tail] = await ledgerFileRangeDigests(livePath, "plain", [{ start: offset - anchor.tailBytes, end: offset }]);
    if (tail === anchor.tailSha256) return { liveStartOffset: offset };
  }
  const first = rotations[0];
  if (first === undefined) {
    // An empty delta archives nothing: only a fold that stopped at the end of the carried prefix lost nothing.
    return offset === anchor.prefixBytes ? { liveStartOffset: 0 } : "live-replaced-without-rotation";
  }
  const candidates = [
    { offset, prefix: anchor.prefixBytes > 0 },
    ...(anchor.prefixBytes > 0 ? [{ offset: offset - anchor.prefixBytes, prefix: false }] : []),
  ];
  const ranges = candidates.flatMap((candidate) => [
    { start: candidate.offset - anchor.tailBytes, end: candidate.offset },
    { start: 0, end: candidate.prefix ? anchor.prefixBytes : 0 },
  ]);
  const digests = await ledgerFileRangeDigests(join(stateDir, first.name), first.name.endsWith(".gz") ? "gzip" : "plain", ranges);
  const found = candidates.find((candidate, index) =>
    digests[2 * index] === anchor.tailSha256 && (!candidate.prefix || digests[2 * index + 1] === anchor.prefixSha256));
  return found === undefined ? "live-rotation-unreconciled" : { liveStartOffset: 0, rotationStart: { name: first.name, offset: found.offset } };
}

function resumeRefusal(prior: AnalyticsResumePoint | undefined, current: AnalyticsCheckpointSource | undefined, stateDir: string): string | undefined {
  if (prior === undefined) return "no-checkpoint";
  const state = prior.state;
  if (!(state.goalAccountingVersion === 1 && state.usage?.costAccountingVersion === 1 && state.usage?.cashAccountingVersion === 1 &&
    state.usage?.trialAccountingVersion === 1 && state.routingTelemetry?.benchmarkVersion === BENCHMARK_QUALITY_VERSION &&
    state.routingTelemetry.pricingVersion === 1)) return "checkpoint-version";
  if (state.runSequence === undefined || state.routingTelemetry.folded === undefined) return "checkpoint-predates-bounds";
  if (state.routingTelemetry.benchmarkCounters === undefined || !Array.isArray(state.routingTelemetry.malformedSources) ||
    (state.workIntegrityFold === undefined && !Array.isArray(state.workIntegrityRows)) ||
    (state.judgeCalibrationFold === undefined && !Array.isArray(state.judgeCalibrationRows)) ||
    (state.judgeCalibrationFold !== undefined && !Array.isArray(state.judgeCalibrationFold.typedAnswers)) ||
    (state.judgeCalibrationFold !== undefined && !Array.isArray(state.judgeCalibrationFold.outcomes))) return "checkpoint-incomplete";
  const terminals = state.breakdowns?.terminals;
  if (Array.isArray(terminals) && terminals.some((entry) => Array.isArray(entry) && typeof entry[1]?.endedBeforeWorker !== "boolean")) {
    return "checkpoint-predates-ended-before-worker";
  }
  if (!Array.isArray(state.routingTelemetry.servedStepUps) || !Array.isArray(state.routingTelemetry.pendingStepUps)) {
    return "checkpoint-predates-step-up-attribution";
  }
  if (current === undefined) return "source-unreadable";
  const last = prior.source.lastArchive;
  const liveMalformed = state.routingTelemetry.malformedSources.some(([, finding]) => finding.form === "live");
  if (liveMalformed && current.archives.some((entry) => last === null || entry.name > last)) return "live-malformed-rotated";
  return checkpointSourceResumeRefusal(prior.source, current, stateDir);
}

function serializeCheckpointState(acc: AnalyticsAccumulator): AnalyticsCheckpointState {
  return {
    goalObservations: acc.goalObservations,
    goalAccountingVersion: 1,
    invocationsByVerb: { ...acc.invocationsByVerb },
    invocationsMeasured: acc.invocationsMeasured,
    workersByLaneModel: [...acc.workersByKey.values()].map((bucket) => ({ ...bucket })),
    producedSpendUsd: acc.producedSpendUsd,
    unpricedSpendRows: acc.unpricedSpendRows,
    startsByRun: [...acc.startsByRun.entries()].map(([key, value]) => [key, { ...value }]),
    runSequence: acc.runSequence,
    foldedEndedBeforeWorker: acc.foldedEndedBeforeWorker,
    // An unflagged verdict stays a bare timestamp, exactly the legacy shape.
    verdictsByRun: [...acc.verdictsByRun.entries()].map(([key, value]): [string, number | { ts: number; endedBeforeWorker: boolean }] =>
      [key, value.endedBeforeWorker ? { ...value } : value.ts]),
    workerDurationsByLane: [...acc.workerDurationsByLane.entries()].map(([key, value]) => [key, { ...value }]),
    workerDurationsMeasured: acc.workerDurationsMeasured,
    tokensTotal: { ...acc.tokensTotal },
    routingTelemetry: {
      folded: structuredClone(acc.routingTelemetry.folded),
      benchmarkVersion: BENCHMARK_QUALITY_VERSION,
      pricingVersion: 1,
      benchmarkCounters: { ...acc.routingTelemetry.benchmarkCounters },
      malformedSources: [...acc.routingTelemetry.malformedSources.entries()].map(([path, finding]) => [path, { ...finding }]),
      taskTypesByRun: [...acc.routingTelemetry.taskTypesByRun.entries()],
      taskClassesByRun: [...acc.routingTelemetry.taskClassesByRun.entries()],
      risksByRun: [...acc.routingTelemetry.risksByRun.entries()],
      assignmentsById: [...acc.routingTelemetry.assignmentsById],
      attemptsByAssignmentId: [...acc.routingTelemetry.attemptsByAssignmentId],
      terminalsByAssignmentId: [...acc.routingTelemetry.terminalsByAssignmentId],
      pendingTerminalsByAssignmentId: [...acc.routingTelemetry.pendingTerminalsByAssignmentId],
      buckets: [...acc.routingTelemetry.bucketsByKey.values()].map((bucket) => ({
        ...bucket,
        fallbackReasons: [...bucket.fallbackReasons.entries()],
      })),
      days: [...acc.routingTelemetry.daysByDay.values()].map((day) => ({ ...day })),
      stepUps: [...acc.routingTelemetry.stepUpsByKey.values()].map((row) => ({ ...row })),
      servedStepUps: [...acc.routingTelemetry.servedStepUpsByArm.values()].map((row) => ({ ...row })),
      pendingStepUps: [...acc.routingTelemetry.pendingStepUpsByRun].map(([runId, steps]) => [runId, [...steps]]),
      preferenceOutcomes: [...acc.routingTelemetry.preferenceOutcomesByKey.values()].map((row) => ({ ...row })),
    },
    operatorAgentRows: { memory: acc.operatorAgentRows.memory.map((row) => ({ ...row })) },
    operatorAgentFolds: JSON.parse(JSON.stringify(acc.operatorAgentFolds)) as OperatorAgentFolds,
    history: {
      days: [...acc.checkpointHistory.days.entries()].map(([day, bucket]) => [day, { ...bucket, durationsMs: [...bucket.durationsMs],
        ...(bucket.completedTasks ? { completedTasks: bucket.completedTasks.map((entry) => ({ ...entry })) } : {}) }]),
      starts: [...acc.checkpointHistory.starts.entries()],
      assigned: [...acc.checkpointHistory.assigned],
      ...(acc.checkpointHistory.assignedFromStart ? {} : { assignedIncomplete: true as const }),
    },
    usage: JSON.parse(JSON.stringify(acc.usage)) as UsageTelemetryState,
    breakdowns: {
      foldedOutcomes: { ...acc.checkpointBreakdowns.foldedOutcomes },
      starts: [...acc.checkpointBreakdowns.starts],
      terminals: [...acc.checkpointBreakdowns.terminals.entries()].map(([key, value]) => [key, { ...value }]),
      startsWithoutRunId: acc.checkpointBreakdowns.startsWithoutRunId,
      terminalsWithoutRunId: acc.checkpointBreakdowns.terminalsWithoutRunId,
      workCategories: [...acc.checkpointBreakdowns.workCategories.entries()],
    },
    workIntegrityFold: workIntegrityFoldToJson(acc.workIntegrity),
    judgeCalibrationFold: judgeVerdictFoldToJson(acc.judgeCalibration),
  };
}

function hydrateCheckpointState(state: AnalyticsCheckpointState): AnalyticsAccumulator {
  const acc = analyticsAccumulator();
  acc.invocationsByVerb = { ...state.invocationsByVerb };
  acc.invocationsMeasured = state.invocationsMeasured;
  for (const bucket of state.workersByLaneModel) acc.workersByKey.set(`${bucket.lane}\0${bucket.model}`, { ...bucket });
  acc.goalObservations = state.goalObservations;
  acc.producedSpendUsd = state.producedSpendUsd;
  acc.unpricedSpendRows = state.unpricedSpendRows;
  for (const [key, value] of state.startsByRun) acc.startsByRun.set(key, { ...value, order: value.order ?? acc.runSequence++ });
  acc.runSequence = state.runSequence ?? acc.runSequence;
  acc.foldedEndedBeforeWorker = state.foldedEndedBeforeWorker ?? 0;
  for (const [key, value] of state.verdictsByRun) {
    acc.verdictsByRun.set(key, typeof value === "number" ? { ts: value, endedBeforeWorker: false } : { ts: value.ts, endedBeforeWorker: value.endedBeforeWorker });
  }
  for (const [key, value] of state.workerDurationsByLane) acc.workerDurationsByLane.set(key, { ...value });
  acc.workerDurationsMeasured = state.workerDurationsMeasured;
  acc.tokensTotal = { ...state.tokensTotal };
  acc.routingTelemetry.taskTypesByRun = new Map(state.routingTelemetry.taskTypesByRun);
  if (state.routingTelemetry.folded) acc.routingTelemetry.folded = structuredClone(state.routingTelemetry.folded);
  acc.routingTelemetry.taskClassesByRun = new Map(state.routingTelemetry.taskClassesByRun ?? []);
  acc.routingTelemetry.risksByRun = new Map(state.routingTelemetry.risksByRun ?? []);
  acc.routingTelemetry.benchmarkCounters = { ...acc.routingTelemetry.benchmarkCounters, ...state.routingTelemetry.benchmarkCounters };
  acc.routingTelemetry.malformedSources = new Map((state.routingTelemetry.malformedSources ?? []).map(([path, finding]) => [path, { ...finding }]));
  acc.routingTelemetry.assignmentsById = new Map(state.routingTelemetry.assignmentsById);
  acc.routingTelemetry.attemptsByAssignmentId = new Map(state.routingTelemetry.attemptsByAssignmentId ?? []);
  acc.routingTelemetry.terminalsByAssignmentId = new Map(state.routingTelemetry.terminalsByAssignmentId);
  acc.routingTelemetry.pendingTerminalsByAssignmentId = new Map(state.routingTelemetry.pendingTerminalsByAssignmentId);
  for (const bucket of state.routingTelemetry.buckets) {
    const restored = { ...bucket, fallbackReasons: new Map(bucket.fallbackReasons) };
    restoreRoutingNotional(restored);
    acc.routingTelemetry.bucketsByKey.set(
      [bucket.provider, bucket.assignedModel, bucket.taskType, bucket.routingRule].join("\0"),
      restored,
    );
  }
  for (const day of state.routingTelemetry.days) {
    const restored = { ...day };
    restoreRoutingNotional(restored);
    acc.routingTelemetry.daysByDay.set(day.day, restored);
  }
  for (const row of state.routingTelemetry.stepUps ?? []) {
    acc.routingTelemetry.stepUpsByKey.set(`${row.step}\0${row.model}`, { ...row });
  }
  for (const row of state.routingTelemetry.servedStepUps ?? []) {
    acc.routingTelemetry.servedStepUpsByArm.set([row.step, row.provider, row.model].join("\0"), { ...row });
  }
  for (const [runId, steps] of state.routingTelemetry.pendingStepUps ?? []) {
    acc.routingTelemetry.pendingStepUpsByRun.set(runId, [...steps]);
  }
  for (const row of state.routingTelemetry.preferenceOutcomes ?? []) {
    const key = [row.preferredProvider, row.selectedProvider, row.selectedModel, row.outcome, row.reason ?? ""].join("\0");
    acc.routingTelemetry.preferenceOutcomesByKey.set(key, { ...row });
  }
  acc.operatorAgentRows = { memory: (state.operatorAgentRows.memory ?? []).map((row) => ({ ...row })) };
  if (state.operatorAgentFolds !== undefined) acc.operatorAgentFolds = JSON.parse(JSON.stringify(state.operatorAgentFolds)) as OperatorAgentFolds;
  else {
    for (const row of state.operatorAgentRows.proof ?? []) foldOperatorAgentProofRow(acc.operatorAgentFolds.proof, row);
    for (const row of state.operatorAgentRows.decisions ?? []) foldOperatorDecisionRow(acc.operatorAgentFolds.decisions, row);
    for (const row of state.operatorAgentRows.capacity ?? []) foldOperatorAgentCapacityRow(acc.operatorAgentFolds.capacity, row);
  }
  acc.checkpointHistory.days = new Map(state.history.days.map(([day, bucket]) => [day, { ...bucket, durationsMs: [...bucket.durationsMs],
    ...(bucket.completedTasks ? { completedTasks: bucket.completedTasks.map((entry) => ({ ...entry })) } : {}) }]));
  acc.checkpointHistory.starts = new Map(state.history.starts);
  acc.checkpointHistory.assigned = new Set(state.history.assigned ?? []);
  acc.checkpointHistory.assignedFromStart = state.history.assigned !== undefined && state.history.assignedIncomplete !== true;
  acc.usage = JSON.parse(JSON.stringify(state.usage ?? usageTelemetryState())) as UsageTelemetryState;
  acc.checkpointBreakdowns.starts = new Set(state.breakdowns.starts);
  acc.checkpointBreakdowns.foldedOutcomes = { ...state.breakdowns.foldedOutcomes };
  acc.checkpointBreakdowns.terminals = new Map(state.breakdowns.terminals.map(([key, value]) => [
    key, { ...value, endedBeforeWorker: value.endedBeforeWorker! },
  ]));
  acc.checkpointBreakdowns.startsWithoutRunId = state.breakdowns.startsWithoutRunId;
  acc.checkpointBreakdowns.terminalsWithoutRunId = state.breakdowns.terminalsWithoutRunId;
  acc.checkpointBreakdowns.workCategories = new Map(state.breakdowns.workCategories);
  if (state.workIntegrityFold !== undefined) acc.workIntegrity = workIntegrityFoldFromJson(state.workIntegrityFold);
  else for (const row of state.workIntegrityRows ?? []) foldWorkIntegrityRow(acc.workIntegrity, row);
  if (state.judgeCalibrationFold !== undefined) acc.judgeCalibration = judgeVerdictFoldFromJson(state.judgeCalibrationFold);
  else for (const row of state.judgeCalibrationRows ?? []) foldJudgeVerdictRow(acc.judgeCalibration, row);
  acc.checkpointHydrated = true;
  return acc;
}

function validCheckpoint(value: unknown): value is AnalyticsCheckpoint {
  if (!value || typeof value !== "object") return false;
  const checkpoint = value as Partial<AnalyticsCheckpoint>;
  return checkpoint.version === CHECKPOINT_VERSION && checkpoint.source !== undefined && checkpoint.state !== undefined && checkpoint.snapshot !== undefined && Array.isArray(checkpoint.tail);
}

/** Non-enumerable snapshot fields by owner: JSON.stringify drops them, so the checkpoint carries them. */
type HiddenSnapshotFields = { top: Record<string, unknown>; routingTelemetry: Record<string, unknown> };

function hiddenFields(owner: object | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (owner === undefined) return out;
  for (const name of Object.getOwnPropertyNames(owner)) {
    if (!Object.prototype.propertyIsEnumerable.call(owner, name)) out[name] = (owner as Record<string, unknown>)[name];
  }
  return out;
}

function restoreHiddenFields(owner: object | undefined, fields: Record<string, unknown> | undefined): void {
  if (owner === undefined || fields === undefined) return;
  // Configurable so the boot path can still re-attach the usage projection it recomputes from state.
  for (const [name, value] of Object.entries(fields)) {
    Object.defineProperty(owner, name, { value, enumerable: false, writable: false, configurable: true });
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // A missing or malformed file is no prior cache: the next refresh performs the full union.
    return undefined;
  }
}

export function readAnalyticsCheckpoint(stateDir: string): AnalyticsCheckpoint | undefined {
  const parsed = readJson(checkpointPath(stateDir));
  if (!validCheckpoint(parsed)) return undefined;
  const carried = parsed as AnalyticsCheckpoint & { snapshotHidden?: HiddenSnapshotFields };
  restoreHiddenFields(carried.snapshot, carried.snapshotHidden?.top);
  restoreHiddenFields(carried.snapshot.routingTelemetry, carried.snapshotHidden?.routingTelemetry);
  for (const bucket of carried.snapshot.routingTelemetry?.buckets ?? []) restoreRoutingNotional(bucket);
  for (const day of carried.snapshot.routingTelemetry?.daily ?? []) restoreRoutingNotional(day);
  delete carried.snapshotHidden;
  return carried;
}

function temporaryPath(target: string): string {
  return `${target}.tmp-${process.pid}`;
}

/**
 * How many list entries one part of a saved file holds, and how many characters are gathered before a write.
 * W1-T19470: MEASURED 2026-12-27 on core: the last three seconds of a new server's first refresh added 679 MiB, while the
 * 213 MiB checkpoint was made as one text and then copied to bytes. The file is the same to the byte.
 */
const JSON_PART_ENTRIES = 2_000;
const JSON_PART_CHARS = 1 << 20;

/** The text of `JSON.stringify(value)` for plain data, in parts: long lists and the objects around them are never one string. */
function* jsonParts(value: unknown): Generator<string> {
  if (Array.isArray(value) && value.length > JSON_PART_ENTRIES) {
    for (let at = 0; at < value.length; at += JSON_PART_ENTRIES) {
      yield (at === 0 ? "[" : ",") + JSON.stringify(value.slice(at, at + JSON_PART_ENTRIES)).slice(1, -1);
    }
    yield "]";
  } else if (typeof value === "object" && value !== null && !Array.isArray(value) && typeof (value as { toJSON?: unknown }).toJSON !== "function") {
    let open = "{";
    for (const [key, field] of Object.entries(value)) {
      if (field === undefined || typeof field === "function" || typeof field === "symbol") continue;
      yield `${open}${JSON.stringify(key)}:`;
      yield* jsonParts(field);
      open = ",";
    }
    yield open === "{" ? "{}" : "}";
  } else yield JSON.stringify(value);
}

function writeJsonInParts(path: string, value: unknown): void {
  const file = openSync(path, "w");
  try {
    let gathered = "";
    for (const part of jsonParts(value)) {
      gathered += part;
      if (gathered.length < JSON_PART_CHARS) continue;
      writeFileSync(file, gathered);
      gathered = "";
    }
    writeFileSync(file, gathered);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

/** True once `target` holds `value`. */
function writeJsonAtomic(target: string, value: unknown): boolean {
  const temporary = temporaryPath(target);
  try {
    writeJsonInParts(temporary, value);
    renameSync(temporary, target);
    return true;
  } catch {
    try { if (existsSync(temporary)) renameSync(temporary, `${temporary}.discarded`); } catch { /* best effort cleanup */ }
    return false;
  }
}

function checkpointCollectionCounts(value: unknown, path = "", counts: Record<string, number> = {}): Record<string, number> {
  if (Array.isArray(value)) counts[path] = value.length;
  else if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    counts[path || "checkpoint"] = entries.length;
    for (const [key, field] of entries) checkpointCollectionCounts(field, path ? `${path}.${key}` : key, counts);
  }
  return counts;
}

export function writeAnalyticsCheckpoint(stateDir: string, checkpoint: AnalyticsCheckpoint): void {
  const started = performance.now();
  const snapshotHidden: HiddenSnapshotFields = {
    top: hiddenFields(checkpoint.snapshot),
    routingTelemetry: hiddenFields(checkpoint.snapshot.routingTelemetry),
  };
  const saved = { ...checkpoint, snapshotHidden };
  const collections = checkpointCollectionCounts(saved);
  if (!writeJsonAtomic(checkpointPath(stateDir), saved)) return;
  const bytes = statSync(checkpointPath(stateDir)).size;
  const durationMs = performance.now() - started;
  appendLedger(join(stateDir, LEDGER_FILENAME), {
    run_id: "analytics", task_id: "SERVE", step: "analytics.checkpoint_written",
    bytes, duration_ms: durationMs, collections, thread_id: threadId,
  });
  writeBootSnapshot(stateDir, checkpoint);
}

interface SavedBootSnapshot {
  version: number;
  usageVersions: readonly string[];
  /** The checkpoint file this was made from; any other one is read itself. */
  of: { size: number; mtimeMs: number };
  wire: WireSnapshot;
}
const BOOT_USAGE_VERSIONS: readonly string[] = [USAGE_PROJECTION_VERSION, LEGACY_USAGE_PROJECTION_VERSION];

function savedCheckpointIdentity(stateDir: string): SavedBootSnapshot["of"] | undefined {
  const stat = statSync(checkpointPath(stateDir), { throwIfNoEntry: false });
  return stat === undefined ? undefined : { size: stat.size, mtimeMs: stat.mtimeMs };
}

function writeBootSnapshot(stateDir: string, checkpoint: AnalyticsCheckpoint): void {
  const of = savedCheckpointIdentity(stateDir);
  // A copy: the boot projection redefines fields that the live snapshot already serves.
  const { snapshot } = checkpoint;
  const copy = fromWire({ snapshot: { ...snapshot, ...(snapshot.routingTelemetry && { routingTelemetry: { ...snapshot.routingTelemetry } }) }, hidden: toWire(snapshot).hidden });
  const booted = bootSnapshot({ ...checkpoint, snapshot: copy });
  if (of === undefined || booted === undefined) return;
  writeJsonAtomic(join(stateDir, BOOT_FILENAME), { version: CHECKPOINT_VERSION, usageVersions: BOOT_USAGE_VERSIONS, of, wire: toWire(booted) } satisfies SavedBootSnapshot);
}

/**
 * W1-T19399: the snapshot a boot serves until its first refresh. MEASURED 2026-12-27 on core: the checkpoint is 210 MiB,
 * and a boot parsed all of it on its main thread for a snapshot of a few MiB, while the server it replaces still ran.
 * The small file answers only for the exact checkpoint file it names; without one the checkpoint is read as before.
 */
function readBootSnapshot(stateDir: string): AnalyticsSnapshot | undefined {
  const saved = readJson(join(stateDir, BOOT_FILENAME)) as Partial<SavedBootSnapshot> | undefined;
  const of = savedCheckpointIdentity(stateDir);
  if (of === undefined || saved?.version !== CHECKPOINT_VERSION || saved.wire?.snapshot === undefined || saved.of?.size !== of.size ||
    saved.of.mtimeMs !== of.mtimeMs || JSON.stringify(saved.usageVersions) !== JSON.stringify(BOOT_USAGE_VERSIONS)) {
    return bootSnapshot(readAnalyticsCheckpoint(stateDir));
  }
  return fromWire(saved.wire);
}

function progressPath(stateDir: string): string {
  return join(stateDir, PROGRESS_FILENAME);
}

export function readAnalyticsProgress(stateDir: string): AnalyticsResumePoint | undefined {
  const parsed = readJson(progressPath(stateDir)) as Partial<AnalyticsResumePoint> | undefined;
  return parsed?.version === CHECKPOINT_VERSION && parsed.source !== undefined && parsed.state !== undefined && Array.isArray(parsed.tail)
    ? parsed as AnalyticsResumePoint
    : undefined;
}

export function writeAnalyticsProgress(stateDir: string, progress: AnalyticsResumePoint): void {
  writeJsonAtomic(progressPath(stateDir), progress);
}

function clearAnalyticsProgress(stateDir: string): void {
  rmSync(progressPath(stateDir), { force: true });
}

function appendCheckpointTail(
  seed: readonly { step: string; fingerprint: string }[] | undefined,
  accepted: Array<{ step: string; fingerprint: string }>,
): Array<{ step: string; fingerprint: string }> {
  const byStep = new Map<string, string[]>();
  for (const row of [...(seed ?? []), ...accepted]) {
    const values = byStep.get(row.step) ?? [];
    if (!values.includes(row.fingerprint)) values.push(row.fingerprint);
    if (values.length > MAX_RETAINED_LINES_PER_STEP) values.splice(0, values.length - MAX_RETAINED_LINES_PER_STEP);
    byStep.set(row.step, values);
  }
  return [...byStep.entries()].flatMap(([step, values]) => values.map((fingerprint) => ({ step, fingerprint })));
}

export interface AnalyticsSnapshotReadResult {
  snapshot: AnalyticsSnapshot;
  checkpoint: AnalyticsCheckpoint;
  scan?: AnalyticsScanReport;
}

export interface AnalyticsPartialReadResult {
  progress: AnalyticsResumePoint;
  scan: AnalyticsScanReport;
}

export async function deriveAnalyticsSnapshotFromCheckpointedLedger(
  stateDir: string,
  clock: Clock,
  signal?: AbortSignal,
  priorCheckpoint?: AnalyticsCheckpoint,
  options: AnalyticsDeriveOptions = {},
): Promise<AnalyticsSnapshotReadResult> {
  return await scanAnalyticsLedger(stateDir, clock, signal, priorCheckpoint, { ...options, yieldAtMs: undefined }) as AnalyticsSnapshotReadResult;
}

/** Archive names sort by their cut time; no archive read yet sorts last. */
function newestFirst(a: string | null, b: string | null): number {
  const left = a ?? "", right = b ?? "";
  return left === right ? 0 : left > right ? -1 : 1;
}

/** Fold the union from the persisted progress or checkpoint that has read furthest, else from the first rotation. Past `yieldAtMs`
 *  it stops on a rotation boundary and returns the partial fold, so a corpus too large for one refresh
 *  is folded across several instead of restarted by each. */
export async function scanAnalyticsLedger(
  stateDir: string,
  clock: Clock,
  signal?: AbortSignal,
  priorCheckpoint?: AnalyticsCheckpoint,
  options: AnalyticsDeriveOptions = {},
): Promise<AnalyticsSnapshotReadResult | AnalyticsPartialReadResult> {
  const currentSource = checkpointSource(stateDir);
  const positionOf = async (point: AnalyticsResumePoint | undefined): Promise<LivePosition | string> => {
    const refused = resumeRefusal(point, currentSource, stateDir);
    return refused ?? await resumeLivePosition(point!.source, currentSource!, stateDir);
  };
  const progressPosition = options.progress === undefined ? undefined : await positionOf(options.progress);
  const checkpointPosition = await positionOf(priorCheckpoint);
  const progressRefused = typeof progressPosition === "string" ? progressPosition : undefined;
  const checkpointRefused = typeof checkpointPosition === "string" ? checkpointPosition : undefined;
  const saved = checkpointRefused === undefined ? undefined : options.savedCheckpoint?.();
  const savedPosition = saved === undefined ? undefined : await positionOf(saved);
  const candidates: Array<{ point: AnalyticsResumePoint; mode: "continue" | "resume"; position: LivePosition }> = [];
  if (priorCheckpoint !== undefined && typeof checkpointPosition === "object") candidates.push({ point: priorCheckpoint, mode: "resume", position: checkpointPosition });
  if (saved !== undefined && typeof savedPosition === "object") candidates.push({ point: saved, mode: "resume", position: savedPosition });
  if (options.progress !== undefined && typeof progressPosition === "object") candidates.push({ point: options.progress, mode: "continue", position: progressPosition });
  // The one with the least left to read first. MEASURED 2026-12-27 on core: an unfinished read always went first, so two
  // servers read some 560 archives again beside a checkpoint that lacked about fifteen. At one archive a checkpoint
  // wins: it has read the live file too.
  candidates.sort((a, b) => newestFirst(a.point.source.lastArchive, b.point.source.lastArchive));
  let hydrated: AnalyticsAccumulator | undefined;
  let resumePoint: AnalyticsResumePoint | undefined;
  let position: LivePosition = { liveStartOffset: 0 };
  let mode: AnalyticsScanReport["mode"] = "full";
  let corrupt = false;
  for (const candidate of candidates) {
    try {
      hydrated = hydrateCheckpointState(candidate.point.state);
      resumePoint = candidate.point;
      position = candidate.position;
      mode = candidate.mode;
      break;
    } catch {
      // JSON shape validation is intentionally shallow so future checkpoint fields can be added
      // without making older readers reject the file. A structurally corrupt state must still
      // fail closed into the next candidate or the full union scan rather than strand the cache.
      corrupt = true;
    }
  }
  const acc = hydrated ?? analyticsAccumulator();
  const reason = mode === "resume" && resumePoint !== saved ? undefined : checkpointRefused ?? (corrupt ? "checkpoint-corrupt" : undefined);
  if (currentSource === undefined || (currentSource.archives.length === 0 && currentSource.live === null)) {
    acc.routingTelemetry.sourceUnavailableReason = "ledger-source-missing";
  }
  const lastArchive = resumePoint?.source.lastArchive ?? null;
  const rotationsPending = (currentSource?.archives ?? []).filter((entry) => lastArchive === null || entry.name > lastArchive).length;
  // Only the newest window per step seeds a resume; a fingerprint per row held ~700 MB on 4.0M rows.
  const acceptedByStep = new Map<string, string[]>();
  let unreadArchives = resumePoint?.unreadRotations ?? 0;
  let unreadLive = 0;
  let tornLiveStartOffset: number | undefined;
  let liveRead: { ino?: number; endOffset: number } | undefined;
  let rotationsRead = 0;
  let stoppedAfter: string | undefined;
  const union = openLedgerUnion(stateDir, {
    dedupeWindowPerStep: MAX_RETAINED_LINES_PER_STEP,
    signal,
    ...(lastArchive !== null ? { afterRotation: lastArchive } : {}),
    ...(resumePoint ? { liveStartOffset: position.liveStartOffset, dedupeSeed: resumePoint.tail } : {}),
    ...(position.rotationStart !== undefined ? { rotationStartOffset: position.rotationStart } : {}),
    onLiveRead: (read) => { liveRead = read; },
    onUnreadArchive: () => { unreadArchives += 1; },
    onUnreadLive: () => { unreadLive += 1; },
    onMalformedRow: (finding) => {
      recordBenchmarkSourceFinding(acc.routingTelemetry, finding);
      if (finding.kind === "live-torn-tail" && finding.resumeOffset !== undefined) {
        tornLiveStartOffset = tornLiveStartOffset === undefined
          ? finding.resumeOffset : Math.min(tornLiveStartOffset, finding.resumeOffset);
      }
    },
    onAcceptedRecord: (row, raw, fingerprint) => {
      const step = str(row.step);
      if (!step) return;
      const window = acceptedByStep.get(step) ?? [];
      if (window.length === 0) acceptedByStep.set(step, window);
      window.push(fingerprint ?? fingerprintLedgerLine(raw));
      if (window.length >= 2 * MAX_RETAINED_LINES_PER_STEP) window.splice(0, window.length - MAX_RETAINED_LINES_PER_STEP);
    },
    stopAfterRotation: (path) => {
      rotationsRead += 1;
      if (options.yieldAtMs === undefined || clock.now() < options.yieldAtMs) return false;
      stoppedAfter = basename(path);
      return true;
    },
  });
  for await (const line of union) {
    signal?.throwIfAborted();
    accumulateAnalyticsLine(acc, line);
  }
  signal?.throwIfAborted();
  const accepted = [...acceptedByStep.entries()].flatMap(([step, window]) =>
    window.slice(-MAX_RETAINED_LINES_PER_STEP).map((fingerprint) => ({ step, fingerprint })));
  const scan: AnalyticsScanReport = {
    mode,
    ...(reason !== undefined ? { reason } : {}),
    ...(progressRefused !== undefined ? { progressRefused } : {}),
    rotationsRead,
    rotationsRemaining: Math.max(0, rotationsPending - rotationsRead),
  };
  const tail = appendCheckpointTail(resumePoint?.tail, accepted);
  if (stoppedAfter !== undefined && currentSource !== undefined) {
    // Folded through `stoppedAfter`, live unread: the next leg resumes as from a checkpoint taken then.
    const through = stoppedAfter;
    const archives = currentSource.archives.filter((entry) => entry.name <= through);
    return {
      progress: {
        version: CHECKPOINT_VERSION,
        source: { archives, live: null, lastArchive: through, liveOffset: 0 },
        tail,
        state: serializeCheckpointState(acc),
        ...(unreadArchives > 0 ? { unreadRotations: unreadArchives } : {}),
      },
      scan,
    };
  }
  finishBenchmarkSourceQuality(acc.routingTelemetry, unreadArchives, unreadLive);
  boundCheckpointState(acc, clock.iso());
  const snapshot = snapshotFromAccumulator(acc, clock.iso(), withJudgeLabels(stateDir, options));
  // The rotations listed BEFORE the read and the live bytes it consumed: anything landing later is unread.
  const source: AnalyticsCheckpointSource = currentSource === undefined
    ? { archives: [], live: null, lastArchive: null, liveOffset: 0 }
    : { ...currentSource, liveOffset: liveRead?.endOffset ?? 0 };
  if (tornLiveStartOffset !== undefined) source.liveOffset = Math.min(source.liveOffset, tornLiveStartOffset);
  const anchor = liveRead?.ino === undefined ? undefined : liveAnchor(stateDir, liveRead.ino, source.liveOffset);
  if (anchor !== undefined) source.liveAnchor = anchor;
  const checkpoint: AnalyticsCheckpoint = {
    version: CHECKPOINT_VERSION,
    source,
    tail,
    state: serializeCheckpointState(acc),
    snapshot,
  };
  return { snapshot, checkpoint, scan };
}

/** One unref'ed timeout owned by the analytics cache. A wrapper rather than Node's concrete
 * Timeout type keeps the scheduler deterministic in tests and gives cancellation one method. */
export interface AnalyticsTimer {
  unref(): void;
  cancel(): void;
}

export type AnalyticsSnapshotReader = (
  stateDir: string,
  clock: Clock,
  signal: AbortSignal,
  priorCheckpoint?: AnalyticsCheckpoint,
  scan?: Pick<AnalyticsDeriveOptions, "progress" | "yieldAtMs" | "savedCheckpoint">,
) => AnalyticsReaderResult | Promise<AnalyticsReaderResult>;

type AnalyticsReaderResult = AnalyticsSnapshot | AnalyticsSnapshotReadResult | AnalyticsPartialReadResult;

function scanFields(scan: AnalyticsScanReport | undefined): Record<string, unknown> {
  if (scan === undefined) return {};
  return {
    scan_mode: scan.mode,
    ...(scan.reason !== undefined ? { scan_reason: scan.reason } : {}),
    ...(scan.progressRefused !== undefined ? { progress_refused: scan.progressRefused } : {}),
    rotations_read: scan.rotationsRead,
    rotations_remaining: scan.rotationsRemaining,
  };
}

export interface AnalyticsSnapshotCacheDeps {
  stateDir: string;
  readSnapshot?: AnalyticsSnapshotReader;
  clock?: Clock;
  refreshIntervalMs?: number;
  refreshTimeoutMs?: number;
  schedule?: (callback: () => void, delayMs: number) => AnalyticsTimer;
  log?: (step: string, extra?: Record<string, unknown>) => void;
  /** W1-T13685: fold, snapshot and persist on a worker thread; this thread receives only each finished snapshot.
   *  Ignored with an injected `readSnapshot`, which always runs here. */
  offThread?: boolean;
  /** W1-T13685 test seam: the worker's module URL; absent, this module. */
  workerUrl?: URL;
}

/** One process-owned analytics value and its lifecycle. `refresh` is public for deterministic
 * tests and diagnostics; HTTP handlers receive only `current`, so a request cannot start or join
 * work by construction. */
export interface AnalyticsSnapshotCache {
  current(): AnalyticsSnapshot;
  refresh(): Promise<void>;
  start(): void;
  stop(): void;
  shed(): void;
  restore(reason: string): Promise<void>;
  /** W1-T19390: stops a running refresh and starts none until {@link resume}: a server being replaced shares its memory limit with its successor. */
  pause(): void;
  /** Ends a {@link pause}: a refresh it stopped or held back starts now, a scheduled one when it was due. */
  resume(): void;
}

function freezeAnalyticsSnapshot(value: AnalyticsSnapshot): AnalyticsSnapshot {
  if (!value.operatorAgentMemory) {
    Object.defineProperty(value, "operatorAgentMemory", {
      value: { state: value.asOf === null ? "cold" : "ready", asOf: value.asOf, rows: [] },
      enumerable: false,
      writable: false,
    });
  }
  if (!value.benchmarkEvidence) {
    Object.defineProperty(value, "benchmarkEvidence", {
      value: unavailableBenchmarkEvidence("quality-projection-refresh-pending"),
      enumerable: false,
      writable: false,
    });
  }
  Object.freeze(value.invocationsByVerb);
  for (const bucket of value.workersByLaneModel) Object.freeze(bucket);
  Object.freeze(value.workersByLaneModel);
  for (const entry of value.taskDurationsMs) Object.freeze(entry);
  Object.freeze(value.taskDurationsMs);
  for (const series of value.timeSeries) {
    for (const point of series.points) Object.freeze(point);
    Object.freeze(series.points);
    Object.freeze(series);
  }
  Object.freeze(value.timeSeries);
  for (const dimension of value.dimensions) {
    for (const bucket of dimension.buckets) Object.freeze(bucket);
    Object.freeze(dimension.buckets);
    Object.freeze(dimension);
  }
  Object.freeze(value.dimensions);
  for (const row of value.drilldowns) Object.freeze(row);
  Object.freeze(value.drilldowns);
  for (const bucket of value.workerDurationsByLane) Object.freeze(bucket);
  Object.freeze(value.workerDurationsByLane);
  for (const metric of value.consoleV1.metrics) Object.freeze(metric);
  Object.freeze(value.consoleV1.metrics);
  Object.freeze(value.consoleV1.operatorAgent.proof.unmeasurable);
  Object.freeze(value.consoleV1.operatorAgent.proof);
  for (const item of value.consoleV1.operatorAgent.outcomes.classes) {
    Object.freeze(item.taskIds);
    Object.freeze(item);
  }
  for (const item of value.consoleV1.operatorAgent.outcomes.unmeasurable) Object.freeze(item);
  Object.freeze(value.consoleV1.operatorAgent.outcomes.classes);
  Object.freeze(value.consoleV1.operatorAgent.outcomes.unmeasurable);
  Object.freeze(value.consoleV1.operatorAgent.outcomes.unmeasurableByCause);
  Object.freeze(value.consoleV1.operatorAgent.outcomes.policy);
  Object.freeze(value.consoleV1.operatorAgent.outcomes);
  for (const item of value.consoleV1.operatorAgent.decisions.explicitDecisions) Object.freeze(item);
  for (const item of value.consoleV1.operatorAgent.decisions.automaticMergeEvents) Object.freeze(item);
  for (const item of value.consoleV1.operatorAgent.decisions.classes) {
    Object.freeze(item.taskIds);
    Object.freeze(item.actorIds);
    Object.freeze(item);
  }
  for (const item of value.consoleV1.operatorAgent.decisions.unmeasurable) Object.freeze(item);
  Object.freeze(value.consoleV1.operatorAgent.decisions.explicitDecisions);
  Object.freeze(value.consoleV1.operatorAgent.decisions.automaticMergeEvents);
  Object.freeze(value.consoleV1.operatorAgent.decisions.classes);
  Object.freeze(value.consoleV1.operatorAgent.decisions.unmeasurable);
  for (const item of value.consoleV1.operatorAgent.capacity.measurements) Object.freeze(item);
  for (const item of value.consoleV1.operatorAgent.capacity.unavailable) Object.freeze(item.missing);
  for (const item of value.consoleV1.operatorAgent.capacity.unavailable) Object.freeze(item);
  Object.freeze(value.consoleV1.operatorAgent.capacity.measurements);
  Object.freeze(value.consoleV1.operatorAgent.capacity.unavailable);
  Object.freeze(value.consoleV1.operatorAgent.capacity);
  Object.freeze(value.consoleV1.operatorAgent);
  Object.freeze(value.consoleV1);
  Object.freeze(value.queue.pending);
  Object.freeze(value.queue.trend);
  Object.freeze(value.queue);
  Object.freeze(value.provider.allowance.remaining);
  Object.freeze(value.provider.allowance.trend);
  Object.freeze(value.provider.allowance);
  // Guarded: a snapshot restored from a checkpoint written before W1-T4024 carries neither field.
  if (value.provider.accounts) {
    for (const account of value.provider.accounts.accounts) {
      for (const window of account.windows) Object.freeze(window);
      Object.freeze(account.windows);
      Object.freeze(account);
    }
    Object.freeze(value.provider.accounts.accounts);
    Object.freeze(value.provider.accounts);
  }
  Object.freeze(value.provider);
  if (value.spend?.cash) {
    for (const window of value.spend.cash.windows) Object.freeze(window);
    Object.freeze(value.spend.cash.windows);
    Object.freeze(value.spend.cash);
    Object.freeze(value.spend);
  }
  // Additive W1-T4062 fields: checkpoints written before this projection existed remain valid
  // and receive an explicit empty projection rather than failing cache boot.
  value.routingTelemetry.stepUps ??= { total: 0, byStep: [], byTargetModel: [], byServedArm: [] };
  value.routingTelemetry.stepUps.byServedArm ??= [];
  value.routingTelemetry.preferenceOutcomes ??= [];
  for (const row of value.routingTelemetry.stepUps.byStep) Object.freeze(row);
  for (const row of value.routingTelemetry.stepUps.byTargetModel) Object.freeze(row);
  Object.freeze(value.routingTelemetry.stepUps.byStep);
  Object.freeze(value.routingTelemetry.stepUps.byTargetModel);
  for (const row of value.routingTelemetry.stepUps.byServedArm) Object.freeze(row);
  Object.freeze(value.routingTelemetry.stepUps.byServedArm);
  Object.freeze(value.routingTelemetry.stepUps);
  for (const row of value.routingTelemetry.preferenceOutcomes) Object.freeze(row);
  Object.freeze(value.routingTelemetry.preferenceOutcomes);
  for (const bucket of value.routingTelemetry.buckets) {
    for (const reason of bucket.fallbackReasons) Object.freeze(reason);
    Object.freeze(bucket.fallbackReasons);
    Object.freeze(bucket);
  }
  Object.freeze(value.routingTelemetry.buckets);
  for (const day of value.routingTelemetry.daily) Object.freeze(day);
  Object.freeze(value.routingTelemetry.daily);
  Object.freeze(value.routingTelemetry);
  for (const field of Object.values(value.benchmarkEvidence.coverage)) Object.freeze(field);
  Object.freeze(value.benchmarkEvidence.coverage);
  Object.freeze(value.benchmarkEvidence.sourceRows);
  Object.freeze(value.benchmarkEvidence.duplicates);
  Object.freeze(value.benchmarkEvidence.outcomes);
  Object.freeze(value.benchmarkEvidence.modelEvidence);
  Object.freeze(value.benchmarkEvidence.accounting);
  Object.freeze(value.benchmarkEvidence);
  for (const row of value.operatorAgentMemory.rows) Object.freeze(row);
  Object.freeze(value.operatorAgentMemory.rows);
  Object.freeze(value.operatorAgentMemory);
  return Object.freeze(value) as AnalyticsSnapshot;
}

/** Complete schema before any evidence has been read. `asOf: null` is the critical distinction:
 * stamping the clock here would claim the empty collections were observed at process start. */
export function coldAnalyticsSnapshot(): AnalyticsSnapshot {
  const breakdowns = buildAnalyticsBreakdowns([], { sourceState: "not-collected" });
  const snapshot: AnalyticsSnapshot = {
    asOf: null,
    measures: ANALYTICS_SCOPE_NOTE,
    invocationsByVerb: {},
    invocationsUnmeasuredBefore: ANALYTICS_COLLECTION_STARTED_AT,
    workersByLaneModel: [],
    taskDurationsMs: [],
    noTerminalTaskCount: 0,
    workerDurationsByLane: [],
    workerDurationsUnmeasuredBefore: ANALYTICS_COLLECTION_STARTED_AT,
    consoleV1: buildConsoleV1Projection(null, {
      runsCompleted: 0,
      tokensTotal: 0,
      cacheReuseTokens: { input: 0, cacheRead: 0, cacheCreation: 0 },
      costModeledUsd: 0,
      taskDurationsMs: [],
    }),
    routingTelemetry: {
      version: "routing-v1",
      evidenceState: "not-collected-in-retained-ledger",
      assignmentsObserved: 0,
      terminalResultsObserved: 0,
      terminalResultsWithoutAssignment: 0,
      assignmentsWithoutTerminalResult: 0,
      buckets: [],
      daily: [],
      stepUps: { total: 0, byStep: [], byTargetModel: [], byServedArm: [] },
      preferenceOutcomes: [],
    },
    benchmarkEvidence: unavailableBenchmarkEvidence("no-ledger-union-refresh-yet"),
    ...emptyLiveAnalyticsMetrics(),
    timeSeries: buildAnalyticsTimeSeries([], null),
    spend: { cash: notCollectedCashSpend("no ledger-union refresh has completed yet") },
    dimensions: breakdowns.dimensions,
    drilldowns: breakdowns.drilldowns,
    operatorAgentMemory: { state: "cold", asOf: null, rows: [] },
  };
  // Keep the cold-cache enumerable shape stable for callers comparing the cache value directly; buildAnalyticsRoute
  // materializes these fields on the wire, and property access remains available to process-owned consumers.
  Object.defineProperties(snapshot, {
    dimensions: { value: snapshot.dimensions, enumerable: false, writable: false },
    drilldowns: { value: snapshot.drilldowns, enumerable: false, writable: false },
    operatorAgentMemory: { value: snapshot.operatorAgentMemory, enumerable: false, writable: false },
    benchmarkEvidence: { value: snapshot.benchmarkEvidence, enumerable: false, writable: false },
  });
  Object.defineProperties(snapshot.routingTelemetry, {
    stepUps: { value: snapshot.routingTelemetry.stepUps, enumerable: false, writable: false },
    preferenceOutcomes: { value: snapshot.routingTelemetry.preferenceOutcomes, enumerable: false, writable: false },
  });
  return freezeAnalyticsSnapshot(snapshot);
}

function systemSchedule(callback: () => void, delayMs: number): AnalyticsTimer {
  const handle = setTimeout(callback, delayMs);
  return {
    unref: () => handle.unref(),
    cancel: () => clearTimeout(handle),
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Build the specialised analytics cache. Exactly one timer exists at a time: the safety timer
 * while reading, then the refresh-delay timer after settlement. This is deliberately not a
 * generic route cache; its AbortController and evidence semantics are analytics-specific. */
/** W1-T13685: what one refresh produced. A partial fold keeps the prior value served; a snapshot replaces it. */
export type AnalyticsRefreshOutcome =
  | { kind: "partial"; scan: AnalyticsScanReport }
  | { kind: "snapshot"; snapshot: AnalyticsSnapshot; scan?: AnalyticsScanReport; anchorKept?: { keptAsOf: string | null } };

/** W1-T13685: the owner of one state directory's checkpoint, fold and their throttled writes. The cache drives it on
 *  its own thread, or through {@link createWorkerAnalyticsRefreshEngine} on a worker thread. */
export interface AnalyticsRefreshEngine {
  /** The persisted checkpoint's snapshot, when it is current-format; undefined serves cold. Read on the calling thread
   *  while serve builds its server, before it listens, so the first request is answered exactly as before W1-T13685. */
  boot(): AnalyticsSnapshot | undefined;
  refresh(signal: AbortSignal, yieldAtMs: number): Promise<AnalyticsRefreshOutcome>;
  /** Writes any checkpoint or progress the write interval held back. */
  flush(): void;
  /** Drops the held checkpoint and fold under memory pressure. */
  shed(): void;
}

function bootSnapshot(checkpoint: AnalyticsCheckpoint | undefined): AnalyticsSnapshot | undefined {
  return checkpoint === undefined || checkpoint.state.usage?.costAccountingVersion !== 1 || checkpoint.state.usage?.cashAccountingVersion !== 1 ||
    checkpoint.state.usage?.trialAccountingVersion !== 1
    ? undefined
    : attachUsageProjection(restoreCacheReuseTokens(checkpoint.snapshot, checkpoint.state), checkpoint.state.usage);
}

/** The refresh engine on the calling thread: the cache's behaviour before W1-T13685, moved here unchanged. */
export function createAnalyticsRefreshEngine(stateDir: string, clock: Clock, readSnapshot: AnalyticsSnapshotReader): AnalyticsRefreshEngine {
  let checkpoint: AnalyticsCheckpoint | undefined;
  let progress: AnalyticsResumePoint | undefined;
  let checkpointWrittenAt: number | undefined;
  let unwritten: AnalyticsCheckpoint | undefined;
  /** The held checkpoint is the one on disk, so a refusal of it leaves nothing else to try there. */
  let heldIsSaved = false;
  const readSaved = (): AnalyticsCheckpoint | undefined => {
    heldIsSaved = true;
    return checkpoint = readAnalyticsCheckpoint(stateDir);
  };
  // W1-T13483: a partial fold's resume point (about 80 MB of JSON on the Azure host) was written synchronously on serve's
  // request loop after every partial refresh, several times an hour, each a 10 to 27 s stall. It is now written at most
  // once per ANALYTICS_CHECKPOINT_WRITE_INTERVAL_MS (the first at once), and any unwritten one when serve stops; between
  // refreshes the fold resumes from memory.
  let progressWrittenAt: number | undefined;
  let unwrittenProgress: AnalyticsResumePoint | undefined;
  const persistProgress = (next: AnalyticsResumePoint, force: boolean): void => {
    const nowMs = clock.now();
    if (!force && progressWrittenAt !== undefined && nowMs - progressWrittenAt < ANALYTICS_CHECKPOINT_WRITE_INTERVAL_MS) {
      unwrittenProgress = next;
      return;
    }
    writeAnalyticsProgress(stateDir, next);
    progressWrittenAt = nowMs;
    unwrittenProgress = undefined;
  };
  const persistCheckpoint = (next: AnalyticsCheckpoint, force: boolean): void => {
    const nowMs = clock.now();
    if (!force && checkpointWrittenAt !== undefined && nowMs - checkpointWrittenAt < ANALYTICS_CHECKPOINT_WRITE_INTERVAL_MS) {
      unwritten = next;
      return;
    }
    writeAnalyticsCheckpoint(stateDir, next);
    checkpointWrittenAt = nowMs;
    unwritten = undefined;
    heldIsSaved = next === checkpoint;
  };

  return {
    boot: () => bootSnapshot(readSaved()),
    async refresh(signal, yieldAtMs) {
      const result = await readSnapshot(stateDir, clock, signal, checkpoint ?? readSaved(), {
        progress: (progress ??= readAnalyticsProgress(stateDir)),
        yieldAtMs,
        savedCheckpoint: () => {
          if (heldIsSaved) return undefined;
          // The held one is refused for good: writing it later would replace the usable one on disk.
          unwritten = undefined;
          return readSaved();
        },
      });
      signal.throwIfAborted();
      if ("progress" in result) {
        progress = result.progress;
        persistProgress(result.progress, false);
        return { kind: "partial", scan: result.scan };
      }
      const next = "snapshot" in result ? result.snapshot : result;
      let anchorKept: { keptAsOf: string | null } | undefined;
      if ("snapshot" in result) {
        const sourceReadable = next.benchmarkEvidence?.reason !== "ledger-source-unreadable";
        // W1-T13667: a fold whose live file rotated while it read cannot anchor its live position. Adopting that
        // checkpoint made the next refresh refuse it (live-position-unanchored) and rescan every rotation from
        // scratch: on 2026-11-18 a 19 s core refresh at 11:28Z led to nine 65 s legs over 241 rotations, 76 s of
        // serve main-thread stall. The previous anchored checkpoint still resumes exactly, so it is kept; the new
        // snapshot is served either way.
        const unanchored = result.checkpoint.source.live !== null && result.checkpoint.source.live !== undefined
          && result.checkpoint.source.liveAnchor === undefined;
        const keepAnchored = unanchored && checkpoint?.source.liveAnchor !== undefined;
        if (keepAnchored) anchorKept = { keptAsOf: checkpoint!.snapshot?.asOf ?? null };
        if (sourceReadable && !keepAnchored) {
          checkpoint = result.checkpoint;
          heldIsSaved = false;
        }
        const hasRetainedEvidence = result.checkpoint.source.archives.length > 0 ||
          (result.checkpoint.source.live?.size ?? 0) > 0;
        if (hasRetainedEvidence && sourceReadable && !keepAnchored) persistCheckpoint(result.checkpoint, false);
        if (progress !== undefined) clearAnalyticsProgress(stateDir);
        progress = undefined;
        unwrittenProgress = undefined;
      }
      return {
        kind: "snapshot",
        snapshot: next,
        ...("snapshot" in result && result.scan !== undefined ? { scan: result.scan } : {}),
        ...(anchorKept !== undefined ? { anchorKept } : {}),
      };
    },
    flush() {
      if (unwritten !== undefined) persistCheckpoint(unwritten, true);
      if (unwrittenProgress !== undefined) persistProgress(unwrittenProgress, true);
    },
    shed() {
      checkpoint = undefined;
      progress = undefined;
      unwrittenProgress = undefined;
    },
  };
}

const ANALYTICS_REFRESH_WORKER_KIND = "remudero-analytics-refresh" as const;
/** A snapshot across the thread boundary: structured clone drops non-enumerable fields, so they travel beside it. */
interface WireSnapshot { snapshot: AnalyticsSnapshot; hidden: HiddenSnapshotFields }
type AnalyticsWorkerRequest =
  | { id: number; op: "flush" | "shed"; stateDir: string }
  | { id: number; op: "refresh"; stateDir: string; yieldAtMs: number }
  | { id: number; op: "abort"; target: number };
type AnalyticsWorkerResult =
  | { kind: "done" }
  | { kind: "partial"; scan: AnalyticsScanReport }
  | { kind: "snapshot"; wire: WireSnapshot; scan?: AnalyticsScanReport; anchorKept?: { keptAsOf: string | null } };
type AnalyticsWorkerReply = { id: number; ok: true; result: AnalyticsWorkerResult } | { id: number; ok: false; error: string };

function toWire(snapshot: AnalyticsSnapshot): WireSnapshot {
  return { snapshot, hidden: { top: hiddenFields(snapshot), routingTelemetry: hiddenFields(snapshot.routingTelemetry) } };
}

function fromWire(wire: WireSnapshot): AnalyticsSnapshot {
  restoreHiddenFields(wire.snapshot, wire.hidden.top);
  restoreHiddenFields(wire.snapshot.routingTelemetry, wire.hidden.routingTelemetry);
  return wire.snapshot;
}

/** The worker branch's body, named so the parent can cover it: one engine per state directory, all on this thread. */
export function serveAnalyticsRefresh(
  port: { on(event: "message", run: (msg: AnalyticsWorkerRequest) => void): unknown; postMessage(value: AnalyticsWorkerReply): void } | null,
  makeEngine: (stateDir: string) => AnalyticsRefreshEngine = (stateDir) => createAnalyticsRefreshEngine(stateDir, systemClock,
    (dir, refreshClock, signal, prior, scan) => scanAnalyticsLedger(dir, refreshClock, signal, prior, { ...scan })),
): void {
  const engines = new Map<string, AnalyticsRefreshEngine>();
  const running = new Map<number, AbortController>();
  port?.on("message", (msg) => {
    if (msg.op === "abort") {
      running.get(msg.target)?.abort(new Error("analytics refresh aborted by its cache"));
      return;
    }
    let engine = engines.get(msg.stateDir);
    if (engine === undefined) engines.set(msg.stateDir, (engine = makeEngine(msg.stateDir)));
    const reply = (result: AnalyticsWorkerResult): void => port.postMessage({ id: msg.id, ok: true, result });
    const fail = (error: unknown): void => port.postMessage({ id: msg.id, ok: false, error: errorText(error) });
    const yieldAtMs = msg.op === "refresh" ? msg.yieldAtMs : 0;
    const work = (): Promise<AnalyticsWorkerResult> => {
      if (msg.op === "flush") { engine.flush(); return Promise.resolve({ kind: "done" }); }
      if (msg.op === "shed") { engine.shed(); return Promise.resolve({ kind: "done" }); }
      const controller = new AbortController();
      running.set(msg.id, controller);
      return engine.refresh(controller.signal, yieldAtMs)
        .then((outcome): AnalyticsWorkerResult => outcome.kind === "partial" ? outcome
          : {
            kind: "snapshot",
            wire: toWire(outcome.snapshot),
            ...(outcome.scan !== undefined ? { scan: outcome.scan } : {}),
            ...(outcome.anchorKept !== undefined ? { anchorKept: outcome.anchorKept } : {}),
          })
        .finally(() => running.delete(msg.id));
    };
    Promise.resolve().then(work).then(reply, fail);
  });
}

if (!isMainThread && (workerData as { kind?: unknown } | undefined)?.kind === ANALYTICS_REFRESH_WORKER_KIND) serveAnalyticsRefresh(parentPort);

interface AnalyticsWorkerHandle {
  run(
    request: { op: "flush" | "shed"; stateDir: string } | { op: "refresh"; stateDir: string; yieldAtMs: number },
    signal?: AbortSignal,
  ): Promise<AnalyticsWorkerResult>;
  running(): boolean;
  /** Ends the thread, and with it every checkpoint and fold it holds; the next refresh starts one from disk. */
  end(): Promise<void>;
}

/** One PERSISTENT worker per module URL for every cache in this process. It respawns after it dies; every pending call
 *  settles exactly once, and the worker holds the process open only while a call is pending. */
const analyticsWorkers = new Map<string, AnalyticsWorkerHandle>();

/**
 * Ends every analytics thread of this process and resolves once each has exited. MEASURED 2026-12-27 on core: a shed
 * freed the 3 MiB snapshot while the thread kept a median of 601 MiB. Pause the caches first: a refresh that is still
 * running fails. A save cut short leaves the saved file whole (it is renamed into place), and its temporary is removed.
 */
export async function endAnalyticsWorkers(): Promise<void> {
  await Promise.all([...analyticsWorkers.values()].map((worker) => worker.end()));
}

function startAnalyticsWorker(url: URL): AnalyticsWorkerHandle {
  let worker: Worker | undefined;
  let nextId = 1;
  const stateDirs = new Set<string>();
  const pending = new Map<number, { resolve: (result: AnalyticsWorkerResult) => void; reject: (error: Error) => void }>();
  const track = (): void => void (pending.size > 0 ? worker?.ref() : worker?.unref());
  const failAll = (from: Worker, reason: string): void => {
    if (from !== worker) return;
    for (const waiting of pending.values()) waiting.reject(new Error(reason));
    pending.clear();
    worker = undefined;
  };
  const spawn = (): Worker => {
    const spawned = new Worker(url, { name: threadName("analyticsRefresh"), workerData: { kind: ANALYTICS_REFRESH_WORKER_KIND }, env: SHARE_ENV });
    spawned.on("message", (reply: AnalyticsWorkerReply) => {
      const waiting = pending.get(reply.id);
      pending.delete(reply.id);
      track();
      if (reply.ok) waiting?.resolve(reply.result);
      else waiting?.reject(new Error(reply.error));
    });
    spawned.on("error", (error) => failAll(spawned, `analytics worker failed: ${errorText(error)}`));
    spawned.on("exit", (code) => failAll(spawned, `analytics worker exited with code ${code} before reporting`));
    worker = spawned;
    return spawned;
  };
  const end = async (): Promise<void> => {
    const ending = worker;
    if (ending === undefined) return;
    failAll(ending, "analytics worker ended");
    await ending.terminate();
    for (const stateDir of stateDirs) for (const target of [checkpointPath(stateDir), join(stateDir, BOOT_FILENAME), progressPath(stateDir)]) rmSync(temporaryPath(target), { force: true });
  };
  const run: AnalyticsWorkerHandle["run"] = (request, signal) => new Promise<AnalyticsWorkerResult>((resolve, reject) => {
    let target: Worker;
    try {
      target = worker ?? spawn();
    } catch (error) {
      reject(error instanceof Error ? error : new Error(errorText(error)));
      return;
    }
    const id = nextId++;
    stateDirs.add(request.stateDir);
    const onAbort = (): void => {
      if (!pending.delete(id)) return;
      track();
      target.postMessage({ id: nextId++, op: "abort", target: id } satisfies AnalyticsWorkerRequest);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("analytics refresh aborted"));
    };
    pending.set(id, {
      resolve: (result) => { signal?.removeEventListener("abort", onAbort); resolve(result); },
      reject: (error) => { signal?.removeEventListener("abort", onAbort); reject(error); },
    });
    track();
    target.postMessage({ ...request, id } as AnalyticsWorkerRequest);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
  return { run, running: () => worker !== undefined, end };
}

/** W1-T13685: the refresh engine on the shared analytics worker. This thread holds no checkpoint and no fold. */
export function createWorkerAnalyticsRefreshEngine(stateDir: string, workerUrl?: URL): AnalyticsRefreshEngine {
  const url = workerUrl ?? bundledWorkerUrl(import.meta.url);
  let started = analyticsWorkers.get(url.href);
  if (started === undefined) analyticsWorkers.set(url.href, (started = startAnalyticsWorker(url)));
  const thread = started;
  // No thread holds nothing to write or drop: neither ask starts one.
  const ask = (op: "flush" | "shed"): Promise<unknown> => thread.running() ? thread.run({ op, stateDir }) : Promise.resolve();
  return {
    // The worker reads its own copy at its first refresh; this thread keeps only the snapshot, not the checkpoint.
    boot: () => readBootSnapshot(stateDir),
    refresh: (signal, yieldAtMs) => thread.run({ op: "refresh", stateDir, yieldAtMs }, signal).then((result): AnalyticsRefreshOutcome => {
      if (result.kind === "partial") return result;
      if (result.kind !== "snapshot") throw new Error(`analytics worker answered a refresh with ${result.kind}`);
      return {
        kind: "snapshot",
        snapshot: fromWire(result.wire),
        ...(result.scan !== undefined ? { scan: result.scan } : {}),
        ...(result.anchorKept !== undefined ? { anchorKept: result.anchorKept } : {}),
      };
    }),
    flush: () => void ask("flush").catch((error: unknown) => {
      // Reason: a stop cannot wait; a lost flush leaves the older checkpoint, which the next boot resumes from.
      void error;
    }),
    shed: () => void ask("shed").catch((error: unknown) => {
      // Reason: a dead worker holds nothing to shed; the next refresh respawns it and reads from disk.
      void error;
    }),
  };
}

export function createAnalyticsSnapshotCache(deps: AnalyticsSnapshotCacheDeps): AnalyticsSnapshotCache {
  const clock = deps.clock ?? systemClock;
  const readSnapshot: AnalyticsSnapshotReader = deps.readSnapshot ?? ((stateDir, refreshClock, signal, priorCheckpoint, scan) =>
    scanAnalyticsLedger(stateDir, refreshClock, signal, priorCheckpoint, { ...scan }));
  const refreshIntervalMs = deps.refreshIntervalMs ?? ANALYTICS_REFRESH_INTERVAL_MS;
  const refreshTimeoutMs = deps.refreshTimeoutMs ?? ANALYTICS_REFRESH_TIMEOUT_MS;
  const schedule = deps.schedule ?? systemSchedule;
  const log = deps.log ?? (() => {});
  let timer: AnalyticsTimer | undefined;
  let controller: AbortController | undefined;
  let inFlight: Promise<void> | undefined;
  let started = false;
  let stopped = false;
  let shedPending = false;
  let paused = false;
  /** When the next refresh is due, by `clock`: a pause cancels its timer and keeps this. */
  let dueAt: number | undefined;
  // W1-T13685: the engine holds the checkpoint and the fold. Off the loop, a worker thread holds them and this thread
  // receives only each finished snapshot; serve folded, serialized and wrote the ~85 MB checkpoint on its request loop.
  const engine = deps.offThread === true && deps.readSnapshot === undefined
    ? createWorkerAnalyticsRefreshEngine(deps.stateDir, deps.workerUrl)
    : createAnalyticsRefreshEngine(deps.stateDir, clock, readSnapshot);
  // INVARIANT no-cold-before-load: the persisted snapshot is read here, synchronously, as before; never a cold one first.
  const booted = engine.boot();
  let value = booted === undefined ? coldAnalyticsSnapshot() : freezeAnalyticsSnapshot(booted);

  const cancelTimer = (): void => {
    timer?.cancel();
    timer = undefined;
  };

  const arm = (callback: () => void, delayMs: number): AnalyticsTimer => {
    const handle = schedule(callback, delayMs);
    handle.unref();
    return handle;
  };

  const scheduleNext = (delayMs: number): void => {
    if (!started || stopped) return;
    dueAt = clock.now() + delayMs;
    if (paused) return;
    let handle: AnalyticsTimer;
    handle = arm(() => {
      if (timer === handle) timer = undefined;
      void refresh();
    }, delayMs);
    timer = handle;
  };

  const refresh = (): Promise<void> => {
    if (inFlight) return inFlight;
    if (paused) dueAt = clock.now(); // asked for during a pause: it runs at the resume
    if (stopped || paused) return Promise.resolve();
    cancelTimer();
    const refreshController = new AbortController();
    controller = refreshController;
    const beganAt = clock.now();
    let timedOut = false;
    let continueAfterMs: number | undefined;
    let interrupted = false;
    log("serve.analytics_refresh.started", { retained_as_of: value.asOf, timeout_ms: refreshTimeoutMs });

    const safetyTimer = arm(() => {
      timedOut = true;
      const durationMs = Math.max(0, clock.now() - beganAt);
      log("serve.analytics_refresh.timeout", {
        duration_ms: durationMs,
        timeout_ms: refreshTimeoutMs,
        retained_as_of: value.asOf,
      });
      refreshController.abort(new Error(`analytics refresh exceeded ${refreshTimeoutMs}ms`));
    }, refreshTimeoutMs);
    timer = safetyTimer;

    let operation!: Promise<void>;
    operation = Promise.resolve()
      // Half the bound is the scan's budget; the rest covers the rotation in hand and persisting the fold.
      .then(() => engine.refresh(refreshController.signal, beganAt + refreshTimeoutMs / 2))
      .then((outcome) => {
        refreshController.signal.throwIfAborted();
        if (outcome.kind === "partial") {
          // Not a snapshot: the prior value stays served, stale and dated, while the fold advances on disk.
          continueAfterMs = Math.max(0, clock.now() - beganAt);
          log("serve.analytics_refresh.partial", {
            duration_ms: continueAfterMs,
            retained_as_of: value.asOf,
            ...scanFields(outcome.scan),
          });
          return;
        }
        if (outcome.anchorKept !== undefined) {
          log("serve.analytics_refresh.anchor_kept", { kept_as_of: outcome.anchorKept.keptAsOf, reason: "live-unanchored" });
        }
        value = freezeAnalyticsSnapshot(outcome.snapshot);
        shedPending = false;
        log("serve.analytics_refresh.completed", {
          duration_ms: Math.max(0, clock.now() - beganAt),
          as_of: value.asOf,
          ...scanFields(outcome.scan),
        });
      })
      .catch((error: unknown) => {
        // Timeout has its own terminal row above. A lifecycle stop or a pause is expected cleanup. Every
        // other failure is explicit and retains the prior snapshot.
        interrupted = !timedOut && refreshController.signal.aborted;
        if (!timedOut && !interrupted) {
          log("serve.analytics_refresh.failed", {
            duration_ms: Math.max(0, clock.now() - beganAt),
            retained_as_of: value.asOf,
            error: errorText(error),
          });
        }
      })
      .finally(() => {
        if (timer === safetyTimer) {
          safetyTimer.cancel();
          timer = undefined;
        }
        if (controller === refreshController) controller = undefined;
        if (inFlight === operation) inFlight = undefined;
        // A partial fold continues after a pause as long as its leg, not the 15-minute interval.
        scheduleNext(interrupted ? 0 : continueAfterMs ?? refreshIntervalMs);
      });
    inFlight = operation;
    return operation;
  };

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    started = false;
    cancelTimer();
    engine.flush();
    controller?.abort(new Error("analytics refresh stopped with serve lifecycle"));
  };

  return {
    current: () => value,
    refresh,
    start: () => {
      if (started || stopped) return;
      started = true;
      void refresh();
    },
    stop,
    shed: () => {
      value = coldAnalyticsSnapshot();
      engine.shed();
      shedPending = true;
      log("serve.analytics_shed", {});
    },
    restore: (reason) => {
      if (!shedPending) return Promise.resolve();
      log("serve.analytics_restore", { reason });
      return refresh();
    },
    pause: () => {
      if (stopped || paused) return;
      paused = true;
      cancelTimer();
      controller?.abort(new Error("analytics refresh paused while serve is being replaced"));
    },
    resume: () => {
      if (!paused) return;
      paused = false;
      // A stopped refresh that has not settled yet schedules its own successor when it does.
      if (inFlight === undefined && dueAt !== undefined) scheduleNext(Math.max(0, dueAt - clock.now()));
    },
  };
}

/** The longest a first refresh waits for serve's first page builds: a build that never ends must not freeze the figures. */
export const ANALYTICS_FIRST_REFRESH_WAIT_MS = ANALYTICS_REFRESH_TIMEOUT_MS;

/**
 * W1-T19433: starts each cache once serve's first page builds end, well or not, or after {@link ANALYTICS_FIRST_REFRESH_WAIT_MS}.
 * OBSERVED 2026-12-27 16:36Z: in a new container both ran at once and serve reached 4.5 GB, 1.3 GB of it given back the
 * second the refresh ended. The saved snapshot is served meanwhile. A cache stopped before its start never starts.
 */
export function startAnalyticsAfter(firstBuilds: Promise<void> | undefined, caches: readonly Pick<AnalyticsSnapshotCache, "start">[],
  schedule: NonNullable<AnalyticsSnapshotCacheDeps["schedule"]> = systemSchedule): void {
  const start = (): void => { for (const cache of caches) cache.start(); };
  if (firstBuilds === undefined) return start();
  const latest = schedule(start, ANALYTICS_FIRST_REFRESH_WAIT_MS);
  latest.unref();
  const ended = (): void => { latest.cancel(); start(); };
  firstBuilds.then(ended, ended);
}

/**
 * `GET /v1/analytics` — read-scoped and synchronously served from process-owned state. It cannot
 * start, join or await a union scan because its inline input exposes only the current value.
 */
export function buildAnalyticsRoute(deps: {
  currentSnapshot: () => AnalyticsSnapshot;
  currentLiveMetrics?: () => LiveAnalyticsMetrics;
  mountsRoot?: string;
  dailyReviewStateDir?: string;
  currentEvalCardInput?: (trialId: string | undefined) => { trial: EvalCardTrial; evidence: EvalCardEvidence } | undefined;
  currentRoutingPool?: () => RoutingPoolSnapshot;
  clock?: Clock;
}): Route {
  return {
    method: "GET",
    path: "/v1/analytics",
    scope: "read",
    handler: (req, res) => {
      // `?projectionVersion=` is OPTIONAL (design note, W1-T3623 acceptance iv): omitted, it
      // resolves to this instance's own version and the full snapshot is served exactly as
      // before. The hosted console historically called the same field `?projection=`, so accept
      // that spelling as an alias while keeping projectionVersion authoritative when both exist.
      // Named and unrecognised versions are REFUSED (409) rather than answered with today's shape
      // under a version string the caller never asked for.
      const params = new URL(req.url ?? "/", "http://local").searchParams;
      const requestedVersion = params.get("projectionVersion") ?? params.get("projection") ?? undefined;
      const base = deps.currentSnapshot();
      // The cache owns historical refreshes; live metrics are already captured, so this never starts a refresh or a read.
      const live = deps.currentLiveMetrics?.() ?? adaptLiveAnalyticsMetrics();
      // W1-T4024: a snapshot restored from a pre-W1-T4024 checkpoint has no `spend` until the first
      // refresh; say so explicitly rather than let the field vanish from the payload.
      if (requestedVersion === CONSOLE_SIGNALS_PROJECTION_VERSION) {
        sendJson(res, 200, buildConsoleSignalsProjection(base, live));
        return;
      }
      if (requestedVersion === "routing-daily-v1") {
        sendJson(res, 200, readRoutingDailyStatus(deps.dailyReviewStateDir, deps.clock ?? systemClock));
        return;
      }
      if (requestedVersion === BENCHMARK_QUALITY_VERSION) {
        sendJson(res, 200, base.benchmarkEvidence ?? unavailableBenchmarkEvidence("quality-projection-refresh-pending"));
        return;
      }
      if (requestedVersion === ROUTING_POOL_VERSION) {
        const pool = deps.currentRoutingPool?.() ??
          (deps.mountsRoot === undefined ? unavailableRoutingPool("routing-pool-not-configured") : readRoutingPoolSnapshot(deps.mountsRoot));
        sendJson(res, 200, buildRoutingPoolProjection(pool, deps.clock ?? systemClock));
        return;
      }
      if (requestedVersion === ABILITY_MAP_VERSION) {
        sendJson(res, 200, base.abilityMap ?? unavailableAbilityMap("ability-map-refresh-pending"));
        return;
      }
      if (requestedVersion === WORK_INTEGRITY_VERSION) {
        sendJson(res, 200, base.workIntegrity ?? unavailableWorkIntegrity("work-integrity-refresh-pending"));
        return;
      }
      if (requestedVersion === JUDGE_CALIBRATION_VERSION) {
        sendJson(res, 200, base.judgeCalibration ?? unavailableJudgeCalibration("judge-calibration-refresh-pending"));
        return;
      }
      if (requestedVersion === EVAL_CARD_VERSION) {
        const input = deps.currentEvalCardInput?.(params.get("trial") ?? undefined);
        sendJson(res, 200, buildEvalCard(input?.trial ?? null, input?.evidence ?? emptyEvalCardEvidence()));
        return;
      }
      if (requestedVersion === "goals-v1") {
        sendJson(res, 200, { version: "goals-v1", asOf: base.asOf, state: base.goalObservations?.length ? "observed" : "not-collected", goals: base.goalObservations ?? [] });
        return;
      }
      if (requestedVersion === USAGE_PROJECTION_VERSION || requestedVersion === LEGACY_USAGE_PROJECTION_VERSION) {
        const projected = requestedVersion === LEGACY_USAGE_PROJECTION_VERSION && base.legacyUsage ? base.legacyUsage : base.usage ?? buildUsageProjection(usageTelemetryState(), null, undefined, requestedVersion);
        const usage = withLiveProviderWindows(projected, live.provider.accounts);
        sendJson(res, 200, deps.mountsRoot === undefined ? usage : withCanonicalModels(usage, claudeModelAliasesAt(deps.mountsRoot)));
        return;
      }
      const spend = base.spend ?? { cash: notCollectedCashSpend("snapshot predates cash collection; awaiting first refresh") };
      const snapshot = { ...base, ...live, spend, dimensions: base.dimensions, drilldowns: base.drilldowns } as AnalyticsSnapshot;
      const resolution = resolveConsoleV1Projection(snapshot, requestedVersion);
      if (!resolution.ok) {
        sendJson(res, 409, resolution);
        return;
      }
      sendJson(res, 200, requestedVersion === undefined ? snapshot : resolution.projection);
    },
  };
}
