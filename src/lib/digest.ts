import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readFileSync as nodeReadFileSync, readdirSync as nodeReaddirSync } from "node:fs";
import { gunzipSync as nodeGunzipSync } from "node:zlib";

import { foldLearningOutcomes, type LearningOutcomeReport } from "./knowledge-outcome.js";
import type { KnowledgeGapReport } from "./knowledge-gaps.js";
import { foldLearningUsage, leastUsefulLearnings, learningValue, type LearningUsage } from "./knowledge-value.js";
import { readLedgerLines } from "./status.js";
import { ledgerRotationEntries, rotationStampIso, type LedgerGrepFsDeps } from "./ledger-grep.js";
import { notify, type NotifyChannel, type NotifyDeps } from "./notify.js";
import { renderAlertsSummary, type AlertsPollSummary } from "./ops.js";
import { renderIssuesSummary, type IssuesPollSummary } from "./issues-intake.js";
import { renderInboxPollSummary, type InboxPollSummary } from "./inbox.js";
import type { RundownLine } from "./drain.js";
import { RISK_STOP_CHECKED_STEP, RISK_STOP_DROP_STEP, RISK_STOP_OVERDUE_STEP, RISK_STOP_REBUILT_STEP } from "./ledger-carry.js";
import { renderGateFireRates, summarizeGateFireRates, type GateFireRateSummary } from "./gate-fire-rate.js";
import { appendLedger, flagAnomalousLedgerWriters, topLedgerWriters, type LedgerWriterFlag } from "./ledger.js";
import { isRiskWeekRow, riskExamWeekLine, riskLearnedWeekLine, riskStopWeekLine } from "./risk-judge-week.js";
import type { LastSeenStore } from "./last-seen.js";
import {
  decideMeasurementCadence,
  estimateWipeTestFactorEffects,
  readMeasurementCadenceMarker,
  recordMeasurementCadenceFire,
  wipeTestPairFromLedgerObject,
  type MeasurementCadenceDecision,
  type WipeTestEffectEstimate,
  type WipeTestFactorEffect,
} from "./measurement-cadence.js";
import type { WipeTestPair } from "./wipe-test.js";
import { REVIEW_VERDICT_SETTLED_STEP } from "./review-verdict-settle.js";
import { ARM_TRIALS, foldTrialRows, isTrialRow, measureOrientation, readArmTrial, reportTrial, trialRow, writeArmTrial, type ArmTrial, type TrialState } from "./orientation-cost.js";
import { CHARS_PER_TOKEN, noteLedgeredSessions, renderTokenWasteReport, renderTranscriptBudgetLine, reportTokenWaste, type TokenWasteRun } from "./token-waste.js";
import { fixedClock, systemClock } from "./clock.js";
import { AFTER_CHECK_STATE_FILE, afterCheckDigestValue } from "./after-check.js";

/**
 * The daily digest (W1-T8): interrupts collapse into one daily message (MASTER-PLAN §4) instead
 * of paging on every merge, block or escalation; real-time pings stay reserved for MANUAL and
 * hard-stop. This module assembles and delivers it; the daemon loop (W1-T12) owns the clock,
 * except the digest's own cadence decision ("digest cadence" below, W1-T2277), pure here and
 * wired to that loop from `src/run-task.ts`'s `buildDigestCadenceDaemonHooks`. Why: the split's
 * full rationale — docs/forensics/digest.md
 */

/** One ledger line, loosely typed like {@link readLedgerLines}'s return. */
export type LedgerLine = Record<string, unknown>;

/** Ledger lines with `ts >= sinceIso`, in original (chronological) order. */
export function collectSince(lines: LedgerLine[], sinceIso: string): LedgerLine[] {
  return lines.filter((l) => typeof l.ts === "string" && (l.ts as string) >= sinceIso);
}

// ── W1-T929: the cache-hit ratio — cache_read/(cache_read+input+cache_creation). cacheHitRatio
// is the sole arithmetic and aggregateCacheHitTotals the sole grouping traversal; this module's
// summarize and status-board.ts's buildStatusBoard both walk them, so the two surfaces can
// disagree on how they render a figure, never on what it is. Why: docs/forensics/digest.md

/** The three token counts a cache-hit ratio is derived from — exactly the fields worker.ts's
 *  `TokenUsage` nests on every ledgered call line (`tokens.cacheRead`/`input`/`cacheCreation`). */
export interface CacheHitTokens {
  cacheRead: number;
  input: number;
  cacheCreation: number;
}

/**
 * The cache-hit ratio (feedback fb-1785237559155-feef92, MASTER-PLAN §8A): `cache_read /
 * (cache_read + input + cache_creation)`. status-board.ts calls this same function rather than
 * re-deriving its own opinion. Returns `undefined`, never `0`, when the denominator is zero — a
 * line with no token data is UNKNOWN, not a fabricated 0% hit rate.
 */
export function cacheHitRatio(tokens: CacheHitTokens): number | undefined {
  const denom = tokens.cacheRead + tokens.input + tokens.cacheCreation;
  return denom > 0 ? tokens.cacheRead / denom : undefined;
}

/** One grouping's summed token totals, plus how many of its call lines carried usable token
 *  data — the `coveredLines`/`callLines` pair a `cacheHitRatio` of `undefined` renders its
 *  coverage fraction from. */
export interface CacheHitGrain extends CacheHitTokens {
  callLines: number;
  /** Of `callLines`, how many carried a non-zero token envelope (usable data). */
  coveredLines: number;
}

/** Both grains the feedback asked for: per run (a single bad run legible) and per task class
 *  (the grain that detects a regression), over the same window. */
export interface CacheHitTotals {
  /** Keyed by ledger `run_id`. */
  byRun: Record<string, CacheHitGrain>;
  /** Keyed by the run's `run.start` `task_class` field (mirrors retro.ts's `aggregateByClass`);
   *  a run with no resolvable class groups under `"unknown"` rather than being dropped. */
  byClass: Record<string, CacheHitGrain>;
}

/** A ledger line is a worker/brain-plane call iff it carries the `model`+`effort` pair every
 *  call has had since before the cache columns existed, so this never mistakes a
 *  `run.start`/`verdict`/poll line for a call that simply has no token data. */
function isCallLine(l: LedgerLine): boolean {
  return typeof l.model === "string" && typeof l.effort === "string";
}

/** The line's token counts, off its nested `tokens` field, or `undefined` when that shape
 *  isn't there (a line predating `tokens`, or malformed). */
function lineTokens(l: LedgerLine): CacheHitTokens | undefined {
  const t = l.tokens;
  if (!t || typeof t !== "object") return undefined;
  const { cacheRead, input, cacheCreation } = t as Record<string, unknown>;
  return typeof cacheRead === "number" && typeof input === "number" && typeof cacheCreation === "number"
    ? { cacheRead, input, cacheCreation }
    : undefined;
}

function emptyCacheHitGrain(): CacheHitGrain {
  return { cacheRead: 0, input: 0, cacheCreation: 0, callLines: 0, coveredLines: 0 };
}

/** Fold one call line into `grain` — always counts toward `callLines`, but only adds to the
 *  token totals and `coveredLines` when the envelope had a non-zero denominator, so an
 *  uncovered call can never silently read as a healthy 0% hit rate. */
function foldCacheHitLine(grain: CacheHitGrain, tokens: CacheHitTokens): void {
  grain.callLines++;
  if (tokens.cacheRead + tokens.input + tokens.cacheCreation <= 0) return;
  grain.coveredLines++;
  grain.cacheRead += tokens.cacheRead;
  grain.input += tokens.input;
  grain.cacheCreation += tokens.cacheCreation;
}

/**
 * Group `lines` into per-run and per-class {@link CacheHitGrain} totals — the one traversal both
 * `summarize` and status-board.ts's `buildStatusBoard` walk, so the two can never disagree.
 * `undefined` when nothing in `lines` carries usable cache data, so the caller omits the output
 * rather than printing an all-UNKNOWN table (the soft-compose rule {@link DigestSummary.inbox}
 * documents).
 */
export function aggregateCacheHitTotals(lines: LedgerLine[]): CacheHitTotals | undefined {
  const taskClassByRun = new Map<string, string>();
  for (const l of lines) {
    if (l.step === "run.start" && typeof l.run_id === "string") {
      taskClassByRun.set(l.run_id, typeof l.task_class === "string" ? l.task_class : "unknown");
    }
  }
  const byRun = new Map<string, CacheHitGrain>();
  const byClass = new Map<string, CacheHitGrain>();
  let anyCovered = false;
  for (const l of lines) {
    if (!isCallLine(l) || typeof l.run_id !== "string") continue;
    const tokens = lineTokens(l);
    if (!tokens) continue;
    if (tokens.cacheRead + tokens.input + tokens.cacheCreation > 0) anyCovered = true;

    const runGrain = byRun.get(l.run_id) ?? emptyCacheHitGrain();
    foldCacheHitLine(runGrain, tokens);
    byRun.set(l.run_id, runGrain);

    const taskClass = taskClassByRun.get(l.run_id) ?? "unknown";
    const classGrain = byClass.get(taskClass) ?? emptyCacheHitGrain();
    foldCacheHitLine(classGrain, tokens);
    byClass.set(taskClass, classGrain);
  }
  if (!anyCovered) return undefined;
  return { byRun: Object.fromEntries(byRun), byClass: Object.fromEntries(byClass) };
}

/**
 * Format one {@link CacheHitGrain} as `NN.N% (coverage NN%)`, or `UNKNOWN (coverage NN%)` when
 * {@link cacheHitRatio} returns `undefined` — the one formatting rule {@link renderCacheHitLine}
 * and status-board.ts's own per-grain render share, so the two surfaces never disagree.
 */
export function formatCacheHitFigure(g: CacheHitGrain): string {
  const ratio = cacheHitRatio(g);
  const coveragePct = g.callLines > 0 ? Math.round((g.coveredLines / g.callLines) * 100) : 0;
  return ratio === undefined ? `UNKNOWN (coverage ${coveragePct}%)` : `${(ratio * 100).toFixed(1)}% (coverage ${coveragePct}%)`;
}

/** Render one {@link CacheHitTotals} grain map as one digest line, e.g.
 *  `cache hit by run: R1=83.3% (coverage 100%), R2=UNKNOWN (coverage 0%)` — sorted by key so the
 *  render is deterministic. */
export function renderCacheHitLine(label: string, grains: Record<string, CacheHitGrain>): string {
  const parts = Object.keys(grains)
    .sort()
    .map((key) => `${key}=${formatCacheHitFigure(grains[key])}`);
  return `${label}: ${parts.join(", ")}`;
}

export interface WorkerStopGrain {
  workers: number;
  earlyStops: number;
  stopKnown: number;
  stopUnknown: number;
  refusals: Record<string, number>;
  refusalUnknown: number;
}

export interface WorkerStopTotals {
  byRun: Record<string, Record<string, WorkerStopGrain>>;
  byClass: Record<string, Record<string, WorkerStopGrain>>;
}

/** Worker result rows carry compaction_events; brain calls and terminal verdict restatements do not.
 * Missing capture fields stay unknown, including absent refusal notices on newer rows. */
export function aggregateWorkerStops(lines: LedgerLine[]): WorkerStopTotals | undefined {
  const classes = new Map<string, string>();
  const verdicts = new Map<string, unknown>();
  const fallbackPushes = new Set<string>();
  const opened = new Set<string>();
  for (const l of lines) {
    if (typeof l.run_id !== "string") continue;
    if (l.step === "run.start") classes.set(l.run_id, typeof l.task_class === "string" ? l.task_class : "unknown");
    if (l.step === "verdict" && typeof l.verdict === "string") verdicts.set(l.run_id, l.verdict);
    if (l.step === "fallback_push.cause") fallbackPushes.add(l.run_id);
    if (l.step === "pr.opened") opened.add(l.run_id);
  }
  const byRun = new Map<string, Map<string, WorkerStopGrain>>();
  const byClass = new Map<string, Map<string, WorkerStopGrain>>();
  for (const l of lines) {
    if (!isCallLine(l) || !Array.isArray(l.compaction_events) || typeof l.run_id !== "string") continue;
    // Never substitute the requested model for a missing served-model receipt.
    const model = typeof l.served_model === "string" ? l.served_model : "unknown";
    const provider = typeof l.provider === "string" ? l.provider : "unknown";
    const key = JSON.stringify([provider, model]);
    const outcomeKnown = verdicts.has(l.run_id) || (fallbackPushes.has(l.run_id) && opened.has(l.run_id));
    const unfinished = verdicts.get(l.run_id) === "no_pr" || (fallbackPushes.has(l.run_id) && opened.has(l.run_id));
    for (const [groups, name] of [[byRun, l.run_id], [byClass, classes.get(l.run_id) ?? "unknown"]] as const) {
      const models = groups.get(name) ?? new Map<string, WorkerStopGrain>();
      const g = models.get(key) ?? { workers: 0, earlyStops: 0, stopKnown: 0, stopUnknown: 0, refusals: Object.create(null), refusalUnknown: 0 };
      g.workers++;
      if (typeof l.final_stop_reason === "string" && outcomeKnown) {
        g.stopKnown++;
        if (l.final_stop_reason !== "tool_use" && unfinished) g.earlyStops++;
      } else g.stopUnknown++;
      if (Object.hasOwn(l, "safeguard_refusal_category")) {
        const category = typeof l.safeguard_refusal_category === "string" ? l.safeguard_refusal_category : "unknown";
        g.refusals[category] = (g.refusals[category] ?? 0) + 1;
      } else g.refusalUnknown++;
      models.set(key, g);
      groups.set(name, models);
    }
  }
  if (byRun.size === 0) return undefined;
  const records = (groups: Map<string, Map<string, WorkerStopGrain>>) =>
    Object.fromEntries([...groups].map(([name, models]) => [name, Object.fromEntries(models)]));
  return { byRun: records(byRun), byClass: records(byClass) };
}

function renderWorkerStops(label: string, groups: Record<string, Record<string, WorkerStopGrain>>): string {
  const parts = Object.keys(groups).sort().flatMap((name) => Object.keys(groups[name]).sort().map((key) => {
    const g = groups[name][key];
    const [provider, model] = JSON.parse(key) as string[];
    const rate = g.stopKnown === 0 ? "UNKNOWN" : `${(100 * g.earlyStops / g.stopKnown).toFixed(1)}%`;
    const categories = Object.keys(g.refusals).sort().map((c) => `${c}=${g.refusals[c]}`).join(", ");
    return `${name} [provider=${provider}, served model=${model}]: early stops ${rate} (${g.earlyStops}/${g.stopKnown} known, ${g.stopUnknown} unknown); safeguard refusals ${categories || "UNKNOWN"} (${g.refusalUnknown} unknown/${g.workers} workers)`;
  }));
  return `${label}: ${parts.join("; ")}`;
}

// ── W1-T940: learnings-injection drop pressure. run-task.ts's promptsmith block already logs a
// `learnings.injected` row on every spawn; this is the one aggregation over it, mirroring
// aggregateCacheHitTotals's seam. A `global_refused_reason` is kept separate from `dropped`: a
// refusal is a diagnosis, never folded into the drop count. Why: docs/forensics/digest.md

/**
 * One window's totals over every `learnings.injected` ledger row. `budgetChars` lists every
 * distinct `budget_chars` value seen, ascending, rather than one summary number, so a
 * mid-window constant change stays visible instead of averaging away. `globalRefusedReasons`
 * keys the verbatim reason string to how many rows carried it, deduped and kept off `dropped`.
 */
export interface LearningsInjectionTotals {
  rows: number;
  matched: number;
  dropped: number;
  budgetChars: number[];
  globalRefusedReasons: Record<string, number>;
}

/**
 * Group `lines` into {@link LearningsInjectionTotals} — the one traversal status-board.ts's
 * `buildStatusBoard` walks too, so the two surfaces can never disagree on which rows count.
 *
 * `undefined` when `lines` carries no `learnings.injected` rows — the caller then renders
 * explicit absence rather than a fabricated `dropped: 0` for a window that saw no spawns.
 */
export function aggregateLearningsInjection(lines: LedgerLine[]): LearningsInjectionTotals | undefined {
  let rows = 0;
  let matched = 0;
  let dropped = 0;
  const budgetCharsSeen = new Set<number>();
  const reasonCounts = new Map<string, number>();
  for (const l of lines) {
    if (l.step !== "learnings.injected") continue;
    rows++;
    if (typeof l.matched === "number") matched += l.matched;
    if (Array.isArray(l.dropped)) dropped += l.dropped.length;
    if (typeof l.budget_chars === "number") budgetCharsSeen.add(l.budget_chars);
    if (typeof l.global_refused_reason === "string" && l.global_refused_reason.length > 0) {
      reasonCounts.set(l.global_refused_reason, (reasonCounts.get(l.global_refused_reason) ?? 0) + 1);
    }
  }
  if (rows === 0) return undefined;
  return {
    rows,
    matched,
    dropped,
    budgetChars: [...budgetCharsSeen].sort((a, b) => a - b),
    globalRefusedReasons: Object.fromEntries(reasonCounts),
  };
}

// ── W1-T941: the knowledge budget is a derived cap, not a picked number. Pressure is the same
// `learnings.injected` rows {@link aggregateLearningsInjection} reads, weighted per entry rather
// than just counted; cost is the same cache arithmetic this file already exports
// ({@link cacheHitRatio}), since only the Tier-1 block's own bytes are re-charged on a marginal
// increase. Why: docs/forensics/digest.md

/** One window's per-spawn dropped-fact weight pressure: p50/p90 chars of matched-but-dropped
 *  fact the budget refused, per spawn — a weight, not a count. */
export interface KnowledgeBudgetPressure {
  /** Rows carrying at least one `dropped` id resolvable to a weight. */
  spawnsMeasured: number;
  droppedWeightP50: number;
  /** The figure {@link deriveKnowledgeBudgetCap} prices. */
  droppedWeightP90: number;
}

/** Nearest-rank percentile (0 < p <= 100) over `values` — deterministic, dependency-free, and
 *  exactly the two figures design note (i) asks for (p50, p90). Does not mutate `values`. */
function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const idx = Math.min(Math.max(rank - 1, 0), sorted.length - 1);
  return sorted[idx];
}

/**
 * The pressure side: walks the same rows {@link aggregateLearningsInjection} reads, and for each
 * row's `dropped` ids sums the matching chars out of `entryWeights`; an absent id contributes
 * zero. `undefined` when no row has a resolvable id, the same soft-compose convention
 * {@link aggregateCacheHitTotals} keeps.
 */
export function measureKnowledgeBudgetPressure(
  lines: LedgerLine[],
  entryWeights: Record<string, number>,
): KnowledgeBudgetPressure | undefined {
  const perSpawn: number[] = [];
  for (const l of lines) {
    if (l.step !== "learnings.injected" || !Array.isArray(l.dropped)) continue;
    let weight = 0;
    for (const id of l.dropped) {
      if (typeof id === "string" && typeof entryWeights[id] === "number") weight += entryWeights[id];
    }
    if (weight > 0) perSpawn.push(weight);
  }
  if (perSpawn.length === 0) return undefined;
  return {
    spawnsMeasured: perSpawn.length,
    droppedWeightP50: percentile(perSpawn, 50),
    droppedWeightP90: percentile(perSpawn, 90),
  };
}

/** The ~4 characters per token heuristic that prices the marginal cap increase below. */
export { CHARS_PER_TOKEN };

/** Below this many p90 dropped chars, the pressure is trivial — less than one typical dropped
 *  fact line — so it is not worth pricing a raise over. */
export const TRIVIAL_DROPPED_WEIGHT_CHARS = 40;

/** A derived recommendation for the knowledge-budget cap, carrying the inputs that produced it
 *  so the recommendation is auditable, not just the number. */
export interface KnowledgeBudgetDerivation {
  currentCapChars: number;
  pressure: KnowledgeBudgetPressure | undefined;
  /** 0 unless `changed`. */
  deltaChars: number;
  deltaTokens: number;
  /** The {@link cacheHitRatio} the delta was priced at, or `undefined` when unpriceable. */
  cacheHitRatioUsed: number | undefined;
  /** Equals `currentCapChars` unless `changed`. */
  recommendedCapChars: number;
  changed: boolean;
  /** Human-readable justification, for the baseline file's record. */
  reason: string;
}

/**
 * Combines {@link measureKnowledgeBudgetPressure}'s percentiles with `cacheMix` to recommend a
 * cap. "No change" is the default: raises only when p90 dropped weight is non-trivial (>=
 * {@link TRIVIAL_DROPPED_WEIGHT_CHARS}) and cache-mix data can price it. The new cap, when raised,
 * is `currentCapChars + droppedWeightP90` exactly, re-derivable byte for byte.
 */
export function deriveKnowledgeBudgetCap(
  pressure: KnowledgeBudgetPressure | undefined,
  cacheMix: CacheHitTokens | undefined,
  currentCapChars: number,
): KnowledgeBudgetDerivation {
  const cacheHitRatioUsed = cacheMix ? cacheHitRatio(cacheMix) : undefined;

  if (!pressure) {
    return {
      currentCapChars,
      pressure,
      deltaChars: 0,
      deltaTokens: 0,
      cacheHitRatioUsed,
      recommendedCapChars: currentCapChars,
      changed: false,
      reason: "no measurable dropped-fact weight in the window (no learnings.injected rows with a resolvable dropped id)",
    };
  }
  if (pressure.droppedWeightP90 < TRIVIAL_DROPPED_WEIGHT_CHARS) {
    return {
      currentCapChars,
      pressure,
      deltaChars: 0,
      deltaTokens: 0,
      cacheHitRatioUsed,
      recommendedCapChars: currentCapChars,
      changed: false,
      reason: `p90 dropped weight ${pressure.droppedWeightP90} chars is below the ${TRIVIAL_DROPPED_WEIGHT_CHARS}-char triviality floor`,
    };
  }
  const deltaChars = pressure.droppedWeightP90;
  const deltaTokens = Math.ceil(deltaChars / CHARS_PER_TOKEN);
  if (cacheHitRatioUsed === undefined) {
    return {
      currentCapChars,
      pressure,
      deltaChars,
      deltaTokens,
      cacheHitRatioUsed,
      recommendedCapChars: currentCapChars,
      changed: false,
      reason: `p90 dropped weight ${deltaChars} chars (${deltaTokens} tokens) is non-trivial, but no cache-mix data was available to price the delta — a raise that cannot be priced is not recommended`,
    };
  }
  return {
    currentCapChars,
    pressure,
    deltaChars,
    deltaTokens,
    cacheHitRatioUsed,
    recommendedCapChars: currentCapChars + deltaChars,
    changed: true,
    reason:
      `p90 dropped weight ${deltaChars} chars (${deltaTokens} tokens) priced at the measured ` +
      `${(cacheHitRatioUsed * 100).toFixed(1)}% cache-hit ratio -- raising the cap by the measured pressure`,
  };
}

/** The `board_review.ran` fields {@link DigestSummary.boardReview} carries, read straight off the
 *  row the daemon tick writes. Every field is optional: a row from an older or newer writer
 *  degrades to a partial line rather than a throw. */
export interface BoardReviewDigestSnapshot {
  oldestOpenAgeHours?: number;
  redCount?: number;
  unhandledEscalationCount?: number;
  itemsConsidered?: number;
  proposals?: number;
}

/** One `sweep.repeat_escalated` trip {@link DigestSummary.repeatEscalations} carries (sweep.ts's
 *  W1-T2345 counter). Every field optional, for the same reason as {@link BoardReviewDigestSnapshot}. */
export interface RepeatEscalationDigestEntry {
  prNumber?: number;
  disposition?: string;
  streak?: number;
}

/** One `sweep.repair_filing_suppressed` trip {@link DigestSummary.repairFilingsSuppressed} carries
 *  (W1-T2416, fired when a due surface's most recent verdict for its own `repair#<surface>` origin
 *  is `rejected`). Every field optional, for the same reason as {@link BoardReviewDigestSnapshot}. */
export interface RepairFilingSuppressedDigestEntry {
  id?: string;
  surface?: string;
  distinctPrCount?: number;
  rejectedEntryId?: string;
}

/**
 * A window's digest counts. A *snapshot* field (`alerts`, `issues`, `inbox`, `boardReview`) is
 * latest-wins, never summed; an *events* field (`repeatEscalations`, `repairFilingsSuppressed`)
 * is additive, deduped by its own key since the ledger union can replay a row across rotations.
 * Every field from `inbox` on is soft-composed by {@link renderDigest}: its line is omitted,
 * never a placeholder, so a digest predating the field renders unchanged. Why: docs/forensics/digest.md
 */
export interface DigestSummary {
  sinceIso: string;
  /** What the windowed union actually reached (W1-T2388); read only to say an incomplete read,
   *  never to decide anything. {@link buildDigest} always sets it. */
  read?: DigestWindowRead;
  merged: string[];
  blocked: Array<{ taskId: string; verdict: string; prUrl?: string }>;
  escalations: Array<{ taskId: string; class: string; issueUrl: string }>;
  costUsd: number;
  /** The latest `ops.alerts_polled` snapshot inside the window. */
  alerts?: AlertsPollSummary;
  /** The latest `issues.polled` snapshot inside the window. */
  issues?: IssuesPollSummary;
  /** The latest `inbox.polled` snapshot inside the window. */
  inbox?: InboxPollSummary;
  /** Cache-hit ratio totals for this window. See {@link aggregateCacheHitTotals}. */
  cacheHit?: CacheHitTotals;
  workerStops?: WorkerStopTotals;
  learningUsefulness?: LearningUsefulness;
  learningOutcomes?: LearningOutcomeSummary;
  knowledgeMeasured?: KnowledgeMeasuredSummary;
  wipeTestEffects?: WipeTestFactorEffect[];
  gateFireRates?: GateFireRateSummary;
  ledgerWriters?: LedgerWriterFlag[];
  /** The latest `board_review.ran` snapshot. Reads `.ran` alone of the rung's three steps —
   *  `.fired` duplicates it and `.skipped` is the cadence working as intended. */
  boardReview?: BoardReviewDigestSnapshot;
  /** Every `sweep.repeat_escalated` trip — a PR whose verdict hasn't moved for
   *  `repeatDispositionBound` consecutive derivations on an unchanged head. */
  repeatEscalations?: RepeatEscalationDigestEntry[];
  /** W1-T19179 — what became of each safety stop that a second model settled, and each one that held for two hours. */
  safetyStops?: string[];
  /** Every `sweep.repair_filing_suppressed` trip (W1-T2416). */
  repairFilingsSuppressed?: RepairFilingSuppressedDigestEntry[];
  /** Count of `review.downgrade_suppressed` lines (W1-T178): a semantic-lane downgrade
   *  suppressed because the deterministic floor still passed on an unchanged head. */
  verdictDowngradesSuppressed: number;
  /** W1-T2765: per-part prompt bytes over the window, or `undefined` when no `prompt.manifest`
   *  row was read. Rendered as "not observed", never as a zero row. */
  promptParts?: PromptPartsSummary;
}

/**
 * W1-T2765 — ONE PART'S FIGURES OVER ONE WINDOW. `present` and `observed` are counted separately:
 * a part absent from every run is a real fact, and folding it into a byte average would report a
 * smaller prompt than the fleet sends.
 */
export interface PromptPartWindow {
  name: string;
  /** Manifest rows naming this part at all. */
  observedRuns: number;
  /** Rows carrying it with `present: true` — the only rows whose bytes are counted. */
  presentRuns: number;
  /** p50/p90 bytes over the PRESENT rows only. Both 0 when the part was never present. */
  bytesP50: number;
  bytesP90: number;
}

/** W1-T2765 — the digest's prompt-parts section, or `undefined` when the window carried no
 *  `prompt.manifest` row at all. `undefined` rather than an empty summary is the P48 no-naked-zero
 *  discipline: "not observed" and "observed, zero bytes" are different claims. */
export interface PromptPartsSummary {
  /** Manifest rows in the window. Never 0 — an empty window returns `undefined`. */
  rows: number;
  parts: PromptPartWindow[];
  /** Manifest rows found BEFORE `sinceIso` in the same input. Usually 0 in the production path —
   *  see {@link summarizePromptParts}'s own note on why. */
  priorRows: number;
  /** The part whose p50 grew most against the prior window. Absent when `priorRows` is 0, or when
   *  nothing grew — never a zero-growth row standing in for "no comparison". */
  grewMost?: { name: string; fromP50: number; toP50: number };
}

/**
 * W1-T2765 — GIVE THE PROMPT MANIFEST A READER: the `prompt.manifest` rows (W1-T2297) had a
 * writer and no reader. BYTES, NOT TOKENS, ON PURPOSE — the manifest's own unit; no tokenizer.
 *
 * THE PRIOR WINDOW IS WEAKER THAN IT LOOKS. `readDigestWindow` filters rows to the window BEFORE
 * `summarize` sees them (a memory bound; an earlier draft OOMed), so on the production path
 * `priorRows` is 0 and `grewMost` absent. Growth is reported only when a caller passes lines
 * reaching further back than `sinceIso` (the tests do, `rmd digest` does not). Widening that
 * reader is a memory decision, not taken here.
 */
export function summarizePromptParts(lines: LedgerLine[], sinceIso: string): PromptPartsSummary | undefined {
  const partsOf = (l: LedgerLine): PromptManifestRow[] =>
    l.step === "prompt.manifest" && Array.isArray(l.parts) ? (l.parts as PromptManifestRow[]) : [];
  const fold = (rows: LedgerLine[]): Map<string, { observed: number; present: number; bytes: number[] }> => {
    const acc = new Map<string, { observed: number; present: number; bytes: number[] }>();
    for (const l of rows) {
      for (const p of partsOf(l)) {
        if (typeof p?.name !== "string") continue;
        const e = acc.get(p.name) ?? { observed: 0, present: 0, bytes: [] };
        e.observed++;
        if (p.present === true && typeof p.bytes === "number") {
          e.present++;
          e.bytes.push(p.bytes);
        }
        acc.set(p.name, e);
      }
    }
    return acc;
  };

  const manifests = lines.filter((l) => l.step === "prompt.manifest" && typeof l.ts === "string");
  const current = manifests.filter((l) => (l.ts as string) >= sinceIso);
  if (current.length === 0) return undefined;
  const prior = manifests.filter((l) => (l.ts as string) < sinceIso);

  const currentFold = fold(current);
  const parts: PromptPartWindow[] = [...currentFold.entries()]
    .map(([name, e]) => ({
      name,
      observedRuns: e.observed,
      presentRuns: e.present,
      bytesP50: e.bytes.length ? percentile(e.bytes, 50) : 0,
      bytesP90: e.bytes.length ? percentile(e.bytes, 90) : 0,
    }))
    .sort((a, b) => b.bytesP50 - a.bytesP50 || a.name.localeCompare(b.name));

  let grewMost: PromptPartsSummary["grewMost"];
  if (prior.length > 0) {
    const priorFold = fold(prior);
    let best = 0;
    for (const p of parts) {
      const before = priorFold.get(p.name);
      if (!before || before.bytes.length === 0) continue; // no comparison, never a growth-from-zero
      const fromP50 = percentile(before.bytes, 50);
      const delta = p.bytesP50 - fromP50;
      if (delta > best) {
        best = delta;
        grewMost = { name: p.name, fromP50, toP50: p.bytesP50 };
      }
    }
  }
  return { rows: current.length, parts, priorRows: prior.length, ...(grewMost ? { grewMost } : {}) };
}

/** W1-T2765 — the manifest row shape this reader consumes, structurally (never imported, so the
 *  digest keeps its "ledger lines in, string out" contract). */
interface PromptManifestRow {
  name?: unknown;
  present?: unknown;
  bytes?: unknown;
}

/** W1-T2765 — the digest's PROMPT PARTS line(s). "not observed" when the window carried no
 *  manifest row, never a zero row (P48). */
export function renderPromptParts(s: PromptPartsSummary | undefined): string {
  if (!s) return "prompt parts: (not observed this window)";
  const body = s.parts
    .map((p) => `${p.name} p50 ${p.bytesP50}B p90 ${p.bytesP90}B (present ${p.presentRuns}/${p.observedRuns})`)
    .join("; ");
  const growth = s.grewMost
    ? `; grew most: ${s.grewMost.name} ${s.grewMost.fromP50}B -> ${s.grewMost.toP50}B`
    : s.priorRows === 0
    ? "; growth: (no prior window read)"
    : "; growth: (none)";
  return `prompt parts (${s.rows} run(s)): ${body}${growth}`;
}

/** Reduce the day's ledger lines to the counts a digest reports. Pure over its input. */
export interface LearningUsefulness {
  reports: number;
  silent: number;
  offered: number;
  used: number;
  leastUseful: Array<{ id: string; offered: number; used: number; mean: number }>;
}

export function summarizeLearningUsefulness(lines: LedgerLine[], n = 10): LearningUsefulness | undefined {
  const rows = lines.filter((l) => l.step === "learnings.used");
  if (rows.length === 0) return undefined;
  const usage = foldLearningUsage(rows as Array<Record<string, unknown>>);
  const counts = Object.values(usage);
  return {
    reports: rows.filter((r) => r.silent !== true).length,
    silent: rows.filter((r) => r.silent === true).length,
    offered: counts.reduce((sum, c) => sum + c.offered, 0),
    used: counts.reduce((sum, c) => sum + c.used, 0),
    leastUseful: leastUsefulLearnings(usage, n),
  };
}

export function renderLearningUsefulness(u: LearningUsefulness): string {
  const share = u.offered > 0 ? `${Math.round((u.used / u.offered) * 100)}%` : "n/a";
  const least = u.leastUseful.map((l) => `${l.id} (${l.used}/${l.offered})`).join(", ");
  return `learnings used: ${u.used} of ${u.offered} offered (${share}) over ${u.reports} reports, ${u.silent} silent; least useful: ${least || "none yet"}`;
}

/** W1-T4241 — the outcome fold plus learnings whose effect and `LEARNINGS_USED` posterior disagree in sign.
 *  W1-T11115: a disagreement names the revision whose verdict it is; the used-mean is still per id. */
export interface LearningOutcomeSummary {
  report: LearningOutcomeReport;
  disagreements: Array<{ id: string; contentId: string; verdict: "helps" | "hurts"; usedMean: number }>;
}

/** W1-T11115: the cohort label a rendered outcome carries. A `knowledge.measured` row written before
 *  W1-T11115 pooled revisions under one id, so its verdicts are labelled legacy, never today's content. */
function revisionLabel(contentId: unknown): string {
  return typeof contentId === "string" ? `[${contentId}]` : "[legacy: revision unknown]";
}

/** Folds every line read, but `buildDigest` reads about a day, so most learnings read `unmeasurable`;
 *  W1-T4243's cadence rung cumulates over weeks. `undefined` when no run carried a propensity. */
export function summarizeLearningOutcomes(lines: LedgerLine[]): LearningOutcomeSummary | undefined {
  const report = foldLearningOutcomes(lines);
  if (report.runs === 0 && report.excludedNoVerdict === 0) return undefined;
  // W1-T11115: the usage counts are keyed by learning id, so they start with no prototype. On `{}`, a
  // `__proto__` id would fold into Object.prototype, and `constructor` would read an inherited member.
  const usage = foldLearningUsage(
    lines.filter((l) => l.step === "learnings.used") as Array<Record<string, unknown>>,
    Object.create(null) as LearningUsage,
  );
  const disagreements: LearningOutcomeSummary["disagreements"] = [];
  for (const l of report.learnings) {
    if (l.verdict !== "helps" && l.verdict !== "hurts") continue;
    const usedMean = learningValue(l.id, usage).mean;
    if ((l.verdict === "hurts" && usedMean > 0.5) || (l.verdict === "helps" && usedMean < 0.5)) {
      disagreements.push({ id: l.id, contentId: l.contentId, verdict: l.verdict, usedMean });
    }
  }
  return { report, disagreements };
}

export interface KnowledgeMeasuredSummary {
  ts: string;
  status: string;
  refusedReason?: string;
  windowDays: number;
  gaps?: KnowledgeGapReport;
  outcomes?: LearningOutcomeReport;
}

export function summarizeKnowledgeMeasured(lines: readonly LedgerLine[]): KnowledgeMeasuredSummary | undefined {
  let latest: LedgerLine | undefined;
  for (const l of lines) {
    if (l.step !== "knowledge.measured" || typeof l.ts !== "string") continue;
    if (latest === undefined || l.ts > (latest.ts as string)) latest = l;
  }
  if (latest === undefined) return undefined;
  const obj = (v: unknown) => (typeof v === "object" && v !== null ? v : undefined);
  return {
    ts: latest.ts as string,
    status: typeof latest.status === "string" ? latest.status : "unknown",
    ...(typeof latest.refused_reason === "string" ? { refusedReason: latest.refused_reason } : {}),
    windowDays: typeof latest.window_days === "number" ? latest.window_days : 0,
    ...(obj(latest.gaps) ? { gaps: latest.gaps as KnowledgeGapReport } : {}),
    ...(obj(latest.outcomes) ? { outcomes: latest.outcomes as LearningOutcomeReport } : {}),
  };
}

export function renderKnowledgeMeasured(s: KnowledgeMeasuredSummary): string {
  // W1-T19132: a measurement run that stops finishing leaves its last result here, so the line names the result's day.
  const head = `knowledge (measured ${s.ts.slice(0, 10)}, ${s.windowDays}d`;
  if (s.status !== "measured" || !s.gaps) return `${head}): refused: ${s.refusedReason ?? `status ${s.status}`}`;
  const g = s.gaps;
  const count = (v: string) => g.areas.filter((a) => a.verdict === v).length;
  const blind = g.areas
    .filter((a) => a.verdict === "blind")
    .map((a) => `${a.area} (failed ${a.silentFailed}/${a.failed} silent vs clean ${a.silentClean}/${a.clean})`);
  const o = s.outcomes;
  const effects = (o?.learnings ?? [])
    .filter((l) => l.verdict === "helps" || l.verdict === "hurts")
    .map((l) => `${l.id} ${l.verdict} ${l.effect! >= 0 ? "+" : ""}${l.effect!.toFixed(2)} ${revisionLabel(l.contentId)}`);
  return (
    `${head}, ${g.runs} run(s)): blind: ${blind.join("; ") || "none"}; ` +
    `areas: blind ${count("blind")}, covered ${count("covered")}, no-association ${count("no-association")}, unmeasurable ${count("unmeasurable")}; ` +
    `excluded ${g.excludedNoVerdict} without a verdict, ${g.excludedMasked} masked, ${g.unmapped} unmapped; ` +
    `outcomes: ${effects.join("; ") || "no measured effect"} (${o?.runs ?? 0} contested run(s))`
  );
}

export function renderLearningOutcomes(s: LearningOutcomeSummary): string {
  const r = s.report;
  const window = r.window ? `${r.window.from} .. ${r.window.to}` : "no contributing run";
  const measured = r.learnings.filter((l) => l.verdict !== "unmeasurable");
  const fmt = (l: LearningOutcomeReport["learnings"][number]) =>
    `${l.id} ${l.effect! >= 0 ? "+" : ""}${l.effect!.toFixed(2)} ±${l.se!.toFixed(2)} (n ${l.injected}/${l.dropped}) ${revisionLabel(l.contentId)}`;
  const effects = measured.filter((l) => l.verdict !== "no-detectable-effect");
  const disagree = s.disagreements.map((d) => `${d.id} ${d.verdict} but used-mean ${d.usedMean.toFixed(2)} ${revisionLabel(d.contentId)}`).join(", ");
  const reasons = Object.entries(r.excludedRevision).filter(([, n]) => n > 0);
  const unpinned = reasons.length > 0
    ? `, ${reasons.reduce((sum, [, n]) => sum + n, 0)} without a single revision (${reasons.map(([why, n]) => `${why} ${n}`).join(", ")})`
    : "";
  return (
    `learning outcomes (${r.runs} contested run(s), ${window}; excluded ${r.excludedNoVerdict} without a verdict, ` +
    `${r.excludedTrimmed} trimmed${unpinned}): ${effects.map(fmt).join("; ") || "no detectable effect"}; ` +
    `${measured.length} measured, ${r.learnings.length - measured.length} unmeasurable` +
    (disagree ? `; disagrees with LEARNINGS_USED: ${disagree}` : "")
  );
}

export function summarizeWipeTestEffects(lines: readonly LedgerLine[]): WipeTestFactorEffect[] | undefined {
  const pairs = lines.map(wipeTestPairFromLedgerObject).filter((p): p is WipeTestPair => p !== undefined);
  return pairs.length === 0 ? undefined : estimateWipeTestFactorEffects(pairs);
}

function signed(n: number): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(2)}`;
}

function renderEstimate(name: string, e: WipeTestEffectEstimate): string {
  const interval = e.low !== null && e.high !== null ? ` [${e.low.toFixed(2)}, ${e.high.toFixed(2)}]` : "";
  return `${name} ${signed(e.mean ?? 0)}${interval}`;
}

export function renderWipeTestEffects(effects: readonly WipeTestFactorEffect[]): string {
  const one = (e: WipeTestFactorEffect): string => {
    if (e.pairs === 0) return `${e.factor} 0 pair(s): not measured`;
    const body = [renderEstimate("turns", e.turns), renderEstimate("landed", e.landed), renderEstimate("cost", e.cost)].join(", ");
    return `${e.factor} ${e.pairs} pair(s): ${body}${e.turns.halfWidth === null ? " (no interval below 2 pairs)" : ""}`;
  };
  return `ablation (wipe-test): ${effects.map(one).join("; ")} (+ = the factor helps)`;
}

export function summarize(lines: LedgerLine[], sinceIso: string): DigestSummary {
  const since = collectSince(lines, sinceIso);
  const summary: DigestSummary = {
    sinceIso,
    merged: [],
    blocked: [],
    escalations: [],
    costUsd: 0,
    verdictDowngradesSuppressed: 0,
  };
  // W1-T2765: folded over the FULL input, not `since` — the prior window it compares against is
  // whatever the caller read before `sinceIso`, and `collectSince` would have removed it.
  const promptParts = summarizePromptParts(lines, sinceIso);
  if (promptParts) summary.promptParts = promptParts;
  for (const l of since) {
    if (l.step === "review.downgrade_suppressed") summary.verdictDowngradesSuppressed++;
    if (l.step === "verdict" && typeof l.task_id === "string") {
      if (l.verdict === "merged") {
        summary.merged.push(l.task_id);
      } else if (typeof l.verdict === "string" && l.verdict.startsWith("blocked")) {
        summary.blocked.push({ taskId: l.task_id, verdict: l.verdict, prUrl: typeof l.pr_url === "string" ? l.pr_url : undefined });
      }
      if (typeof l.cost_usd === "number") summary.costUsd += l.cost_usd;
    }
    if (l.step === "escalation.issue_opened" && typeof l.task_id === "string" && typeof l.issue_url === "string") {
      summary.escalations.push({ taskId: l.task_id, class: String(l.class ?? "?"), issueUrl: l.issue_url });
    }
    if (l.step === "ops.alerts_polled" && l.alerts && typeof l.alerts === "object") {
      summary.alerts = l.alerts as AlertsPollSummary;
    }
    if (l.step === "issues.polled" && l.issues && typeof l.issues === "object") {
      summary.issues = l.issues as IssuesPollSummary;
    }
    if (l.step === "inbox.polled" && l.inbox && typeof l.inbox === "object") {
      summary.inbox = l.inbox as InboxPollSummary;
    }
    // The rung's own row, latest-wins like the three above — read here, never re-derived.
    if (l.step === "board_review.ran") {
      summary.boardReview = {
        oldestOpenAgeHours: typeof l.oldestOpenAgeHours === "number" ? l.oldestOpenAgeHours : undefined,
        redCount: typeof l.redCount === "number" ? l.redCount : undefined,
        unhandledEscalationCount: typeof l.unhandledEscalationCount === "number" ? l.unhandledEscalationCount : undefined,
        itemsConsidered: typeof l.itemsConsidered === "number" ? l.itemsConsidered : undefined,
        proposals: typeof l.proposals === "number" ? l.proposals : undefined,
      };
    }
    // W1-T2345's counter trip, read here. Why: docs/forensics/digest.md
    if (l.step === "sweep.repeat_escalated") {
      const prNumber = typeof l.pr_number === "number" ? l.pr_number : undefined;
      const list = (summary.repeatEscalations ??= []);
      // Dedup on PR number: a rotation artefact must never read as a second stuck PR.
      if (prNumber === undefined || !list.some((e) => e.prNumber === prNumber)) {
        list.push({
          prNumber,
          disposition: typeof l.disposition === "string" ? l.disposition : undefined,
          streak: typeof l.streak === "number" ? l.streak : undefined,
        });
      }
    }
    const stop = safetyStopLine(l);
    if (stop !== undefined && (summary.safetyStops ??= []).indexOf(stop) === -1) summary.safetyStops.push(stop);
    // W1-T2416's suppression row, read the same shape as `sweep.repeat_escalated` above.
    if (l.step === "sweep.repair_filing_suppressed") {
      const id = typeof l.id === "string" ? l.id : undefined;
      const list = (summary.repairFilingsSuppressed ??= []);
      // Dedup on the filing's own id: a rotation artefact must never read as a second suppression.
      if (id === undefined || !list.some((e) => e.id === id)) {
        list.push({
          id,
          surface: typeof l.surface === "string" ? l.surface : undefined,
          distinctPrCount: typeof l.distinct_pr_count === "number" ? l.distinct_pr_count : undefined,
          rejectedEntryId: typeof l.rejected_entry_id === "string" ? l.rejected_entry_id : undefined,
        });
      }
    }
  }
  summary.cacheHit = aggregateCacheHitTotals(since);
  summary.workerStops = aggregateWorkerStops(since);
  summary.learningUsefulness = summarizeLearningUsefulness(since);
  const learningOutcomes = summarizeLearningOutcomes(lines);
  if (learningOutcomes) summary.learningOutcomes = learningOutcomes;
  const knowledgeMeasured = summarizeKnowledgeMeasured(since);
  if (knowledgeMeasured) summary.knowledgeMeasured = knowledgeMeasured;
  const wipeTestEffects = summarizeWipeTestEffects(lines);
  if (wipeTestEffects) summary.wipeTestEffects = wipeTestEffects;
  summary.gateFireRates = summarizeGateFireRates(since);
  return summary;
}

/** W1-T4100 (i): `window`'s top five steps by (re-serialised) bytes; an empty `baseline` flags none, as all-"new" is noise. */
export function summarizeLedgerWriters(window: LedgerLine[], baseline: LedgerLine[] = []): LedgerWriterFlag[] | undefined {
  if (window.length === 0) return undefined;
  const current = window.map((l) => JSON.stringify(l));
  if (baseline.length > 0) return flagAnomalousLedgerWriters(current, baseline.map((l) => JSON.stringify(l)), { limit: 5 });
  return topLedgerWriters(current, 5).map((w) => ({ ...w, aboveHistoricalShare: false }));
}

export function renderLedgerWriters(writers: readonly LedgerWriterFlag[]): string {
  const one = (w: LedgerWriterFlag): string =>
    `${w.step} ${Math.round(w.shareOfBytes * 100)}% (${w.lineCount} rows, ${w.bytes} B)${w.aboveHistoricalShare ? " ABOVE ITS HISTORICAL SHARE" : ""}`;
  return `top ledger writers: ${writers.map(one).join(", ")}`;
}

/** A task's page on the operator console (app.remudero.com's `/task/[taskId]`, W1-T4563), for a
 *  link pushed into a message app. `consoleBaseUrl` is the CONSOLE's base ({@link
 *  import("./config.js").consoleAppUrl}), never the control gateway's: the daemon serves no
 *  console, so the old `<gateway>/#task=<id>` hash link opened nothing. */
export function consoleCardUrl(consoleBaseUrl: string, taskId: string): string {
  return `${consoleBaseUrl.replace(/\/+$/, "")}/task/${encodeURIComponent(taskId)}`;
}

/**
 * Render a {@link DigestSummary} as the digest text a human reads once a day. `consoleBaseUrl`,
 * when given, appends a console deep link to each escalation line; omitted, the escalations line
 * renders exactly as before that field existed.
 */
export function renderDigest(s: DigestSummary, consoleBaseUrl?: string): string {
  // W1-T2388: an incomplete read must never look like a quiet board — stated on its own line,
  // never inferred from short output. A complete read renders exactly as before this existed.
  const incomplete: string[] = [];
  if (s.read && s.read.unread.length > 0) incomplete.push(`${s.read.unread.length} rotation(s) unreadable`);
  if (s.read && s.read.archivesTruncated > 0) {
    incomplete.push(`${s.read.archivesTruncated} rotation(s) past the ${s.read.capsApplied.maxArchives} archive cap`);
  }
  if (s.read && s.read.rowsTruncated > 0) {
    incomplete.push(`${s.read.rowsTruncated} row(s) past the ${s.read.capsApplied.maxRows} row cap`);
  }
  const lines = [
    `Remudero daily digest — since ${s.sinceIso}`,
    ...(incomplete.length ? [`INCOMPLETE READ — this digest is missing rows: ${incomplete.join("; ")}`] : []),
    `merged: ${s.merged.length ? s.merged.join(", ") : "(none)"}`,
    `blocked: ${
      s.blocked.length ? s.blocked.map((b) => `${b.taskId} (${b.verdict}${b.prUrl ? ` — ${b.prUrl}` : ""})`).join(", ") : "(none)"
    }`,
    `escalations: ${
      s.escalations.length
        ? s.escalations
            .map((e) => `[${e.class}] ${e.taskId} — ${e.issueUrl}${consoleBaseUrl ? ` — ${consoleCardUrl(consoleBaseUrl, e.taskId)}` : ""}`)
            .join(", ")
        : "(none)"
    }`,
    `alerts: ${s.alerts ? renderAlertsSummary(s.alerts) : "(no poll this window)"}`,
    `issues reviewed: ${s.issues ? renderIssuesSummary(s.issues) : "(no poll this window)"}`,
    // W1-T112: soft-composed, never a placeholder — see the `inbox` field's doc on DigestSummary.
    ...(s.inbox ? [`inbox: ${renderInboxPollSummary(s.inbox)}`] : []),
    // Soft-composed like `inbox` above; see the `boardReview` field's doc.
    ...(s.boardReview ? [`board review: ${renderBoardReviewSnapshot(s.boardReview)}`] : []),
    // Soft-composed like `board review` above; see the `repeatEscalations` field's doc.
    ...(s.repeatEscalations?.length ? [`stuck (repeat bound): ${renderRepeatEscalations(s.repeatEscalations)}`] : []),
    ...(s.safetyStops?.length ? [`safety stops: ${s.safetyStops.join("; ")}`] : []),
    // Soft-composed like `stuck (repeat bound)` above; see the `repairFilingsSuppressed` field's doc.
    ...(s.repairFilingsSuppressed?.length
      ? [`repair filings suppressed (prior rejection): ${renderRepairFilingsSuppressed(s.repairFilingsSuppressed)}`]
      : []),
    // W1-T929: soft-composed (see the `cacheHit` field's doc): two lines, per-run and per-class.
    ...(s.cacheHit ? [renderCacheHitLine("cache hit by run", s.cacheHit.byRun), renderCacheHitLine("cache hit by class", s.cacheHit.byClass)] : []),
    ...(s.workerStops ? [renderWorkerStops("worker stops by run", s.workerStops.byRun), renderWorkerStops("worker stops by class", s.workerStops.byClass)] : []),
    ...(s.learningUsefulness ? [renderLearningUsefulness(s.learningUsefulness)] : []),
    ...(s.learningOutcomes ? [renderLearningOutcomes(s.learningOutcomes)] : []),
    ...(s.knowledgeMeasured ? [renderKnowledgeMeasured(s.knowledgeMeasured)] : []),
    ...(s.wipeTestEffects ? [renderWipeTestEffects(s.wipeTestEffects)] : []),
    ...(s.gateFireRates ? [renderGateFireRates(s.gateFireRates)] : []),
    ...(s.ledgerWriters?.length ? [renderLedgerWriters(s.ledgerWriters)] : []),
    `verdict downgrades suppressed: ${s.verdictDowngradesSuppressed}`,
    `notional cost: $${s.costUsd.toFixed(2)}`,
    // W1-T2765: ALWAYS rendered — an absent line would read as a quiet window, not an unread meter.
    renderPromptParts(s.promptParts),
  ];
  return lines.join("\n");
}

/** W1-T19179 — one safety-stop row in words; undefined for any other row. A dropped task names its fault here, since nobody was asked. */
function safetyStopLine(row: LedgerLine): string | undefined {
  const pr = typeof row.pr_url === "string" ? row.pr_url : `#${String(row.pr_number)}`;
  const fault = Array.isArray(row.faults) && row.faults.length > 0 ? `: ${String(row.faults[0]).replace(/\s+/g, " ").slice(0, 200)}` : "";
  switch (row.step) {
    case RISK_STOP_CHECKED_STEP:
      return row.decided_by === "second_opinion" && row.label === "false_alarm" ? `${pr} lifted, no real fault` : undefined;
    case RISK_STOP_REBUILT_STEP:
      return `${String(row.task_id)} built again after ${pr}${fault}`;
    case RISK_STOP_DROP_STEP:
      return `${String(row.task_id)} dropped after ${String(row.rebuilds)} rebuilds${typeof row.successor_origin === "string" ? ", a smaller task replaces it" : ""} (${pr})${fault}`;
    case RISK_STOP_OVERDUE_STEP:
      return `${pr} still held after ${Math.floor(Number(row.held_ms) / 3_600_000)} hours`;
    default:
      return undefined;
  }
}

/** One line for {@link DigestSummary.repeatEscalations}, naming the verdict that would not move
 *  and how many consecutive derivations it survived. Every field optional. */
function renderRepeatEscalations(entries: RepeatEscalationDigestEntry[]): string {
  return entries
    .map((e) => {
      const who = e.prNumber !== undefined ? `#${e.prNumber}` : "(pr unknown)";
      const what = e.disposition ? ` ${e.disposition}` : "";
      const many = e.streak !== undefined ? ` x${e.streak}` : "";
      return `${who}${what}${many}`;
    })
    .join(", ");
}

/** One line for {@link DigestSummary.repairFilingsSuppressed} (W1-T2416), naming the surface, its
 *  distinct-PR count, and the rejected entry that suppressed it. */
function renderRepairFilingsSuppressed(entries: RepairFilingSuppressedDigestEntry[]): string {
  return entries
    .map((e) => {
      const who = e.surface ?? "(surface unknown)";
      const count = e.distinctPrCount !== undefined ? ` x${e.distinctPrCount}` : "";
      const why = e.rejectedEntryId ? ` — suppressed by ${e.rejectedEntryId}` : "";
      return `${who}${count}${why}`;
    })
    .join(", ");
}

/** One line for {@link DigestSummary.boardReview}. Every field optional. */
function renderBoardReviewSnapshot(b: BoardReviewDigestSnapshot): string {
  const parts: string[] = [];
  if (typeof b.oldestOpenAgeHours === "number") parts.push(`oldest open ${b.oldestOpenAgeHours.toFixed(1)}h`);
  if (typeof b.redCount === "number") parts.push(`${b.redCount} red`);
  if (typeof b.unhandledEscalationCount === "number") parts.push(`${b.unhandledEscalationCount} unhandled escalation(s)`);
  if (typeof b.itemsConsidered === "number") parts.push(`${b.itemsConsidered} item(s) considered`);
  if (typeof b.proposals === "number") parts.push(`${b.proposals} proposal(s)`);
  return parts.length ? parts.join(", ") : "(ran, no counts recorded)";
}

/** The real fs behind {@link readDigestWindow} — the same shape {@link LedgerGrepFsDeps} names,
 *  so a test drives this reader with the fixtures that module's callers already use. */
const realDigestFs: LedgerGrepFsDeps = {
  readdirSync: (dir) => nodeReaddirSync(dir),
  existsSync: () => true,
  readFileSync: (path) => nodeReadFileSync(path),
  gunzipSync: (buf) => nodeGunzipSync(buf),
};

/** A BACKSTOP, not a policy — the window is the real bound. Exists only so an unbounded corpus
 *  can't make a reporter unbounded; when it bites, {@link renderDigest} says so.
 *  Why: docs/forensics/digest.md */
export const DIGEST_MAX_ARCHIVES = 1024;

/** THE PRIMARY CONTROL — binds on memory, not wall clock, since retaining every in-window row
 *  from the busiest measured window died with a heap OOM. {@link DIGEST_MAX_ARCHIVES} is the
 *  backstop; this is the bound that actually binds. Why: docs/forensics/digest.md */
export const DIGEST_MAX_ROWS = 250_000;

/** What one windowed union read actually reached — carried so the render can refuse to look quiet
 *  when it was merely incomplete. */
export interface DigestWindowRead {
  lines: LedgerLine[];
  archivesConsidered: number;
  /** Rows dropped because the row cap bit — always rendered, never silent. */
  rowsTruncated: number;
  /** Carried rather than re-read from the constants, so a render never names a bound the read
   *  did not use. */
  capsApplied: { maxArchives: number; maxRows: number };
  /** Skipped unopened because their filename stamp precedes `sinceIso`. */
  archivesSkippedByStamp: number;
  archivesRead: number;
  /** In-window, but not opened because {@link DIGEST_MAX_ARCHIVES} bit. */
  archivesTruncated: number;
  /** Opened and threw — partial coverage, never silence. */
  unread: string[];
}

/**
 * The digest's own windowed union read (W1-T2388), replacing an earlier read of the live ledger
 * path alone that missed every already-rotated row. An archive stamped before `sinceIso` is
 * skipped unopened; an unparseable stamp is read, never skipped. Deliberately not
 * `readLedgerUnionBounded` — that reader's early exit is sound only for callers reading a step's
 * newest row, never a count, and the digest sums and tallies. Deduped by exact line text.
 * Why: docs/forensics/digest.md
 */
export function readDigestWindow(
  ledgerPath: string,
  sinceIso: string,
  opts: { maxArchives?: number; maxRows?: number; fs?: LedgerGrepFsDeps; keep?: (row: LedgerLine) => boolean } = {},
): DigestWindowRead {
  const fs = opts.fs ?? realDigestFs;
  const cap = opts.maxArchives ?? DIGEST_MAX_ARCHIVES;
  const rowCap = opts.maxRows ?? DIGEST_MAX_ROWS;
  const dir = dirname(ledgerPath);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    // An unreadable directory reads as "no archives" — the live read below still answers. Never
    // a throw in a reporter.
  }
  const rotations = ledgerRotationEntries(names, dir);
  const inWindow = rotations.filter((e) => {
    const stamp = rotationStampIso(basename(e.path));
    return stamp === undefined || stamp >= sinceIso;
  });
  const skipped = rotations.length - inWindow.length;
  // Newest first, so a cap that bites drops the oldest in-window archives, and
  // `archivesTruncated` says how many.
  const ordered = [...inWindow].sort((a, b) => (a.path < b.path ? 1 : a.path > b.path ? -1 : 0));
  const opened = ordered.slice(0, cap);
  const seen = new Set<string>();
  const lines: LedgerLine[] = [];
  // Filter before retaining (the memory bound; the predicate is `collectSince`'s own). Live file
  // first, each file newest line first, so a bitten cap keeps the NEWEST rows; `lines` is reversed
  // back into time order at the end. Why: docs/forensics/digest.md
  const addText = (text: string): void => {
    const raws = text.split("\n");
    for (let i = raws.length - 1; i >= 0; i--) {
      const line = raws[i]!.trim();
      if (!line) continue;
      let parsed: LedgerLine;
      try {
        parsed = JSON.parse(line) as LedgerLine;
      } catch {
        continue; // a torn line is skipped, exactly as `readLedgerLines` already skips one
      }
      if (typeof parsed.ts !== "string" || (parsed.ts as string) < sinceIso) continue;
      if (opts.keep && !opts.keep(parsed)) continue; // before retention, so a narrow reader stays small
      if (seen.has(line)) continue;
      if (lines.length >= rowCap) { rowsTruncated++; continue; }
      seen.add(line);
      lines.push(parsed);
    }
  };
  let rowsTruncated = 0;
  const unread: string[] = [];
  try {
    addText(fs.readFileSync(ledgerPath).toString("utf8"));
  } catch {
    // The live file may genuinely not exist yet — `readLedgerLines` returns [] for that too.
  }
  for (const entry of opened) {
    try {
      const buf = fs.readFileSync(entry.path);
      addText((entry.form === "gzip" ? fs.gunzipSync(buf) : buf).toString("utf8"));
    } catch {
      // Recorded as unread, never skipped silently, so the render can state an incomplete read
      // instead of looking quiet — one corrupt rotation must not cost the whole digest.
      unread.push(entry.path);
    }
  }
  lines.reverse();
  return {
    lines,
    archivesConsidered: rotations.length,
    archivesSkippedByStamp: skipped,
    archivesRead: opened.length - unread.length,
    archivesTruncated: ordered.length - opened.length,
    rowsTruncated,
    capsApplied: { maxArchives: cap, maxRows: rowCap },
    unread,
  };
}

/**
 * Build the digest text straight from a ledger file, as of `sinceIso` — reading the windowed
 * union (W1-T2388), not the live file alone. `consoleBaseUrl` threads through to
 * {@link renderDigest}'s deep-link contract.
 */
export function buildDigest(ledgerPath: string, sinceIso: string, consoleBaseUrl?: string): string {
  const read = readDigestWindow(ledgerPath, sinceIso);
  const summary = summarize(read.lines, sinceIso);
  // W1-T4100: only when a rotation landed in the window — the churn the writers explain.
  const ledgerWriters = read.archivesRead > 0 ? summarizeLedgerWriters(read.lines) : undefined;
  return renderDigest({ ...summary, read, ...(ledgerWriters ? { ledgerWriters } : {}) }, consoleBaseUrl);
}

/** Build the digest from `ledgerPath` and deliver it over the SAME notify channel as real-time pings. */
export function sendDigest(ledgerPath: string, sinceIso: string, deps: NotifyDeps, consoleBaseUrl?: string): string {
  const text = buildDigest(ledgerPath, sinceIso, consoleBaseUrl);
  notify(text, deps);
  return text;
}

/**
 * Render a post-drain {@link RundownLine} array as one digest-channel message (W1-T144), the
 * push counterpart to `drain.ts`'s pull-view `renderRundown`. Every non-merged line carries a
 * {@link consoleCardUrl} deep link; a `merged` line stays a bare confirmation.
 */
export function renderRundownPush(lines: RundownLine[], consoleBaseUrl: string): string {
  const body =
    lines.length === 0
      ? ["(no tasks attempted)"]
      : lines.map((l) => {
          if (l.outcome === "merged") return `merged     : ${l.taskId}`;
          const link = consoleCardUrl(consoleBaseUrl, l.taskId);
          if (l.outcome === "escalated") return `escalated  : ${l.taskId} — [${l.escalation!.class}] ${l.escalation!.issueUrl} — ${link}`;
          return `blocked    : ${l.taskId}${l.detail ? ` — ${l.detail}` : ""} — ${link}`;
        });
  return ["Remudero drain rundown", ...body].join("\n");
}

/** Deliver a post-drain rundown over the same notify channel as {@link sendDigest} and
 *  `run-task.ts`'s MANUAL/HARD_STOP escalation pings — never a second, parallel sender. */
export function sendRundown(lines: RundownLine[], consoleBaseUrl: string, deps: NotifyDeps): string {
  const text = renderRundownPush(lines, consoleBaseUrl);
  notify(text, deps);
  return text;
}

// ── W1-T163: the digest is marker-aware, sharing lib/last-seen.ts's per-token marker with the
// console recap, so a pushed digest and a pulled recap cover the identical window.

/** The digest's pre-marker default lookback, used only the first time a token is seen so it
 *  reports the last day rather than the entire ledger's history. */
export function defaultDigestSinceIso(nowIso: string): string {
  return new Date(Date.parse(nowIso) - 24 * 60 * 60 * 1000).toISOString();
}

/** The `sinceIso` a marker-aware digest for `tokenId` would use right now, without advancing
 *  anything — exposed so a `--dry-run` preview can show it explicitly. */
export function resolveMarkerAwareSince(store: LastSeenStore, tokenId: string, nowIso: string): string {
  return store.get(tokenId) ?? defaultDigestSinceIso(nowIso);
}

/** Build (never send, never advance the marker) the digest text for `tokenId` off its current
 *  marker — a read-only preview used by `rmd digest --dry-run`. */
export function buildMarkerAwareDigest(
  ledgerPath: string,
  store: LastSeenStore,
  tokenId: string,
  nowIso: string,
  consoleBaseUrl?: string,
): { text: string; sinceIso: string } {
  const sinceIso = resolveMarkerAwareSince(store, tokenId, nowIso);
  return { text: buildDigest(ledgerPath, sinceIso, consoleBaseUrl), sinceIso };
}

/** Send a marker-aware digest for `tokenId`: deliver like {@link sendDigest}, then advance the
 *  same {@link LastSeenStore} `lib/board.ts`'s board view advances, so whichever happens first
 *  moves the marker and the other reports what's left. */
export function sendMarkerAwareDigest(
  ledgerPath: string,
  store: LastSeenStore,
  tokenId: string,
  deps: NotifyDeps,
  nowIso: string,
  consoleBaseUrl?: string,
): string {
  const sinceIso = resolveMarkerAwareSince(store, tokenId, nowIso);
  const text = sendDigest(ledgerPath, sinceIso, deps, consoleBaseUrl);
  store.advance(tokenId, nowIso);
  return text;
}

// ── W1-T2277: the digest's own cadence, interval, item-marking and delivery seam, reusing
// decideMeasurementCadence verbatim against the digest's own marker file and policy row.
// Why: docs/forensics/digest.md

/** The digest cadence's policy shape — a subset of
 *  {@link "./measurement-cadence.js".MeasurementCadencePolicy} with no `escalate`, since the
 *  digest only reads and sends, never drafts a proposal. */
export interface DigestCadencePolicy {
  enabled: boolean;
  minIntervalMinutes: number;
  maxPerDay: number;
}

/** The digest's own fire marker, distinct from `measurementCadenceMarkerPath`'s file, so the
 *  two cadences can never throttle one another. */
export function digestCadenceMarkerPath(root: string): string {
  return join(root, "state", "last-digest-cadence.json");
}

/** The digest cadence's real decision, reusing {@link decideMeasurementCadence} rather than a
 *  second decision function. */
export function digestCadenceCheck(opts: { root: string; policy: DigestCadencePolicy; now?: Date }): MeasurementCadenceDecision {
  const marker = readMeasurementCadenceMarker(digestCadenceMarkerPath(opts.root));
  return decideMeasurementCadence({
    policy: { ...opts.policy, escalate: false },
    marker,
    now: opts.now ?? new Date(),
  });
}

/** Record a digest fire, reusing {@link recordMeasurementCadenceFire}'s rolling-24h window. */
export function recordDigestCadenceFire(root: string, at: Date): void {
  const path = digestCadenceMarkerPath(root);
  mkdirSync(dirname(path), { recursive: true });
  recordMeasurementCadenceFire(path, at, 24 * 60 * 60 * 1000);
}

// ── The interval: read from policy, every console-offered value checked against the declared bound.

/** The console's offered digest-interval choices, in hours. Exported so no caller hand-copies. */
export const DIGEST_INTERVAL_OPTIONS_HOURS: readonly number[] = [1, 2, 4, 8, 12, 24];

/** {@link DIGEST_INTERVAL_OPTIONS_HOURS} converted to minutes. */
export function digestIntervalOptionsMinutes(): number[] {
  return DIGEST_INTERVAL_OPTIONS_HOURS.map((h) => h * 60);
}

/** One console-offered interval value that falls OUTSIDE a declared `[min, max]` bound. */
export interface DigestIntervalBoundViolation {
  hours: number;
  minutes: number;
  reason: string;
}

/** Every console-offered interval value outside `bounds` — checked, never assumed, so a future
 *  console change that widens the option set without widening the declared bound is caught here
 *  rather than silently clamped. */
export function digestIntervalOptionsOutOfBounds(bounds: { min: number; max: number }): DigestIntervalBoundViolation[] {
  const out: DigestIntervalBoundViolation[] = [];
  for (const hours of DIGEST_INTERVAL_OPTIONS_HOURS) {
    const minutes = hours * 60;
    if (minutes < bounds.min || minutes > bounds.max) {
      out.push({ hours, minutes, reason: `${minutes}m (${hours}h) is outside the declared bound [${bounds.min}, ${bounds.max}]` });
    }
  }
  return out;
}

// ── The two halves, marked per item: every deterministic figure carries the re-runnable query
// that reproduces it, and a generated item is marked per item, never only by its section.

/** A re-runnable, checkable figure. `query` is the literal instruction a reader re-runs to
 *  reproduce `value`, never prose describing the number. */
export interface DeterministicDigestItem {
  kind: "deterministic";
  label: string;
  value: string;
  query: string;
}

/** Text somebody wrote — a suggestion, never a measurement (Law 5: never generated here). */
export interface GenerativeDigestItem {
  kind: "generative";
  text: string;
}

export type DigestCadenceItem = DeterministicDigestItem | GenerativeDigestItem;

/** Render one {@link DigestCadenceItem}. A deterministic item with no re-runnable `query` is a
 *  bug and fails the render, thrown rather than silently printed unattributed. */
export function renderDigestCadenceItem(item: DigestCadenceItem): string {
  if (item.kind === "deterministic") {
    if (!item.query || item.query.trim().length === 0) {
      throw new Error(
        `digest cadence: deterministic item "${item.label}" carries no re-runnable query — refusing to render an unattributed figure`,
      );
    }
    return `[FIGURE] ${item.label}: ${item.value}  (query: ${item.query})`;
  }
  return `[SUGGESTED] ${item.text}`;
}

/** Render every item, same fail-loud contract as {@link renderDigestCadenceItem}. */
export function renderDigestCadenceItems(items: DigestCadenceItem[]): string[] {
  return items.map(renderDigestCadenceItem);
}

/** The re-runnable query strings for the four counting figures {@link summarize} reduces. */
function digestSummaryToDeterministicItems(s: DigestSummary, sinceIso: string): DeterministicDigestItem[] {
  return [
    {
      kind: "deterministic",
      label: "merged",
      value: String(s.merged.length),
      query: `ledger: step=="verdict" && verdict=="merged" && ts>="${sinceIso}"`,
    },
    {
      kind: "deterministic",
      label: "blocked",
      value: String(s.blocked.length),
      query: `ledger: step=="verdict" && verdict.startsWith("blocked") && ts>="${sinceIso}"`,
    },
    {
      kind: "deterministic",
      label: "escalations",
      value: String(s.escalations.length),
      query: `ledger: step=="escalation.issue_opened" && ts>="${sinceIso}"`,
    },
    {
      kind: "deterministic",
      label: "notional cost",
      value: `$${s.costUsd.toFixed(2)}`,
      query: `ledger: sum(cost_usd) over step=="verdict" && ts>="${sinceIso}"`,
    },
  ];
}

// ── The retro is cited, never re-derived.

/** One retro PR merged inside the digest window — a citation: reads the same `verdict` lines
 *  {@link summarize} reduces and names the PR, importing none of rule-efficacy.ts /
 *  verdict-calibration.ts / autonomy.ts, so it cannot re-derive a retro's own findings. */
export interface RetroCitation {
  taskId: "RETRO";
  prUrl?: string;
}

/** Every retro that merged inside `[sinceIso, now]`. */
export function citeRetrosInWindow(lines: LedgerLine[], sinceIso: string): RetroCitation[] {
  const since = collectSince(lines, sinceIso);
  const out: RetroCitation[] = [];
  for (const l of since) {
    if (l.step === "verdict" && l.task_id === "RETRO" && l.verdict === "merged") {
      out.push({ taskId: "RETRO", prUrl: typeof l.pr_url === "string" ? l.pr_url : undefined });
    }
  }
  return out;
}

// ── The delivery seam: the digest depends on NotifyChannel, never a concrete target. The inbox
// adapter lives here since notify.ts's only shipped adapter is Darwin-only and this fleet runs Linux.

/** The console inbox's digest feed. A plain JSON array of `{ts, text}`, newest last. */
export function inboxDigestsPath(root: string): string {
  return join(root, "state", "inbox-digests.json");
}

interface InboxDigestEntry {
  ts: string;
  text: string;
}

function readInboxDigests(path: string): InboxDigestEntry[] {
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return Array.isArray(raw) ? (raw as InboxDigestEntry[]) : [];
  } catch {
    return [];
  }
}

/** A {@link NotifyChannel} implementation over the console inbox — a plain file write has no
 *  platform gate, unlike `notify.ts`'s Darwin-only `imessageChannel`. */
export function inboxNotifyChannel(root: string): NotifyChannel {
  return {
    send(message: string) {
      const path = inboxDigestsPath(root);
      mkdirSync(dirname(path), { recursive: true });
      const entries = readInboxDigests(path);
      entries.push({ ts: new Date().toISOString(), text: message });
      writeFileSync(path, JSON.stringify(entries, null, 2));
    },
    // No unavailable(): a file write is always available, so `notify()` always attempts the send
    // and never reports a false "not delivered".
  };
}

// ── W1-T15817: the weekly token-waste section. Its output is text in the digest, and it writes the marker that keeps
// it weekly. W1-T19588: it also takes each trial one week further, see orientation-cost.ts. A trial's one verdict is a
// file beside the ledger and a row in it, and the next build follows the file. See token-waste.ts.

/** Where a trial stands before this week's rows: what was read so far, or why it can't go on. */
function openTrial(stateDir: string, trial: ArmTrial): { trial: ArmTrial; state?: TrialState; notice?: string } {
  const read = readArmTrial(stateDir, trial);
  if (read.kind === "unreadable") return { trial, notice: `${trial.label} trial: WITHHELD, ${read.reason}; it stays off until the file is repaired or removed` };
  return { trial, state: read.kind === "read" ? read.state : { version: 1, epoch: trial.epoch, readThrough: trial.from, builds: [] } };
}

type OpenTrial = ReturnType<typeof openTrial> & { rows: Map<string, LedgerLine> };
const openTrials = (stateDir: string, trials: readonly ArmTrial[]): OpenTrial[] =>
  trials.map((trial) => ({ ...openTrial(stateDir, trial), rows: new Map<string, LedgerLine>() }));

/** Keep what a ledger row says about each trial that has not read it yet. */
function keepTrialRow(trials: readonly OpenTrial[], row: LedgerLine, nowIso: string): void {
  const ts = String(row.ts);
  for (const { trial, state, rows } of trials) {
    if (state === undefined || ts < state.readThrough || ts >= nowIso || !isTrialRow(row, trial)) continue;
    const kept = trialRow(row, trial);
    rows.set(JSON.stringify(kept), kept as LedgerLine); // an archive and the live file may both hold a row
  }
}

function foldKeptRows(entry: OpenTrial, state: TrialState, nowIso: string): TrialState {
  const rows = [...entry.rows.values()].reverse().sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  return { ...state, readThrough: nowIso, builds: foldTrialRows(state.builds, rows, entry.trial) };
}

/** One look at a trial's state, written to its file, and to the ledger when it ends the trial. */
function takeTrialFurther(trial: ArmTrial, state: TrialState, at: { ledgerPath: string; now: Date; runId: string }): ReturnType<typeof reportTrial> {
  const told = reportTrial(state, trial, at.now);
  writeArmTrial(dirname(at.ledgerPath), trial.unit, told.state);
  if (told.row !== undefined) appendLedger(at.ledgerPath, { run_id: at.runId, task_id: "DAEMON", ...told.row });
  return told;
}

/** W1-T19748: a trial that takes something away from builds is looked at in every digest, so that harm ends it the next day
 *  and not the next week. It says something only when the trial ends; the figures stay in the weekly section. */
function removalTrialLines(ledgerPath: string, now: Date, runId: string): string[] {
  const nowIso = fixedClock(now.getTime()).iso();
  const running = openTrials(dirname(ledgerPath), ARM_TRIALS.filter((trial) => trial.removal !== undefined))
    .flatMap((entry) => entry.state === undefined || entry.state.verdict !== undefined || entry.state.readThrough >= nowIso ? [] : [{ entry, state: entry.state }]);
  if (running.length === 0) return [];
  const fromIso = running.map(({ state }) => state.readThrough).sort()[0]!;
  const read = readDigestWindow(ledgerPath, fromIso, { keep: (row) => { keepTrialRow(running.map(({ entry }) => entry), row, nowIso); return false; } });
  // Without every row, the next look reads the same days again.
  if (read.unread.length + read.archivesTruncated + read.rowsTruncated > 0) return [];
  return running.flatMap(({ entry, state }) => {
    const folded = foldKeptRows(entry, state, nowIso);
    // As in the weekly section: until a build is read there is nothing to keep, and the digest writes no file for the trial.
    if (folded.builds.length === 0) return [];
    const told = takeTrialFurther(entry.trial, folded, { ledgerPath, now, runId });
    return told.written === undefined ? [] : told.lines;
  });
}

const TOKEN_WASTE_INTERVAL_MINUTES = 7 * 24 * 60;

/** The week's runs, newest first, measured from their transcripts and rendered per task class.
 *  Empty when the weekly interval has not passed or the window has no starts, review settles,
 *  fix rounds or ledgered sessions. Fix rounds sharing a directory are one entry, so no transcript is read twice. */
function weeklyTokenWasteLines(ledgerPath: string, markerPath: string, now: Date, runId: string): { lines: string[]; measured: boolean } {
  const resolution = readMeasurementCadenceMarker(markerPath);
  // A corrupt marker is named, never silently omitted; the notice is no measurement, so it records no fire.
  if (resolution.kind === "corrupt") {
    return {
      lines: [`token waste: WITHHELD — weekly marker ${basename(markerPath)} is corrupt; the section stays off until it is repaired or removed (not zero waste)`],
      measured: false,
    };
  }
  const due = decideMeasurementCadence({
    policy: { enabled: true, minIntervalMinutes: TOKEN_WASTE_INTERVAL_MINUTES, maxPerDay: 1, escalate: false },
    marker: resolution,
    now,
  });
  if (!due.fire) return { lines: [], measured: false };
  const sinceIso = fixedClock(now.getTime() - TOKEN_WASTE_INTERVAL_MINUTES * 60 * 1000).iso();
  const sessionIds = new Set<string>();
  const stateDir = dirname(ledgerPath);
  const trials = openTrials(stateDir, ARM_TRIALS);
  // A late digest leaves a gap before the week, so a trial reads on from where it stopped.
  const fromIso = trials.reduce((from, { state }) => state !== undefined && state.readThrough < from ? state.readThrough : from, sinceIso);
  const nowIso = fixedClock(now.getTime()).iso();
  const read = readDigestWindow(ledgerPath, fromIso, {
    keep: (row) => {
      keepTrialRow(trials, row, nowIso);
      if (String(row.ts) < sinceIso) return false;
      noteLedgeredSessions(row, sessionIds); // from every row, retaining only the id
      return row.step === "run.start" || row.step === "fix.done" || row.step === REVIEW_VERDICT_SETTLED_STEP || row.step === "gardener_overseer.effect_verdict" || isRiskWeekRow(row);
    },
  });
  const gardenerFixCounts = new Map<string, { helped: number; didNot: number }>();
  for (const row of read.lines) {
    if (row.step !== "gardener_overseer.effect_verdict" || typeof row.gardener !== "string") continue;
    const counts = gardenerFixCounts.get(row.gardener) ?? { helped: 0, didNot: 0 };
    if (row.verdict === "credit") counts.helped += 1;
    else if (row.verdict === "debit") counts.didNot += 1;
    gardenerFixCounts.set(row.gardener, counts);
  }
  const gardenerFixLine = gardenerFixCounts.size === 0
    ? "gardener fixes measured this week: none"
    : `gardener fixes measured this week: ${[...gardenerFixCounts].sort(([a], [b]) => a.localeCompare(b)).map(([gardener, counts]) => `${gardener} ${counts.helped} helped, ${counts.didNot} did not`).join("; ")}`;
  const runs = new Map<string, TokenWasteRun>();
  for (const row of [...read.lines].reverse()) {
    if (row.step === "gardener_overseer.effect_verdict" || isRiskWeekRow(row) || typeof row.run_id !== "string") continue;
    const runId = row.run_id;
    if (row.step === "fix.done") {
      const worktreeDir = typeof row.worktree_path === "string" && row.worktree_path !== "" ? row.worktree_path : null;
      // A fix round writes no run.start. Without a directory it is listed by its round, and stays unmeasured.
      const key = worktreeDir ?? String(row.round_id ?? runId);
      runs.set(`fix.done:${key}`, { runId: worktreeDir === null ? key : basename(key), taskClass: "fix", worktreeDir });
    } else if (row.step === REVIEW_VERDICT_SETTLED_STEP) {
      const reviewSessionIds = Array.isArray(row.session_ids) ? row.session_ids.filter((id) => typeof id === "string") : [];
      runs.set(runId, { runId, taskClass: "review", reviewSessionIds });
    } else {
      runs.set(runId, { runId, taskClass: typeof row.task_class === "string" ? row.task_class : "unknown" });
    }
  }
  const riskRows = read.lines.filter(isRiskWeekRow);
  const riskLines = [riskStopWeekLine(riskRows, sinceIso), riskExamWeekLine(riskRows), riskLearnedWeekLine(riskRows)].filter((line) => line !== undefined); // W1-T19187, W1-T19189, W1-T19191
  for (const entry of trials) {
    if (entry.state === undefined) continue;
    entry.state = foldKeptRows(entry, entry.state, nowIso);
    for (const build of entry.state.builds) {
      const run = build.found === undefined ? runs.get(build.run) : undefined;
      if (run !== undefined && build.threads !== undefined) runs.set(build.run, { ...run, codexThreads: build.threads });
    }
  }
  const trialLines = (): string[] => trials.flatMap(({ trial, state, notice }) => {
    if (state === undefined) return [notice!];
    if (state.builds.length === 0 && state.verdict === undefined) return [];
    return takeTrialFurther(trial, state, { ledgerPath, now, runId }).lines;
  });
  // A week without a run or a session still says what the safety judge did.
  if (runs.size === 0 && sessionIds.size === 0) {
    const lines = [...riskLines, ...(gardenerFixCounts.size > 0 ? [gardenerFixLine] : []), ...trialLines()];
    return { lines, measured: lines.length > 0 };
  }
  const tracked = trials.flatMap(({ state }) => state?.builds ?? []); // a build may be in two trials
  const report = reportTokenWaste([...runs.values()], { ledgeredSessionIds: sessionIds,
    onTranscripts: (run, transcripts) => {
      const builds = tracked.filter((build) => build.run === run && build.found === undefined);
      if (builds.length === 0) return;
      const spent = "reason" in transcripts ? { state: "unmeasured" as const, reason: transcripts.reason }
        : builds[0]!.sessions?.every((id) => transcripts.sessions.has(id)) !== true ? { state: "unmeasured" as const, reason: "a build session has no transcript" }
        : measureOrientation(transcripts.texts);
      for (const build of builds) {
        if (spent.state === "measured") build.found = spent.beforeEdit;
        else build.unread = spent.reason;
      }
    } });
  const missing = read.unread.length + read.archivesTruncated + read.rowsTruncated;
  return {
    lines: [
      `token waste by task class, week since ${sinceIso} (estimates, patterns overlap; report only):`,
      ...(missing > 0 ? ["  INCOMPLETE READ — some runs of this week may be missing"] : []),
      renderTranscriptBudgetLine(report), ...renderTokenWasteReport(report),
      ...riskLines,
      gardenerFixLine,
      ...trialLines(),
    ],
    measured: true,
  };
}

// ── The producer: Law 5, unconditionally — the digest files nothing, mints nothing, and spawns
// no worker to judge a task.

/** {@link runDigestCadenceReport}'s return: the text actually sent, which channel it went out
 *  under, and whether the channel reported itself deliverable (mirrors `notify()`'s own
 *  `delivered` ledger field). */
export interface DigestCadenceRunResult {
  text: string;
  channelName: string;
  delivered: boolean;
}

/**
 * The producer for the digest cadence rung: builds the digest text plus the deterministic-figure
 * queries, the retro citation and any `suggestions`, then delivers over `opts.deps.channel`. Law
 * 5, unconditionally: every parameter is data or a {@link NotifyChannel} — no spawn/gh/task-filing
 * dependency anywhere in the signature.
 */
export function runDigestCadenceReport(opts: {
  ledgerPath: string;
  sinceIso: string;
  deps: NotifyDeps;
  consoleBaseUrl?: string;
  /** Already-written generative items, never generated inside this function. Defaults to none. */
  suggestions?: GenerativeDigestItem[];
}): DigestCadenceRunResult {
  const lines = readLedgerLines(opts.ledgerPath);
  const summary = summarize(lines, opts.sinceIso);
  const retros = citeRetrosInWindow(lines, opts.sinceIso);
  const now = systemClock.date();
  // W1-T19273: read from the pass's own state file beside the ledger, never from ledger rows or archives. Report only.
  const afterCheck: DeterministicDigestItem = { kind: "deterministic", label: "after-checks", value: afterCheckDigestValue(dirname(opts.ledgerPath), now.getTime()),
    query: `read ${AFTER_CHECK_STATE_FILE} beside the ledger: scorecard.named of scorecard.merged, and judged[*] with verdict=="did_not_fall" and day>=yesterday` };
  const deterministicItems = [...digestSummaryToDeterministicItems(summary, opts.sinceIso), afterCheck];
  const itemLines = renderDigestCadenceItems([...deterministicItems, ...(opts.suggestions ?? [])]);
  const retroLines = retros.map((r) => `retro cited: ${r.taskId}${r.prUrl ? ` — ${r.prUrl}` : ""}`);
  const wasteMarkerPath = join(dirname(opts.ledgerPath), "last-token-waste-report.json");
  const ended = removalTrialLines(opts.ledgerPath, now, opts.deps.runId);
  const waste = weeklyTokenWasteLines(opts.ledgerPath, wasteMarkerPath, now, opts.deps.runId);
  const text = [renderDigest(summary, opts.consoleBaseUrl), ...retroLines, ...itemLines, ...ended, ...waste.lines].join("\n");
  const unavailable = opts.deps.channel.unavailable?.();
  notify(text, opts.deps);
  if (waste.measured && unavailable === undefined) {
    recordMeasurementCadenceFire(wasteMarkerPath, now, TOKEN_WASTE_INTERVAL_MINUTES * 60 * 1000);
  }
  return { text, channelName: opts.deps.channelName ?? "imessage", delivered: unavailable === undefined };
}
