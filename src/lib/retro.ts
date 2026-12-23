/** `rmd retro`: deterministic ledger/LEARNINGS gather for an Architect plan-only PR.
 * Generation stays here; publication remains gated and human-owned. */

import { fixDispatchCountsAttributed } from "./workflow-mining.js";
import { acquireDrainLock, DrainLockError, type DrainLockInfo } from "./drain-lock.js";
import { hostWorktreeGit } from "./worktree-git.js";
import { ghExec, ghTextAsync, type GhAsyncExecutor } from "./github-transport.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
// Import the DEFAULT export so a test's `t.mock.method` can intercept the marker's reads and
// writes: named `node:fs` bindings are non-configurable and mocking one throws (W1-T207).
import fsMarker from "node:fs";
import { dirname, join, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import { updateProposalRegistry, updateProposalRegistryAsync, type EvidenceAnchor, type Proposal, type UpdateProposalRegistryOpts } from "./inbox.js";
import { ghIssueGateway, tryEscalate } from "./escalate.js";
import { appendLedger, type LedgerLine, type LedgerWriterDeps } from "./ledger.js";
import { promotionTaint } from "./learnings.js";
import type { Lifecycle, LearningEntry, PromotionResult, PromotionTaintResult } from "./learnings.js";
import { resolveMountForClass, type Mounts } from "./mounts.js";
import { isNeverWorkedVerdict } from "./never-worked.js";
import {
  scanPlanCoherence,
  type PlanCoherenceFinding,
  type PlanCoherenceShardEntry,
} from "./plan-coherence.js";
import { parseTasksFromYaml, type Task, type SymptomQuery } from "./plan.js";
import { systemClock } from "./clock.js";
import { findExportDefinition, isExportReachable } from "./reachability.js";
import { REPLAY_RESULT_STEP } from "./replay.js";
import { utcWeekWindowMs } from "./time-window.js";
import { DEFAULT_TASK_CLASS } from "./task-class.js";
import { lintTask, type LintOpts, type LintViolation } from "./task-linter.js";
import type { QuestionEntry } from "./worker.js";
import { renderSkillDraft, renderSkillDrafts, type SkillDraft } from "./skill-workshop.js";
import { notionalSpendUsd } from "./spend-rows.js";
import { openLedgerUnion, readLedgerUnionRawLinesSync, realLedgerFs, type LedgerGrepFsDeps } from "./ledger-union.js";
import { closureByClass, guardFireCounts, renderClosureByClass, renderGuardFireCounts, type ClassClosure, type GuardFireCount } from "./retro-closure.js";

/** Hold the retro lane through async synthesis and publication; contenders defer a cadence tick.
 * After acquisition, re-query pending sync PRs before gathering.
 * Reuse dead-owner lock recovery, never an expiring lease. */
export function serializeRetroDispatch<T>(
  lockPath: string,
  run: () => Promise<T>,
): Promise<{ kind: "completed"; value: T } | { kind: "inflight"; holder: DrainLockInfo }> {
  return (async () => {
    let lock;
    try {
      lock = acquireDrainLock(lockPath);
    } catch (error) {
      if (error instanceof DrainLockError) return { kind: "inflight", holder: error.holder };
      throw error;
    }
    try {
      return { kind: "completed", value: await run() };
    } finally {
      lock.release();
    }
  })();
}

/** One parsed ledger line (superset of ledger.ts LedgerLine, as read back). */
export interface LedgerRecord {
  ts?: string;
  run_id?: string;
  task_id?: string;
  step?: string;
  [k: string]: unknown;
}

/** Parse an NDJSON ledger, skipping malformed lines (best-effort, deterministic). */
export function parseLedger(ndjson: string): LedgerRecord[] {
  const out: LedgerRecord[] = [];
  for (const line of ndjson.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t) as LedgerRecord);
    } catch {
      /* skip a torn line */
    }
  }
  return out;
}

// W1-T3229: bound retained bytes first; marker windows only reduce I/O.
// Fleet measurement, 2026-09-09: 646 rotations, 2.7GB uncompressed; 900,813 distinct rows
// occupied 270.4MB ndjson / 641MB streaming heap. Four corpus copies SIGABRT'd the 1792MB
// subprocess, freezing state/last-retro.json at 2026-09-03 for six days. W1-T2833's 30-day
// window excluded only 153 rows: the oldest rotation was 2026-08-13. Volume caused the OOM.

/** PRIMARY CONTROL: retained ndjson bytes, independent of the marker window.
 * The 1792MB subprocess holds a retained-row identity map, joined text and parsed objects (~3x text). */
export const RETRO_LEDGER_MAX_BYTES = 96 * 1024 * 1024;

/** PRIMARY CONTROL: bound identities too; tiny rows defeat a byte-only budget.
 * 350k covers the 318,931-row read without the 900,813-entry/641MB Set (W1-T3229).
 * Evict oldest rows and report losses, as with the byte ceiling. */
export const RETRO_LEDGER_MAX_ROWS = 350_000;

/** No-marker lookback for {@link retroLedgerWindowSince}; prevents full decompression on first use
 * or marker deletion. The byte budget, rather than this I/O window, bounds retained memory. */
export const RETRO_LEDGER_NO_MARKER_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1_000;

/** Marker lead preserves runs starting before it with later rows; `buildGather` still discards
 * `startTs <= sinceTs`. The extra I/O prevents half-read runs. */
export const RETRO_LEDGER_WINDOW_LEAD_MS = 48 * 60 * 60 * 1_000;

/** What {@link readRetroLedgerNdjson} retained and dropped.
 * Always report `droppedRows`: truncation must never masquerade as a complete window. */
export interface RetroLedgerRead {
  /** The retained rows as ndjson, oldest-first — the corpus every miner reads. */
  ndjson: string;
  /** The window actually applied, or `undefined` when the whole corpus was offered. */
  sinceTs: string | undefined;
  rowsKept: number;
  /** Rows dropped to stay under the budget. ALWAYS the OLDEST ones — see the loop below. */
  droppedRows: number;
  droppedBytes: number;
  /** Exact duplicate output lines suppressed while their first copy remained in the window. */
  duplicatesCollapsed: number;
  /** Largest exact-string identity-map population reached; bounded by the configured row ceiling. */
  dedupeEntriesPeak: number;
}

/** Render an epoch-ms instant as ISO-8601 — the ONE `new Date(` construction site this file uses
 *  for that deterministic conversion (never a clock read: the ms always arrives as an argument),
 *  so a second call site formatting a different already-computed instant reuses this one rather
 *  than adding a second literal `new Date(` (test/clock-signature-census.test.ts's per-file
 *  count, W1-T2897). */
function msToIso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Marker window; never clamp an existing marker to the no-marker lookback.
 * A weeks-old frozen marker needs recovery history. The byte budget bounds that read and reports
 * losses; clamping would silently skip it. */
export function retroLedgerWindowSince(markerTs: string | undefined, nowMs: number): string {
  const parsed = markerTs === undefined ? Number.NaN : Date.parse(markerTs);
  const fromMs = Number.isNaN(parsed) ? nowMs - RETRO_LEDGER_NO_MARKER_LOOKBACK_MS : parsed - RETRO_LEDGER_WINDOW_LEAD_MS;
  return msToIso(fromMs);
}

export async function readRetroLedgerNdjson(
  stateDir: string,
  opts: { sinceTs?: string; maxBytes?: number; maxRows?: number } = {},
): Promise<RetroLedgerRead> {
  const maxBytes = opts.maxBytes ?? RETRO_LEDGER_MAX_BYTES;
  const maxRows = opts.maxRows ?? RETRO_LEDGER_MAX_ROWS;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error(`retro ledger maxBytes must be a positive safe integer, got ${maxBytes}`);
  if (!Number.isSafeInteger(maxRows) || maxRows < 1) throw new Error(`retro ledger maxRows must be a positive safe integer, got ${maxRows}`);
  // Map insertion order IS retention order. The value is the line's encoded cost, so evicting the
  // oldest identity does not allocate or re-encode it. A duplicate is delete+set: the newest
  // occurrence takes ownership instead of an old copy being evicted later while the newer one was
  // already forgotten.
  const retained = new Map<string, number>();
  // Keep one live insertion-order cursor. Restarting entries() for every eviction repeatedly
  // walks deleted slots on a long stream. Never advance an empty map: a completed iterator would
  // not observe later insertions. Duplicate delete+set remains a move to the newest position.
  const oldestRows = retained.entries();
  let bytes = 0;
  let droppedRows = 0;
  let droppedBytes = 0;
  let duplicatesCollapsed = 0;
  let dedupeEntriesPeak = 0;

  // The generic union dedupes the WHOLE stream. Retro instead dedupes the RETAINED window below,
  // so its identity map is bounded and a newer duplicate can survive after its older copy is evicted.
  const unionOpts = opts.sinceTs === undefined ? { dedupe: false } : { sinceTs: opts.sinceTs, dedupe: false };
  for await (const row of openLedgerUnion(stateDir, unionOpts)) {
    const line = JSON.stringify(row);
    const priorCost = retained.get(line);
    if (priorCost !== undefined) {
      duplicatesCollapsed += 1;
      retained.delete(line);
      bytes -= priorCost;
    }
    // +1 for the separator `join` will add. An over-count by one separator across the whole read;
    // deliberately conservative, since the budget exists to stay UNDER a hard ceiling.
    const cost = Buffer.byteLength(line, "utf8") + 1;
    // Evict BEFORE retaining the new row. The union yields oldest-first and Map preserves that
    // order, so survivors are newest. One oversized row still survives by itself: an empty map
    // ends the loop, then takes the row, with no spin.
    while (retained.size > 0 && (bytes + cost > maxBytes || retained.size >= maxRows)) {
      const oldest = oldestRows.next().value as [string, number];
      retained.delete(oldest[0]);
      bytes -= oldest[1];
      droppedRows += 1;
      droppedBytes += oldest[1];
    }
    retained.set(line, cost);
    bytes += cost;
    dedupeEntriesPeak = Math.max(dedupeEntriesPeak, retained.size);
  }

  const rows = [...retained.keys()];
  return {
    ndjson: rows.join("\n"),
    sinceTs: opts.sinceTs,
    rowsKept: rows.length,
    droppedRows,
    droppedBytes,
    duplicatesCollapsed,
    dedupeEntriesPeak,
  };
}

/** Report truncation in ledger and stderr; never present a partial window as whole.
 * Keep the no-op arm so callers run unconditionally and tests reach both arms
 * (resolveEventPath's extraction/injection remedy after diff-coverage rejection). */
export function reportRetroLedgerTruncation(
  read: RetroLedgerRead,
  ctx: {
    ledgerPath: string;
    runId: string;
    append?: (path: string, row: Record<string, unknown>) => unknown;
    warn?: (message: string) => void;
  },
): boolean {
  if (read.droppedRows <= 0) return false;
  (ctx.append ?? appendLedger)(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: "RETRO",
    step: "retro.ledger_read.truncated",
    since_ts: read.sinceTs,
    rows_kept: read.rowsKept,
    dropped_rows: read.droppedRows,
    dropped_bytes: read.droppedBytes,
    max_bytes: RETRO_LEDGER_MAX_BYTES,
    max_rows: RETRO_LEDGER_MAX_ROWS,
    duplicates_collapsed: read.duplicatesCollapsed,
    dedupe_entries_peak: read.dedupeEntriesPeak,
  });
  (ctx.warn ?? ((m: string) => console.error(m)))(
    `\n### [retro] ledger read truncated: kept ${read.rowsKept} row(s), dropped ${read.droppedRows} ` +
      `older row(s) (${read.droppedBytes} bytes) to stay under ${RETRO_LEDGER_MAX_BYTES} bytes and ` +
      `${RETRO_LEDGER_MAX_ROWS} rows ` +
      `since ${String(read.sinceTs)}`,
  );
  return true;
}

/** Label {@link RetroLedgerRead.ndjson}'s scope: ratifyTelemetry's approval denominator covers
 * this window, not lifetime history, and must be reported accordingly. */
export function retroLedgerScopeNote(read: RetroLedgerRead): string {
  const window = read.sinceTs === undefined ? "the whole ledger corpus" : `the ledger since ${read.sinceTs}`;
  const truncation =
    read.droppedRows > 0
      ? ` ${read.droppedRows} older row(s) (${read.droppedBytes} bytes) were DROPPED to stay under the ` +
        `${RETRO_LEDGER_MAX_BYTES}-byte and ${RETRO_LEDGER_MAX_ROWS}-row read budgets, so this window is itself ` +
        `incomplete at its old end.`
      : "";
  return `\n_Scope: counted over ${window} — ${read.rowsKept} row(s), not over all history._${truncation}`;
}

/** The reduced summary of ONE run (all lines sharing a run_id). */
export interface RunSummary {
  runId: string;
  taskId: string;
  type: string;
  startTs: string;
  verdict: string;
  costUsd: number;
  /** W1-T5526: `none` when no verdict line and no worker row priced the run — its 0 is unknown, not free.
   *  W1-T5664: also `none` when a codex verdict or worker row carries no notional price. */
  costSource?: "none";
  numTurns: number;
  prUrl?: string;
  /** The ledger-claimed PR url a `correction.provenance` line overrode; `prUrl` above is always
   *  the truth. Why: the false-attribution class (W1-T51/P9-b), docs/forensics/retro.md. */
  correctedFromPrUrl?: string;
  /** The task's risk band at `run.start`, if logged (§9 mount axis). {@link mineOverrunClasses}
   *  groups overruns by (type, risk) — the axis mounts.yaml routes on — rather than by type. */
  risk?: string;
  /** The task's routing CLASS at `run.start`, if logged (W1-T167) — the third mount-routing axis.
   *  {@link aggregateByClass} groups on it to judge whether the cheaper mounts still merge. */
  taskClass?: string;
  /** The worker-error `subtype` off the terminal `verdict` line; a clean or non-error one has none. */
  subtype?: string;
  /** The terminal `verdict` line's prose `reason`, when logged — the fallback input for
   *  {@link resolveGuardCheck} on a line predating the structured fields below (W1-T91/P23). */
  reason?: string;
  /** The guard class (`isolation`, `containment`, ...) off the terminal `verdict` line, when a
   *  guard block wrote it structurally. {@link resolveGuardCheck} tolerates its absence. */
  guard?: string;
  /** The specific probe the guard ran (`inherited-functions`, ...), alongside `guard` above. */
  check?: string;
  /** What the probe OBSERVED: proven-holding, proven-broken or UNPROVEN, never a boolean. */
  observed?: string;
  /** Summed `TokenUsage.output` over every DONE_STEPS line. Optional only so a pre-W1-T930 fixture
   *  compiles; every reader treats an absent value as 0, never as unknown. */
  outputTokens?: number;
  verdictSource?: "ledger-credit";
  observedVerdict?: string;
  creditTs?: string;
  mergeTs?: string;
  creditMatch?: "pr_url" | "task_id";
  /** W1-T4711: its verdict row {@link isNeverWorkedVerdict} — a run, but no sample of its class. */
  neverWorked?: true;
}

const DONE_STEPS = new Set(["recon.done", "implement.done", "implement.resumed"]);

/** The `correction.provenance` line for this run, if any — a first-class ledger EVENT (P9-iv):
 *  the operator wrote the truth over a false claim, so every reducer honours it. Last one wins. */
function correctionFor(lines: LedgerRecord[]): string | undefined {
  let url: string | undefined;
  for (const l of lines) {
    if (l.step === "correction.provenance" && typeof l.actual_pr_url === "string") url = l.actual_pr_url;
  }
  return url;
}

/** `l.tokens.output` off one ledger line. Returns 0, never a thrown TypeError, for any shape that
 *  is not the real `TokenUsage` — hand-built fixtures and pre-token-ledgering lines included. */
function outputTokensOf(l: LedgerRecord): number {
  const t = l.tokens;
  if (t && typeof t === "object" && "output" in t) {
    const v = (t as { output?: unknown }).output;
    if (typeof v === "number") return v;
  }
  return 0;
}

interface LedgerCreditIndex {
  byPrUrl: Map<string, LedgerRecord>;
  byTaskId: Map<string, LedgerRecord>;
}

// W1-T3088: a sweep credit row is keyed on the SWEEP's run_id, so it is matched here by pr_url, never by run — why: docs/forensics/retro.md.
export function ledgerCreditIndex(records: LedgerRecord[]): LedgerCreditIndex {
  const byPrUrl = new Map<string, LedgerRecord>();
  const byTaskId = new Map<string, LedgerRecord>();
  for (const r of records) {
    if (r.step !== "verdict.merged") continue;
    if (typeof r.pr_url === "string" && r.pr_url.length > 0) byPrUrl.set(r.pr_url, r);
    else if (typeof r.task_id === "string" && r.task_id.length > 0) byTaskId.set(r.task_id, r);
  }
  return { byPrUrl, byTaskId };
}

function ledgerCreditFor(
  credits: LedgerCreditIndex,
  observedVerdict: string,
  prUrl: string | undefined,
  taskId: string,
): { row: LedgerRecord; match: "pr_url" | "task_id" } | undefined {
  if (CREDITED_VERDICTS.has(observedVerdict)) return undefined;
  const byUrl = prUrl !== undefined ? credits.byPrUrl.get(prUrl) : undefined;
  if (byUrl) return { row: byUrl, match: "pr_url" };
  const byTask = credits.byTaskId.get(taskId);
  if (byTask) return { row: byTask, match: "task_id" };
  return undefined;
}

/** The ledger steps {@link gatherRuns} reads: the steps it names, then every step that can carry a run's
 *  first `pr_url` row, which it falls back to with no `pr.opened` or verdict line. A step-filtered union
 *  read that feeds `gatherRuns` spreads this list rather than copying it. */
export const GATHER_RUNS_LEDGER_STEPS: readonly string[] = [
  // gatherRuns, by name.
  "run.start", "verdict", "verdict.merged", "recon.done", "implement.done", "implement.resumed", "implement.continued", "implement.preopen_continued", "pr.opened", "correction.provenance",
  // gatherRuns' pr_url fallback.
  "report.followups", "pr.head_provider", "dispatch.blocked_independent", "automerge.armed", "automerge.arm_skipped",
  "automerge.arm_failed", "automerge.clean_status_direct_merge", "review.posted", "review.pending_posted",
  "review.semantic_setup_refused", "review.semantic_incomplete", "review.replay_input",
  "review.unwired_advisory", "review.post_refused", "review.stood_down", "acceptance.repaired", "trailer_stamp.failed",
  "trailer_stamp.raced",
];

/** Reduce ledger lines into per-run summaries, keyed by run_id (deterministic). */
export function gatherRuns(records: LedgerRecord[]): RunSummary[] {
  const credits = ledgerCreditIndex(records);
  const byRun = new Map<string, LedgerRecord[]>();
  for (const r of records) {
    if (!r.run_id) continue;
    const arr = byRun.get(r.run_id) ?? [];
    arr.push(r);
    byRun.set(r.run_id, arr);
  }
  const runs: RunSummary[] = [];
  for (const [runId, lines] of byRun) {
    const start = lines.find((l) => l.step === "run.start");
    if (!start) continue; // a run with no start is a torn fragment — skip
    const verdictLine = lines.find((l) => l.step === "verdict");
    const numTurns = lines
      .filter((l) => l.step && DONE_STEPS.has(l.step))
      .reduce((s, l) => s + (typeof l.num_turns === "number" ? l.num_turns : 0), 0);
    // Same DONE_STEPS scope as numTurns above: recon and implement (plus its resume) are the
    // worker calls that spend this run's own output tokens. A reviewer call ledgers its own run_id.
    const outputTokens = lines
      .filter((l) => l.step && DONE_STEPS.has(l.step))
      .reduce((s, l) => s + outputTokensOf(l), 0);
    // W1-T5526: with no verdict line, the worker's own DONE_STEPS rows price the run — never a probe,
    // cost.anomaly, risk_judge or budget.warning row, which came first on every live settled run.
    // W1-T5664: a codex row's cash is 0 by construction, so it is priced at its notional; an
    // unpriced codex row leaves the run unknown (`costSource: "none"`), never a free run.
    const workerCostRows = lines.filter(
      (l) => l.step && DONE_STEPS.has(l.step) &&
        (l.provider === "codex" || typeof l.cost_usd === "number" || typeof l.total_cost_usd === "number"),
    );
    const workerCosts = workerCostRows.map((l) => (l.provider === "codex" ? notionalSpendUsd(l) : costOf(l)));
    const price = verdictLine
      ? verdictLine.provider === "codex" ? notionalSpendUsd(verdictLine)
        : typeof verdictLine.cost_usd === "number" ? verdictLine.cost_usd : 0
      : workerCostRows.length > 0 && workerCosts.every((c) => c !== undefined)
        ? workerCosts.reduce((s: number, c) => s + (c ?? 0), 0)
        : undefined;
    const costUsd = price ?? 0;
    const prLine =
      lines.find((l) => l.step === "pr.opened") ?? verdictLine ?? lines.find((l) => l.pr_url);
    const claimedPrUrl = typeof prLine?.pr_url === "string" ? prLine.pr_url : undefined;
    const correctedUrl = correctionFor(lines);
    const taskId = String(start.task_id ?? "");
    const prUrl = correctedUrl ?? claimedPrUrl;
    const observedVerdict = String(verdictLine?.verdict ?? "incomplete");
    const credit = ledgerCreditFor(credits, observedVerdict, prUrl, taskId);
    const mergeTs = credit?.row.ts ?? (observedVerdict === "merged" ? verdictLine?.ts : undefined);
    runs.push({
      runId,
      taskId,
      type: String(start.type ?? "unknown"),
      startTs: String(start.ts ?? ""),
      verdict: credit ? "merged" : observedVerdict,
      ...(typeof mergeTs === "string" ? { mergeTs } : {}),
      costUsd,
      ...(price === undefined ? { costSource: "none" as const } : {}),
      numTurns,
      outputTokens,
      prUrl,
      ...(correctedUrl !== undefined ? { correctedFromPrUrl: claimedPrUrl } : {}),
      ...(credit
        ? {
            verdictSource: "ledger-credit" as const,
            observedVerdict,
            creditMatch: credit.match,
            ...(typeof credit.row.ts === "string" ? { creditTs: credit.row.ts } : {}),
          }
        : {}),
      ...(typeof start.risk === "string" ? { risk: start.risk } : {}),
      ...(typeof start.task_class === "string" ? { taskClass: start.task_class } : {}),
      ...(typeof verdictLine?.subtype === "string" ? { subtype: verdictLine.subtype } : {}),
      ...(typeof verdictLine?.reason === "string" ? { reason: verdictLine.reason } : {}),
      // The structured guard-cause fields, when the verdict line carried them (W1-T91/P23).
      ...(typeof verdictLine?.guard === "string" ? { guard: verdictLine.guard } : {}),
      ...(typeof verdictLine?.check === "string" ? { check: verdictLine.check } : {}),
      ...(typeof verdictLine?.observed === "string" ? { observed: verdictLine.observed } : {}),
      ...(isNeverWorkedVerdict(verdictLine) ? { neverWorked: true as const } : {}),
    });
  }
  // Deterministic order: by start timestamp then run id.
  runs.sort((a, b) => (a.startTs < b.startTs ? -1 : a.startTs > b.startTs ? 1 : a.runId < b.runId ? -1 : 1));
  return runs;
}

/** Calibration aggregate for one task type — the numbers mounts.yaml (W1-T5) needs. */
export interface TypeCalibration {
  type: string;
  runs: number;
  totalCostUsd: number;
  avgCostUsd: number;
  avgTurns: number;
  merged: number;
}

/** Aggregate runs BY TASK TYPE (the calibration table). Deterministic, ordered. */
export function aggregateByType(runs: RunSummary[]): TypeCalibration[] {
  const byType = new Map<string, RunSummary[]>();
  for (const r of runs) {
    const arr = byType.get(r.type) ?? [];
    arr.push(r);
    byType.set(r.type, arr);
  }
  const out: TypeCalibration[] = [];
  for (const [type, rs] of byType) {
    const totalCost = rs.reduce((s, r) => s + r.costUsd, 0);
    const totalTurns = rs.reduce((s, r) => s + r.numTurns, 0);
    out.push({
      type,
      runs: rs.length,
      totalCostUsd: round(totalCost),
      avgCostUsd: round(totalCost / rs.length),
      avgTurns: round(totalTurns / rs.length),
      merged: rs.filter((r) => r.verdict === "merged").length,
    });
  }
  out.sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
  return out;
}

/** Below this fraction of a class's runs reporting a nonzero `numTurns`, the per-merge denominator
 *  is too thin to trust. Exported so a test pins the boundary. Why: docs/forensics/retro.md. */
export const MIN_TURN_COVERAGE_FOR_PER_MERGE = 0.5;

/** Calibration for one task CLASS (W1-T167) on the routing table's third axis, plus `mergeRate`.
 *  The per-MERGE fields (W1-T930) sit beside the per-run ones: turns per RUN are gameable, because
 *  a refused run is short, and turns per MERGE are not. Why: docs/forensics/retro.md. */
export interface ClassCalibration {
  taskClass: string;
  runs: number;
  totalCostUsd: number;
  avgCostUsd: number;
  avgTurns: number;
  merged: number;
  mergeRate: number;
  /** Total `TokenUsage.output` for this class — the dominant spend term, uncolumned before W1-T930. */
  totalOutputTokens: number;
  /** Fraction of this class's runs with a nonzero logged `numTurns`, so a thin numerator never
   *  reads as a solid one; below {@link MIN_TURN_COVERAGE_FOR_PER_MERGE} the cells are caveated. */
  turnCoverage: number;
  /** Which merge-crediting mechanism `mergedForDenominator` divides by: `"shipped"` for the
   *  trailer-matched union, `"ledger"` for the verdict count. Always set. */
  mergeSource: "ledger" | "shipped";
  /** The merge count the per-merge fields divide by — NOT always `merged` (see `mergeSource`). */
  mergedForDenominator: number;
  /** Turns per MERGED PR. The numerator is all turns, refused runs included, so refusing more
   *  cannot lower it. `null` only at a zero denominator: division by zero never reads as 0. */
  turnsPerMerge: number | null;
  /** Output tokens per MERGED PR, same discipline as `turnsPerMerge`; `null` at a zero denominator. */
  outputTokensPerMerge: number | null;
  /** W1-T4711: `neverWorked` runs of this class kept out of every figure above; absent when none. */
  excludedCount?: number;
}

/** Aggregate runs BY TASK CLASS (W1-T167) — {@link aggregateByType} grouped on `taskClass`. A run
 *  with no class groups under `"unknown"`; `shipped` is joined back by `runId`, never re-read. */
export function aggregateByClass(runs: RunSummary[], shipped?: ShippedRecord[]): ClassCalibration[] {
  const byClass = new Map<string, RunSummary[]>();
  const excluded = new Map<string, number>();
  for (const r of runs) {
    const key = r.taskClass ?? "unknown";
    if (r.neverWorked) {
      excluded.set(key, (excluded.get(key) ?? 0) + 1);
      continue;
    }
    const arr = byClass.get(key) ?? [];
    arr.push(r);
    byClass.set(key, arr);
  }
  // runId -> class: the join `shipped` needs, since it carries no taskClass of its own.
  const classOfRun = new Map<string, string>();
  for (const r of runs) classOfRun.set(r.runId, r.taskClass ?? "unknown");
  const shippedByClass = new Map<string, number>();
  if (shipped) {
    for (const s of shipped) {
      const key = classOfRun.get(s.runId) ?? "unknown";
      shippedByClass.set(key, (shippedByClass.get(key) ?? 0) + 1);
    }
  }
  const out: ClassCalibration[] = [];
  for (const [taskClass, rs] of byClass) {
    const totalCost = rs.reduce((s, r) => s + r.costUsd, 0);
    const totalTurns = rs.reduce((s, r) => s + r.numTurns, 0);
    const totalOutputTokens = rs.reduce((s, r) => s + (r.outputTokens ?? 0), 0);
    const merged = rs.filter((r) => r.verdict === "merged").length;
    // Nonzero-numTurns coverage — the numerator-trust signal, independent of the denominator.
    const runsWithTurns = rs.filter((r) => r.numTurns > 0).length;
    const turnCoverage = round(runsWithTurns / rs.length);
    const mergeSource: "ledger" | "shipped" = shipped ? "shipped" : "ledger";
    const mergedForDenominator = shipped ? (shippedByClass.get(taskClass) ?? 0) : merged;
    out.push({
      taskClass,
      runs: rs.length,
      totalCostUsd: round(totalCost),
      avgCostUsd: round(totalCost / rs.length),
      avgTurns: round(totalTurns / rs.length),
      merged,
      mergeRate: round(merged / rs.length),
      totalOutputTokens,
      turnCoverage,
      mergeSource,
      mergedForDenominator,
      turnsPerMerge: mergedForDenominator === 0 ? null : round(totalTurns / mergedForDenominator),
      outputTokensPerMerge: mergedForDenominator === 0 ? null : round(totalOutputTokens / mergedForDenominator),
      ...(excluded.has(taskClass) ? { excludedCount: excluded.get(taskClass) } : {}),
    });
  }
  out.sort((a, b) => (a.taskClass < b.taskClass ? -1 : a.taskClass > b.taskClass ? 1 : 0));
  return out;
}

/** One resolved MODEL TIER's share of THIS WEEK's burn (P34 (d), W1-T250). Turns are the burn
 *  unit, because weekly caps meter model time; `costUsdThisWeek` is context and drives nothing. */
export interface ModelClassWeeklyBurn {
  /** The model tier this share burned on, or `"unresolved"` when a run's (task_type, risk) has no
   *  route: read-only reporting over a legacy ledger surfaces a config gap rather than crashing. */
  model: string;
  runs: number;
  turnsThisWeek: number;
  /** Imputed-dollar context only (clause c) — never the share driver. */
  costUsdThisWeek: number;
  /** `turnsThisWeek` over every resolved model's turns this week; `0` for an empty week rather
   *  than a divide-by-zero. The cross-file invariant this task ratifies. */
  shareOfWeeklyBurn: number;
}

/** Aggregate THIS WEEK's runs by the model each resolves to under `.remudero/mounts.yaml`. This IS
 *  the join P34 (d) asserts: mounts.yaml alone accounts nothing, the ledger alone has no model to
 *  bucket against. `now` fixes the week via {@link utcWeekWindowMs}; no route reads
 *  `"unresolved"`, because a stale ledger line must not crash reporting over it. */
export function aggregateWeeklyBurnByModelClass(runs: RunSummary[], mounts: Mounts, now: number): ModelClassWeeklyBurn[] {
  const [weekStart, weekEnd] = utcWeekWindowMs(now);
  const inWeek = runs.filter((r) => {
    const ts = Date.parse(r.startTs);
    return Number.isFinite(ts) && ts >= weekStart && ts < weekEnd;
  });
  const byModel = new Map<string, RunSummary[]>();
  for (const r of inWeek) {
    let model = "unresolved";
    try {
      model = resolveMountForClass(mounts, r.type, r.risk ?? "unknown", r.taskClass ?? DEFAULT_TASK_CLASS).mount.model;
    } catch {
      model = "unresolved"; // no route for this run's (task_type, risk) — a config gap, surfaced not thrown
    }
    const arr = byModel.get(model) ?? [];
    arr.push(r);
    byModel.set(model, arr);
  }
  const totalTurns = inWeek.reduce((s, r) => s + r.numTurns, 0);
  const out: ModelClassWeeklyBurn[] = [];
  for (const [model, rs] of byModel) {
    const turns = rs.reduce((s, r) => s + r.numTurns, 0);
    const cost = rs.reduce((s, r) => s + r.costUsd, 0);
    out.push({
      model,
      runs: rs.length,
      turnsThisWeek: turns,
      costUsdThisWeek: round(cost),
      shareOfWeeklyBurn: totalTurns === 0 ? 0 : round(turns / totalTurns),
    });
  }
  out.sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
  return out;
}

/** Verdict distribution across runs (deterministic key order). */
export function verdictDistribution(runs: RunSummary[]): Record<string, number> {
  const dist: Record<string, number> = {};
  for (const r of runs) dist[r.verdict] = (dist[r.verdict] ?? 0) + 1;
  return Object.fromEntries(Object.entries(dist).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Merged runs strictly AFTER the marker ts, keyed by task (Remudero-Task trailer). */
export function mergedSince(runs: RunSummary[], sinceTs: string | undefined): RunSummary[] {
  return runs.filter((r) => r.verdict === "merged" && (!sinceTs || r.startTs > sinceTs));
}

// ── W1-T51: the SHIPPED union (ledger ∪ GitHub-derived trailered merges) ──────
//
// `mergedSince` keys only on ledger verdict==='merged', so a PR that merges GATE-SIDE after its
// run ended another terminal verdict is invisible to it. `shippedSince` unions both sources;
// `mergedSince` itself is untouched (MASTER-PLAN P11).

/** A run's own worktree branch — deterministic, matches run-task.ts's `run-<runId>` naming. */
export function ownBranchOf(runId: string): string {
  return `run-${runId}`;
}

/** ONE cheap `gh api rate_limit` probe, checked once per retro BEFORE any merge is credited, so a
 *  throttle is NAMED rather than read as "GitHub has no evidence" (W1-T132). Never throws. TRAP:
 *  the `<= 0` threshold is COPIED from `isBucketExhausted`, because importing it would close a
 *  dependency cycle. Why: docs/forensics/retro.md (W1-T2305). */
/** A GitHub call, for {@link probeGithubThrottle}. Injected only so a test can drive the arms;
 *  the real one shells `gh` through {@link ghExec} exactly as the probe always did. */
export type ThrottleProbeRun = (args: readonly string[]) => { ok: boolean; stdout: string; stderr: string };

const defaultThrottleProbeRun: ThrottleProbeRun = (args) => {
  try {
    return { ok: true, stdout: ghExec([...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), stderr: "" };
  } catch (e) {
    const err = e as { stderr?: Buffer | string; message?: string };
    return { ok: false, stdout: "", stderr: String(err.stderr ?? err.message ?? "").trim() };
  }
};

/** A refusal whose body says the request was rate limited. GitHub uses the SAME wording for the
 *  primary and the secondary limit, which is why matching the TEXT is the discriminator and the
 *  status is not: a 403 is also how an ordinary permissions failure reads. */
export const GITHUB_THROTTLE_REFUSAL_RE = /rate limit|secondary rate|abuse detection/i;

/** Probe once before crediting merges (W1-T132): primary quota AND a real call.
 * Secondary limits do not appear in /rate_limit. On 2026-09-08T07:26Z core was 5000/5000,
 * but api user and open-PR reads returned 403 "API rate limit exceeded". Quota alone falsely
 * labelled a census from three refused fetches `source: github` (W1-T3132). */
export function probeGithubThrottle(run: ThrottleProbeRun = defaultThrottleProbeRun): string | undefined {
  return throttleFromBuckets(run(THROTTLE_BUCKETS_ARGS)) ?? throttleFromLiveCall(run(THROTTLE_LIVE_ARGS));
}

/** {@link probeGithubThrottle} through awaited, bounded `gh`: the same two calls, in order, judged the same way. */
export async function probeGithubThrottleAsync(run: ThrottleProbeRunAsync = throttleProbeRunAsync()): Promise<string | undefined> {
  return throttleFromBuckets(await run(THROTTLE_BUCKETS_ARGS)) ?? throttleFromLiveCall(await run(THROTTLE_LIVE_ARGS));
}

const THROTTLE_BUCKETS_ARGS = ["api", "rate_limit", "--jq", ".rate.remaining"];
const THROTTLE_LIVE_ARGS = ["api", "user", "--jq", ".login"];

/** (1) the primary buckets: a failed read or an exhausted bucket names the throttle; otherwise undefined. */
function throttleFromBuckets(buckets: ReturnType<ThrottleProbeRun>): string | undefined {
  if (!buckets.ok) {
    return `gh rate_limit probe failed: ${buckets.stderr || "unknown error"}`;
  }
  const remaining = Number(buckets.stdout.trim());
  if (Number.isFinite(remaining) && remaining <= 0) {
    return "GitHub API rate limit exhausted (0 remaining)";
  }
  return undefined;
}

/** (2) the call the buckets cannot speak for. ONLY a refusal that NAMES rate limiting counts: a 404, a network drop
 *  or a permissions error is a different condition and keeps whatever handling it has, rather than being relabelled
 *  a throttle. */
function throttleFromLiveCall(live: ReturnType<ThrottleProbeRun>): string | undefined {
  if (!live.ok && GITHUB_THROTTLE_REFUSAL_RE.test(live.stderr)) {
    return `GitHub is refusing calls as rate-limited while /rate_limit still reports quota (secondary limit): ${live.stderr.slice(0, 200)}`;
  }
  return undefined;
}

/** {@link ThrottleProbeRun}, awaited. */
export type ThrottleProbeRunAsync = (args: readonly string[]) => Promise<ReturnType<ThrottleProbeRun>>;

/** BACKSTOP per probe call: the sync probe's own default `gh` bound, so it fires only on a hung `gh`. */
export const GITHUB_THROTTLE_PROBE_TIMEOUT_MS = 60_000;

/** The real {@link ThrottleProbeRunAsync}: `gh` off the event loop through {@link ghTextAsync} (paced, SIGTERM then
 *  SIGKILL past its bound). A call killed at its bound fails NAMING the timeout, so the probe reads it as unavailable. */
export function throttleProbeRunAsync(opts: { timeoutMs?: number; execAsync?: GhAsyncExecutor } = {}): ThrottleProbeRunAsync {
  const timeoutMs = opts.timeoutMs ?? GITHUB_THROTTLE_PROBE_TIMEOUT_MS;
  return async (args) => {
    try {
      return { ok: true, stdout: await ghTextAsync([...args], { timeout: timeoutMs }, opts.execAsync), stderr: "" };
    } catch (e) {
      const err = e as { killed?: boolean; stderr?: string; message?: string };
      if (err.killed) return { ok: false, stdout: "", stderr: `gh ${args.slice(0, 2).join(" ")} timed out after ${timeoutMs}ms and was killed` };
      return { ok: false, stdout: "", stderr: String(err.stderr ?? err.message ?? "").trim() };
    }
  };
}

/** One credited SHIPPED entry — either a ledger-native merge or a GitHub-discovered gate-side merge. */
export interface ShippedRecord {
  taskId: string;
  runId: string;
  prUrl: string;
  costUsd: number;
  numTurns: number;
  source: "ledger" | "github";
  mergeTs?: string;
  /** Present ONLY for a GitHub-discovered or ledger-credited merge whose run did NOT observe verdict=merged. */
  annotation?: string;
}

/** The GitHub queries `shippedSince` needs: a trailer lookup for the union half, and a PR's head
 *  branch for the P9 ownership assert — run-task.ts's `PrHeadGateway` shape at the READ side. */
export interface ShippedGithub {
  /** Find a MERGED PR whose body contains `Remudero-Task: <taskId>`. null if none. */
  findMergedByTrailer(taskId: string): { number: number; url: string; mergedAt?: string } | null;
  /** The PR's head branch name, or undefined if it cannot be resolved. */
  headRefName(prUrl: string): string | undefined;
  /** DEGRADE LOUDLY (W1-T132): a known-throttled or erroring gateway returns a reason NAMING it,
   *  `undefined` when healthy. Checked once per {@link buildGather} call, before any credit is
   *  rendered, so a zero-merge read never passes as a confirmed "nothing shipped". */
  unavailable?(): string | undefined;
  /** Every commit merged into this repo's default branch, full history. Backs
   *  {@link runlessMergesSince}, the trigger's only route to a merge {@link shippedSince} cannot
   *  reach. OPTIONAL, degrading to zero added merges and never a throw (W1-T2288). */
  mergedCommits?(): GitLogCommit[];
  cachedMerged?(): ShippedGithub | undefined;
}

/** The result of the SHIPPED union: what got credited, and every named discrepancy. */
export interface ShippedResult {
  shipped: ShippedRecord[];
  discrepancies: string[];
}

/** UNION ledger and GitHub merges by merge time, regardless of run start (W1-T5113).
 *  P9 ownership still requires the credited PR's head to match the run's own branch.
 *  Missing merge times are named, never replaced with a run start to scope a credit. */
export function shippedSince(
  runs: RunSummary[],
  sinceTs: string | undefined,
  github: ShippedGithub,
): ShippedResult {
  const shipped: ShippedRecord[] = [];
  const discrepancies: string[] = [];
  const sinceMs = sinceTs ? Date.parse(sinceTs) : undefined;
  // W1-T5649: CANDIDATES ARE SELECTED LOCALLY, BEFORE ANY GATEWAY CALL. Every gateway call below can
  // spawn `gh` on the daemon's event loop, so the work is bounded by candidates, never by history.
  // The trailer dates are read lazily, once, off the local `git log`.
  let trailerMergeAt: Map<string, { ms: number; iso: string }> | undefined;
  const trailerMergeOf = (taskId: string): { ms: number; iso: string } | undefined => {
    if (trailerMergeAt === undefined) {
      trailerMergeAt = new Map();
      let commits: GitLogCommit[] = [];
      try {
        commits = github.mergedCommits?.() ?? [];
      } catch (error) {
        const reason = `merged-commit read failed — only runs started after the marker are candidates: ${String(error)}`;
        discrepancies.push(reason);
      }
      for (const c of commits) {
        const id = RETRO_TRAILER_RE.exec(c.message)?.[1];
        const ms = Date.parse(c.date);
        if (id && Number.isFinite(ms) && ms > (trailerMergeAt.get(id)?.ms ?? -Infinity)) trailerMergeAt.set(id, { ms, iso: c.date });
      }
    }
    return trailerMergeAt.get(taskId);
  };
  const isCandidate = (r: RunSummary): boolean => {
    if (sinceMs === undefined || !Number.isFinite(sinceMs)) return true;
    if (r.verdict === "merged") {
      const ts = r.mergeTs ?? r.creditTs;
      // An unknown merge time stays a candidate so it is NAMED below rather than dropped silently.
      return ts === undefined || !Number.isFinite(Date.parse(ts)) || Date.parse(ts) > sinceMs;
    }
    if (r.startTs > (sinceTs as string)) return true;
    const merged = trailerMergeOf(r.taskId);
    return merged !== undefined && merged.ms > sinceMs;
  };

  for (const r of runs) {
    if (!isCandidate(r)) continue;
    const ownBranch = ownBranchOf(r.runId);
    if (r.verdict === "merged") {
      if (!r.prUrl) {
        discrepancies.push(`${r.taskId} (${r.runId}): ledger verdict=merged but has no pr_url — cannot credit`);
        continue;
      }
      const head = github.headRefName(r.prUrl);
      if (head !== ownBranch) {
        discrepancies.push(
          `${r.taskId} (${r.runId}): REJECTED — ledger claims ${r.prUrl} but its head branch ` +
            `("${head ?? "unresolved"}") is not this run's own branch ("${ownBranch}") — stale/foreign trailer, never credited`,
        );
        continue;
      }
      const mergeTs = r.mergeTs ?? r.creditTs;
      if (sinceTs && (mergeTs === undefined || !Number.isFinite(Date.parse(mergeTs)))) {
        discrepancies.push(`${r.taskId} (${r.runId}): ledger merge time is unknown — cannot credit this window`);
        continue;
      }
      if (sinceTs && !(Date.parse(mergeTs!) > Date.parse(sinceTs))) continue;
      shipped.push({
        taskId: r.taskId,
        runId: r.runId,
        prUrl: r.prUrl,
        costUsd: r.costUsd,
        numTurns: r.numTurns,
        source: "ledger",
        ...(mergeTs !== undefined ? { mergeTs } : {}),
        ...(r.verdictSource === "ledger-credit" ? { annotation: ledgerCreditAnnotation(r) } : {}),
      });
    } else {
      const pr = github.findMergedByTrailer(r.taskId);
      if (!pr) continue; // no GitHub evidence either — genuinely not shipped
      const head = github.headRefName(pr.url);
      if (head !== ownBranch) {
        discrepancies.push(
          `${r.taskId} (${r.runId}): REJECTED — GitHub trailer names ${pr.url} but its head branch ` +
            `("${head ?? "unresolved"}") is not this run's own branch ("${ownBranch}") — stale/foreign trailer, never credited`,
        );
        continue;
      }
      // The merge time is the gateway's own `mergedAt` or the local trailer commit's date, never a
      // per-PR `gh pr view` spawn (W1-T5649).
      const mergeTs = pr.mergedAt ?? (sinceTs ? trailerMergeOf(r.taskId)?.iso : undefined);
      if (sinceTs && (mergeTs === undefined || !Number.isFinite(Date.parse(mergeTs)))) {
        discrepancies.push(`${r.taskId} (${r.runId}): merge time is unknown for ${pr.url} — cannot credit this window`);
        continue;
      }
      if (sinceTs && !(Date.parse(mergeTs!) > Date.parse(sinceTs))) continue;
      shipped.push({
        taskId: r.taskId,
        runId: r.runId,
        prUrl: pr.url,
        costUsd: r.costUsd,
        numTurns: r.numTurns,
        source: "github",
        ...(mergeTs !== undefined ? { mergeTs } : {}),
        annotation: `gate-side merge; run ended ${r.verdict}`,
      });
      discrepancies.push(
        `${r.taskId} (${r.runId}): ledger verdict=${r.verdict} but GitHub shows ${pr.url} MERGED — gate-side merge, now credited`,
      );
    }
  }

  shipped.sort((a, b) => (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
  return { shipped, discrepancies };
}

/** A gateway read {@link shippedSinceAsync} must await before {@link shippedSince} can answer: thrown by an awaitable
 *  gateway in place of a blocking read. `load` performs it; the walk then re-runs over the loaded answers. */
export class ShippedReadPending extends RmdError {
  constructor(readonly load: () => Promise<void>) {
    super("github", GENERIC_EXIT_CODE, "a shipped-since gateway read is pending");
  }
}

/** An awaited shipped-since read killed at its bound. NAMED, never success-shaped: the trigger declines with it. */
export class ShippedReadTimeoutError extends RmdError {
  constructor(message: string) {
    super("github", GENERIC_EXIT_CODE, message);
  }
}

/** {@link shippedSince}, awaited: the ONE body, re-run after each {@link ShippedReadPending} load until the gateway
 *  answers from memory. A gateway that never throws one (every sync fixture) is walked exactly once. */
export async function shippedSinceAsync(runs: RunSummary[], sinceTs: string | undefined, github: ShippedGithub): Promise<ShippedResult> {
  for (;;) {
    try {
      return shippedSince(runs, sinceTs, github);
    } catch (error) {
      if (!(error instanceof ShippedReadPending)) throw error;
      await error.load();
    }
  }
}

function ledgerCreditAnnotation(r: RunSummary): string {
  return `ledger-credited gate-side merge (verdictSource=ledger-credit, matched by ${r.creditMatch ?? "pr_url"}); run observed ${r.observedVerdict ?? "unknown"}`;
}

export function ledgerCreditDiscrepancies(runs: RunSummary[], sinceTs: string | undefined): string[] {
  const scoped = sinceTs ? runs.filter((r) => r.creditTs !== undefined && Date.parse(r.creditTs) > Date.parse(sinceTs)) : runs;
  return scoped
    .filter((r) => r.verdictSource === "ledger-credit")
    .map((r) => {
      const named = r.creditMatch === "task_id" ? `task ${r.taskId} (row carries no pr_url — matched by task_id)` : (r.prUrl ?? "(no pr_url)");
      const when = r.creditTs ? ` at ${r.creditTs}` : "";
      return `${r.taskId} (${r.runId}): ledger verdict=${r.observedVerdict ?? "unknown"} but the ledger's own verdict.merged credit row names ${named}${when} — credited from the ledger (verdictSource=ledger-credit), not from GitHub`;
    });
}

/** The ledger-only fallback credits merges by merge time, with no GitHub ownership claim. */
function ledgerOnlyShipped(runs: RunSummary[], sinceTs?: string): ShippedRecord[] {
  return runs
    .filter((r): r is RunSummary & { prUrl: string } => r.verdict === "merged" && typeof r.prUrl === "string" &&
      (!sinceTs || (r.mergeTs !== undefined && Date.parse(r.mergeTs) > Date.parse(sinceTs))))
    .map((r) => ({ taskId: r.taskId, runId: r.runId, prUrl: r.prUrl, costUsd: r.costUsd, numTurns: r.numTurns, source: "ledger" as const,
      ...(r.mergeTs !== undefined ? { mergeTs: r.mergeTs } : {}) }));
}

// ── W1-T2288: the retro TRIGGER's merges beyond shippedSince's reach ─────────
//
// `shippedSince` iterates `runs`, reduced from the LEDGER, so a merge with NO run is structurally
// unreachable rather than undercounted — a plan, triage or feedback filing is exactly that.
// `runlessMergesSince` is the DISJOINT complement, read off `git log`, which cannot rotate out.

/** The anchored trailer form status.ts and autonomy.ts use — reused so no credit path disagrees. */
const RETRO_TRAILER_RE = /^Remudero-Task:\s*(\S+)\s*$/m;

/** Commits strictly after `sinceTs` with no run: include all untrailered commits and trailered
 * ones absent from `taskIdsWithRuns`. Others belong to {@link shippedSince}; avoid double credit.
 * Never inspect head branches or re-derive the P9 assert. */
export function runlessMergesSince(
  commits: GitLogCommit[],
  sinceTs: string | undefined,
  taskIdsWithRuns: ReadonlySet<string>,
): GitLogCommit[] {
  return commits.filter((c) => {
    if (sinceTs && !(c.date > sinceTs)) return false;
    const taskId = RETRO_TRAILER_RE.exec(c.message)?.[1];
    return !taskId || !taskIdsWithRuns.has(taskId);
  });
}

/** Count LEARNINGS entries (top-level `- ` bullets) — used for the added-since delta. */
export function learningsCount(learningsMd: string): number {
  return learningsMd.split("\n").filter((l) => /^- /.test(l)).length;
}

/** Files under `src/` or `test/` in a diff. A retro is PLAN-ONLY, so non-empty fails it closed. */
export function codeFilesInDiff(diff: string): string[] {
  return [...diff.matchAll(/^\+\+\+ b\/(\S+)/gm)]
    .map((m) => m[1])
    .filter((f) => /^(src|test)\//.test(f));
}

// ── The Tier Invariant (G-17): the retro Architect outranks implement workers ──

/** Model → tier rank. Higher = more capable. Substring-matched, lineup-config'd. */
export const MODEL_TIER: Record<string, number> = {
  haiku: 1,
  sonnet: 2,
  opus: 3,
  fable: 3,
};

/** Tier rank of a model string (substring match; unknown → 0). */
export function tierOf(model: string): number {
  const m = model.toLowerCase();
  for (const [name, rank] of Object.entries(MODEL_TIER)) if (m.includes(name)) return rank;
  return 0;
}

/** Enforce G-17, fail-closed: a same-or-lower-tier synthesizer is not an Architect, so this throws. */
export function assertArchitectAboveWorker(architectModel: string, workerModel: string): void {
  if (tierOf(architectModel) <= tierOf(workerModel)) {
    throw new Error(
      `G-17 Tier Invariant: retro Architect (${architectModel}, tier ${tierOf(architectModel)}) must ` +
        `ride a HIGHER tier than implement workers (${workerModel}, tier ${tierOf(workerModel)}).`,
    );
  }
}

// ── G-17 evidence (W1-T2239): the Architect-lane share of spend, measured ──
//
// MASTER-PLAN §9 gives G-17 two reasons: ratification authority, untouched here, and CAPABILITY,
// never measured against this repo's own ledger. This is that measurement, an INPUT to the retro
// and never a change to the invariant: {@link assertArchitectAboveWorker} still throws
// unconditionally and no mounts.yaml row is read or written. Why: docs/forensics/retro.md.

/** EXPORTED for mount-headroom-sweep.mjs (W1-T2668): two copies of this mapping would drift. */
export const ARCHITECT_LANE_STEPS: Readonly<Record<string, string>> = {
  retro: "retro.synthesized",
  triage: "triage.synthesized",
  plan: "plan.synthesized",
  inbox_draft: "inbox.draft_synthesized",
};

/** Non-Architect lanes, for SCALE ONLY: a share needs a denominator to sit beside. */
const COMPARISON_LANE_STEPS: Readonly<Record<string, string>> = {
  implement: "verdict",
  reviewer: "review.reviewer",
};

/** The bucket for a row with no `model` key — NEVER folded into a real model's count. */
export const UNATTRIBUTED_MODEL = "unattributed";

/** One model's row-count within a single lane (see {@link UNATTRIBUTED_MODEL}). `viaRun` counts
 *  rows attributed through the run's `implement.done`/`run.start` rows, not the row's own key. */
export interface LaneModelShare {
  model: string;
  rows: number;
  viaRun?: number;
}

/** One lane's measured spend: rows, NOTIONAL (never billed) cost, newest row, model attribution. */
export interface LaneSpend {
  lane: string;
  step: string;
  rows: number;
  /** Sum of each row's `cost_usd`, falling back to `total_cost_usd` — {@link gatherRuns}'s own
   *  precedence. NOTIONAL, API-equivalent price on a subscription install, never billed spend. */
  costUsd: number;
  /** W1-T5629: codex rows with no notional price (no `notional_cost_usd`), so `costUsd` omits them rather than
   *  reading them as $0. Absent when every row was priced. */
  unpricedRows?: number;
  /** The most recent `ts` this lane's rows carried; absent only when the lane logged none. */
  newestTs?: string;
  models: LaneModelShare[];
}

/** `r.cost_usd`, falling back to `r.total_cost_usd` — {@link gatherRuns}'s own precedence. */
function costOf(r: LedgerRecord): number {
  if (typeof r.cost_usd === "number") return r.cost_usd;
  if (typeof r.total_cost_usd === "number") return r.total_cost_usd;
  return 0;
}

function ownModelOf(r: LedgerRecord): string | undefined {
  return typeof r.model === "string" && r.model.length > 0 ? r.model : undefined;
}

function servedModelOf(r: LedgerRecord): string | undefined {
  return typeof r.served_model === "string" && r.served_model.length > 0 ? r.served_model : undefined;
}

/** Model-source precedence: served beats resolved; terminal `verdict` beats rotation-bounded
 * `implement.done`, then `run.start.mount.model`. Routing/health fallbacks may replace the
 * resolved model (W1-T2704, W1-T2572). */
export const MODEL_ATTRIBUTION_SOURCES = [
  "verdict.served_model",
  "verdict.model",
  "implement.done.served_model",
  "implement.done.model",
  "run.start.mount.model",
] as const;
export type ModelAttributionSource = (typeof MODEL_ATTRIBUTION_SOURCES)[number];

/** One run's attributed model, plus WHICH of {@link MODEL_ATTRIBUTION_SOURCES} supplied it — so a
 *  reader can tell "the model that actually served this call" from "the mount that was merely
 *  resolved for it" instead of only ever seeing the resolved-looking string either way. */
export interface RunModelAttribution {
  model: string;
  source: ModelAttributionSource;
}

/** run_id -> earned model, highest priority first (W1-T3080): verdict.served_model >
 * verdict.model > implement.done.served_model > implement.done.model > run.start.mount.model.
 * Previously verdict lacked both keys and rotation shed implement.done before the join.
 * Companion run-task.ts/ledger.ts writer fixes supply real evidence (docs/forensics/retro.md, P53). */
export function runModelAttribution(records: LedgerRecord[]): Map<string, RunModelAttribution> {
  // Lowest priority first, so a later `.set` for the SAME run_id overwrites an earlier, weaker one
  // — mirrors the `new Map([...low, ...high])` idiom this function replaces, without allocating
  // one throwaway Map per source.
  const bySourceLowToHigh: ModelAttributionSource[] = [...MODEL_ATTRIBUTION_SOURCES].reverse();
  const result = new Map<string, RunModelAttribution>();
  const modelForSource = (r: LedgerRecord, source: ModelAttributionSource): string | undefined => {
    switch (source) {
      case "verdict.served_model":
        return r.step === "verdict" ? servedModelOf(r) : undefined;
      case "verdict.model":
        return r.step === "verdict" ? ownModelOf(r) : undefined;
      case "implement.done.served_model":
        return r.step === "implement.done" ? servedModelOf(r) : undefined;
      case "implement.done.model":
        return r.step === "implement.done" ? ownModelOf(r) : undefined;
      case "run.start.mount.model": {
        if (r.step !== "run.start") return undefined;
        const mount = r.mount;
        const m = mount && typeof mount === "object" ? (mount as { model?: unknown }).model : undefined;
        return typeof m === "string" && m.length > 0 ? m : undefined;
      }
    }
  };
  for (const source of bySourceLowToHigh) {
    for (const r of records) {
      if (typeof r.run_id !== "string") continue;
      const model = modelForSource(r, source);
      if (model) result.set(r.run_id, { model, source });
    }
  }
  return result;
}

/** run_id -> the model that implemented it, projected from {@link runModelAttribution} to the
 *  plain string shape `architectLaneShare`'s join has always used. */
export function runModelIndex(records: LedgerRecord[]): Map<string, string> {
  return new Map([...runModelAttribution(records)].map(([runId, a]) => [runId, a.model]));
}

function laneSpendOf(lane: string, step: string, rows: LedgerRecord[], byRun: ReadonlyMap<string, string>): LaneSpend {
  const models = new Map<string, { rows: number; viaRun: number }>();
  let newestTs: string | undefined;
  let costUsd = 0;
  let unpricedRows = 0;
  for (const r of rows) {
    // W1-T5629: a codex row's `cost_usd` is a hard 0 and its `model` the requested alias; its price is its notional,
    // and the model that ran is its `routed_model`.
    const codex = r.provider === "codex";
    const cost = codex ? notionalSpendUsd(r) : costOf(r);
    if (cost === undefined) unpricedRows += 1;
    else costUsd += cost;
    const routed = codex && typeof r.routed_model === "string" && r.routed_model.length > 0 ? r.routed_model : undefined;
    const own = routed ?? ownModelOf(r);
    const joined = own === undefined && typeof r.run_id === "string" ? byRun.get(r.run_id) : undefined;
    const model = own ?? joined ?? UNATTRIBUTED_MODEL;
    const cell = models.get(model) ?? { rows: 0, viaRun: 0 };
    cell.rows += 1;
    if (joined !== undefined) cell.viaRun += 1;
    models.set(model, cell);
    if (typeof r.ts === "string" && (newestTs === undefined || r.ts > newestTs)) newestTs = r.ts;
  }
  return {
    lane,
    step,
    rows: rows.length,
    costUsd: round(costUsd),
    ...(unpricedRows > 0 ? { unpricedRows } : {}),
    ...(newestTs !== undefined ? { newestTs } : {}),
    models: [...models.entries()]
      .map(([model, c]) => ({ model, rows: c.rows, ...(c.viaRun > 0 ? { viaRun: c.viaRun } : {}) }))
      .sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0)),
  };
}

/** The G-17-evidence gather: six lanes, the Architect share, and the WINDOW seen, so a stale
 *  corpus cannot read as a current share. */
export interface ArchitectLaneShareReport {
  architectLanes: LaneSpend[];
  comparisonLanes: LaneSpend[];
  architectRows: number;
  /** NOTIONAL / API-equivalent — see {@link LaneSpend.costUsd}. */
  architectCostUsd: number;
  totalRows: number;
  /** NOTIONAL / API-equivalent — see {@link LaneSpend.costUsd}. */
  totalCostUsd: number;
  /** `architectCostUsd / totalCostUsd`; `0` for an empty corpus, not a divide-by-zero. */
  shareOfSpend: number;
  windowStartTs?: string;
  windowEndTs?: string;
}

/** Measure the Architect-lane share of spend over `records` — a PURE reduction over the records
 *  `buildGather` hands it, never a file. Each row is bucketed by `step` into at most one lane. */
export function architectLaneShare(records: LedgerRecord[]): ArchitectLaneShareReport {
  const laneOfStep = new Map<string, string>();
  for (const [lane, step] of Object.entries(ARCHITECT_LANE_STEPS)) laneOfStep.set(step, lane);
  for (const [lane, step] of Object.entries(COMPARISON_LANE_STEPS)) laneOfStep.set(step, lane);

  const rowsByLane = new Map<string, LedgerRecord[]>();
  for (const lane of laneOfStep.values()) rowsByLane.set(lane, []);
  let windowStartTs: string | undefined;
  let windowEndTs: string | undefined;
  for (const r of records) {
    const lane = typeof r.step === "string" ? laneOfStep.get(r.step) : undefined;
    if (!lane) continue;
    rowsByLane.get(lane)!.push(r);
    if (typeof r.ts === "string") {
      if (windowStartTs === undefined || r.ts < windowStartTs) windowStartTs = r.ts;
      if (windowEndTs === undefined || r.ts > windowEndTs) windowEndTs = r.ts;
    }
  }

  const byRun = runModelIndex(records);
  const architectLanes = Object.entries(ARCHITECT_LANE_STEPS).map(([lane, step]) =>
    laneSpendOf(lane, step, rowsByLane.get(lane) ?? [], byRun),
  );
  const comparisonLanes = Object.entries(COMPARISON_LANE_STEPS).map(([lane, step]) =>
    laneSpendOf(lane, step, rowsByLane.get(lane) ?? [], byRun),
  );
  const allLanes = [...architectLanes, ...comparisonLanes];
  const architectRows = architectLanes.reduce((s, l) => s + l.rows, 0);
  const architectCostUsd = round(architectLanes.reduce((s, l) => s + l.costUsd, 0));
  const totalRows = allLanes.reduce((s, l) => s + l.rows, 0);
  const totalCostUsd = round(allLanes.reduce((s, l) => s + l.costUsd, 0));
  return {
    architectLanes,
    comparisonLanes,
    architectRows,
    architectCostUsd,
    totalRows,
    totalCostUsd,
    shareOfSpend: totalCostUsd === 0 ? 0 : round(architectCostUsd / totalCostUsd),
    ...(windowStartTs !== undefined ? { windowStartTs } : {}),
    ...(windowEndTs !== undefined ? { windowEndTs } : {}),
  };
}

/** Render one {@link ArchitectLaneShareReport} lane row (markdown table body). */
function laneSpendRow(l: LaneSpend): string {
  const models = l.models.length
    ? l.models.map((m) => `${m.model}×${m.rows}${m.viaRun ? ` (${m.viaRun} via run join)` : ""}`).join(", ")
    : "(no rows)";
  const unpriced = l.unpricedRows ? ` (+${l.unpricedRows} unpriced)` : "";
  return `| ${l.lane} (\`${l.step}\`) | ${l.rows} | $${l.costUsd.toFixed(2)}${unpriced} | ${l.newestTs ?? "(none)"} | ${models} |`;
}

/** Render the lane table — Architect lanes first, in the SAME row shape, so the share is legible. */
export function architectLaneShareTable(g: ArchitectLaneShareReport): string {
  return [
    "| lane (`step`) | rows | notional $ (api-equivalent, NOT billed) | newest row | models (unattributed = no `model` key on the row OR its run's `implement.done`/`run.start.mount`) |",
    "|---|---|---|---|---|",
    ...g.architectLanes.map(laneSpendRow),
    ...g.comparisonLanes.map(laneSpendRow),
  ].join("\n");
}

/** Render the G-17-evidence section, printed beside the per-class calibration table (W1-T2239). */
export function renderArchitectLaneShare(g: ArchitectLaneShareReport): string {
  const windowLine =
    g.windowStartTs !== undefined && g.windowEndTs !== undefined
      ? `Window covered: ${g.windowStartTs} → ${g.windowEndTs} · newest row seen: ${g.windowEndTs} — ` +
        `a corpus this stale reads as a HISTORICAL share, never a current one.`
      : "Window covered: (no rows in any of the six lanes below) — no window, no share to trust.";
  return [
    "## G-17 Architect-lane share of spend (W1-T2239 — evidence for the capability half, not a tier move)",
    "MASTER-PLAN §9's ratification-authority half of G-17 is unaffected by anything below; this " +
      "measures ONLY the capability half (a higher-tier Architect authors better harness text), " +
      "which this repo has never tested against its own ledger. `assertArchitectAboveWorker` keeps " +
      "throwing on a same-or-lower-tier Architect regardless of this number, and no mount row moves.",
    windowLine,
    `Architect lanes (retro + triage + plan + inbox-draft): ${g.architectRows} rows, ` +
      `$${g.architectCostUsd.toFixed(2)} notional — ${(g.shareOfSpend * 100).toFixed(1)}% of the ` +
      `${g.totalRows}-row / $${g.totalCostUsd.toFixed(2)}-notional measured total below.`,
    "Every $ figure on this table is NOTIONAL / API-EQUIVALENT price on a subscription install " +
      "(MASTER-PLAN's own cost semantics) — never billed spend.",
    "",
    architectLaneShareTable(g),
  ].join("\n");
}

// ── The full gather + its rendering ───────────────────────────────────────

// ── MAST-coded verdicts (W1-T89, ratifies P18's mineable core) ─────────────
//
// MAST (Cemri et al., NeurIPS 2025 [research: mast-neurips2025]) names 14 failure modes across
// three categories. plan/mast-mapping.yaml holds the verdict -> MAST mapping as DATA (Rule 2,
// never LLM-classified), applied READ-SIDE so the ledger codes with zero rewrites.
// Why: docs/forensics/retro.md.

/** One row of plan/mast-mapping.yaml: a verdict class, optionally qualified by `subtype`, coded to
 *  one MAST mode and category. `provisional` marks a row still being refined, not a code path. */
export interface MastMappingRow {
  verdict: string;
  subtype?: string;
  mastMode: string;
  category: string;
  provisional?: boolean;
  comment?: string;
}

/** The whole parsed mapping table -- an ordered list of rows, matched most-specific-first. */
export interface MastMapping {
  rows: MastMappingRow[];
}

/** plan/mast-mapping.yaml is structurally invalid (not a fixture bug, a file bug). */
export class MastMappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MastMappingError";
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Parse and validate raw YAML into a {@link MastMapping}. Pure. Fails LOUDLY on a malformed row:
 *  a mapping this central is never leniently guessed at. */
export function parseMastMapping(yamlText: string): MastMapping {
  const raw = parseYaml(yamlText);
  if (!isPlainObject(raw) || !Array.isArray(raw.rows)) {
    throw new MastMappingError("mast-mapping.yaml must be a mapping with a 'rows' array.");
  }
  const rows: MastMappingRow[] = raw.rows.map((row: unknown, i: number) => {
    if (!isPlainObject(row)) throw new MastMappingError(`mast-mapping.yaml rows[${i}] must be a mapping.`);
    const { verdict, subtype, mast_mode, category, provisional, comment } = row;
    if (typeof verdict !== "string" || !verdict) {
      throw new MastMappingError(`mast-mapping.yaml rows[${i}].verdict must be a non-empty string.`);
    }
    if (typeof mast_mode !== "string" || !mast_mode) {
      throw new MastMappingError(`mast-mapping.yaml rows[${i}].mast_mode must be a non-empty string.`);
    }
    if (typeof category !== "string" || !category) {
      throw new MastMappingError(`mast-mapping.yaml rows[${i}].category must be a non-empty string.`);
    }
    if (subtype !== undefined && typeof subtype !== "string") {
      throw new MastMappingError(`mast-mapping.yaml rows[${i}].subtype must be a string when present.`);
    }
    if (provisional !== undefined && typeof provisional !== "boolean") {
      throw new MastMappingError(`mast-mapping.yaml rows[${i}].provisional must be a boolean when present.`);
    }
    return {
      verdict,
      ...(typeof subtype === "string" ? { subtype } : {}),
      mastMode: mast_mode,
      category,
      ...(provisional === true ? { provisional: true } : {}),
      ...(typeof comment === "string" ? { comment } : {}),
    };
  });
  return { rows };
}

/** Load + parse plan/mast-mapping.yaml (or any path holding the same shape) from disk. */
export function loadMastMapping(path: string): MastMapping {
  return parseMastMapping(fsMarker.readFileSync(path, "utf8"));
}

/** Find the row coding one run, exact (verdict, subtype) before bare verdict; undefined means the
 *  caller codes it unmapped rather than guessing. */
export function mastRowFor(mapping: MastMapping, run: Pick<RunSummary, "verdict" | "subtype">): MastMappingRow | undefined {
  if (run.subtype) {
    const exact = mapping.rows.find((r) => r.verdict === run.verdict && r.subtype === run.subtype);
    if (exact) return exact;
  }
  return mapping.rows.find((r) => r.verdict === run.verdict && r.subtype === undefined);
}

/** How a census learned each member's live merge state (Standing rule 28). */
export type MergeStateSource = "github" | "ledger-only" | "unavailable";

/** The merge-state join every failure census takes: run ids the SHIPPED union credited, and where
 *  that knowledge came from. Why: docs/forensics/retro.md ("Standing rule 28 as code"). */
export interface CensusMergeState {
  creditedRunIds: ReadonlySet<string>;
  source: MergeStateSource;
  unavailableReason?: string;
}

const LEDGER_ONLY_MERGE_STATE: CensusMergeState = { creditedRunIds: new Set(), source: "ledger-only" };

/** One verdict-blocked run whose pull request merged anyway — excluded from the census, named. */
export interface ReconciledCensusMember {
  runId: string;
  taskId: string;
  verdict: string;
}

/** The per-cycle MAST failure distribution `rmd retro` reports (W1-T89). */
export interface MastCategoryDistribution {
  /** category -> count, deterministic order. A `merged` run never reaches {@link mastRowFor}. */
  byCategory: Record<string, number>;
  /** Every unmapped failure verdict, named and visible, never folded into a guessed category. */
  unmapped: Record<string, number>;
  /** Standing rule 28: members whose PR merged despite a blocked verdict, never counted above. */
  reconciled: ReconciledCensusMember[];
  /** Members the census could not join to merge state — unconfirmed, never counted as failures. */
  unconfirmed: Record<string, number>;
  mergeStateSource: MergeStateSource;
}

function sortedCountRecord(m: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(m).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Credited outcomes, excluded from MAST failures, infrastructure events and task defects:
 * `merged`, `already_satisfied` (W1-T272), `task_already_merged` (pre-spawn; W1-T319).
 * Shared reducer data prevents unmapped failures; docs/forensics/retro.md. */
const CREDITED_VERDICTS: ReadonlySet<string> = new Set(["merged", "already_satisfied", "task_already_merged"]);

/** Reduce a cycle's runs into a {@link MastCategoryDistribution}. The mapping is DATA, so a row
 *  edit alone flips a fixture's outcome (mast-mapping.test.ts). A member the SHIPPED union credited
 *  is reconciled, never a failure; a guard-fired block is a host signal whatever the gateway said. */
export function mastCategoryDistribution(
  runs: RunSummary[],
  mapping: MastMapping,
  mergeState: CensusMergeState = LEDGER_ONLY_MERGE_STATE,
): MastCategoryDistribution {
  const byCategory: Record<string, number> = {};
  const unmapped: Record<string, number> = {};
  const unconfirmed: Record<string, number> = {};
  const reconciled: ReconciledCensusMember[] = [];
  for (const r of runs) {
    if (CREDITED_VERDICTS.has(r.verdict)) continue;
    if (mergeState.creditedRunIds.has(r.runId)) {
      reconciled.push({ runId: r.runId, taskId: r.taskId, verdict: r.verdict });
      continue;
    }
    const row = mastRowFor(mapping, r);
    if (mergeState.source === "unavailable" && row?.category !== "infrastructure") {
      unconfirmed[r.verdict] = (unconfirmed[r.verdict] ?? 0) + 1;
      continue;
    }
    if (row) {
      byCategory[row.category] = (byCategory[row.category] ?? 0) + 1;
    } else {
      const key = r.subtype ? `${r.verdict}:${r.subtype}` : r.verdict;
      unmapped[key] = (unmapped[key] ?? 0) + 1;
    }
  }
  reconciled.sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
  return {
    byCategory: sortedCountRecord(byCategory),
    unmapped: sortedCountRecord(unmapped),
    reconciled,
    unconfirmed: sortedCountRecord(unconfirmed),
    mergeStateSource: mergeState.source,
  };
}

/** The merge-state join, from the SAME SHIPPED union `renderGather` prints — one credit path. */
export function censusMergeStateFrom(shipped: readonly ShippedRecord[], github: ShippedGithub | undefined, unavailable: string | undefined): CensusMergeState {
  const creditedRunIds = new Set(shipped.map((s) => s.runId));
  if (!github) return { creditedRunIds, source: "ledger-only" };
  if (unavailable) return { creditedRunIds, source: "unavailable", unavailableReason: unavailable };
  return { creditedRunIds, source: "github" };
}

function mergeStateLines(dist: MastCategoryDistribution, unavailableReason?: string): string[] {
  const reconciledLines = dist.reconciled.map((m) => `- ${m.taskId} (${m.runId}): ledger verdict=${m.verdict}, PR MERGED — reconciled, not a failure`);
  if (dist.mergeStateSource === "github") {
    return [
      `Merge-state join: github — ${dist.reconciled.length} verdict-blocked run(s) merged gate-side and are excluded above (Standing rule 28).`,
      ...reconciledLines,
    ];
  }
  if (dist.mergeStateSource === "unavailable") {
    const n = Object.values(dist.unconfirmed).reduce((s, v) => s + v, 0);
    const named = Object.entries(dist.unconfirmed).map(([k, v]) => `${k}×${v}`).join(", ") || "(none)";
    return [
      `Merge-state join: UNAVAILABLE${unavailableReason ? ` (${unavailableReason})` : ""} — ${n} member(s) UNCONFIRMED, never counted as failures (Standing rule 28): ${named}.`,
      ...reconciledLines,
    ];
  }
  return ["Merge-state join: ledger-only — NOT joined to live merge state; a verdict here is what the run observed, not what its PR did (Standing rule 28)."];
}

/** Render the MAST category table, with an optional trend column against the prior cycle. */
export function mastDistributionTable(
  dist: MastCategoryDistribution,
  priorByCategory?: Record<string, number>,
  unavailableReason?: string,
): string {
  const categories = [...new Set([...Object.keys(dist.byCategory), ...Object.keys(priorByCategory ?? {})])].sort();
  const rows = categories.map((c) => {
    const cur = dist.byCategory[c] ?? 0;
    if (!priorByCategory) return `| ${c} | ${cur} |`;
    const before = priorByCategory[c] ?? 0;
    const delta = cur - before;
    const trend = delta > 0 ? `+${delta}` : delta < 0 ? `${delta}` : "±0";
    return `| ${c} | ${cur} | ${trend} |`;
  });
  const unmappedLines = Object.entries(dist.unmapped).map(([k, n]) => `- ${k}: ${n}`);
  return [
    priorByCategory ? "| category | count | trend vs prior cycle |" : "| category | count |",
    priorByCategory ? "|---|---|---|" : "|---|---|",
    ...(rows.length ? rows : ["| (no coded failures this cycle) | 0 |" + (priorByCategory ? " |" : "")]),
    "",
    unmappedLines.length
      ? "Unmapped verdict classes (named, never guessed):"
      : "Unmapped verdict classes: (none)",
    ...unmappedLines,
    "",
    ...mergeStateLines(dist, unavailableReason),
  ].join("\n");
}

// ── W1-T91/P23: guard-fired blocks classify as INFRASTRUCTURE, never a task defect ──
//
// A guard firing is the harness's OWN preflight catching a HOST condition before any task work
// ran: proof the guard worked. Coded off plan/mast-mapping.yaml's `category: infrastructure` rows
// (Rule 2), so the row IS the classifier — remove it and these runs report unmapped, never
// silently mis-coded. Why: docs/forensics/retro.md.

/** DATA fallback table (Rule 2): a `verdict` line predating the structured `guard`/`check` fields
 *  carries only prose in `reason`. Each row names the verdict class, a pattern the prose must
 *  match — never inferring off the bare verdict — and the guard/check it codes to. */
export interface GuardReasonFallbackRow {
  verdict: string;
  pattern: RegExp;
  guard: string;
  check: string;
}

export const GUARD_REASON_FALLBACK_ROWS: readonly GuardReasonFallbackRow[] = [
  {
    verdict: "blocked_isolation",
    pattern: /isolation_preflight_failed/i,
    guard: "isolation",
    check: "inherited-functions",
  },
  {
    verdict: "blocked_containment",
    pattern: /containment (?:preflight|UNPROVEN)/i,
    guard: "containment",
    check: "outside-cwd-denial",
  },
];

/** Resolve a run's guard and check from the structured fields, else a prose-pattern fallback;
 *  undefined when NEITHER resolves it. */
export function resolveGuardCheck(r: Pick<RunSummary, "verdict" | "guard" | "check" | "reason">): { guard: string; check: string } | undefined {
  if (r.guard && r.check) return { guard: r.guard, check: r.check };
  const row = GUARD_REASON_FALLBACK_ROWS.find((f) => f.verdict === r.verdict && r.reason && f.pattern.test(r.reason));
  return row ? { guard: row.guard, check: row.check } : undefined;
}

/** One guard-fired block, classified INFRASTRUCTURE (never a task defect). */
export interface InfrastructureEvent {
  runId: string;
  taskId: string;
  verdict: string;
  guard: string;
  check: string;
  /** The preflight's observed state, three-state and never a boolean; absent on a prose-only line. */
  observed?: string;
}

/** Mine `runs` for every run the mapping codes `category: infrastructure` (Rule 2). An unresolved
 *  guard/check still counts, named "unknown". */
export function infrastructureEvents(
  runs: RunSummary[],
  mapping: MastMapping,
  mergeState: CensusMergeState = LEDGER_ONLY_MERGE_STATE,
): InfrastructureEvent[] {
  const out: InfrastructureEvent[] = [];
  for (const r of runs) {
    if (CREDITED_VERDICTS.has(r.verdict) || mergeState.creditedRunIds.has(r.runId)) continue;
    const row = mastRowFor(mapping, r);
    if (row?.category !== "infrastructure") continue;
    const gc = resolveGuardCheck(r) ?? { guard: "unknown", check: "unknown" };
    out.push({
      runId: r.runId,
      taskId: r.taskId,
      verdict: r.verdict,
      guard: gc.guard,
      check: gc.check,
      ...(r.observed !== undefined ? { observed: r.observed } : {}),
    });
  }
  out.sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
  return out;
}

/** Recurrence of ONE (guard, check) pair across runs. The same check firing across N runs on one
 *  host IS a host signal, worth trending even though none of its runs counts as a task defect. */
export interface InfrastructureRecurrence {
  guard: string;
  check: string;
  count: number;
  taskIds: string[];
  runIds: string[];
}

/** Group {@link infrastructureEvents} by (guard, check), deterministic — the recurrence trend. */
export function infrastructureRecurrence(events: InfrastructureEvent[]): InfrastructureRecurrence[] {
  const byKey = new Map<string, InfrastructureEvent[]>();
  for (const e of events) {
    const key = `${e.guard} ${e.check}`;
    const arr = byKey.get(key) ?? [];
    arr.push(e);
    byKey.set(key, arr);
  }
  const out: InfrastructureRecurrence[] = [...byKey.entries()].map(([key, es]) => {
    const [guard, check] = key.split(" ");
    return {
      guard,
      check,
      count: es.length,
      taskIds: [...new Set(es.map((e) => e.taskId))].sort(),
      runIds: es.map((e) => e.runId).sort(),
    };
  });
  out.sort((a, b) => (a.guard + a.check < b.guard + b.check ? -1 : a.guard + a.check > b.guard + b.check ? 1 : 0));
  return out;
}

/** Per-task DEFECT count (W1-T91/P23 part ii): every non-merged run for that task EXCLUDING
 *  guard-fired infrastructure events, because a guard firing correctly is a host signal. Driven by
 *  the SAME mapping `category` {@link infrastructureEvents} reads — one classifier, not two. */
export function taskDefectCounts(
  runs: RunSummary[],
  mapping: MastMapping,
  mergeState: CensusMergeState = LEDGER_ONLY_MERGE_STATE,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of runs) {
    if (CREDITED_VERDICTS.has(r.verdict) || mergeState.creditedRunIds.has(r.runId)) continue;
    const row = mastRowFor(mapping, r);
    if (row?.category === "infrastructure") continue; // guard-fired, not a task defect
    if (mergeState.source === "unavailable") continue; // unconfirmed, never a defect (rule 28)
    out[r.taskId] = (out[r.taskId] ?? 0) + 1;
  }
  return sortedCountRecord(out);
}

/** Render the infrastructure section, mirroring {@link mastDistributionTable}'s shape. */
export function renderInfrastructure(events: InfrastructureEvent[], recurrence: InfrastructureRecurrence[]): string {
  if (events.length === 0) {
    return "## Infrastructure events (guard-fired blocks — never a task defect)\n\nNone this cycle.";
  }
  const recurLines = recurrence
    .filter((r) => r.count >= 2)
    .map((r) => `- ${r.guard}/${r.check}: ${r.count}x across ${r.taskIds.join(", ")} — a HOST signal, not a task signal`);
  return [
    "## Infrastructure events (guard-fired blocks — never a task defect)",
    "",
    `${events.length} guard-fired block(s) this cycle, excluded from every task's defect count:`,
    ...events.map((e) => `- ${e.taskId} (${e.runId}): ${e.guard}/${e.check}${e.observed ? ` — observed: ${e.observed}` : ""}`),
    "",
    recurLines.length ? "### Recurrence trend (same check firing repeatedly on one host)" : "### Recurrence trend: none (each check fired once)",
    ...recurLines,
  ].join("\n");
}

// Mutation gate lifetime (W1-T393, MASTER-PLAN §11 D-10): read history, never rerun Stryker.
// After seven retro cycles without durable history, emission plus this reader report "starts
// now, N=0". Retain MUTATION_GATE_VERDICT_STEP in DECISION_RELEVANT_LEDGER_STEPS so rotation
// cannot reset a lifetime count. Why: docs/forensics/retro.md.

/** The ledger step for `mutation-ratchet`'s PR-gate verdict: one line per REAL Stryker run. */
export const MUTATION_GATE_VERDICT_STEP = "mutation.ratchet_verdict";

/** The per-run fields {@link mutationGateVerdictLine} carries — the Stryker totals the ratchet
 *  already computes, plus the binary conclusion those totals must never stand in for. */
export interface MutationGateVerdictInput {
  /** Identifies this CI run (a head sha or Actions run id): the gate has no Remudero `run_id`, it
   *  is a required check on every PR rather than an `rmd`-dispatched run. */
  runId: string;
  taskId?: string;
  prUrl?: string;
  /** Whether `scripts/mutation-ratchet.mjs`'s ratchet comparison passed or failed THIS run —
   *  clause (ii)'s decision variable; never let `killed`/`survived` stand in for this. */
  conclusion: "success" | "failure";
  killed: number;
  survived: number;
  timeout: number;
  noCoverage: number;
}

/** Build (never write) one mutation-ratchet verdict line — the builder/writer split used here. */
export function mutationGateVerdictLine(input: MutationGateVerdictInput): LedgerLine {
  return {
    run_id: input.runId,
    task_id: input.taskId ?? "mutation-ratchet",
    step: MUTATION_GATE_VERDICT_STEP,
    ...(input.prUrl ? { pr_url: input.prUrl } : {}),
    conclusion: input.conclusion,
    killed: input.killed,
    survived: input.survived,
    timeout: input.timeout,
    no_coverage: input.noCoverage,
  };
}

/** Append one {@link mutationGateVerdictLine}. UNWIRED here, because the call site lives in
 *  `mutation-ratchet.mjs`/`ci.yml`; shipped now so the step and its rotation survival land once. */
export function recordMutationGateVerdict(input: MutationGateVerdictInput, deps: LedgerWriterDeps): void {
  const writeLedger = deps.writeLedger ?? appendLedger;
  writeLedger(deps.ledgerPath, mutationGateVerdictLine(input));
}

/** One PR on which `mutation-ratchet` concluded FAILURE — clause (ii)'s escape count, named. */
export interface MutationGateEscape {
  runId: string;
  prUrl?: string;
}

/** The rung D-10 asks for, folded over `MUTATION_GATE_VERDICT_STEP` lines. `positiveControl:
 *  false` is an UNMEASURED history, never "zero escapes"; `true` with `escapeCount: 0` is (P48). */
export interface MutationGateLifetimeReport {
  positiveControl: boolean;
  runCount: number;
  killed: number;
  survived: number;
  escapeCount: number;
  escapes: MutationGateEscape[];
}

/** READ ONLY: never runs Stryker, never touches disk, and folds over the FULL `records` — a
 *  marker-scoped read would truncate "lifetime" into "since last retro". */
export function mutationGateLifetime(records: LedgerRecord[]): MutationGateLifetimeReport {
  const verdicts = records.filter((r) => r.step === MUTATION_GATE_VERDICT_STEP);
  if (verdicts.length === 0) {
    return { positiveControl: false, runCount: 0, killed: 0, survived: 0, escapeCount: 0, escapes: [] };
  }
  let killed = 0;
  let survived = 0;
  const escapes: MutationGateEscape[] = [];
  for (const r of verdicts) {
    killed += typeof r.killed === "number" ? r.killed : 0;
    survived += typeof r.survived === "number" ? r.survived : 0;
    if (r.conclusion === "failure") {
      escapes.push({
        runId: String(r.run_id ?? "?"),
        ...(typeof r.pr_url === "string" ? { prUrl: r.pr_url } : {}),
      });
    }
  }
  return { positiveControl: true, runCount: verdicts.length, killed, survived, escapeCount: escapes.length, escapes };
}

/** Render the mutation-gate-lifetime section — THE section D-10 waited seven cycles for. */
export function renderMutationGateLifetime(r: MutationGateLifetimeReport): string {
  if (!r.positiveControl) {
    return [
      "## Mutation gate lifetime (D-10, W1-T393) — NO POSITIVE CONTROL: 0 verdicts recorded",
      "",
      "This is NOT \"zero escapes\" — it is an unmeasured history (P48: no naked zero). No " +
        `\`${MUTATION_GATE_VERDICT_STEP}\` ledger line has ever been recorded — this rung starts ` +
        "now, N=0, a stated limitation, never an empty result. The CI-side emission call site " +
        "(inside `scripts/mutation-ratchet.mjs`/`ci.yml`, after a real `npx stryker run`) is a " +
        "follow-up, not yet wired (out of this task's scope).",
    ].join("\n");
  }
  const escapeLines = r.escapes.length
    ? r.escapes.map((e) => `- ${e.runId}${e.prUrl ? ` → ${e.prUrl}` : ""}`)
    : ["- (none)"];
  return [
    `## Mutation gate lifetime (D-10, W1-T393): ${r.runCount} run(s) recorded`,
    "",
    `Has \`mutation-ratchet\` EVER concluded FAILURE on a PR: ${r.escapeCount > 0 ? "YES" : "NO"} (${r.escapeCount} escape(s))`,
    `Killed ${r.killed} / survived ${r.survived} (supporting totals — never a stand-in for the escape count above)`,
    "",
    "Escapes:",
    ...escapeLines,
  ].join("\n");
}

// ── §5A/§9 replay pass-rate (W1-T165) — the missing Self-Harness leg ────────
//
// READ ONLY like the rung above: never runs a golden, never touches sandbox. Folds whatever
// {@link REPLAY_RESULT_STEP} lines `recordReplayResults` wrote, scoped to THIS CYCLE —
// deliberately unlike `mutationGateLifetime`'s all-time figure.

/** `n passed / n goldens` for the cycle. `ranThisCycle: false` (P48) means NO replay line was
 *  recorded in this window at all — an unmeasured cycle, never a "0% pass rate". */
export interface ReplayCalibration {
  ranThisCycle: boolean;
  total: number;
  passed: number;
  rate: number;
}

/** Fold `REPLAY_RESULT_STEP` lines within `sinceTs` (undefined means all-time) into the cycle's
 *  pass-rate. A non-boolean `passed` is simply not counted, never thrown on. */
export function replayPassRateForCycle(records: LedgerRecord[], sinceTs?: string): ReplayCalibration {
  const lines = records.filter((r) => {
    if (r.step !== REPLAY_RESULT_STEP || typeof r.passed !== "boolean") return false;
    if (!sinceTs) return true;
    return typeof r.ts === "string" && r.ts > sinceTs;
  });
  const total = lines.length;
  const passed = lines.filter((r) => r.passed === true).length;
  return { ranThisCycle: total > 0, total, passed, rate: total ? passed / total : 0 };
}

/** Render the replay-pass-rate section, alongside the other calibration tables. */
export function renderReplayCalibration(r: ReplayCalibration): string {
  if (!r.ranThisCycle) {
    return [
      "## Replay pass-rate (golden-task regression suite, W1-T165) — the Self-Harness leg",
      "",
      "No replay run recorded this cycle — NOT a confirmed 0% (P48: no naked zero); the golden " +
        "suite simply did not run against a candidate harness this cycle.",
    ].join("\n");
  }
  return [
    "## Replay pass-rate (golden-task regression suite, W1-T165) — the Self-Harness leg",
    "",
    `Replay pass-rate this cycle: ${r.passed}/${r.total} goldens (${(r.rate * 100).toFixed(0)}%)`,
  ].join("\n");
}

/** PRIMARY CONTROL: caps one retro pass so an OOM retry cannot re-scope a larger window. */
export const RETRO_MAX_RUNS_PER_PASS = 40;

export interface RetroGather {
  sinceTs?: string;
  totalRuns: number;
  unmovedGoals?: LedgerRecord[];
  consumedThroughTs?: string;
  runsDeferred: number;
  byType: TypeCalibration[];
  byClass: ClassCalibration[];
  /** P34 (d), W1-T250: THIS WEEK's burn by model tier. Present ONLY when `buildGather` got a
   *  `mounts` table — omission degrades the section out, never a silent empty-array zero. */
  weeklyBurnByModelClass?: ModelClassWeeklyBurn[];
  verdicts: Record<string, number>;
  mergedSince: RunSummary[];
  /** The SHIPPED union (W1-T51) — ledger ∪ GitHub-derived, ownership-asserted, correction-aware. */
  shipped: ShippedRecord[];
  /** Every named discrepancy the union found (gate-side additions AND rejected foreign trailers). */
  discrepancies: string[];
  /** W1-T73: every MERGED run whose `review.posted` matched a degraded-success signal. */
  degradedSuccess: DegradedSuccessFinding[];
  /** W1-T87/P13: the other half of the flywheel — merged-run shapes shared by two or more runs,
   *  mined as procedural-learning candidates for the Architect to phrase and ratify. */
  proceduralCandidates: ProceduralCandidate[];
  /** W1-T2928: failed review rows carry `unmet_criteria`/`reasons`; this is the bounded,
   *  marker-scoped evidence before recurrence decides whether it becomes a candidate. */
  failedReviewFeedback: FailedReviewFeedback[];
  /** W1-T2928: review reasons recurring across independent tasks, proposed for Architect
   *  ratification into the learning corpus. No corpus write happens in the gather. */
  failedReviewCandidates: FailedReviewReasonCandidate[];
  /** W1-T2766: a drafted SKILL.md beside each `proceduralCandidates` entry that cleared the
   *  two-run floor — the flywheel's other half, a procedure the runtime EXECUTES rather than a
   *  fact line it only recalls. Rendering never writes; `rmd approve` is the only ratifying path. */
  skillDrafts: SkillDraft[];
  learningsNow: number;
  learningsAtMarker: number;
  /** W1-T132: present ONLY when `opts.github.unavailable()` named a reason. `renderGather` refuses
   *  to present `shipped` as a complete count while this is set. */
  githubUnavailable?: string;
  /** W1-T89/P18: this cycle's failure distribution BY MAST CATEGORY. Defaults to an empty table,
   *  reporting every failure verdict unmapped — a visible degrade, never a build failure. */
  mast: MastCategoryDistribution;
  /** The PRIOR cycle's `mast.byCategory`, when the marker carried one, so `renderGather` can
   *  show a trend without re-reading the marker. Absent on the first MAST-coded retro. */
  priorMastCategoryCounts?: Record<string, number>;
  /** W1-T91/P23: every guard-fired block this cycle, classified INFRASTRUCTURE and never a task
   *  defect — mined off the SAME mapping as `mast`, over the same `scoped` window. */
  infrastructureEvents: InfrastructureEvent[];
  /** W1-T91/P23: `infrastructureEvents` by (guard, check) — the trend naming a host signal. */
  infrastructureRecurrence: InfrastructureRecurrence[];
  /** W1-T91/P23: per-task defect counts over `scoped`, excluding every guard-fired event. */
  taskDefectCounts: Record<string, number>;
  /** W1-T105: unharvested follow-ups over the FULL ledger, deduped against `opts.openTitles`. */
  followups: FollowupHarvest;
  /** W1-T393/D-10: `mutation-ratchet`'s LIFETIME kill/survive/escape record, folded over the
   *  FULL ledger (never `scoped` — see {@link mutationGateLifetime}'s doc for why). */
  mutationGateLifetime: MutationGateLifetimeReport;
  /** W1-T165: the golden-task replay pass-rate FOR THIS CYCLE (`sinceTs`-scoped, unlike
   *  `mutationGateLifetime` above — see {@link replayPassRateForCycle}'s doc for why). */
  replay: ReplayCalibration;
  /** W1-T2239: the G-17 Architect-lane share of spend, over the FULL `records` and never `scoped`
   *  — a stale-corpus HISTORICAL share is still the figure asked for (see the window fields). */
  architectLaneShare: ArchitectLaneShareReport;
  /** W1-T2642: the plan-coherence census — ALWAYS present. buildGather still never touches disk: a
   *  caller omitting `opts.planCoherence` gets `{ kind: "unexamined", reason }`, because omission
   *  reads as "nothing calls this" while a stated `unexamined` is a real, rendered answer. */
  planCoherence: PlanCoherenceReport;
  closureByClass: ClassClosure[];
  guardFireCounts: GuardFireCount[];
}

/** Build the whole deterministic gather from raw inputs. Pure over its injected `github` gateway:
 *  omit it and `shipped` degrades to the ledger-only list, with no ownership assert. */
export function buildGather(opts: {
  ledgerNdjson: string;
  learningsMd: string;
  sinceTs?: string;
  maxRunsPerPass?: number;
  learningsAtMarker?: number;
  /** GitHub gateway for the SHIPPED union (W1-T51/P9). Omit to fall back ledger-only. */
  github?: ShippedGithub;
  /** W1-T89/P18: the already-loaded verdict -> MAST mapping; buildGather never touches disk.
   *  Omit and every failure verdict reports unmapped rather than the gather refusing. */
  mastMapping?: MastMapping;
  /** The prior cycle's `mast.byCategory` for the trend column; the marker is never read here. */
  priorMastCategoryCounts?: Record<string, number>;
  /** W1-T105 design (iv): open task titles and proposal text for the follow-up harvest's dedup;
   *  buildGather never reads the plan itself. Omit and every follow-up mints. */
  openTitles?: string[];
  /** P34 (d), W1-T250: the already-loaded mounts table, same discipline as `mastMapping`. Omit and
   *  `weeklyBurnByModelClass` is omitted entirely, never a silently empty array. */
  mounts?: Mounts;
  /** Epoch ms defining "this week", injected so buildGather stays pure. Ignored without `mounts`. */
  now?: number;
  /** W1-T1013: the follow-up harvest's OWN ndjson corpus — the archive ∪ live union, scoped by the
   *  caller to the three steps {@link mineFollowups} reads. A SEPARATE input rather than swapping
   *  `ledgerNdjson`, because every other miner is scoped against its own single-file read. */
  followupLedgerNdjson?: string;
  /** W1-T2642: the census's raw inputs — the monolith blob plus a shard listing, or the stated
   *  reason it could not be listed. buildGather stays FS-free. Omit and the rung still runs
   *  against an `{ ok: false, reason }` default, so the report says `unexamined`. */
  planCoherence?: { monolith: { path: string; text: string }; shards: PlanCoherenceShardListing };
  openTaskClasses?: string[];
  priorGuardZeroStreak?: Record<string, number>;
}): RetroGather {
  const records = parseLedger(opts.ledgerNdjson);
  const followupRecords = opts.followupLedgerNdjson !== undefined ? parseLedger(opts.followupLedgerNdjson) : records;
  const runs = gatherRuns(records);
  const inWindow = opts.sinceTs ? runs.filter((r) => r.startTs > opts.sinceTs!) : runs;
  const runCap = opts.maxRunsPerPass ?? RETRO_MAX_RUNS_PER_PASS;
  const scoped = inWindow.length > runCap ? inWindow.slice(0, runCap) : inWindow;
  const runsDeferred = inWindow.length - scoped.length;
  const consumedThroughTs = scoped.length > 0 ? scoped[scoped.length - 1].startTs : opts.sinceTs;
  const merged = mergedSince(runs, opts.sinceTs);
  const union = opts.github
    ? shippedSince(runs, opts.sinceTs, opts.github)
    : { shipped: ledgerOnlyShipped(runs, opts.sinceTs), discrepancies: [] as string[] };
  const shipped = union.shipped;
  const discrepancies = [...union.discrepancies, ...ledgerCreditDiscrepancies(runs, opts.sinceTs)];
  // Checked ONCE, after the union runs so a healthy union still gets full credit: a reason here
  // means the read layer is untrustworthy, whatever shippedSince managed to resolve (W1-T132).
  const githubUnavailable = opts.github?.unavailable?.();
  // Computed once, shared by the events list and its recurrence trend — never two reads.
  const mapping = opts.mastMapping ?? { rows: [] };
  const mergeState = censusMergeStateFrom(shipped, opts.github, githubUnavailable);
  const infraEvents = infrastructureEvents(scoped, mapping, mergeState);
  // Mined ONCE, read by both `proceduralCandidates` and `skillDrafts` below — a draft with no
  // matching candidate in the gather would be a procedure the gather never actually observed.
  const proceduralCandidates = mineProceduralCandidates(merged, records);
  const failedReviewFeedback = failedReviewFeedbackForRuns(scoped, records);
  const followups = mineFollowups(followupRecords, opts.openTitles ?? []);
  const planCoherence = planCoherenceRung(
    opts.planCoherence?.monolith ?? { path: "plan/tasks.yaml", text: "" },
    opts.planCoherence?.shards ?? { ok: false,
      reason: "buildGather's opts.planCoherence was not supplied (no caller has wired plan/tasks.yaml + plan/tasks.d/ reads in yet)" },
  );
  if (planCoherence.kind !== "unexamined" && opts.planCoherence?.shards.ok && opts.github) {
    const blobs = [opts.planCoherence.monolith, ...opts.planCoherence.shards.entries];
    const tasks = blobs.flatMap(({ path, text }) => {
      const raw = parseYaml(text) as unknown[];
      return parseTasksFromYaml(JSON.stringify(raw.filter((entry) => entry !== null &&
        typeof entry === "object" && "symptom_query" in entry)), path);
    });
    if (tasks.length > 0) followups.fixRemeasurement = { tasks, github: opts.github, now: opts.now ?? systemClock.now() };
  }
  return {
    sinceTs: opts.sinceTs,
    totalRuns: scoped.length,
    consumedThroughTs,
    runsDeferred,
    byType: aggregateByType(scoped),
    // `shipped` is ALWAYS passed: it is the more-accurate-or-equal merge count, so the per-merge
    // figures never divide by the ledger-verdict count MASTER-PLAN says undercounts by over half.
    byClass: aggregateByClass(scoped, shipped),
    // FULL `runs`, never `scoped`: "this week" is an absolute calendar window, so a fresh
    // `sinceTs` must not truncate a week in progress. Omitted entirely without a `mounts` table.
    ...(opts.mounts ? { weeklyBurnByModelClass: aggregateWeeklyBurnByModelClass(runs, opts.mounts, opts.now ?? Date.now()) } : {}),
    verdicts: verdictDistribution(scoped),
    unmovedGoals: [...new Map(records.filter((r) => ["goal.unmoved", "goal.moved", "goal.unmeasured"].includes(r.step ?? "") && typeof r.goal_id === "string").map((r) => [r.goal_id, r])).values()].filter((r) => r.step !== "goal.moved"),
    mergedSince: merged,
    shipped,
    discrepancies,
    // Mined over the SAME scoped-merged set the marker window bounds, so a finding never
    // re-surfaces for a run the marker has moved past (W1-T73).
    degradedSuccess: mineDegradedSuccess(merged, records),
    // Same marker-scoped window as degradedSuccess above (W1-T87/P13).
    proceduralCandidates,
    failedReviewFeedback,
    failedReviewCandidates: mineFailedReviewReasonCandidatesFromFeedback(failedReviewFeedback),
    // Drafted from the SAME candidates above, never re-mined (W1-T2766).
    skillDrafts: proceduralCandidates.map((c) => renderSkillDraft(c, { runs: merged, records })).filter((d): d is SkillDraft => d !== undefined),
    learningsNow: learningsCount(opts.learningsMd),
    learningsAtMarker: opts.learningsAtMarker ?? 0,
    ...(githubUnavailable ? { githubUnavailable } : {}),
    // SAME `scoped` window as verdicts above — the whole cycle's runs, not just the merged
    // subset, since anything narrower would miss runs mergedSince excludes by definition.
    mast: mastCategoryDistribution(scoped, mapping, mergeState),
    ...(opts.priorMastCategoryCounts ? { priorMastCategoryCounts: opts.priorMastCategoryCounts } : {}),
    // SAME `scoped` window and mapping as `mast`: one classifier read twice (W1-T91/P23).
    infrastructureEvents: infraEvents,
    infrastructureRecurrence: infrastructureRecurrence(infraEvents),
    taskDefectCounts: taskDefectCounts(scoped, mapping, mergeState),
    // The FULL ledger, never `scoped`: a followup must survive past the marker window, and
    // W1-T1013 makes "full" the archive ∪ live union, because rotation truncates the live file.
    followups,
    // FULL `records`: a LIFETIME figure truncated to one cycle is not a lifetime figure (D-10).
    mutationGateLifetime: mutationGateLifetime(records),
    // `opts.sinceTs`-scoped, unlike `mutationGateLifetime`: W1-T165 asks for a per-cycle figure.
    replay: replayPassRateForCycle(records, opts.sinceTs),
    // FULL `records`: a measurement of the fleet's own allocation must not truncate (W1-T2239).
    architectLaneShare: architectLaneShare(records),
    // UNCONDITIONAL, never gated on `opts.planCoherence`. The `{ ok: false, reason }` default
    // renders `unexamined` with a stated reason, never a silent omission or a bare zero (P48).
    planCoherence,
    closureByClass: closureByClass(runs, shipped, opts.openTaskClasses ?? [], opts.sinceTs),
    guardFireCounts: guardFireCounts(scoped, mapping, opts.sinceTs, { fallbackRows: GUARD_REASON_FALLBACK_ROWS, priorZeroStreak: opts.priorGuardZeroStreak }),
  };
}

/** Render the calibration table (markdown) — printed by --dry-run and fed to the Architect. */
export function calibrationTable(byType: TypeCalibration[]): string {
  const rows = byType.map(
    (t) => `| ${t.type} | ${t.runs} | ${t.merged} | $${t.avgCostUsd.toFixed(3)} | ${t.avgTurns} | $${t.totalCostUsd.toFixed(3)} |`,
  );
  return [
    "| task_type | runs | merged | avg $ | avg turns | total $ |",
    "|---|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

/** Render one per-merge cell: a thin-coverage figure is STILL PRINTED and flagged, never laundered
 *  or blanked, and only the zero-merge case renders as a non-numeric marker, never `0` or `NaN`. */
function perMergeCell(value: number | null, turnCoverage: number): string {
  if (value === null) return `n/a (0 merges)`;
  if (turnCoverage < MIN_TURN_COVERAGE_FOR_PER_MERGE) {
    return `${value} ⚠ ${(turnCoverage * 100).toFixed(0)}% coverage — DO NOT USE`;
  }
  return `${value}`;
}

/** Render the per-class calibration table (W1-T167). W1-T930 appends the per-merge columns AFTER
 *  the existing per-run ones; every column already here keeps its order and format. */
export function classCalibrationTable(byClass: ClassCalibration[]): string {
  const rows = byClass.map(
    (c) =>
      `| ${c.taskClass} | ${c.runs} | ${c.merged} | ${(c.mergeRate * 100).toFixed(0)}% | $${c.avgCostUsd.toFixed(3)} | ${c.avgTurns} | $${c.totalCostUsd.toFixed(3)} | ` +
      `${c.totalOutputTokens} | ${c.mergeSource} (n=${c.mergedForDenominator}) | ` +
      `${perMergeCell(c.turnsPerMerge, c.turnCoverage)} | ` +
      `${perMergeCell(c.outputTokensPerMerge, c.turnCoverage)} |`,
  );
  return [
    "| task_class | runs | merged | merge rate | avg $ | avg turns | total $ | output tokens | merge source | turns/merge | output tokens/merge |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

/** Render the per-model-tier weekly-burn table (P34 (d), W1-T250) — is cheap work staying off
 *  the capable model's weekly cap? */
export function modelClassWeeklyBurnTable(byModel: ModelClassWeeklyBurn[]): string {
  const rows = byModel.map(
    (m) => `| ${m.model} | ${m.runs} | ${m.turnsThisWeek} | ${(m.shareOfWeeklyBurn * 100).toFixed(1)}% | $${m.costUsdThisWeek.toFixed(3)} |`,
  );
  return [
    "| model | runs | turns this week | share of weekly burn | $ this week (context only) |",
    "|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

/** Render the full gather as a human/Architect-readable report. */
export function renderGather(g: RetroGather): string {
  // A throttled, errored or absent gateway must SAY SO BY NAME and never let the SHIPPED section
  // read as a confirmed zero: an empty list gets an INDETERMINATE line, not "(none)" (W1-T132).
  const shippedLines = g.shipped.length
    ? g.shipped.map(
        (s) =>
          `- ${s.taskId} → ${s.prUrl} · $${s.costUsd.toFixed(3)} · ${s.numTurns} turns` +
          (s.annotation ? ` · (${s.annotation})` : ""),
      )
    : g.githubUnavailable
      ? [`- INDETERMINATE — GitHub gateway unavailable (${g.githubUnavailable}); this is NOT a confirmed zero, never read it as "nothing shipped"`]
      : ["- (none)"];
  return [
    `# Retro gather${g.sinceTs ? ` (since ${g.sinceTs})` : " (all-time — first retro)"}`,
    "",
    ...(g.githubUnavailable
      ? [
          `## ⚠ GITHUB GATEWAY UNAVAILABLE — ${g.githubUnavailable}`,
          "The SHIPPED count below is INCOMPLETE — degrading LOUDLY (W1-T132) rather than silently " +
            "presenting a ledger-only read as a complete one. Gate-side merges may exist that this " +
            "gather could not observe; do not treat this run's SHIPPED list as authoritative.",
          "",
        ]
      : []),
    `Runs in scope: ${g.totalRuns}`,
    `Verdicts: ${JSON.stringify(g.verdicts)}`,
    `LEARNINGS entries: ${g.learningsNow} now (${g.learningsNow - g.learningsAtMarker} added since marker)`,
    "",
    "## Goals needing another remedy or measurement repair — propose changes through the governed plan",
    ...(g.unmovedGoals ?? []).map((row) => `- ${row.goal_id}: ${row.baseline} -> ${row.value} (${row.measurement}, ${row.windowDays} days); ${row.pricedUsd} priced ledger USD + ${row.unpricedRows} unpriced rows; cost complete: ${row.costComplete}; tasks: ${JSON.stringify(row.tasks)}; receipt ${row.key}. Propose a lower priority or another remedy through plan review; this observation is not causal attribution.`),
    "",
    "## Calibration (BY TASK TYPE) — the numbers mounts.yaml (W1-T5) needs",
    calibrationTable(g.byType),
    "",
    "## Calibration (BY TASK CLASS, W1-T167) — is the docs/plan-lint routing discount paying off",
    classCalibrationTable(g.byClass),
    "",
    renderArchitectLaneShare(g.architectLaneShare),
    "",
    renderReplayCalibration(g.replay),
    "",
    renderClosureByClass(g.closureByClass),
    "",
    renderGuardFireCounts(g.guardFireCounts),
    "",
    ...(g.weeklyBurnByModelClass
      ? [
          "## Weekly burn BY MODEL CLASS (P34 clause (d), W1-T250) — objective: weekly-limit burn per model class, never imputed dollars",
          modelClassWeeklyBurnTable(g.weeklyBurnByModelClass),
          "",
        ]
      : []),
    "## Merged since marker (keyed by Remudero-Task)",
    ...(g.mergedSince.length
      ? g.mergedSince.map((r) => `- ${r.taskId} → ${r.prUrl ?? "(no pr)"} · $${r.costUsd.toFixed(3)} · ${r.numTurns} turns`)
      : ["- (none)"]),
    "",
    "## SHIPPED since marker (W1-T51 — ledger ∪ GitHub-derived trailered merges, ownership-asserted)",
    ...shippedLines,
    ...(g.discrepancies.length
      ? ["", "## Discrepancies (ledger vs GitHub — every gate-side addition, ledger-credited merge and rejected foreign trailer)", ...g.discrepancies.map((d) => `- ${d}`)]
      : []),
    "",
    "## Failure distribution BY MAST CATEGORY (W1-T89, ratifies P18 — plan/mast-mapping.yaml)",
    mastDistributionTable(g.mast, g.priorMastCategoryCounts, g.githubUnavailable),
    "",
    // Guard-fired blocks are already excluded from `mast`'s agent-failure categories; this is the
    // per-guard/check view plus the per-task defect exclusion the defect stats must honour.
    renderInfrastructure(g.infrastructureEvents, g.infrastructureRecurrence),
    "",
    renderMutationGateLifetime(g.mutationGateLifetime),
    "",
    renderDegradedSuccess(g.degradedSuccess),
    "",
    renderProceduralCandidates(g.proceduralCandidates),
    "",
    renderFailedReviewFeedback(g.failedReviewCandidates),
    "",
    renderSkillDrafts(g.skillDrafts),
    "",
    renderFollowupCandidates(g.followups),
    // W1-T2642: ALWAYS printed — `g.planCoherence` is never undefined (see its own field doc).
    "",
    renderPlanCoherence(g.planCoherence),
  ].join("\n");
}

// ── §5C plan-health sweep (W1-T20d, Standing rule 20) ─────────────────────
//
// Rules are enforced FORWARD-ONLY at authoring time, so nothing re-checked an already-authored
// task against a rule added after it was written. The retro closes that gap: it re-lints the WHOLE
// open queue every run. Why, measured (W1-T12): docs/forensics/retro.md.

/** Statuses meaning a task already shipped, read from the DECORATIVE yaml `status:` field, which
 *  plan/tasks.yaml's header says is initial-state only: real merge state is DERIVED FROM GITHUB.
 *  Scoped to {@link yamlMergedFallback}, itself pure-unit-test-only. Why production must never
 *  trust it, measured: docs/forensics/retro.md (W1-T367). */
const CLOSED_TASK_STATUSES = new Set(["merged", "done"]);

/** The pure-unit-test-only default {@link planHealthSweep} uses with no derived `isMerged`. */
function yamlMergedFallback(task: Task): boolean {
  return CLOSED_TASK_STATUSES.has(task.status);
}

/** One OPEN task in violation, BLOCKING violations only: a WARN never files a corrective task. */
export interface PlanHealthFlag {
  taskId: string;
  violations: LintViolation[];
}

/** A proposed corrective task, one per violating OPEN task — DATA for the Architect's plan-only PR
 *  to ratify. That is scope, not a prohibition: §12 rule 27 permits automatic filing (W1-T2456). */
export interface CorrectiveTaskProposal {
  /** The OPEN task this proposal corrects. */
  forTaskId: string;
  title: string;
  /** Always `retro#plan-health` — the sweep is the origin, satisfying Rule 17. */
  origin: string;
  violations: LintViolation[];
}

export interface PlanHealthReport {
  flags: PlanHealthFlag[];
  correctiveTasks: CorrectiveTaskProposal[];
}

/** Re-lint open tasks for Architect proposals; no I/O or plan writes (Standing rule 20).
 * isMerged decides shipped state; yamlMergedFallback is for pure tests. Unresolved reads stay
 * advisory; any retirement excludes re-lint to preserve closed rulings (W1-T3076(a), W1-T3399). */
export function planHealthSweep(
  tasks: Task[],
  optsFor: (task: Task) => LintOpts = () => ({}),
  isMerged: (task: Task) => boolean = yamlMergedFallback,
): PlanHealthReport {
  const flags: PlanHealthFlag[] = [];
  const correctiveTasks: CorrectiveTaskProposal[] = [];
  for (const task of tasks) {
    if (isMerged(task)) continue; // out of scope — already shipped (derived; see doc above)
    if (task.retirement !== undefined) continue; // out of scope — an operator's closed ruling
    const { violations } = lintTask(task, optsFor(task));
    const blocking = violations.filter((v) => v.severity === "block");
    if (blocking.length === 0) continue; // clean, or WARN-only — nothing to file
    flags.push({ taskId: task.id, violations: blocking });
    correctiveTasks.push({
      forTaskId: task.id,
      title: `Plan-health: fix ${task.id} — ${blocking.map((v) => v.check).join(", ")}`,
      origin: "retro#plan-health",
      violations: blocking,
    });
  }
  return { flags, correctiveTasks };
}

/** Render the plan-health report (markdown) — printed by `--dry-run` and fed to the Architect. */
export function renderPlanHealth(report: PlanHealthReport): string {
  if (report.flags.length === 0) return "## Plan-health sweep\n\nNo violations across the open queue.";
  return [
    "## Plan-health sweep — OPEN queue re-graded against every standing rule",
    "",
    ...report.flags.map(
      (f) => `- ${f.taskId}: ${f.violations.map((v) => `[${v.check}] ${v.message}`).join("; ")}`,
    ),
    "",
    "### Corrective tasks proposed (for the Architect's plan-only PR)",
    ...report.correctiveTasks.map((c) => `- ${c.title} (origin: ${c.origin})`),
  ].join("\n");
}

// ── Mining overruns for a CLASS-level fix (W1-T20d, Standing rule 20/§5C) ──
//
// MASTER-PLAN §5C: if a CLASS of task overruns, propose a CLASS-level fix, not another per-task
// patch. Why: W1-T6, W1-T9 and W1-T12 were three separate rescues for one class before the
// pattern was named — the reactive-diagnosis anti-pattern this kills.

/** Mine non-merge overrun/blocked verdicts, excluding host guard failures: a populated ~/.bashrc
 * must not suggest task decomposition. {@link CREDITED_VERDICTS} excludes already-satisfied and
 * already-merged runs; `awaiting_merge` is neither credited nor mineable. docs/forensics/retro.md. */
export const OVERRUN_VERDICTS: ReadonlySet<string> = new Set([
  "blocked",
  "blocked_ci",
  "blocked_review",
  "blocked_budget",
  "blocked_inflight",
  "blocked_git_fetch",
  "blocked_illformed",
  "blocked_transient",
  "no_pr",
  "pr_attribution_failed",
  "failed",
]);

/** A run counts as an overrun: a listed verdict, or a `failed` run naming the max-turns class. */
function isOverrunRun(r: RunSummary): boolean {
  return OVERRUN_VERDICTS.has(r.verdict);
}

/** The (task_type × risk) key — mounts.yaml's own axes, so a mined class maps onto a mount row. */
function overrunClassKey(r: RunSummary): string {
  return `${r.type}:${r.risk ?? "unknown"}`;
}

/** ONE class-level fix per (type, risk) class — never one proposal per task, the anti-pattern. */
export interface ClassOverrunProposal {
  taskType: string;
  risk: string;
  count: number;
  taskIds: string[];
  verdicts: string[];
  proposal: string;
}

/** MINE the ledger's overrun and blocked verdicts for a task-CLASS pattern: ONE proposal per
 *  (type, risk) class meeting `opts.threshold` (default 2), never one per offending task. */
export function mineOverrunClasses(
  runs: RunSummary[],
  opts: { threshold?: number } = {},
): ClassOverrunProposal[] {
  return mineOverrunClassesCounted(runs, opts).proposals;
}

/** {@link mineOverrunClasses} plus how many overrun-verdict runs it skipped as `neverWorked`
 *  (W1-T4711): a refused dispatch is a host condition, never a class pattern. */
export function mineOverrunClassesCounted(
  runs: RunSummary[],
  opts: { threshold?: number } = {},
): { proposals: ClassOverrunProposal[]; excludedCount: number } {
  const threshold = opts.threshold ?? 2;
  const byClass = new Map<string, RunSummary[]>();
  let excludedCount = 0;
  for (const r of runs) {
    if (!isOverrunRun(r)) continue;
    if (r.neverWorked) {
      excludedCount++;
      continue;
    }
    const key = overrunClassKey(r);
    const arr = byClass.get(key) ?? [];
    arr.push(r);
    byClass.set(key, arr);
  }
  const out: ClassOverrunProposal[] = [];
  for (const [key, rs] of byClass) {
    if (rs.length < threshold) continue; // one incident is not yet a pattern
    const [taskType, risk] = key.split(":");
    out.push({
      taskType,
      risk,
      count: rs.length,
      taskIds: [...new Set(rs.map((r) => r.taskId))].sort(),
      verdicts: [...new Set(rs.map((r) => r.subtype ?? r.verdict))].sort(),
      proposal:
        `${rs.length} overrun(s) across ${taskType}×${risk} (${[...new Set(rs.map((r) => r.taskId))].sort().join(", ")}) ` +
        `— propose ONE class-level fix (raise this class to risk:high / decompose at plan time per Rule 19, ` +
        `or adjust mounts.yaml's ${taskType}×${risk} turn budget), not ${rs.length} per-task patches`,
    });
  }
  out.sort((a, b) => (a.taskType + a.risk < b.taskType + b.risk ? -1 : a.taskType + a.risk > b.taskType + b.risk ? 1 : 0));
  return { proposals: out, excludedCount };
}

/** Render the mined overrun proposals (markdown) — printed by `--dry-run` and fed to the Architect. */
export function renderOverrunProposals(proposals: ClassOverrunProposal[]): string {
  if (proposals.length === 0) return "## Overrun mining\n\nNo class-level pattern found (each class is below threshold).";
  return ["## Overrun mining — CLASS-level fixes proposed", "", ...proposals.map((p) => `- ${p.proposal}`)].join("\n");
}

// Degraded-success mining (W1-T73): failure mining misses MERGED runs that used weaker proof
// than acceptance required. Read review.posted.proof_exec per criterion; signals are DATA.
// Why, with the measured retro: docs/forensics/retro.md.

/** The reduced `review.posted` facts one signal predicate judges against — the run's MOST RECENT
 *  posting, because a run may re-post across fix strikes and only the latest reflects the merge. */
export interface ReviewPostedSummary {
  runId: string;
  taskId: string;
  /** The posted review state: `failure` rows are the feedback source W1-T2928 mines. */
  state?: string;
  /** Count of criteria whose `proof_exec` is `executed_pass`/`executed_fail`. */
  executed: number;
  /** Total criteria judged (the ledgered `proof_exec` array's length). */
  total: number;
  /** Visible unmet criterion claims, already filtered before `review.posted` was written. */
  unmetCriteria: string[];
  /** The reviewer's structured failure reasons, carried verbatim from `review.posted`. */
  reasons: string[];
  /** W1-T72's flag: EVERY criterion floored while at least one dialect proof was written. */
  floorDegraded: boolean;
  /** W1-T63/P10-a: the advisory reviewer's terminal subtype, when logged; absent otherwise. */
  reviewerOutcome?: string;
  /** W1-T15531: the PR and head the review judged, which its review.finding rows carry too. */
  prUrl?: string;
  headSha?: string;
}

function ledgerStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((v) => (typeof v === "string" ? v.trim() : "")).filter((v) => v.length > 0);
}

/** Reduce every `review.posted` line to the LATEST posting per run_id. A run that never posted has
 *  no entry: there is nothing to mine. */
export function latestReviewPostedByRun(records: LedgerRecord[]): Map<string, ReviewPostedSummary> {
  return latestReviewPostedBy(records, (r) => (r.run_id ? String(r.run_id) : undefined));
}

/** Each run's latest review: by its PR, else by its own run_id. Since 2026-09-13 the review lane keys
 *  `review.posted` by its own run id (`review-PR<n>-…`), so a run_id join alone matched nothing. */
export function latestReviewPostedForRuns(runs: RunSummary[], records: LedgerRecord[]): Map<string, ReviewPostedSummary> {
  const byPr = latestReviewPostedBy(records, (r) => (typeof r.pr_url === "string" && r.pr_url ? r.pr_url : undefined));
  const byRun = latestReviewPostedByRun(records);
  const out = new Map<string, ReviewPostedSummary>();
  for (const run of runs) {
    const summary = (run.prUrl ? byPr.get(run.prUrl) : undefined) ?? byRun.get(run.runId);
    if (summary) out.set(run.runId, summary);
  }
  return out;
}

function latestReviewPostedBy(
  records: LedgerRecord[],
  keyOf: (r: LedgerRecord) => string | undefined,
): Map<string, ReviewPostedSummary> {
  const out = new Map<string, ReviewPostedSummary>();
  for (const r of records) {
    const key = r.step === "review.posted" ? keyOf(r) : undefined;
    if (!key) continue;
    const proofExec = Array.isArray(r.proof_exec) ? (r.proof_exec as unknown[]) : [];
    const executed = proofExec.filter((p) => p === "executed_pass" || p === "executed_fail").length;
    out.set(key, {
      runId: String(r.run_id ?? ""),
      taskId: String(r.task_id ?? ""),
      ...(typeof r.state === "string" ? { state: r.state } : {}),
      executed,
      total: proofExec.length,
      unmetCriteria: ledgerStringArray(r.unmet_criteria),
      reasons: ledgerStringArray(r.reasons),
      floorDegraded: r.floor_degraded === true,
      ...(typeof r.reviewer_outcome === "string" ? { reviewerOutcome: r.reviewer_outcome } : {}),
      ...(typeof r.pr_url === "string" && r.pr_url ? { prUrl: r.pr_url } : {}),
      ...(typeof r.head_sha === "string" && r.head_sha ? { headSha: r.head_sha } : {}),
    });
  }
  return out;
}

/** One failed review's feedback payload, reduced from its latest `review.posted` row. */
export interface FailedReviewFeedback {
  runId: string;
  taskId: string;
  unmetCriteria: string[];
  reasons: string[];
  /** W1-T15531: the review.finding rows recorded for the failed review's PR head; absent when there are none. */
  findings?: ReviewFindingSummary[];
}

/** W1-T15531: one review.finding row's class and mechanism, the parts that recur across tasks. */
export interface ReviewFindingSummary { category: string; mechanism: string }

/** W1-T15531: review.finding rows by `pr_url` and `head_sha`, the head a posted review judged. */
function reviewFindingsByHead(records: LedgerRecord[]): Map<string, ReviewFindingSummary[]> {
  const out = new Map<string, ReviewFindingSummary[]>();
  for (const r of records) {
    if (r.step !== "review.finding" || typeof r.pr_url !== "string" || typeof r.head_sha !== "string") continue;
    if (typeof r.category !== "string" || r.category.trim() === "") continue;
    const key = `${r.pr_url}\u0000${r.head_sha}`;
    const list = out.get(key) ?? [];
    list.push({ category: r.category.trim(), mechanism: typeof r.mechanism === "string" ? r.mechanism.trim() : "" });
    out.set(key, list);
  }
  return out;
}

/** The stable recurrence key for a reason with a reviewer classifier prefix. Free prose is
 *  preserved as evidence on {@link FailedReviewFeedback}, but never grouped into a candidate. */
export function reviewReasonClassifierKey(reason: string): string | undefined {
  const normalized = reason.trim().replace(/\s+/g, " ");
  const classifier = normalized.match(/^([a-z][a-z0-9 -]{1,60}):\s+(.+)$/i);
  if (!classifier) return undefined;
  const prefix = classifier[1]!.toLowerCase();
  if (prefix === "remudero-review") return undefined;
  return `${prefix}: ${classifier[2]!.toLowerCase()}`;
}

/** Failed review feedback for the runs this retro is allowed to reason about. Pure projection:
 *  no LLM, no filesystem, no corpus write. */
export function failedReviewFeedbackForRuns(runs: RunSummary[], records: LedgerRecord[]): FailedReviewFeedback[] {
  const posted = latestReviewPostedForRuns(runs, records);
  const findingsByHead = reviewFindingsByHead(records);
  const feedback: FailedReviewFeedback[] = [];
  for (const r of runs) {
    const summary = posted.get(r.runId);
    if (!summary || summary.state !== "failure") continue;
    const findings = summary.prUrl && summary.headSha ? findingsByHead.get(`${summary.prUrl}\u0000${summary.headSha}`) ?? [] : [];
    if (summary.unmetCriteria.length === 0 && summary.reasons.length === 0 && findings.length === 0) continue;
    feedback.push({
      runId: r.runId,
      taskId: r.taskId,
      unmetCriteria: summary.unmetCriteria,
      reasons: summary.reasons,
      ...(findings.length > 0 ? { findings } : {}),
    });
  }
  feedback.sort((a, b) => {
    const ka = a.taskId + a.runId;
    const kb = b.taskId + b.runId;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return feedback;
}

/** ONE mined failed-review candidate: a classifier-shaped reason repeated across independent
 *  tasks, ready for Architect ratification into the learning corpus. */
export interface FailedReviewReasonCandidate {
  kind: "failed_review_reason";
  reasonKey: string;
  reason: string;
  supportingTasks: number;
  occurrences: number;
  runIds: string[];
  taskIds: string[];
  evidence: FailedReviewFeedback[];
  /** W1-T15531: on a finding-category candidate, the distinct mechanisms its findings named. */
  mechanisms?: string[];
}

/** W1-T15531: the bucket key of a review.finding category. No whitespace follows its colon, so it can never equal a
 *  {@link reviewReasonClassifierKey}, which always has one. */
export function reviewFindingCategoryKey(category: string): string {
  return `finding-category:${category.trim().toLowerCase()}`;
}

/** Mine recurring failed-review reasons. Threshold counts DISTINCT task ids, not occurrences, so
 *  one task that re-posts the same reason cannot manufacture a learning candidate by itself. */
export function mineFailedReviewReasonCandidatesFromFeedback(
  feedback: FailedReviewFeedback[],
  opts: { threshold?: number } = {},
): FailedReviewReasonCandidate[] {
  const threshold = opts.threshold ?? 2;
  const byKey = new Map<string, { reason: string; evidence: FailedReviewFeedback[]; occurrences: number; mechanisms?: Set<string> }>();
  for (const f of feedback) {
    const seenInRow = new Set<string>();
    for (const reason of f.reasons) {
      const key = reviewReasonClassifierKey(reason);
      if (!key) continue;
      const bucket = byKey.get(key) ?? { reason: reason.trim().replace(/\s+/g, " "), evidence: [], occurrences: 0 };
      bucket.occurrences += 1;
      if (!seenInRow.has(key)) bucket.evidence.push(f);
      seenInRow.add(key);
      byKey.set(key, bucket);
    }
    // W1-T15531: posted reasons are free prose, so they rarely share a classifier key. The reviewer's own finding
    // categories do recur, so each category is a bucket of its own.
    for (const finding of f.findings ?? []) {
      const key = reviewFindingCategoryKey(finding.category);
      const bucket = byKey.get(key) ?? { reason: `review finding category: ${finding.category.trim().toLowerCase()}`, evidence: [], occurrences: 0, mechanisms: new Set<string>() };
      bucket.occurrences += 1;
      if (finding.mechanism) bucket.mechanisms?.add(finding.mechanism);
      if (!seenInRow.has(key)) bucket.evidence.push(f);
      seenInRow.add(key);
      byKey.set(key, bucket);
    }
  }

  const candidates: FailedReviewReasonCandidate[] = [];
  for (const [reasonKey, bucket] of byKey) {
    const taskIds = [...new Set(bucket.evidence.map((f) => f.taskId))].sort();
    if (taskIds.length < threshold) continue;
    candidates.push({
      kind: "failed_review_reason",
      reasonKey,
      reason: bucket.reason,
      supportingTasks: taskIds.length,
      occurrences: bucket.occurrences,
      runIds: [...new Set(bucket.evidence.map((f) => f.runId))].sort(),
      taskIds,
      evidence: [...bucket.evidence].sort((a, b) => {
        const ka = a.taskId + a.runId;
        const kb = b.taskId + b.runId;
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      }),
      ...(bucket.mechanisms ? { mechanisms: [...bucket.mechanisms].sort() } : {}),
    });
  }
  candidates.sort((a, b) => (a.reasonKey < b.reasonKey ? -1 : a.reasonKey > b.reasonKey ? 1 : 0));
  return candidates;
}

export function mineFailedReviewReasonCandidates(
  runs: RunSummary[],
  records: LedgerRecord[],
  opts: { threshold?: number } = {},
): FailedReviewReasonCandidate[] {
  return mineFailedReviewReasonCandidatesFromFeedback(failedReviewFeedbackForRuns(runs, records), opts);
}

function renderFailedReviewEvidence(e: FailedReviewFeedback): string {
  const reasons = e.reasons.length ? e.reasons.join(" / ") : "(no reason text)";
  const unmet = e.unmetCriteria.length ? e.unmetCriteria.join(" / ") : "(no visible unmet criterion)";
  return `${e.taskId} (${e.runId}) reasons: ${reasons}; unmet: ${unmet}`;
}

/** Render recurring failed-review feedback candidates. The wording is deliberately candidate-shaped:
 *  the Architect ratifies any learning later; this module never writes `learnings/`. */
export function renderFailedReviewFeedback(candidates: FailedReviewReasonCandidate[]): string {
  if (candidates.length === 0) {
    return "## Failed-review feedback mining (W1-T2928)\n\nNo failed-review reason recurred across >=2 independent tasks.";
  }
  return [
    "## Failed-review feedback mining (W1-T2928) — recurring reasons proposed for Architect learning ratification",
    "",
    ...candidates.map(
      (c) =>
        `- ${c.reason} — ${c.supportingTasks} task(s), ${c.occurrences} occurrence(s): ` +
        `${c.taskIds.join(", ")}; ` +
        (c.mechanisms && c.mechanisms.length > 0 ? `mechanisms: ${c.mechanisms.join(" / ")}; ` : "") +
        `evidence: ${c.evidence.map(renderFailedReviewEvidence).join(" | ")}`,
    ),
  ].join("\n");
}

/** One weaker-path-than-claimed signal — DATA: the next class is a ROW, never new executor code. */
export interface DegradedSuccessSignal {
  /** Stable identifier, named on every finding this signal produces. */
  key: string;
  matches: (r: ReviewPostedSummary) => boolean;
  /** Human-readable explanation, folded into the finding's rendered line. */
  describe: (r: ReviewPostedSummary) => string;
}

/** The shipped signal table. Row 1 is the canonical fixture (RETRO-1784213948025 / W1-T65); row 2
 *  is W1-T73's named second class — proof the set generalises as data. */
export const DEGRADED_SUCCESS_SIGNALS: ReadonlyArray<DegradedSuccessSignal> = [
  {
    key: "zero_executed_dialect",
    matches: (r) => r.total > 0 && r.executed === 0 && r.floorDegraded,
    describe: (r) =>
      `proof_exec ${r.executed}/${r.total} executed, floor_degraded — >=1 dialect-prefixed proof was ` +
      `present yet nothing was OBSERVED on the PR head`,
  },
  {
    key: "reviewer_error_max_turns",
    matches: (r) => r.reviewerOutcome === "error_max_turns",
    describe: () => "reviewer_outcome=error_max_turns — the advisory reviewer never completed a real pass",
  },
];

/** One DEGRADED-SUCCESS finding — a MERGED run whose review.posted matched a signal. */
export interface DegradedSuccessFinding {
  runId: string;
  taskId: string;
  signal: string;
  description: string;
}

/** Mine MERGED runs for degraded-success telemetry (W1-T73): a claimed PASS matching a
 *  {@link DegradedSuccessSignal}. A run matching several emits one finding PER signal. */
export function mineDegradedSuccess(
  runs: RunSummary[],
  records: LedgerRecord[],
  signals: ReadonlyArray<DegradedSuccessSignal> = DEGRADED_SUCCESS_SIGNALS,
): DegradedSuccessFinding[] {
  const posted = latestReviewPostedForRuns(runs, records);
  const findings: DegradedSuccessFinding[] = [];
  for (const r of runs) {
    if (r.verdict !== "merged") continue;
    const summary = posted.get(r.runId);
    if (!summary) continue; // no review.posted line for this run — nothing to mine
    for (const signal of signals) {
      if (signal.matches(summary)) {
        findings.push({ runId: r.runId, taskId: r.taskId, signal: signal.key, description: signal.describe(summary) });
      }
    }
  }
  findings.sort((a, b) => {
    const ka = a.taskId + a.signal;
    const kb = b.taskId + b.signal;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return findings;
}

/** Render the mined degraded-success findings (markdown) — printed by `--dry-run` and fed to the Architect. */
export function renderDegradedSuccess(findings: DegradedSuccessFinding[]): string {
  if (findings.length === 0) {
    return "## Degraded-success mining\n\nNo merged run posted a weaker-path-than-claimed signal.";
  }
  return [
    "## Degraded-success mining — a PASS that used a weaker path than its criteria named",
    "",
    ...findings.map((f) => `- ${f.taskId} (${f.runId}): [${f.signal}] ${f.description}`),
  ].join("\n");
}

// Procedural-success mining (W1-T87, ratifies P13): clean first-attempt merges with every
// criterion OBSERVED provide positive evidence. Compute shapes deterministically from DATA
// before any LLM; phraseProceduralCandidate is the only LLM seam. Require threshold supporting
// runs (default 2). Why: docs/forensics/retro.md.

/** The reduced facts one {@link ProceduralSuccessSignal} judges a MERGED run against. */
export interface ProceduralRunContext {
  runId: string;
  taskId: string;
  taskType: string;
  numTurns: number;
  /** Count of `fix.dispatch` ledger lines for this run — zero means it never needed a fix rung. */
  fixDispatchCount: number;
  /** This run's latest `review.posted` reduction, if any (see {@link latestReviewPostedByRun}). */
  review?: ReviewPostedSummary;
}

/** One deterministic success shape — DATA: the next class is a ROW, never new mining code. */
export interface ProceduralSuccessSignal {
  key: string;
  matches: (ctx: ProceduralRunContext) => boolean;
  describe: (ctx: ProceduralRunContext) => string;
}

/** The shipped signal table (W1-T87/P13): "single-strike merges" and "proof_exec executed_pass patterns" (design note), named exactly. */
export const PROCEDURAL_SUCCESS_SIGNALS: ReadonlyArray<ProceduralSuccessSignal> = [
  {
    key: "clean_single_strike",
    matches: (ctx) => ctx.fixDispatchCount === 0,
    describe: (ctx) => `merged with zero fix.dispatch lines — resolved on the first attempt (${ctx.numTurns} turns)`,
  },
  {
    key: "fully_executed_proof",
    matches: (ctx) =>
      ctx.review !== undefined && ctx.review.total > 0 && ctx.review.executed === ctx.review.total && !ctx.review.floorDegraded,
    describe: (ctx) =>
      `proof_exec ${ctx.review!.executed}/${ctx.review!.total} executed — every criterion OBSERVED, never keyword-floored`,
  },
];

/** Count of `fix.dispatch` ledger lines per `run_id` — zero means a run never needed a fix rung. */
export function fixDispatchCountByRun(records: LedgerRecord[]): Map<string, number> {
  return fixDispatchCountsAttributed(records);
}

/** ONE mined procedural-success candidate — a reusable shape shared by >= `threshold` merged runs. */
export interface ProceduralCandidate {
  /** Always `"procedural"` — the tag a drafted learning carries once the Architect ratifies it. */
  kind: "procedural";
  /** Deterministic grouping key: `${taskType}:${signals.join("+")}`. */
  shapeKey: string;
  taskType: string;
  /** The matched signal keys this shape shares, sorted. */
  signals: string[];
  runIds: string[];
  taskIds: string[];
  supportingRuns: number;
}

/** MINE merged runs for a procedure shape shared by at least `opts.threshold` runs (default 2 — a
 *  single success is an anecdote). Pure over the summaries plus raw records: no LLM, no I/O. */
export function mineProceduralCandidates(
  runs: RunSummary[],
  records: LedgerRecord[],
  opts: { threshold?: number; signals?: ReadonlyArray<ProceduralSuccessSignal> } = {},
): ProceduralCandidate[] {
  const threshold = opts.threshold ?? 2;
  const signals = opts.signals ?? PROCEDURAL_SUCCESS_SIGNALS;
  const fixCounts = fixDispatchCountByRun(records);
  const reviewByRun = latestReviewPostedForRuns(runs, records);

  const byShape = new Map<string, RunSummary[]>();
  const shapeSignals = new Map<string, string[]>();
  for (const r of runs) {
    if (r.verdict !== "merged") continue;
    const ctx: ProceduralRunContext = {
      runId: r.runId,
      taskId: r.taskId,
      taskType: r.type,
      numTurns: r.numTurns,
      fixDispatchCount: fixCounts.get(r.runId) ?? 0,
      review: reviewByRun.get(r.runId),
    };
    const matched = signals
      .filter((s) => s.matches(ctx))
      .map((s) => s.key)
      .sort();
    if (matched.length === 0) continue; // nothing this run demonstrates — not a candidate
    const shapeKey = `${r.type}:${matched.join("+")}`;
    const arr = byShape.get(shapeKey) ?? [];
    arr.push(r);
    byShape.set(shapeKey, arr);
    shapeSignals.set(shapeKey, matched);
  }

  const out: ProceduralCandidate[] = [];
  for (const [shapeKey, rs] of byShape) {
    if (rs.length < threshold) continue; // one success is an anecdote, not a procedure
    const taskType = shapeKey.slice(0, shapeKey.indexOf(":"));
    out.push({
      kind: "procedural",
      shapeKey,
      taskType,
      signals: shapeSignals.get(shapeKey) ?? [],
      runIds: [...new Set(rs.map((r) => r.runId))].sort(),
      taskIds: [...new Set(rs.map((r) => r.taskId))].sort(),
      supportingRuns: rs.length,
    });
  }
  out.sort((a, b) => (a.shapeKey < b.shapeKey ? -1 : a.shapeKey > b.shapeKey ? 1 : 0));
  return out;
}

/** Render the mined procedural candidates (markdown) — printed by `--dry-run` and fed to the Architect, which drafts the actual learning. W1-T2456: this cited "Standing rule 15", which carries no such doctrine — see §12 rule 27. */
export function renderProceduralCandidates(candidates: ProceduralCandidate[]): string {
  if (candidates.length === 0) {
    return "## Procedural-success mining (P13)\n\nNo shape shared by >=2 merged runs yet.";
  }
  return [
    "## Procedural-success mining (P13) — reusable shapes proposed for a procedural learning",
    "",
    ...candidates.map((c) => `- ${c.taskType} × [${c.signals.join(", ")}] — ${c.supportingRuns} run(s): ${c.taskIds.join(", ")}`),
  ].join("\n");
}

// ── Follow-up harvest (W1-T105) ────────────────────────────────────────────
//
// The operator's requirement, verbatim: "ensure that if any implementations come back with
// follow-up research, actions, tasks, etc — they get added to the plan." A worker's REPORT may
// carry an optional `## Follow-ups` section (§2 OUTPUT CONTRACT), and run-task.ts ledgers each
// entry as a `report.followups` event with provenance. This module mines that stream into
// proposal candidates (W1-T2456: §12 rule 27 governs).

export interface StandingRetroDebt {
  entries: { number: number; text: string; ageCycles: number }[];
  openCount: number;
  dwellCycles: number;
}

const COUNT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen",
  "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS_WORDS = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

/**
 * A count below a hundred as a retro writes it: digits, or words such as "Twenty-one". -1 for anything else, which matches no
 * corpus. W1-T18132: the list stopped at twenty, so from the twenty-first open entry on no retro could pass its own check.
 */
function countFromWords(written: string): number {
  if (/^\d+$/.test(written)) return Number(written);
  const [first, second, ...more] = written.toLowerCase().split(/[- ]/);
  const tens = TENS_WORDS.indexOf(first!);
  if (more.length > 0) return -1;
  if (tens < 0) return second === undefined ? COUNT_WORDS.indexOf(first!) : -1;
  const ones = second === undefined ? 0 : COUNT_WORDS.indexOf(second);
  return ones > 9 || ones < 0 || (second !== undefined && ones === 0) ? -1 : (tens + 2) * 10 + ones;
}

/** Read the numbered standing corpus, including tombstones, and verify its declared totals. */
export function readStandingRetroDebt(masterPlan: string): StandingRetroDebt {
  const header = "**(j) THE STANDING DEBT LINE — EACH ENTRY WITH ITS AGE IN CYCLES";
  const start = masterPlan.indexOf(header);
  if (start < 0 || masterPlan.indexOf(header, start + header.length) >= 0) {
    throw new Error("standing-debt section missing or ambiguous");
  }
  const section = masterPlan.slice(start);
  const summary = /\*\*([A-Za-z]+(?:[- ][A-Za-z]+)?|\d+) entr(?:y is|ies are) open, with a combined dwell of (\d{1,3}(?:,\d{3})+|\d+) cycles?\*\*/.exec(section);
  if (!summary) throw new Error("standing-debt count or format changed");
  const declaredCount = countFromWords(summary[1]!);
  const body = section.slice(0, summary.index);
  const markers = [...body.matchAll(/\*\*\((\d+)\)\*\*/g)];
  if (markers.length === 0) throw new Error("standing-debt numbered corpus missing");
  const entries: StandingRetroDebt["entries"] = [];
  for (let i = 0; i < markers.length; i++) {
    const marker = markers[i]!;
    if (Number(marker[1]) !== i + 1) throw new Error("standing-debt numbered identity changed");
    const text = body.slice(marker.index! + marker[0].length, markers[i + 1]?.index ?? body.length).trim();
    if (/^struck by R\d+\b/.test(text)) continue;
    const ages = [...text.matchAll(/\*\*AGE: (\d+) cycles?\b/g)];
    if (ages.length !== 1) throw new Error(`standing-debt entry ${i + 1} age missing or ambiguous`);
    entries.push({ number: i + 1, text, ageCycles: Number(ages[0]![1]) });
  }
  const dwellCycles = entries.reduce((total, entry) => total + entry.ageCycles, 0);
  if (entries.length !== declaredCount || dwellCycles !== Number(summary[2]!.replaceAll(",", ""))) {
    throw new Error("standing-debt entries do not match declared count and dwell");
  }
  return { entries, openCount: entries.length, dwellCycles };
}

/** One followup entry off a `report.followups` event, with provenance and a stable `entryId`. */
export interface FollowupCandidate {
  entryId: string;
  type: "research" | "task" | "action";
  text: string;
  runId: string;
  taskId: string;
  /** Set ONLY when this entry lands in `deduped` through a NAMED refusal arm owing the reader more
   *  than "matched an open title" — currently just {@link decorativeStatusFlipReason}. */
  reason?: string;
  prUrl?: string;
  headSha?: string;
}

/** Pure mining result: what to show the Architect, what was already covered, and the ledger lines
 *  the CALLER appends on a real pass — never `mineFollowups`, so `--dry-run` stays a pure read. */
export interface FollowupHarvest {
  candidates: FollowupCandidate[];
  deduped: FollowupCandidate[];
  harvestLines: LedgerLine[];
  fixRemeasurement?: { tasks: Task[]; github: ShippedGithub; now: number };
}

// Equal windows around merge compare event counts; 1–7 days is the task's observation window.
const FIX_REMEASURE_DAY_MS = 86_400_000;

function readFixCorpus(stateDir: string, query: SymptomQuery, from: number, merged: number, now: number,
  deps: Parameters<typeof recordFollowupHarvest>[1]): { rows: Array<{ row: LedgerRecord; matched: boolean }>; reason?: string } {
  const fs = deps.symptomFs ?? realLedgerFs;
  const problems = new Set<string>();
  const pattern = new RegExp(query.pattern);
  let horizon = false, afterControl = false, retainedRows = 0, bytes = 0;
  const read = readLedgerUnionRawLinesSync(stateDir, {
    since: msToIso(from), requireArchives: true, refuseIncomplete: true,
    keep: (line) => {
      let row: LedgerRecord;
      try { row = JSON.parse(line) as LedgerRecord; }
      catch (error) {
        const reason = `malformed-row: ${String(error)}`;
        problems.add(reason);
        return false;
      }
      const ts = typeof row?.ts === "string" ? Date.parse(row.ts) : Number.NaN;
      if (!Number.isFinite(ts) || ts > now) { problems.add("invalid-or-future-timestamp"); return false; }
      if (ts <= from) horizon = true;
      if (ts >= merged) afterControl = true;
      if (ts < from || (row.step !== "fix.remeasured" && !pattern.test(line))) return false;
      bytes += Buffer.byteLength(line);
      retainedRows++;
      // PRIMARY CONTROL: a broad symptom query cannot retain more than the retro's existing budgets.
      if (retainedRows > (deps.maxFixRows ?? RETRO_LEDGER_MAX_ROWS) || bytes > (deps.maxFixBytes ?? RETRO_LEDGER_MAX_BYTES)) {
        problems.add("retention-budget"); return false;
      }
      return true;
    },
  }, { ...fs, readFileSync: (path) => {
    try { return fs.readFileSync(path); }
    catch (error) { problems.add(`unreadable-ledger: ${String(error)}`); throw error; }
  } });
  if (!read.ok || !read.liveFileRead || read.unclassified.length > 0) problems.add("incomplete-ledger-corpus");
  if (!horizon || !afterControl) problems.add("window-positive-control-missing");
  return { rows: read.rawLines.map((line) => ({ row: JSON.parse(line) as LedgerRecord, matched: pattern.test(line) })),
    ...(problems.size > 0 ? { reason: [...problems].sort().join("; ") } : {}) };
}

function remeasureFixes(harvest: FollowupHarvest, deps: Parameters<typeof recordFollowupHarvest>[1]): void {
  const context = harvest.fixRemeasurement;
  if (context === undefined) return;
  const write = deps.writeLedger ?? appendLedger;
  const report = deps.reportFix ?? ((message: string) => console.log(message));
  for (const task of context.tasks) {
    const query = task.symptom_query;
    if (query === undefined) continue;
    try {
      const unavailable = context.github.unavailable?.();
      if (unavailable !== undefined) throw new Error(unavailable);
      const pr = context.github.findMergedByTrailer(task.id);
      if (pr === null) continue;
      const raw = deps.readMergedPr ? deps.readMergedPr(pr.url) : JSON.parse(ghExec([
        "pr", "view", pr.url, "--json", "state,mergedAt,body,headRefName",
      ], { encoding: "utf8" }));
      const receipt = raw as { state?: string; mergedAt?: string; body?: string; headRefName?: string } | null;
      if (receipt?.state !== "MERGED" || typeof receipt.mergedAt !== "string" ||
        !(receipt.body?.split("\n").some((line) => line.trim() === `Remudero-Task: ${task.id}`) ||
          receipt.headRefName?.startsWith(`run-${task.id}-`))) throw new Error("PR merge identity is not confirmed");
      // expiring-fixture: exempt -- merge fixtures age against the injected retro clock, fixed in tests.
      const merged = Date.parse(receipt.mergedAt);
      if (!Number.isFinite(merged)) throw new Error("PR merge timestamp is invalid");
      const age = context.now - merged;
      if (age < FIX_REMEASURE_DAY_MS || age > 7 * FIX_REMEASURE_DAY_MS) continue;
      const key = JSON.stringify([task.repo, task.id, pr.url, receipt.mergedAt, query]);
      const corpus = readFixCorpus(dirname(deps.ledgerPath), query, merged - age, merged, context.now, deps);
      if (corpus.reason !== undefined) throw new Error(corpus.reason);
      if (corpus.rows.some(({ row }) => row.step === "fix.remeasured" && row.key === key)) continue;
      let before = 0, after = 0;
      for (const { row, matched } of corpus.rows) {
        if (row.step === "fix.remeasured" || row.step === "fix.unmeasured" || !matched) continue;
        if (Date.parse(row.ts!) < merged) before++; else after++;
      }
      const moved = query.direction === "decrease" ? after < before : after > before;
      const observation: LedgerLine = { run_id: `RETRO-${context.now}`, task_id: task.id, step: "fix.remeasured",
        task: task.id, repo: task.repo, before, after, moved, key, pr_url: pr.url, merged_at: receipt.mergedAt,
        ts: msToIso(context.now), symptom_query: query, window_ms: age };
      write(deps.ledgerPath, observation);
      const text = `${task.id}: symptom ${before} -> ${after} (${query.direction}); ${moved ? "worked" : "unmoved"}`;
      report(`[retro] ${text}`);
      if (!moved) harvest.candidates.push({ entryId: `fix:${key}`, type: "task", taskId: task.id,
        runId: observation.run_id, prUrl: pr.url, text: `Investigate another remedy for ${text}` });
    } catch (error) {
      const reason = String((error as Error)?.message ?? error);
      write(deps.ledgerPath, { run_id: `RETRO-${context.now}`, task_id: task.id, task: task.id,
        step: "fix.unmeasured", reason, ts: msToIso(context.now) });
      report(`[retro] ${task.id}: symptom unmeasured (${reason})`);
    }
  }
}

/** Significant words only (>=3 chars), so "a"/"is"/"to" noise cannot inflate overlap. */
function significantWords(s: string): Set<string> {
  return new Set((s.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []));
}

/** True when `text` is ALREADY substantially covered by a title — at least 60% of its own
 *  significant words appear in `titleWords`. Deliberately asymmetric, because a followup note is
 *  terser than the title it duplicates. The title's word set is PRE-COMPUTED once per title. */
function followupMatchesTitle(text: string, titleWords: Set<string>): boolean {
  const textWords = significantWords(text);
  if (textWords.size === 0) return false;
  let overlap = 0;
  for (const w of textWords) if (titleWords.has(w)) overlap++;
  return overlap / textWords.size >= 0.6;
}

// W1-T2638: refuse decorative yaml status flips BEFORE minting a proposal id. W1-T367's
// GitHub projection governs eligibility/dependencies; mineFollowups could not read that shard,
// allowing a fourth recurrence. Refuse only edits toward merged-meaning or invalid TASK_STATUSES.
// Preserve blocked, retirement and projection work; ambiguity HARVESTS, never silently drops.
// Why: docs/forensics/retro.md.

/** TASK_STATUSES (plan.ts:15-26), mirrored rather than imported — this module stays a leaf over
 *  the ledger and gains no dependency on the plan loader for one closed-vocabulary check. */
const KNOWN_TASK_STATUSES = new Set([
  "queued",
  "recon",
  "prompted",
  "running",
  "review",
  "fixing",
  "diagnosing",
  "blocked",
  "merged",
  "done",
]);

/** plan.ts's `MERGED_STATUSES`. A follow-up asking to hand-set `status:` to either is the shape
 *  W1-T367 refutes. */
const MERGED_MEANING_STATUSES = new Set(["merged", "done"]);

/** Matches an entry naming the yaml `status:` field itself, anchored on the colon spelling all
 *  four recurrences used — and NOT `retirement:`, a bare mention of "status", or the derived
 *  projection. EXPORTED so a test drives both arms by identifier, per the `_RE` census. */
export const STATUS_FIELD_RE = /`?status:`?\s*field/i;

/** The value a `STATUS_FIELD_RE`-matching entry asks to set the field TO, or `undefined` with no
 *  unambiguous target. Callers treat `undefined` as "leave it alone": ambiguity always harvests. */
function statusFlipTarget(text: string): string | undefined {
  const fromTo = text.match(/field\s+from\s+[`'"]?[a-z0-9]+[`'"]?\s+to\s+[`'"]?([a-z0-9]+)[`'"]?/i);
  if (fromTo) return fromTo[1]!.toLowerCase();
  const bareTo = text.match(/status:`?\s*field[^.]*?\bto\s+[`'"]?([a-z0-9]+)[`'"]?/i);
  if (bareTo) return bareTo[1]!.toLowerCase();
  return undefined;
}

/** `undefined` unless `text` is, in scope, a decorative yaml `status:` flip — see the section doc
 *  for the fence. In scope it returns the REASON to record: the refutation, the fail-close an
 *  out-of-schema value causes, and the sanctioned remedy. The reason must teach, not just decline. */
function decorativeStatusFlipReason(text: string): string | undefined {
  if (!STATUS_FIELD_RE.test(text)) return undefined;
  const target = statusFlipTarget(text);
  if (!target || target === "blocked") return undefined;
  const outOfVocabulary = !KNOWN_TASK_STATUSES.has(target);
  if (!outOfVocabulary && !MERGED_MEANING_STATUSES.has(target)) return undefined;
  return (
    "decorative yaml `status:` flip refused (W1-T2638, refutation per W1-T367): dispatch " +
    "eligibility (drain.ts's isDispatchEligible) resolves through isMerged's GitHub-derived " +
    "projection before ever comparing t.status, and dependency satisfaction runs through an " +
    "injected MergedResolver whose yaml-trusting default (plan.ts's yamlStatusMerged) is scoped " +
    "to fixture tests only — so the field is decorative and neither harm this class of entry " +
    "cites is reachable" +
    (outOfVocabulary
      ? `; "${target}" is additionally not a TASK_STATUSES member, so writing it fail-closes ` +
        "loadPlan over the whole merged plan"
      : "") +
    ". If the task named here is genuinely uncredited, the sanctioned remedy is an operator " +
    "correction (`rmd correct <id> --pr <n>`, W1-T75), never a yaml edit."
  );
}

/** Pure, idempotent harvest of report.followups not already harvested/deduped; writes no ledger.
 * Explicit tracking survives the marker window. Entry id run_id:ts:index (W1-T2252) prevents
 * collisions when up to five call sites restart index per row. openTitles dedupes covered work.
 * Measured collision evidence: docs/forensics/retro.md. */
export function mineFollowups(records: LedgerRecord[], openTitles: string[] = []): FollowupHarvest {
  const processed = new Set<string>();
  for (const r of records) {
    if (r.step === "followup.harvested" || r.step === "followup.deduped") {
      const id = typeof r.entry_id === "string" ? r.entry_id : undefined;
      if (id) processed.add(id);
    }
  }
  // Tokenized ONCE per title, not per (entry × title): `openTitles` is the same set throughout.
  const openTitleWordSets = openTitles.map(significantWords);
  const candidates: FollowupCandidate[] = [];
  const deduped: FollowupCandidate[] = [];
  const harvestLines: LedgerLine[] = [];
  for (const r of records) {
    if (r.step !== "report.followups") continue;
    const entries = Array.isArray(r.entries) ? (r.entries as Array<{ type?: string; text?: string }>) : [];
    entries.forEach((e, i) => {
      const type = e?.type;
      const text = e?.text;
      if (type !== "research" && type !== "task" && type !== "action") return;
      if (typeof text !== "string" || !text.trim()) return;
      const entryId = `${r.run_id ?? "?"}:${r.ts ?? "?"}:${i}`;
      if (processed.has(entryId)) return;
      const candidate: FollowupCandidate = {
        entryId,
        type,
        text,
        runId: String(r.run_id ?? "?"),
        taskId: String(r.task_id ?? "?"),
        ...(typeof r.pr_url === "string" ? { prUrl: r.pr_url } : {}),
        ...(typeof r.head_sha === "string" ? { headSha: r.head_sha } : {}),
      };
      const statusFlipReason = decorativeStatusFlipReason(text);
      const isDup = statusFlipReason !== undefined || openTitleWordSets.some((titleWords) => followupMatchesTitle(text, titleWords));
      if (isDup) {
        deduped.push(statusFlipReason !== undefined ? { ...candidate, reason: statusFlipReason } : candidate);
        harvestLines.push({
          run_id: candidate.runId,
          task_id: candidate.taskId,
          step: "followup.deduped",
          entry_id: entryId,
          type,
          text,
          ...(statusFlipReason !== undefined ? { reason: statusFlipReason } : {}),
        });
      } else {
        candidates.push(candidate);
        harvestLines.push({ run_id: candidate.runId, task_id: candidate.taskId, step: "followup.harvested", entry_id: entryId, type, text });
      }
    });
  }
  return { candidates, deduped, harvestLines };
}

/** Append every {@link FollowupHarvest.harvestLines} entry so a later {@link mineFollowups} pass
 *  mints neither the candidate nor the dedup match again. Invoked ONLY on a real retro. */
export function recordFollowupHarvest(harvest: FollowupHarvest, deps: LedgerWriterDeps & {
  readMergedPr?: (url: string) => unknown;
  reportFix?: (message: string) => void;
  symptomFs?: LedgerGrepFsDeps;
  maxFixRows?: number;
  maxFixBytes?: number;
}): void {
  const writeLedger = deps.writeLedger ?? appendLedger;
  for (const line of harvest.harvestLines) writeLedger(deps.ledgerPath, line);
  remeasureFixes(harvest, deps);
}

/** Render the follow-up harvest — every line a CANDIDATE citing its origin verbatim, never an
 *  instruction to file. W1-T2456: the old "Rule 15" citation was false; §12 rule 27 governs. */
export function renderFollowupCandidates(harvest: FollowupHarvest): string {
  const lines = [
    // W1-T2456: the "(rule 15)" this heading cited carries no such doctrine. The harvest still
    // emits candidates rather than tasks, so only the false citation was dropped.
    "## Follow-up harvest (W1-T105) — PROPOSAL CANDIDATES, not filed by this rung",
    "",
  ];
  if (harvest.candidates.length === 0) {
    lines.push("No unharvested follow-up this cycle.");
  } else {
    lines.push(
      ...harvest.candidates.map(
        (c) => `- [${c.type}] ${c.text} — from ${c.taskId} (${c.runId}${c.prUrl ? `, ${c.prUrl}` : ""})`,
      ),
    );
  }
  if (harvest.deduped.length > 0) {
    lines.push(
      "",
      `(${harvest.deduped.length} entr${harvest.deduped.length === 1 ? "y" : "ies"} matched an existing open ` +
        "title and was not re-minted: " +
        harvest.deduped.map((d) => `"${d.text}"`).join("; ") +
        ")",
    );
  }
  return lines.join("\n");
}

// Follow-up routing (W1-T2458): consume mineFollowups through the registry's single writer.
// Route candidates to inbox tiering and operator rmd approve, not directly committed tasks.
// This lane deliberately chooses less authority than §12 rule 27 permits.
// Why, measured: docs/forensics/retro.md.

/** Follow-up type authority for callers: research (open question) and task (out-of-scope work)
 * can become plan proposals; action asks a human and cannot. Declines stay harvested. */
export const FOLLOWUP_TYPE_ROUTES: Readonly<Record<FollowupCandidate["type"], "propose" | "not-plan-shaped">> = {
  research: "propose",
  task: "propose",
  action: "not-plan-shaped",
};

/** One candidate's routing outcome. A decline always NAMES the arm that declined it, never a bare
 *  boolean, so a reader can tell the five apart without re-deriving them from `harvest`. */
export type FollowupRouteOutcome =
  | { candidate: FollowupCandidate; routed: true; proposalId: string }
  | {
      candidate: FollowupCandidate;
      routed: false;
      arm: "title-dedup" | "type-not-plan-shaped" | "self-referential" | "dispatch-only" | "settled-question" | "record-lookup";
      reason: string;
    };

/** Match only leading, word-bounded "implement <taskId>" self-asks to avoid duplicating tasks.
 * Stay narrow: losing discoveries is worse than registry duplicates. Shared by
 * {@link isSelfReferentialFollowup} and {@link pruneSelfReferentialFollowups}; docs/forensics/retro.md. */
function textAsksToImplementItsOwnTask(text: string, taskId: string): boolean {
  const trimmed = taskId.trim();
  if (!trimmed || trimmed === "?") return false;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\s*implement\\s+${escaped}\\b`, "i").test(text);
}

/** Admission-time self-reference check: does `candidate.text` simply ask to implement the task
 *  that declared it? Both fields already ride on every candidate, so this needs no new read and no
 *  merged/queued distinction — which is why it reaches the still-queued majority (W1-T2563). */
export function isSelfReferentialFollowup(candidate: FollowupCandidate): boolean {
  return textAsksToImplementItsOwnTask(candidate.text, candidate.taskId);
}

// W1-T2613, dispatch-only refusal: two proposals merely asked to dispatch existing work.
// Match the entry's OWN originating task + bare-dispatch phrase + no other action verb.
// Cross-task asks remain routed. This prose heuristic can wrongly decline real work phrased
// outside its action-verb list; every declined reason names that risk, never claims zero errors.
// Why, measured: docs/forensics/retro.md.

/** Marker phrases signalling a followup's text is a BARE DISPATCH ask. Free prose, so a heuristic
 *  — see the arm's doc for the false-decline risk it knowingly accepts. */
const DISPATCH_ONLY_MARKERS: RegExp[] = [/\bready to implement\b/i, /\bready to build\b/i, /\bhand(?: it)? off\b/i];

/** Verbs meaning the entry names REAL follow-up work, not only a dispatch ask. ANY match overrides
 *  {@link DISPATCH_ONLY_MARKERS}, which keeps the W1-T2470 control routed rather than declined. */
const NAMES_REAL_WORK_MARKERS: RegExp[] = [/\bre-?run\b/i, /\bverify\b/i, /\bclose[ds]?\b/i, /\bcheck\b/i, /\baudit\b/i];

/** `undefined` unless `candidate` is a BARE dispatch ask for its own already-filed originating
 *  task. Any id it returns is `candidate.taskId` itself, never a merely-mentioned one. */
function dispatchOnlyReferent(candidate: FollowupCandidate): string | undefined {
  if (candidate.taskId === "?" || candidate.taskId === "") return undefined;
  const escapedId = candidate.taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!new RegExp(`\\b${escapedId}\\b`).test(candidate.text)) return undefined;
  if (!DISPATCH_ONLY_MARKERS.some((re) => re.test(candidate.text))) return undefined;
  if (NAMES_REAL_WORK_MARKERS.some((re) => re.test(candidate.text))) return undefined;
  return candidate.taskId;
}

// W1-T15703, record-lookup refusal: about thirty filed tasks asked only "Locate the W1-T<n> record", a lookup
// findTaskInCatalogs (src/lib/task-lookup.ts) already answers across both catalogs. Decline only one task id, a locate
// or recover verb, a record noun, and no other action verb; anything else routes, so real work is never declined.
// An action-verb DENYLIST is never complete ("diagnose", "trace"...), so this is an ALLOWLIST: every word must
// be lookup vocabulary, and a word that doubles as an action verb ("file", "test") may not open a clause.

const TASK_ID_MENTION = /\bW1-T\d+\b/g;
const LOCATE_VERB = /\b(?:locat(?:e|es|ed|ing)|recover(?:s|ed|ing)?)\b/i;
const RECORD_NOUN = /\b(?:records?|yaml|shard|acceptance criteria|catalog)\b/i;
/** Reporting verbs only say where the answer goes, so they may open a clause. */
const LOOKUP_VERBS = new Set(("locate locates located locating recover recovers recovered recovering " +
  "report record name note establish confirm").split(" "));
const LOOKUP_GLUE = new Set(("the a an its their it this that where what whether which is are was were has have " +
  "had been be not never of in on at from within for by and or then to missing lives exists landed merged " +
  "acceptance criteria criterion git ops yaml history status authoritative real before implementation").split(" "));
/** Record nouns that are also action verbs: allowed mid-clause ("task YAML file"), never right after a clause
 *  boundary ("and file a follow-up", "then test it"), where they name a second action. */
const VERB_SHAPED_NOUNS = new Set(
  "records task tasks file files shard catalog design test tests proof plan entry".split(" "));
const CLAUSE_BOUNDARY = new Set(["", "and", "then", "to", "or", ",", ";", ":", ".", "!", "?", "—", "–", "-", "("]);

// W1-T17151: real asks end in a reason ("because the supplied path is absent from this checkout") and spell the
// possessive with a typographic apostrophe, so the allowlist above caught none of the 71 filed between 2026-12-05
// and 2026-12-15. A reason gets its own allowlist: words that say where a record was looked for and that it was not
// there. Any other word may name work ("the dispatcher needs a fix"), so the ask routes.
const REASON_OPENS = /,?\s+(?:because|since)\s/i;
const REASON_WORDS = new Set(("the a an it its their this that these no not neither nor of in on at from under by and or " +
  "is are was were be been has have had could cannot may might does doesn't did didn't isn't aren't wasn't weren't " +
  "absent unavailable missing unverified unconfirmed available exist exists contain contains remain remains " +
  "supplied conventional alternate matching tracked searched advertised stated given named local authoritative " +
  "path paths filename filenames checkout worktree brief prompt prompt's catalog history requirements acceptance criteria").split(" "));
/** Reason words that are also action verbs, so like {@link VERB_SHAPED_NOUNS} they may not open a clause. */
const VERB_SHAPED_REASON_WORDS = new Set("record records task file files plan design index contract name read resolve".split(" "));

/** True when every word of a reason only says that something is absent. */
function statesOnlyAnAbsence(reason: string): boolean {
  let previous = "";
  for (const token of reason.toLowerCase().match(/[a-z0-9]+(?:['-][a-z0-9]+)*|[^\sa-z0-9]+/g) ?? []) {
    const word = /^[a-z0-9]/.test(token);
    if (word && !REASON_WORDS.has(token) && (!VERB_SHAPED_REASON_WORDS.has(token) || CLAUSE_BOUNDARY.has(previous))) return false;
    previous = word ? token : ",";
  }
  return true;
}

// W1-T17621: real asks also say where to look ("in public Git history", "using `git show ...`") or why, in a second
// sentence. Those words are set aside before the allowlists run. Each form is narrow: a code span counts only when it
// is a path or a read-only command, so "and `npm run fix`" still names work.
const PLACE = String.raw`(?:(?:the|this|public|local|ops) )*(?:git history|dispatch source|catalog|checkout)\b`;
const CODE_SPAN = /`([^`]*)`/g;
const READ_ONLY_COMMAND = /^(?:ls|cat|grep|rg|git (?:show|log|grep|ls-files|ls-tree))\s/;
const ASIDE_WORDS = new Set("ops catalog git history or and for in from the this old public local file checkout".split(" "));
const NEEDED_CONTENT = /\b(the|its) (?:acceptance criteria|criteria|requirements|record) (?:is|are) needed\b/gi;
const SECOND_CLAUSE = /[.!?]\s+|\s+[—–-]\s+/;

function onlyLooks(span: string): boolean {
  if (/^[\w./*-]*\/[\w./*-]*$/.test(span)) return true;
  return !/[;&<>$]/.test(span) && span.split("|").every((part) => READ_ONLY_COMMAND.test(`${part.trim()} `));
}

/** True when a parenthetical names only places to look: "(ops catalog, or `git show <sha>^` for the old file)". */
function namesOnlyPlaces(aside: string): boolean {
  if ([...aside.matchAll(CODE_SPAN)].some((m) => !onlyLooks(m[1]!))) return false;
  const words = aside.replace(CODE_SPAN, " ").toLowerCase().match(/[a-z0-9]+(?:['-][a-z0-9]+)*|[^\sa-z0-9]+/g) ?? [];
  return words.every((word, i) => (/^[a-z0-9]/.test(word) ? ASIDE_WORDS.has(word) : word === ",") &&
    !(word === "file" && CLAUSE_BOUNDARY.has(words[i - 1] ?? "")));
}

/** `text` without the phrases that only say where to look. */
function withoutPlaces(text: string): string {
  return text
    .replace(/,?\s+using (`[^`]*`(?:(?:,| and| or) `[^`]*`)*)/gi, (whole, spans: string) =>
      [...spans.matchAll(CODE_SPAN)].every((m) => onlyLooks(m[1]!)) ? "" : whole)
    .replace(/\s*\(([^()]*)\)/g, (whole, aside: string) => (namesOnlyPlaces(aside) ? "" : whole))
    .replace(new RegExp(String.raw`\s+(?:in|from|within) ${PLACE}`, "gi"), "");
}

/** The one task id `text` only asks to locate the record of, or `undefined` for any other text. */
function recordLookupReferent(written: string): string | undefined {
  const text = written.replace(/[\u2018\u2019]/g, "'").replace(/\u2011/g, "-");
  const ids = new Set(text.match(TASK_ID_MENTION) ?? []);
  if (ids.size !== 1) return undefined;
  const absence = (clause: string) => statesOnlyAnAbsence(
    clause.replace(NEEDED_CONTENT, "$1 criteria are absent").replace(/\bimplementation requirements\b/gi, "requirements"));
  const reasonAt = text.search(REASON_OPENS);
  const asked = reasonAt === -1 ? text : text.slice(0, reasonAt);
  if (reasonAt !== -1 && !absence(text.slice(reasonAt).replace(REASON_OPENS, ""))) return undefined;
  if (!LOCATE_VERB.test(asked) || !RECORD_NOUN.test(asked)) return undefined;
  let ask = withoutPlaces(asked);
  const second = SECOND_CLAUSE.exec(ask);
  if (second && absence(ask.slice(second.index + second[0].length))) ask = ask.slice(0, second.index);
  const tokens = ask.replace(/\bW1-T\d+(?:'s)?/g, " ").toLowerCase().match(/[a-z]+(?:['-][a-z]+)*|[,;:]|[.!?](?=\s)|[—–(]|-(?=\s)/g) ?? [];
  let previous = "";
  for (const token of tokens) {
    const known = LOOKUP_VERBS.has(token) || LOOKUP_GLUE.has(token) || CLAUSE_BOUNDARY.has(token) ||
      (VERB_SHAPED_NOUNS.has(token) && !CLAUSE_BOUNDARY.has(previous));
    if (!known) return undefined;
    previous = token;
  }
  return [...ids][0];
}

// W1-T2645, settled-question refusal: fourth recurrence of the yaml-status dispatch misdiagnosis.
// Title dedup had no open match; decorativeStatusFlipReason required the absent word "field".
// SETTLED_QUESTIONS is DATA: extend rows, not routing branches. Match proposed WRITES, not bare
// "status"; fail open to avoid losing genuine work. Decline promotion ONLY, never harvest.
// Why, with the corpus entry verbatim: docs/forensics/retro.md.

/** One row of the settled-question table: a candidate whose remedy re-decides a question the plan
 *  has already, on record, answered. DATA, never a code branch — see the section doc above. */
export interface SettledQuestionRow {
  id: string;
  /** True when `text` proposes the exact write this row's question was decided against. Narrow by
   *  design — a proposed WRITE, never a word's appearance — so ambiguity routes. */
  matches: (text: string) => boolean;
  /** The record that already decided this question, cited so a reader can verify the decline
   *  instead of re-deriving it. */
  decidedIn: string;
  /** Reason text for the routing outcome — names `decidedIn` verbatim so a reader can tell this
   *  decline from every other arm's without re-deriving it. */
  reason: string;
}

/** Matches a candidate proposing to hand-write a task's yaml `status:` field to a new value.
 *  Deliberately narrower than `STATUS_FIELD_RE`, which needs the literal word "field": this is the
 *  routing gate and must catch the phrasing that guard does not. Never a bare "status" mention. */
export const TASK_STATUS_FIELD_WRITE_RE =
  /\bstatus:\s*(?:`?\s*field`?\s+)?from\s+[`'"]?[a-z][\w-]*[`'"]?\s+to\s+[`'"]?[a-z][\w-]*[`'"]?/i;

/** Seeded with EXACTLY the one row four independent recurrences of a single misdiagnosis justify.
 *  A second settled question later is another row, never a code change to the router. */
export const SETTLED_QUESTIONS: readonly SettledQuestionRow[] = [
  {
    id: "task-status-field-is-decorative",
    matches: (text) => TASK_STATUS_FIELD_WRITE_RE.test(text),
    decidedIn:
      "plan/tasks.yaml's own header (status: is decorative/initial-state only) and " +
      "src/lib/plan.ts's TASK_STATUSES enum (W1-T367; DECISIONS.md W1-T1/W1-T12a/W1-T99)",
    reason:
      "a task's yaml `status:` field is decorative, not a dispatch input — the dispatch " +
      "predicate (drain.ts) and dependency satisfaction both resolve through a GitHub-derived " +
      "projection, never through this field (W1-T367 measured 248 of 359 tasks, 69%, carrying " +
      "`status: queued` while merged), and DECISIONS.md has already answered this exact " +
      "question three times (W1-T1, W1-T12a, W1-T99) on the same ground — hand-syncing one " +
      "shard's field re-decides a question already on record rather than correcting the actual " +
      "residue (a missing Remudero-Task trailer, P46/P56/W1-T367's territory, never a field " +
      "sync). See plan/tasks.yaml's header and src/lib/plan.ts's TASK_STATUSES enum.",
  },
];

/** The first row of `rows` whose predicate fires on `text`, or `undefined`. `rows` is a plain
 *  parameter, not a closure, so a test proves the table is DATA by passing `[]` or an added row. */
export function findSettledQuestion(text: string, rows: readonly SettledQuestionRow[] = SETTLED_QUESTIONS): SettledQuestionRow | undefined {
  return rows.find((row) => row.matches(text));
}

/** Stable, deterministic registry id for one followup candidate: `entryId` already carries
 *  `mineFollowups`'s uniqueness key, so the SAME entry always resolves to the SAME id, which is
 *  what lets the existing-id check refuse to re-add it. Never derived from `text`. */
export function followupProposalId(candidate: FollowupCandidate): string {
  return `followup:${candidate.entryId}`;
}

/** Route harvested follow-ups through inbox.ts's single writer, `updateProposalRegistry`.
 * Named refusal arms: title-dedup (harvest), type-not-plan-shaped ({@link FOLLOWUP_TYPE_ROUTES}),
 * settled-question (before drafting; W1-T2645), dispatch-only (W1-T2613), record-lookup (W1-T15703),
 * self-referential (W1-T2617).
 * Always use `evidenceAnchors: []`: free prose supplies attribution ids in the summary, never
 * fabricated grep evidence. {@link followupProposalId} makes repeated publication idempotent. */
export function routeFollowupsToRegistry(harvest: FollowupHarvest, deps: FollowupRegistryDeps & {
  /** Defaults to {@link SETTLED_QUESTIONS}; `[]` disables the settled-question predicates. */
  settledQuestions?: readonly SettledQuestionRow[];
}): FollowupRouteOutcome[] {
  const updateRegistry = deps.updateRegistry ?? updateProposalRegistry;
  const settledQuestions = deps.settledQuestions ?? SETTLED_QUESTIONS;
  const outcomes: FollowupRouteOutcome[] = [];

  for (const candidate of harvest.deduped) {
    outcomes.push({
      candidate,
      routed: false,
      arm: "title-dedup",
      reason: "already declined by mineFollowups' own followupMatchesTitle dedup arm (harvest.deduped)",
    });
  }

  const routable: FollowupCandidate[] = [];
  for (const candidate of harvest.candidates) {
    if (FOLLOWUP_TYPE_ROUTES[candidate.type] !== "propose") {
      outcomes.push({
        candidate,
        routed: false,
        arm: "type-not-plan-shaped",
        reason: `"${candidate.type}" is an operator ask, not plan-shaped work (FOLLOWUP_TYPE_ROUTES)`,
      });
      continue;
    }
    const settledQuestion = findSettledQuestion(candidate.text, settledQuestions);
    if (settledQuestion !== undefined) {
      outcomes.push({
        candidate,
        routed: false,
        arm: "settled-question",
        reason: `${settledQuestion.reason} (decided in: ${settledQuestion.decidedIn})`,
      });
      continue;
    }
    const dispatchOnlyId = dispatchOnlyReferent(candidate);
    if (dispatchOnlyId !== undefined) {
      outcomes.push({
        candidate,
        routed: false,
        arm: "dispatch-only",
        reason:
          `text asks only to dispatch its own already-filed task (${dispatchOnlyId}) — a bare-` +
          `dispatch marker phrase with no other action-verb marker — so ratifying this as a ` +
          `proposal could only duplicate a task already in the plan (W1-T2613). HEURISTIC OVER ` +
          `FREE PROSE, NOT A PARSER: a live entry that pairs a dispatch marker with real ` +
          `follow-up work worded outside this arm's action-verb list (re-run/verify/close/` +
          `check/audit) is wrongly declined here, right alongside every entry it declines ` +
          `correctly.`,
      });
      continue;
    }
    const lookupId = recordLookupReferent(candidate.text);
    if (lookupId !== undefined) {
      // Never the record's content: ops-catalog records are private, and the registry is not.
      outcomes.push({
        candidate,
        routed: false,
        arm: "record-lookup",
        reason:
          `text asks only to locate ${lookupId}'s task record: one task id, a locate or recover verb and no other ` +
          `action verb. findTaskInCatalogs (src/lib/task-lookup.ts) answers that across both catalogs, so a ` +
          `proposal would only queue a lookup as work (W1-T15703).`,
      });
      continue;
    }
    if (isSelfReferentialFollowup(candidate)) {
      outcomes.push({
        candidate,
        routed: false,
        arm: "self-referential",
        reason:
          `this entry's own text asks to implement ${candidate.taskId} — the SAME task that ` +
          `declared it — so routing it would duplicate a plan record that already exists on ` +
          `whichever side of the merge ${candidate.taskId} falls (isSelfReferentialFollowup)`,
      });
      continue;
    }
    routable.push(candidate);
  }

  if (routable.length > 0) {
    updateRegistry(deps.registryPath, (current) => {
      const existingIds = new Set(current.map((p) => p.id));
      const additions: Proposal[] = routable
        .filter((c) => !existingIds.has(followupProposalId(c)))
        .map((c) => ({
          id: followupProposalId(c),
          summary:
            `follow-up harvest [${c.type}]: ${c.text} — from ${c.taskId} (run ${c.runId}` +
            `${c.prUrl ? `, ${c.prUrl}` : ""}${c.headSha ? `, head ${c.headSha}` : ""})`,
          // Stated, never synthesized — see this function's own doc for why a fabricated
          // git-grep pattern would be worse than an honest empty set.
          evidenceAnchors: [] as EvidenceAnchor[],
        }));
      return additions.length > 0 ? [...current, ...additions] : null;
    });
    for (const candidate of routable) {
      outcomes.push({ candidate, routed: true, proposalId: followupProposalId(candidate) });
    }
  }

  return outcomes;
}

/** The real retro caller owns this signal for publication's lifetime, disposing both handlers on every terminal arm.
 * There is no guessed lock timeout: terminating the attempt cancels its waiter instead of leaving an orphan write. */
export async function withRetroPublicationCancellation<T>(run: (signal: AbortSignal) => Promise<T>,
  signals: Pick<NodeJS.Process, "once" | "removeListener"> = process): Promise<T> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  signals.once("SIGINT", stop);
  signals.once("SIGTERM", stop);
  try { return await run(controller.signal); }
  finally {
    signals.removeListener("SIGINT", stop);
    signals.removeListener("SIGTERM", stop);
  }
}

/** Same routing predicates and locked writer as synchronous publication; only acquisition yields.
 * Deferred routing outcomes and harvest marks remain private until the real writer has committed. */
export async function publishFollowupHarvestAsync(harvest: FollowupHarvest,
  deps: Omit<Parameters<typeof routeFollowupsToRegistry>[1], "updateRegistry"> & Parameters<typeof recordFollowupHarvest>[1],
  wait: UpdateProposalRegistryOpts): Promise<FollowupRouteOutcome[]> {
  const pending: LedgerLine[] = [];
  recordFollowupHarvest(harvest, { ...deps, writeLedger: (_path, line) => { pending.push(line); } });
  let update: ((current: Proposal[]) => Proposal[] | null) | undefined;
  const outcomes = routeFollowupsToRegistry(harvest, { ...deps,
    updateRegistry: (_path, operation) => { update = operation; return null; },
  });
  if (update) await updateProposalRegistryAsync(deps.registryPath, update, wait);
  const write = deps.writeLedger ?? appendLedger;
  for (const line of pending) write(deps.ledgerPath, line);
  return outcomes;
}

/** Publish before acknowledging the harvest. A failed registry write leaves its source retryable;
 * a crash before the marks replays through the router's existing stable-id dedup. */
export function publishFollowupHarvest(
  harvest: FollowupHarvest,
  deps: Parameters<typeof routeFollowupsToRegistry>[1] & Parameters<typeof recordFollowupHarvest>[1],
): FollowupRouteOutcome[] {
  const pending: LedgerLine[] = [];
  recordFollowupHarvest(harvest, { ...deps, writeLedger: (_path, line) => { pending.push(line); } });
  const outcomes = routeFollowupsToRegistry(harvest, deps);
  const write = deps.writeLedger ?? appendLedger;
  for (const line of pending) write(deps.ledgerPath, line);
  return outcomes;
}

// Follow-up retirement (W1-T2563): routing only appended; nothing removed proposals.
// Unlike board findings (W1-T2451), permanent evidenceAnchors: [] cannot prove anchor drift.
// Parse originating TASK from the summary at read time, without migration. Retire on its merge,
// but EVERY outcome must name the risk of retiring LIVE work the merged task left undone.
// Why, measured: docs/forensics/retro.md.

/** The ONE batched read this pass needs: which task referents have merged, read ONCE per pass.
 *  `"unreadable"` leaves every proposal alone — cannot-observe means WAIT (W1-T130). */
export type FollowupReferentRead =
  | {
      kind: "ok";
      merged: ReadonlySet<string>;
      /** W1-T3524 — merged PULL REQUEST numbers, for the 54% of follow-ups whose referent is a PR
       *  rather than a task (measured 2026-09-13: 62 of 114). Absent ⇒ the PR arm is silent, the
       *  same "no predicate, no opinion" direction `unreadable` takes for the task arm. */
      mergedPrs?: ReadonlySet<number>;
    }
  | { kind: "unreadable" };

/** Recover a routed follow-up's originating task id from its own minted summary, parsed at read
 *  time rather than stored as a structured field. Returns `undefined` for anything that is not a
 *  `followup:` proposal, or a foreign summary — left alone rather than given a guessed referent. */
export function followupOriginatingTaskId(proposal: Proposal): string | undefined {
  if (!proposal.id.startsWith("followup:")) return undefined;
  return /— from (\S+) \(run /.exec(proposal.summary)?.[1];
}

/** Parse PR-<n> at the same summary position as followupOriginatingTaskId.
 * retireSettledFollowups' task-id set could never match PR-3606. On 2026-09-13, 62/114 open
 * follow-ups had PR referents (largest growth cause); sampled 12: 11 merged, 1 closed-unmerged.
 * Shared parse position ensures both readers identify the same referent. */
export function followupOriginatingPr(proposal: Proposal): number | undefined {
  const referent = followupOriginatingTaskId(proposal);
  const digits = /^PR-(\d+)$/.exec(referent ?? "")?.[1];
  return digits === undefined ? undefined : Number(digits);
}

/** One proposal this pass actually retired, naming BOTH what settled it and the false-positive
 *  risk that decision carries, rather than claiming none. */
export interface FollowupRetireOutcome {
  proposalId: string;
  taskId: string;
  reason: string;
}

/** Shared registry writer for follow-up routing, retirement and pruning. */
export interface FollowupRegistryDeps {
  registryPath: string;
  /** Injectable — production takes {@link updateProposalRegistry}, mirroring
   *  the routing, retirement and pruning paths' test seam. */
  updateRegistry?: (
    registryPath: string,
    update: (current: Proposal[]) => Proposal[] | null,
    opts?: UpdateProposalRegistryOpts,
  ) => Proposal[] | null;
}

/** Retire every routed follow-up whose originating task has merged — the missing counterpart to
 *  the append-only write. Unlike board-review's retirement this ACTUALLY REMOVES the entry,
 *  because the measured growth is a registry-SIZE problem. `"unreadable"` retires nothing. */
export function retireSettledFollowups(read: FollowupReferentRead, deps: FollowupRegistryDeps): FollowupRetireOutcome[] {
  if (read.kind === "unreadable") return [];

  const updateRegistry = deps.updateRegistry ?? updateProposalRegistry;
  let outcomes: FollowupRetireOutcome[] = [];

  updateRegistry(deps.registryPath, (current) => {
    const settled: FollowupRetireOutcome[] = [];
    for (const p of current) {
      const taskId = followupOriginatingTaskId(p);
      if (taskId === undefined) continue;
      // W1-T3524: a PR referent settles on the PR having MERGED — the same signal, and the same
      // stated false-positive risk, keyed on the artifact the summary actually names.
      const pr = followupOriginatingPr(p);
      const settledByPr = pr !== undefined && read.mergedPrs?.has(pr) === true;
      if (!settledByPr && !read.merged.has(taskId)) continue;
      settled.push({
        proposalId: p.id,
        taskId,
        reason:
          `${p.id}'s originating ${settledByPr ? "pull request" : "task"} (${taskId}) has merged, so this routed follow-up is retired ` +
          `and removed from the registry. KNOWN FALSE-POSITIVE RISK, NAMED RATHER THAN CLAIMED ` +
          `AWAY: a task can merge while leaving real follow-up work undone — this signal cannot ` +
          `tell that still-live candidate apart from a genuinely settled one, and wrongly retires ` +
          `it right alongside every proposal it retires correctly.`,
      });
    }
    outcomes = settled;
    if (settled.length === 0) return null;
    const retiredIds = new Set(settled.map((o) => o.proposalId));
    return current.filter((p) => !retiredIds.has(p.id));
  });

  return outcomes;
}

// ── Self-referential follow-up prune (W1-T2617) ─────────────────────────────
//
// `isSelfReferentialFollowup` stops FUTURE self-referential mints and does nothing for the rows
// already in the registry. THE W1-T190 DOCTRINE, verbatim: heal existing drift, not only future
// mints. This is that heal — a one-time pass, through the same single writer, in ONE write.

/** Parse a routed follow-up's own free text back out of its minted `summary` — the same string
 *  this family parses for its `taskId`. `undefined` for anything not matching the minted shape. */
function followupSummaryText(summary: string): string | undefined {
  return /^follow-up harvest \[[a-z]+\]: ([\s\S]*) — from \S+ \(run /.exec(summary)?.[1];
}

/** One proposal this pass actually removed, naming what it matched — mirrors
 *  {@link FollowupRetireOutcome}'s shape, so a reader of retirement outcomes reads this free. */
export interface FollowupPruneOutcome {
  proposalId: string;
  taskId: string;
  reason: string;
}

/** Prune pre-admission self-asks from minted summaries using {@link isSelfReferentialFollowup}.
 * One write, like {@link retireSettledFollowups}; no batched read needed for this local predicate.
 * Leave foreign summaries alone; a second pass removes nothing. */
export function pruneSelfReferentialFollowups(deps: FollowupRegistryDeps): FollowupPruneOutcome[] {
  const updateRegistry = deps.updateRegistry ?? updateProposalRegistry;
  let outcomes: FollowupPruneOutcome[] = [];

  updateRegistry(deps.registryPath, (current) => {
    const matched: FollowupPruneOutcome[] = [];
    for (const p of current) {
      const taskId = followupOriginatingTaskId(p);
      if (taskId === undefined) continue;
      const text = followupSummaryText(p.summary);
      if (text === undefined) continue;
      if (!textAsksToImplementItsOwnTask(text, taskId)) continue;
      matched.push({
        proposalId: p.id,
        taskId,
        reason:
          `${p.id}'s own text asks to implement ${taskId} — the SAME task that declared it — so ` +
          `it duplicates a plan record that already exists on whichever side of the merge ` +
          `${taskId} falls. Pruned by the SAME predicate (isSelfReferentialFollowup /` +
          `textAsksToImplementItsOwnTask) routeFollowupsToRegistry now refuses at admission time.`,
      });
    }
    outcomes = matched;
    if (matched.length === 0) return null;
    const prunedIds = new Set(matched.map((o) => o.proposalId));
    return current.filter((p) => !prunedIds.has(p.id));
  });

  return outcomes;
}

// ── Phrasing — the ONLY step where an LLM enters (W1-T87/P13) ────────────

/** Injected phrasing dependency — receives ONLY the already-mined {@link ProceduralCandidate},
 *  never raw records or other candidates: evidence is deterministic, the model only phrases. */
export interface ProceduralPhraseDeps {
  phrase: (candidate: ProceduralCandidate) => string | Promise<string>;
}

/** ONE draft, shaped to become a `LearningEntry` once the Architect ratifies it — same fields, NO
 *  parallel store. `subsystem: "procedural"` is the only tag distinguishing it. */
export interface ProceduralLearningDraft {
  id: string;
  subsystem: "procedural";
  fact: string;
  src: string;
  files: string[];
}

/** Deterministic id for a candidate's draft — stable across calls for the same shape. */
function proceduralDraftId(candidate: ProceduralCandidate): string {
  return `procedural-${candidate.shapeKey.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "")}`;
}

/** PHRASE one mined candidate into a {@link ProceduralLearningDraft} — the ONLY step here that
 *  touches an LLM. `deps.phrase` receives NOTHING but the already-mined candidate. */
export async function phraseProceduralCandidate(
  candidate: ProceduralCandidate,
  deps: ProceduralPhraseDeps,
): Promise<ProceduralLearningDraft> {
  const fact = await deps.phrase(candidate);
  return {
    id: proceduralDraftId(candidate),
    subsystem: "procedural",
    fact,
    src: `retro#procedural (${candidate.taskIds.join(", ")})`,
    files: [],
  };
}

// ── PROMOTION CANDIDATE GATE (W1-T1059) ──────────────────────────────────
//
// The retro's promotion pass and its report section are RETIRED (2026-09-29, DECISIONS.md): it
// re-judged the same four entries every retro and nothing read its output. This gate stays with
// the learnings.ts pipeline for the rebuild the decision names.

export interface TaintedPromotionCandidate {
  entry: LearningEntry;
  taint: Extract<PromotionTaintResult, { tainted: true }>;
  result: PromotionResult;
}

export interface PromotionCandidateGateResult {
  accepted: LearningEntry[];
  refused: TaintedPromotionCandidate[];
}

export function gatePromotionCandidatesBeforeRanking(
  entries: readonly LearningEntry[],
  log?: (event: string, data: Record<string, unknown>) => void,
): PromotionCandidateGateResult { // filters external-text-derived candidates before ranking; refusals become ordinary promotion results, writing nothing.
  const accepted: LearningEntry[] = [];
  const refused: TaintedPromotionCandidate[] = [];
  for (const entry of entries) {
    const taint = promotionTaint(entry);
    if (!taint.tainted) {
      accepted.push(entry);
      continue;
    }
    log?.("learning.refused_tainted", { id: entry.id, source_class: taint.sourceClass, reason: taint.reason });
    refused.push({
      entry,
      taint,
      result: {
        entryId: entry.id,
        promoted: false,
        stage: "taint",
        scrub: { blocked: false, reasons: [] },
        taint,
        reason: `blocked at provenance taint before ranking: ${taint.reason}`,
      },
    });
  }
  return { accepted, refused };
}

// ── Consolidation contradiction detection (W1-T88, ratifies P14, extends W1-T33) ──
//
// W1-T33 gave supersession a lifecycle, but marking an entry superseded is MANUAL and nothing
// DETECTED when a newly-distilled learning CONTRADICTS an existing one. Recency silently won,
// which is right for a REFINEMENT and wrong for a CONTRADICTION. The missing detection runs in
// three stages: {@link keyContradictionCandidates} finds pairs deterministically and never touches
// an LLM; {@link flagContradictions} asks an advisory judge, per pair, whether the two facts
// OPPOSE; and {@link applyContestedLifecycle} flips BOTH to `contested`, which `selectLearnings`
// already excludes. Resolution is a separate, Architect-authored step that ledgers the decision;
// no code path here picks a winner, and a non-opposing pair is never flagged.

/** ONE deterministically-keyed candidate pair: two `active` entries sharing a `subsystem` and at
 *  least one `files` glob (exact overlap, auditable). `key` is stable whatever the scan order. */
export interface ContradictionCandidatePair {
  key: string;
  a: LearningEntry;
  b: LearningEntry;
}

/** The `files` globs two entries share, sorted (empty ⇒ no overlap, no pair). */
function sharedFileGlobs(a: string[], b: string[]): string[] {
  return a.filter((g) => b.includes(g)).sort();
}

/** MINE every candidate contradiction pair — pure, deterministic, no LLM and no I/O. Only `active`
 *  entries count, and iteration is SORTED BY ID so `key` never depends on array order. */
export function keyContradictionCandidates(entries: LearningEntry[]): ContradictionCandidatePair[] {
  const active = entries
    .filter((e) => e.lifecycle === "active")
    .slice()
    .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const out: ContradictionCandidatePair[] = [];
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i];
      const b = active[j];
      if (a.subsystem !== b.subsystem) continue;
      const shared = sharedFileGlobs(a.files, b.files);
      if (shared.length === 0) continue;
      out.push({ key: `${a.subsystem}:${shared.join("+")}`, a, b });
    }
  }
  return out;
}

/** The advisory judge's verdict on ONE candidate pair — phrasing/judgment only, never new evidence. */
export interface ContradictionVerdict {
  /** True iff the two facts give MUTUALLY-EXCLUSIVE guidance (never both true at once). */
  opposing: boolean;
  /** Why, for the retro report + question backlog. */
  reasoning?: string;
}

/** Dependencies {@link flagContradictions} needs injected: the candidate pair is deterministic
 *  evidence, and the model only JUDGES over it. */
export interface ContradictionJudgeDeps {
  /** The advisory opposition eval. Receives ONLY the candidate pair — never the whole corpus, never other pairs. */
  judge: (pair: ContradictionCandidatePair) => ContradictionVerdict | Promise<ContradictionVerdict>;
  /** Optional structured-event sink (same shape as flight-judge.ts's `deps.log`); no-op if omitted. */
  log?: (event: string, data: Record<string, unknown>) => void;
}

/** ONE confirmed contradiction — a candidate pair the judge flagged `opposing: true`. */
export interface ContradictionFinding {
  key: string;
  aId: string;
  bId: string;
  aFact: string;
  bFact: string;
  reasoning?: string;
}

/** Judge every candidate pair and return ONLY the ones flagged opposing. A refining pair produces
 *  NO finding, so recency-overwrite for it is untouched; nothing here mutates a pair. */
export async function flagContradictions(
  pairs: ContradictionCandidatePair[],
  deps: ContradictionJudgeDeps,
): Promise<ContradictionFinding[]> {
  const log = deps.log ?? (() => {});
  const findings: ContradictionFinding[] = [];
  for (const pair of pairs) {
    const verdict = await deps.judge(pair);
    log("contradiction.verdict", { key: pair.key, a: pair.a.id, b: pair.b.id, opposing: verdict.opposing });
    if (!verdict.opposing) continue; // a refinement, not a contradiction — recency-overwrite unchanged
    findings.push({
      key: pair.key,
      aId: pair.a.id,
      bId: pair.b.id,
      aFact: pair.a.fact,
      bFact: pair.b.fact,
      reasoning: verdict.reasoning,
    });
  }
  return findings;
}

/** NEVER AUTO-RESOLVED: flip BOTH entries of every confirmed finding to `lifecycle: contested`,
 *  recording each partner. Pure, a NEW array; a finding can only come from an `active` pair, so
 *  this never overwrites a prior decision. `selectLearnings` then excludes both automatically. */
export function applyContestedLifecycle(entries: LearningEntry[], findings: ContradictionFinding[]): LearningEntry[] {
  const partnerOf = new Map<string, string>();
  for (const f of findings) {
    if (!partnerOf.has(f.aId)) partnerOf.set(f.aId, f.bId);
    if (!partnerOf.has(f.bId)) partnerOf.set(f.bId, f.aId);
  }
  return entries.map((e) => {
    const other = partnerOf.get(e.id);
    if (!other) return e;
    const contested: Lifecycle = "contested";
    return { ...e, lifecycle: contested, contestedWith: other };
  });
}

/** Render the confirmed contradictions (markdown) — printed alongside the retro report. */
export function renderContradictions(findings: ContradictionFinding[]): string {
  if (findings.length === 0) {
    return "## Consolidation contradiction detection (P14)\n\nNo contradicting pair found this cycle.";
  }
  return [
    "## Consolidation contradiction detection (P14) — CONTESTED, excluded from injection until an Architect resolves which governs",
    "",
    ...findings.flatMap((f) =>
      [
        `- CONTESTED (${f.key}): ${f.aId} vs ${f.bId}`,
        `    - ${f.aId}: ${f.aFact}`,
        `    - ${f.bId}: ${f.bFact}`,
        f.reasoning ? `    - why: ${f.reasoning}` : undefined,
      ].filter((line): line is string => line !== undefined),
    ),
  ].join("\n");
}

/** Render ONE finding into the §2 QUESTION contract's shape for the durable backlog.
 *  `current_assumption`: BOTH entries stay excluded, never one silently winning by recency. */
export function contradictionQuestion(finding: ContradictionFinding, ts: string): QuestionEntry {
  return {
    ts,
    task: "retro",
    question:
      `Consolidation found a CONTESTED learnings pair (${finding.key}) — which governs? ` +
      `${finding.aId}: "${finding.aFact}" vs ${finding.bId}: "${finding.bFact}"` +
      (finding.reasoning ? ` — judge: ${finding.reasoning}` : ""),
    current_assumption: `Both ${finding.aId} and ${finding.bId} stay lifecycle: contested — excluded from injection — until answered.`,
    impact_if_wrong: "med",
  };
}

/** An Architect-authored decision for ONE contested pair. There is deliberately NO code path
 *  deriving it from the judge's verdict or from recency — a human must name the winner. */
export interface ContradictionResolution {
  activeId: string;
  supersededId: string;
  by?: string;
  reason?: string;
}

/** APPLY a resolution: `activeId` is re-admitted, `supersededId` marked `superseded`. Appends ONE
 *  `contradiction.resolved` ledger line naming both ids, `by` and `reason` — the durable record a
 *  learnings write requires. The ONLY function here that resolves a `contested` entry. */
export function applyContradictionResolution(
  entries: LearningEntry[],
  resolution: ContradictionResolution,
  deps: LedgerWriterDeps,
): LearningEntry[] {
  const writeLedger = deps.writeLedger ?? appendLedger;
  const updated = entries.map((e) => {
    if (e.id === resolution.activeId) {
      const active: Lifecycle = "active";
      return { ...e, lifecycle: active, contestedWith: undefined };
    }
    if (e.id === resolution.supersededId) {
      const superseded: Lifecycle = "superseded";
      return { ...e, lifecycle: superseded, supersededBy: resolution.activeId, contestedWith: undefined };
    }
    return e;
  });
  writeLedger(deps.ledgerPath, {
    run_id: `CONTRADICTION-${resolution.activeId}-${resolution.supersededId}`,
    task_id: "retro",
    step: "contradiction.resolved",
    active_id: resolution.activeId,
    superseded_id: resolution.supersededId,
    by: resolution.by ?? "architect",
    reason: resolution.reason ?? null,
  });
  return updated;
}

// Citation mining (W1-T419, W1-T2760): selectLearnings ranks by cited; hand-stamped dates and
// near-zero git-log citations left its signal dead. Mine learnings.injected.matched_ids plus
// git-log learnings#<id>; stamp only ACTIVE entries with evidence (docs/forensics/retro.md).
// INJECTION is not USE. compaction.ts's LEARNINGS_USED and worker.ts's parseLearningsUsed
// produce learnings.used rows. mineLedgerCitations tags both kinds; aggregate/stamp them
// SEPARATELY, NEVER SUM. mineGitLogCitations is unchanged (design v); absent kind defaults to
// "injected", preserving existing git-log callers.

/** One evidence occurrence for a learning id — WHEN it was cited, regardless of source, and which
 *  of the two things it is evidence OF. `kind` absent means `"injected"` — the default every
 *  pre-W1-T2760 producer ({@link mineGitLogCitations}, and hand-built evidence in older tests)
 *  keeps meaning without having to name it. */
export interface CitationEvidence {
  id: string;
  /** ISO date (or full timestamp); only lexicographic ("latest wins") order matters. */
  date: string;
  /** `"injected"` (the fact was PUT IN a prompt — a `learnings.injected` ledger row, or a
   *  `learnings#<id>` git-log mention) or `"used"` (a worker's own `LEARNINGS_USED` claim, already
   *  checked against injection by {@link parseLearningsUsed}). Absent means `"injected"`. */
  kind?: "injected" | "used";
}

/** Mine injected and used ids separately (W1-T419, W1-T2760). Old `matched` counts, malformed
 * matched_ids/used_ids and unknown steps contribute nothing without throwing. */
export function mineLedgerCitations(records: LedgerRecord[]): CitationEvidence[] {
  const out: CitationEvidence[] = [];
  for (const r of records) {
    const date = typeof r.ts === "string" ? r.ts : "";
    if (r.step === "learnings.injected") {
      const ids = r.matched_ids;
      if (!Array.isArray(ids)) continue; // pre-task row (count-only) or malformed — no evidence
      for (const id of ids) {
        if (typeof id === "string" && id.length > 0) out.push({ id, date, kind: "injected" });
      }
    } else if (r.step === "learnings.used") {
      const ids = r.used_ids;
      if (!Array.isArray(ids)) continue; // malformed — no evidence, never a throw
      for (const id of ids) {
        if (typeof id === "string" && id.length > 0) out.push({ id, date, kind: "used" });
      }
    }
  }
  return out;
}

/** One git-log commit reduced to what {@link mineGitLogCitations} needs. This module stays a PURE
 *  reducer over already-read text, the discipline {@link parseLedger} keeps. */
export interface GitLogCommit {
  date: string;
  message: string;
}

/** Mine git-log messages for `learnings#<id>` citations — ONE evidence per (commit, id), deduped
 *  WITHIN a commit, so a subject-and-body mention counts once rather than inflating the count. */
export function mineGitLogCitations(commits: GitLogCommit[]): CitationEvidence[] {
  const out: CitationEvidence[] = [];
  // Ids here are alphanumeric plus hyphen only, verified at filing time, so the class stops short
  // of `.`: a sentence-ending period after an id must never be captured into the id.
  const pattern = /learnings#([A-Za-z0-9][A-Za-z0-9-]*)/g;
  for (const commit of commits) {
    const ids = new Set<string>();
    let match: RegExpExecArray | null;
    pattern.lastIndex = 0;
    while ((match = pattern.exec(commit.message))) ids.add(match[1]);
    for (const id of ids) out.push({ id, date: commit.date });
  }
  return out;
}

/** Per-kind occurrence totals and latest lexicographic dates (W1-T2760).
 * Optional `citedCount`/`cited` retain W1-T419's injected meaning; `usedCount`/`used` track use.
 * An id may have either or both kinds; never sum them. */
export interface CitationStamp {
  citedCount?: number;
  cited?: string;
  usedCount?: number;
  used?: string;
}

/** Reduce raw {@link CitationEvidence} into ONE {@link CitationStamp} per id: within EACH kind,
 *  the count sums occurrences and the date is the latest — but the two kinds are accumulated on
 *  INDEPENDENT fields and NEVER SUMMED into one another (W1-T2760 design iii). An id with zero
 *  evidence of a kind carries no field for that kind at all — never a stamped zero. */
export function aggregateCitationEvidence(evidence: CitationEvidence[]): Map<string, CitationStamp> {
  const out = new Map<string, CitationStamp>();
  for (const e of evidence) {
    const prior = out.get(e.id) ?? {};
    if (e.kind === "used") {
      prior.usedCount = (prior.usedCount ?? 0) + 1;
      if (prior.used === undefined || e.date > prior.used) prior.used = e.date;
    } else {
      prior.citedCount = (prior.citedCount ?? 0) + 1;
      if (prior.cited === undefined || e.date > prior.cited) prior.cited = e.date;
    }
    out.set(e.id, prior);
  }
  return out;
}

/** {@link stampCitations}' return element: a {@link LearningEntry} plus the two USED fields, which
 *  are not (yet) part of that type's own schema — declared locally rather than widening
 *  `LearningEntry` itself, so this stays a `retro.ts`-only extension until a shard-persistence
 *  caller needs the full round trip (W1-T2760). */
export type StampedLearningEntry = LearningEntry & { used?: string; usedCount?: number };

/** Stamp ACTIVE entries into a new array (W1-T2760(iii)); leave non-active entries untouched.
 * Write each evidenced kind and preserve unevidenced halves, including ids absent from `evidence`. */
export function stampCitations(entries: LearningEntry[], evidence: Map<string, CitationStamp>): StampedLearningEntry[] {
  return entries.map((e) => {
    if (e.lifecycle !== "active") return e;
    const stamp = evidence.get(e.id);
    if (!stamp) return e;
    return {
      ...e,
      ...(stamp.citedCount !== undefined ? { cited: stamp.cited, citedCount: stamp.citedCount } : {}),
      ...(stamp.usedCount !== undefined ? { used: stamp.used, usedCount: stamp.usedCount } : {}),
    };
  });
}

/** W1-T1248: report ids whose citation stamps moved; absent/non-active evidence stays byte-identical.
 * W1-T2760: either kind can move; return only changed halves, avoiding phantom keys and no-op diffs. */
export function changedCitationStamps(
  entries: LearningEntry[],
  evidence: Map<string, CitationStamp>,
): Map<string, CitationStamp> {
  const stamped = stampCitations(entries, evidence);
  const out = new Map<string, CitationStamp>();
  for (let i = 0; i < entries.length; i++) {
    const before = entries[i] as StampedLearningEntry;
    const after = stamped[i];
    const citedMoved = after.cited !== before.cited || after.citedCount !== before.citedCount;
    const usedMoved = after.used !== before.used || after.usedCount !== before.usedCount;
    if (!citedMoved && !usedMoved) continue;
    const stamp: CitationStamp = {};
    if (citedMoved) {
      stamp.cited = after.cited;
      stamp.citedCount = after.citedCount;
    }
    if (usedMoved) {
      stamp.used = after.used;
      stamp.usedCount = after.usedCount;
    }
    out.set(after.id, stamp);
  }
  return out;
}

/** Edit only changed `cited`/`cited_count` lines in raw YAML; stringifying reflows unrelated entries.
 * Missing ids are no-ops, permitting shard scans without an index. Add absent `cited_count` after `cited`. */
interface EntryBlockLocation {
  start: number;
  end: number;
  block: string;
}

/** Locate ONE entry's block, from its `- id: <id>` header to the next. Shared by the write and the
 *  baseline compare, so both agree byte for byte on where one entry ends. */
function locateEntryBlock(text: string, id: string): EntryBlockLocation | undefined {
  const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const startRe = new RegExp(`^- id: ${escapedId}\\s*$`, "m");
  const startMatch = startRe.exec(text);
  if (!startMatch) return undefined; // id not in this shard
  const start = startMatch.index;
  const afterHeader = start + startMatch[0].length;
  const rest = text.slice(afterHeader);
  const nextMatch = /^- id: /m.exec(rest);
  const end = nextMatch ? afterHeader + nextMatch.index : text.length;
  return { start, end, block: text.slice(start, end) };
}

/** W1-T1267: read-only counterpart to {@link locateEntryBlock}. Used to CAPTURE a baseline and to
 *  read the FRESH block it is compared to; never to write. */
export function extractEntryBlock(text: string, id: string): string | undefined {
  return locateEntryBlock(text, id)?.block;
}

/** Write ONE date/count pair (`cited`/`cited_count` or, W1-T2760, `used`/`used_count`) into `block`
 *  — the single text-surgery move {@link stampCitationInShardText} now applies to either half,
 *  parameterised by key name so the two stay byte-for-byte identical in shape. */
function stampDateCountPair(block: string, dateKey: string, date: string, countKey: string, count: number): string {
  const dateLine = `  ${dateKey}: "${date}"`;
  const countLine = `  ${countKey}: ${count}`;
  const dateLineRe = new RegExp(`^  ${dateKey}:.*$`, "m");
  const countLineRe = new RegExp(`^  ${countKey}:.*$`, "m");
  if (dateLineRe.test(block)) {
    block = block.replace(dateLineRe, dateLine);
  } else {
    // No prior date line — append before the block's trailing whitespace, the same "no anchor to
    // replace" fallback learnings-assert-check.mjs's quarantineEntryInText uses.
    const trailingWs = /\s*$/.exec(block)?.[0] ?? "";
    block = `${block.slice(0, block.length - trailingWs.length)}\n${dateLine}${trailingWs}`;
  }
  if (countLineRe.test(block)) {
    block = block.replace(countLineRe, countLine);
  } else {
    block = block.replace(dateLine, `${dateLine}\n${countLine}`);
  }
  return block;
}

/** Stamp raw YAML evidence halves independently: cited/cited_count (injected), used/used_count
 * (used; W1-T2760). Preserve unstamped halves, as {@link stampCitations} does in memory. */
export function stampCitationInShardText(text: string, id: string, stamp: CitationStamp): string {
  const loc = locateEntryBlock(text, id);
  if (!loc) return text; // id not in this shard — no-op
  const { start, end } = loc;
  let block = loc.block;
  if (stamp.cited !== undefined && stamp.citedCount !== undefined) {
    block = stampDateCountPair(block, "cited", stamp.cited, "cited_count", stamp.citedCount);
  }
  if (stamp.used !== undefined && stamp.usedCount !== undefined) {
    block = stampDateCountPair(block, "used", stamp.used, "used_count", stamp.usedCount);
  }
  return text.slice(0, start) + block + text.slice(end);
}

const CITATION_STAMP_COMMIT_MESSAGE = "chore(learnings): stamp measured citation evidence (W1-T1248)";

/** W1-T1267: read, for each id, the RAW block as it stands RIGHT NOW — the block the decision was
 *  made against. Callers invoke this immediately after computing `changed`, so it is the plan-time
 *  baseline the write phase compares a FRESH read against. */
export function captureCitationBaselines(learningsDir: string, ids: Iterable<string>): Map<string, string> {
  const remaining = new Set(ids);
  const out = new Map<string, string>();
  if (remaining.size === 0) return out;
  let filenames: string[];
  try {
    filenames = fsMarker
      .readdirSync(learningsDir)
      .filter((f) => f.endsWith(".yaml"))
      .sort();
  } catch {
    return out; // no corpus directory — no baselines to capture
  }
  for (const filename of filenames) {
    if (remaining.size === 0) break;
    let text: string;
    try {
      text = fsMarker.readFileSync(join(learningsDir, filename), "utf8");
    } catch {
      continue;
    }
    for (const id of remaining) {
      const block = extractEntryBlock(text, id);
      if (block !== undefined) {
        out.set(id, block);
        remaining.delete(id);
      }
    }
  }
  return out;
}

/** One entry's baseline-vs-fresh mismatch (design iii): named so an operator reading the ledger
 *  row can tell a lifecycle flip from a hand-edited fact without opening the shard. */
export interface CitationBaselineRefusal {
  id: string;
  /** The YAML key of the first line that differs (e.g. `"lifecycle"`), or `"block"` when the
   *  block's line count itself changed rather than any one line's content. */
  field: string;
  before: string;
  after: string;
}

// W1-T2760: `used`/`used_count` joins the two lines this stamping pass owns, so a baseline compare
// ignores them exactly as it already ignores `cited`/`cited_count`.
const CITATION_STAMP_LINE_RE = /^ {2}(cited|cited_count|used|used_count):.*$/;

/** Strip the two lines {@link stampCitationInShardText} owns: a baseline-vs-fresh compare must
 *  judge everything ELSE about the entry, never the fields this pass is about to write. */
function withoutCitationStampLines(block: string): string[] {
  return block.split("\n").filter((line) => !CITATION_STAMP_LINE_RE.test(line));
}

/** W1-T1267: compare the block the decision was made against with a FRESH read of the same id.
 *  `undefined` when nothing outside `cited`/`cited_count` moved; otherwise it names the id, the
 *  first differing field and both values, never merely "entry changed". */
export function compareCitationBaseline(id: string, baseline: string, fresh: string | undefined): CitationBaselineRefusal | undefined {
  const beforeLines = withoutCitationStampLines(baseline);
  const afterLines = fresh === undefined ? [] : withoutCitationStampLines(fresh);
  if (beforeLines.join("\n") === afterLines.join("\n")) return undefined;
  const max = Math.max(beforeLines.length, afterLines.length);
  for (let i = 0; i < max; i++) {
    const b = beforeLines[i] ?? "";
    const a = afterLines[i] ?? "";
    if (b !== a) {
      const field = (b.match(/^\s*([\w-]+):/) ?? a.match(/^\s*([\w-]+):/))?.[1] ?? "block";
      return { id, field, before: b.trim() || "(absent)", after: a.trim() || "(absent)" };
    }
  }
  // Every compared line matched, though the loop above would already have returned on the first
  // length divergence — a defined fallback, never treating a real mismatch as "no change".
  return { id, field: "block", before: "(present)", after: "(missing)" };
}

/** W1-T1267: memoize one fetch, then read `origin/main:<relPath>` blobs, never stale cut-time files.
 * No remote/network/path resolves to undefined (best-effort, no signal), avoiding false refusals. */
function defaultFreshShardTextReader(worktreePath: string): (relPath: string) => string | undefined {
  let fetchAttempted = false;
  let fetchOk = false;
  return (relPath: string): string | undefined => {
    if (!fetchAttempted) {
      fetchAttempted = true;
      try {
        hostWorktreeGit(worktreePath, ["fetch", "--quiet", "origin", "main"]);
        fetchOk = true;
      } catch {
        fetchOk = false;
      }
    }
    if (!fetchOk) return undefined;
    try {
      return hostWorktreeGit(worktreePath, ["show", `origin/main:${relPath}`]);
    } catch {
      return undefined; // e.g. a brand-new shard not yet on origin/main
    }
  };
}

export interface StampCitationsAndCommitResult {
  committed: boolean;
  /** Ids actually written to a shard this pass. An id absent from every shard — a stale or
   *  renamed one — is silently skipped: the corpus on disk is the truth, not the evidence map. */
  stampedIds: string[];
  /** W1-T1267: ids whose baseline (design ii) no longer matches a fresh read of `origin/main` —
   *  refused this pass, never retried (design iv). Always present, empty when nothing refused. */
  refused: CitationBaselineRefusal[];
  /** `git show` of the new commit (patch + stat) — omitted when `committed` is false. */
  diff?: string;
}

/** Stamp changed shards, stage them, and commit only a nonempty stage; no derived plan index.
 * Never add/drop entries or touch lifecycle; an empty map short-circuits before disk/git.
 * W1-T1267: re-read baselined ids and refuse only that id for this cycle if non-evidence text moved;
 * never retry it or block other ids. */
export function stampCitationsAndCommit(opts: {
  worktreePath: string;
  /** Absolute path, typically `join(worktreePath, "learnings")`. */
  learningsDir: string;
  changed: Map<string, CitationStamp>;
  commitMessage?: string;
  /** Per-id baseline block (design ii), from {@link captureCitationBaselines}. */
  baselines?: Map<string, string>;
  /** Injectable so a test can simulate a mid-pass mutation with no real `origin` remote.
   *  Default: {@link defaultFreshShardTextReader}. */
  readFreshShardText?: (relPath: string) => string | undefined;
}): StampCitationsAndCommitResult {
  if (opts.changed.size === 0) return { committed: false, stampedIds: [], refused: [] };
  let filenames: string[];
  try {
    filenames = fsMarker
      .readdirSync(opts.learningsDir)
      .filter((f) => f.endsWith(".yaml"))
      .sort();
  } catch {
    return { committed: false, stampedIds: [], refused: [] }; // no corpus directory — nothing to stamp
  }
  const readFresh = opts.readFreshShardText ?? defaultFreshShardTextReader(opts.worktreePath);
  const stampedIds = new Set<string>();
  const refused: CitationBaselineRefusal[] = [];
  const touchedRelPaths: string[] = [];
  for (const filename of filenames) {
    const path = join(opts.learningsDir, filename);
    const relPath = relative(opts.worktreePath, path);
    const before = fsMarker.readFileSync(path, "utf8");
    let after = before;
    let fresh: string | undefined;
    let freshLoaded = false;
    for (const [id, stamp] of opts.changed) {
      if (extractEntryBlock(before, id) === undefined) continue; // id not in this shard
      const baseline = opts.baselines?.get(id);
      if (baseline !== undefined) {
        if (!freshLoaded) {
          fresh = readFresh(relPath);
          freshLoaded = true;
        }
        if (fresh !== undefined) {
          // A real fresh read is a genuine signal either way. `fresh === undefined` — no remote,
          // offline, shard not yet on origin/main — is no signal, so stamp as if no baseline.
          const mismatch = compareCitationBaseline(id, baseline, extractEntryBlock(fresh, id));
          if (mismatch) {
            refused.push(mismatch);
            continue;
          }
        }
      }
      const next = stampCitationInShardText(after, id, stamp);
      if (next !== after) {
        after = next;
        stampedIds.add(id);
      }
    }
    if (after !== before) {
      fsMarker.writeFileSync(path, after, "utf8");
      touchedRelPaths.push(relPath);
    }
  }
  if (touchedRelPaths.length === 0) return { committed: false, stampedIds: [...stampedIds], refused };
  // W1-T6122: the Architect worker wrote this worktree, so every git call below is the leaf's.
  hostWorktreeGit(opts.worktreePath, ["add", ...touchedRelPaths]);
  try {
    hostWorktreeGit(opts.worktreePath, ["diff", "--cached", "--quiet"]);
    // exit 0 ⇒ nothing staged ⇒ content is unchanged from HEAD; nothing to commit.
    return { committed: false, stampedIds: [...stampedIds], refused };
  } catch {
    // non-zero ⇒ staged changes exist ⇒ commit them as their own, clearly-labeled commit.
    hostWorktreeGit(opts.worktreePath, ["commit", "-m", opts.commitMessage ?? CITATION_STAMP_COMMIT_MESSAGE]);
    const diff = hostWorktreeGit(opts.worktreePath, ["show", "--stat=200", "-p", "HEAD"], { maxBuffer: 1 << 24 });
    return { committed: true, stampedIds: [...stampedIds], refused, diff };
  }
}

// ── The retro marker (state/last-retro.json) ──────────────────────────────

export interface RetroMarker {
  ts: string;
  learnings_count: number;
  runs_seen: number;
  /** W1-T89/P18: this cycle's `mast.byCategory`, carried forward so the NEXT retro shows a trend.
   *  Backward-compatible: a marker written before this field yields no trend, never a failure. */
  mast_category_counts?: Record<string, number>;
  guard_zero_streak?: Record<string, number>;
}

/** Thrown by {@link loadMarker} when state/last-retro.json EXISTS but fails to parse. DISTINCT
 *  from genuinely absent, the only legitimate first-ever-retro signal: a corrupt marker collapsed
 *  into "no marker" replays the consumed run window and double-counts SHIPPED and learnings. */
export class MarkerCorruptError extends Error {
  readonly markerPath: string;
  constructor(path: string, cause: unknown) {
    super(
      `retro marker at ${path} exists but is not parseable JSON (${String((cause as Error)?.message ?? cause)})` +
        " -- refusing to treat a corrupt marker as first-ever-retro (that would reprocess the whole" +
        " already-consumed run window and double-count SHIPPED/learnings); fix or remove it manually",
    );
    this.name = "MarkerCorruptError";
    this.markerPath = path;
  }
}

/** Load the last-retro marker.
 *   - Absent (ENOENT)      -> undefined, the ONLY legitimate first-ever-retro signal.
 *   - Present, unparseable -> throws {@link MarkerCorruptError}. NEVER undefined.
 *   - Present, parseable   -> the RetroMarker. */
export function loadMarker(path: string): RetroMarker | undefined {
  let raw: string;
  try {
    raw = fsMarker.readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw e;
  }
  try {
    return JSON.parse(raw) as RetroMarker;
  } catch (e) {
    throw new MarkerCorruptError(path, e);
  }
}

/** The three states `resolveMarkerForGather` distinguishes for a retro caller. */
export type MarkerResolution =
  | { kind: "absent" }
  | { kind: "corrupt"; error: MarkerCorruptError }
  | { kind: "ok"; marker: RetroMarker };

/** Branch on `.kind`: absent alone widens to full history; corrupt aborts to prevent consumed-window
 * reprocessing/double counts; ok scopes `sinceTs` to marker.ts. Never collapse to marker | undefined. */
export function resolveMarkerForGather(path: string): MarkerResolution {
  try {
    const marker = loadMarker(path);
    return marker === undefined ? { kind: "absent" } : { kind: "ok", marker };
  } catch (e) {
    if (e instanceof MarkerCorruptError) return { kind: "corrupt", error: e };
    throw e;
  }
}

/** Save the marker as ONE atomic unit: staged into a same-directory temp file, then swapped in
 *  with a single `renameSync`. A plain `writeFileSync` would let {@link loadMarker} observe a torn
 *  file mid-write, and that torn read was once misread as first-ever-retro. */
export function saveMarker(path: string, marker: RetroMarker): void {
  fsMarker.mkdirSync(dirname(path), { recursive: true });
  const tmpPath = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const buf = Buffer.from(JSON.stringify(marker, null, 2) + "\n", "utf8");
  const fd = fsMarker.openSync(tmpPath, "w");
  try {
    const written = fsMarker.writeSync(fd, buf, 0, buf.length);
    if (written !== buf.length) {
      throw new Error(`short write staging ${tmpPath} for ${path} (${written}/${buf.length} bytes)`);
    }
  } finally {
    fsMarker.closeSync(fd);
  }
  fsMarker.renameSync(tmpPath, path);
}

// ── W1-T160: retro cadence trigger + integrity gate ────────────────────────
//
// The retro runs on an OPERATOR today. This makes it a LOOP: a pure TRIGGER predicate the daemon's
// poll evaluates against the marker, plus an INTEGRITY GATE the unattended path enforces before it
// writes — the gather must credit the window's merges, or the retro refuses to write. The
// thresholds are POLICY DATA (Rule 2): a caller passes a different policy, never a source edit.

/** Policy-data default: fire once this many merges have landed since the marker. Overridable
 *  via {@link RetroTriggerPolicy} — never hardcode a literal at a call site. */
export const DEFAULT_RETRO_MERGES_THRESHOLD = 25;

/** Policy-data default: fire once this many days have elapsed since the marker, even with few
 *  merges — a staleness floor so the retro still runs on a quiet week. */
export const DEFAULT_RETRO_DAYS_THRESHOLD = 7;

/** Policy-as-data (Rule 2) for the retro cadence trigger — the same `?? DEFAULT` override shape
 *  daemon.ts's own headroom and backoff policy uses, not a bespoke pattern. */
export interface RetroTriggerPolicy {
  mergesThreshold: number;
  daysThreshold: number;
  /** W1-T2289 — OPTIONAL. Fire once this many unharvested candidates are pending: the retro's OWN
   *  input depth, unlike the two thresholds above, which describe the FLEET's shipped activity.
   *  Undefined reuses `mergesThreshold`; a distinct measured number belongs in policy.yaml. */
  followupsThreshold?: number;
}

export function defaultRetroTriggerPolicy(): RetroTriggerPolicy {
  return { mergesThreshold: DEFAULT_RETRO_MERGES_THRESHOLD, daysThreshold: DEFAULT_RETRO_DAYS_THRESHOLD };
}

export type RetroTriggerDecision =
  | { fire: false; mergesSinceMarker: number; daysSinceMarker: number; followupsPending?: number }
  | {
      fire: true;
      reason: "merges" | "days" | "followups";
      mergesSinceMarker: number;
      daysSinceMarker: number;
      followupsPending?: number;
    };

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Pure cadence trigger (W1-T160): merges OR elapsed days; absent marker gives infinite days.
 * Pending follow-ups add an independent signal (W1-T2289), defaulting to zero for old callers.
 * Reason precedence is merges, days, followups, so backlog never masks fleet activity. */
export function evaluateRetroTrigger(
  mergesSinceMarker: number,
  markerTs: string | undefined,
  now: Date,
  policy: RetroTriggerPolicy = defaultRetroTriggerPolicy(),
  followupsPending = 0,
): RetroTriggerDecision {
  const daysSinceMarker = markerTs === undefined ? Infinity : (now.getTime() - Date.parse(markerTs)) / MS_PER_DAY;
  if (mergesSinceMarker >= policy.mergesThreshold) {
    return { fire: true, reason: "merges", mergesSinceMarker, daysSinceMarker, followupsPending };
  }
  if (daysSinceMarker >= policy.daysThreshold) {
    return { fire: true, reason: "days", mergesSinceMarker, daysSinceMarker, followupsPending };
  }
  const followupsThreshold = policy.followupsThreshold ?? policy.mergesThreshold;
  if (followupsPending >= followupsThreshold) {
    return { fire: true, reason: "followups", mergesSinceMarker, daysSinceMarker, followupsPending };
  }
  return { fire: false, mergesSinceMarker, daysSinceMarker, followupsPending };
}

export interface RetroIntegrityResult {
  ok: boolean;
  /** Present iff `!ok` — the loud, human-readable reason the automated retro refused to write. */
  reason?: string;
}

/** Automated-only integrity gate (W1-T160): abort if the trigger saw merges but gather credits none.
 * Throttle, ownership rejection or outage may degrade the credit union; unattended runs fail closed.
 * Operator-run `rmd retro` remains human-watched. */
export function checkRetroIntegrity(priorMergesSinceMarker: number, gatherShippedCount: number): RetroIntegrityResult {
  if (priorMergesSinceMarker > 0 && gatherShippedCount === 0) {
    return {
      ok: false,
      reason:
        `retro integrity gate: the trigger observed ${priorMergesSinceMarker} merge(s) since the marker, ` +
        `but the gather credited 0 -- refusing to write (R8-class silent under-count, no human watching to catch it)`,
    };
  }
  return { ok: true };
}

// W1-T4664: unpublished retros retain the marker, so unchanged over-threshold counts refire.
// On 2026-09-25..28, 24/37 re-fired within an hour, each a 379-suite Opus attempt. PR #7579's
// flat state/last-retro-attempt.json fence gave failures 1 and 50 the same wait. Now double
// the wait per failed attempt in one marker cycle, with NO FIXED CEILING (design ii).
// Another threshold of merges opens an independent early exit; publication resets the cycle.

/** One recorded automated-retro attempt — what {@link evaluateRetroBackoff} reads back to decide
 *  whether a new attempt is due. `markerTs` is `null` (never `undefined`) for "no marker yet" so
 *  it round-trips through JSON and a same-cycle comparison is exact. */
export interface RetroAttemptRecord {
  retroAttemptAt: string;
  markerTs: string | null;
  /** `mergesSinceMarker` the trigger observed AT this attempt — the floor a LATER attempt's own
   *  count must clear, by a further `mergesThreshold`, for design (ii)'s merges-based exit. */
  mergesSinceMarker: number;
  /** Consecutive failed attempts in this SAME marker cycle, this one included. 1 for a first-ever
   *  attempt or the first attempt of a fresh cycle (the marker just moved). */
  streak: number;
}

/** Policy-data (Rule 2) for {@link evaluateRetroBackoff} — the SAME `?? DEFAULT` override shape
 *  every other retro-cadence policy in this file uses. */
export interface RetroBackoffPolicy {
  /** The 1st failure's wait, in ms — doubles per ADDITIONAL consecutive failure, no ceiling. */
  baseDelayMs: number;
  /** A further this-many-merges since the failed attempt also opens an early exit. */
  mergesThreshold: number;
}

/** Policy-data default: matches the pre-existing flat fence's 6h wait exactly, so a single
 *  failure behaves exactly as it always did — only a SECOND consecutive failure sees it grow. */
export function defaultRetroBackoffPolicy(): RetroBackoffPolicy {
  return { baseDelayMs: 6 * 60 * 60 * 1000, mergesThreshold: DEFAULT_RETRO_MERGES_THRESHOLD };
}

export type RetroBackoffDecision =
  | { eligible: true }
  | { eligible: false; streak: number; nextEligibleAt: string; mergesFloor: number; nextEligibleAtState?: never }
  | { eligible: false; streak: number; nextEligibleAt: null; mergesFloor: number; nextEligibleAtState: "outside-date-range" };

// ECMAScript TimeClip's representation limit, not a retry-policy ceiling:
// https://tc39.es/ecma262/2025/multipage/numbers-and-dates.html#sec-timeclip
const MAX_FORMATTABLE_DATE_MS = 8_640_000_000_000_000;

/** Pure retry decision (W1-T4664): no prior attempt or a changed marker starts a fresh cycle.
 * Otherwise, the streak's doubling delay OR additional-merges floor opens first; neither is capped.
 * Use current mergesSinceMarker, markerTs and now. */
export function evaluateRetroBackoff(
  lastAttempt: RetroAttemptRecord | undefined,
  mergesSinceMarker: number,
  markerTs: string | undefined,
  now: Date,
  policy: RetroBackoffPolicy = defaultRetroBackoffPolicy(),
): RetroBackoffDecision {
  if (lastAttempt === undefined || lastAttempt.markerTs !== (markerTs ?? null)) {
    return { eligible: true };
  }
  const delayMs = policy.baseDelayMs * Math.pow(2, Math.max(0, lastAttempt.streak - 1));
  const nextEligibleAtMs = Date.parse(lastAttempt.retroAttemptAt) + delayMs;
  const mergesFloor = lastAttempt.mergesSinceMarker + policy.mergesThreshold;
  if (now.getTime() >= nextEligibleAtMs || mergesSinceMarker >= mergesFloor) {
    return { eligible: true };
  }
  // The default six-hour delay reaches beyond Date at streak30 (and can overflow Number later).
  // Eligibility above still compares the ORIGINAL deadline and merge floor; never clamp it
  // to a fabricated date or let formatting turn a valid refusal into a trigger exception.
  if (Math.abs(nextEligibleAtMs) > MAX_FORMATTABLE_DATE_MS) {
    return { eligible: false, streak: lastAttempt.streak, nextEligibleAt: null, mergesFloor,
      nextEligibleAtState: "outside-date-range" };
  }
  return {
    eligible: false,
    streak: lastAttempt.streak,
    nextEligibleAt: msToIso(nextEligibleAtMs),
    mergesFloor,
  };
}

/** PURE (W1-T4664). The record {@link evaluateRetroBackoff} should be given NEXT, for an attempt
 *  starting at `at`. The streak continues (+1) inside the SAME marker cycle as `prior`; it resets
 *  to 1 whenever the marker moved (a publish) or there is no prior record — design (ii)'s
 *  "a published retro resets both," applied to the record a caller persists after this attempt. */
export function nextRetroAttemptRecord(
  prior: RetroAttemptRecord | undefined,
  at: Date,
  markerTs: string | undefined,
  mergesSinceMarker: number,
): RetroAttemptRecord {
  const sameCycle = prior !== undefined && prior.markerTs === (markerTs ?? null);
  return {
    retroAttemptAt: at.toISOString(),
    markerTs: markerTs ?? null,
    mergesSinceMarker,
    streak: sameCycle ? prior!.streak + 1 : 1,
  };
}

/** Load the last recorded automated-retro attempt. Absent, or damaged, both read as `undefined`
 *  (permits a retry — the marker still guards a real double-publish; this is a soft backoff
 *  fence, never a hard lock), mirroring {@link loadMarker}'s absent case but NOT its throw-on-
 *  corrupt one, since a torn attempt record must never stall a retro that would otherwise fire. */
export function loadRetroAttemptRecord(path: string): RetroAttemptRecord | undefined {
  let raw: string;
  try {
    raw = fsMarker.readFileSync(path, "utf8");
  } catch {
    // Deliberately erased, not rethrown: ENOENT ("no attempt yet") and any other read failure
    // both mean "nothing safely fences this tick" — a soft backoff fence must never itself
    // become the reason a retro that would otherwise fire gets stuck.
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<RetroAttemptRecord>;
    if (typeof parsed.retroAttemptAt !== "string") return undefined;
    return {
      retroAttemptAt: parsed.retroAttemptAt,
      markerTs: typeof parsed.markerTs === "string" ? parsed.markerTs : null,
      mergesSinceMarker: typeof parsed.mergesSinceMarker === "number" ? parsed.mergesSinceMarker : 0,
      streak: typeof parsed.streak === "number" && parsed.streak >= 1 ? parsed.streak : 1,
    };
  } catch {
    // Same reasoning as the read above: a torn/damaged attempt record permits a retry rather
    // than wedging the trigger forever on a file only this soft fence ever writes.
    return undefined;
  }
}

/** Save an attempt record as ONE atomic unit — same staged-temp-file-then-`renameSync` shape as
 *  {@link saveMarker}, for the same reason: a plain write could be observed torn mid-write. */
export function saveRetroAttemptRecord(path: string, record: RetroAttemptRecord): void {
  fsMarker.mkdirSync(dirname(path), { recursive: true });
  const tmpPath = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const buf = Buffer.from(JSON.stringify(record) + "\n", "utf8");
  const fd = fsMarker.openSync(tmpPath, "w");
  try {
    const written = fsMarker.writeSync(fd, buf, 0, buf.length);
    if (written !== buf.length) {
      throw new Error(`short write staging ${tmpPath} for ${path} (${written}/${buf.length} bytes)`);
    }
  } finally {
    fsMarker.closeSync(fd);
  }
  fsMarker.renameSync(tmpPath, path);
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

// ── docs/ORIENTATION.md — the Architect handoff doc (W1-T39) ──────────────
//
// A fresh Architect session should orient from ONE small doc, not re-derive state from a 900-line
// plan and a ledger. ORIENTATION.md states current state, the next runnable task and the never-do
// invariants. It is MAINTAINED BY `rmd retro`, never hand-edited, so it cannot go stale.

/** Normalise ONE physical line of a rule: drop the `**TITLE**` emphasis and squeeze whitespace.
 *  DELIBERATELY per-line — it never joins a line to its neighbour. */
function cleanRuleLine(s: string): string {
  return s.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
}

/** Keep rule line breaks and interior blanks; trim trailing blanks (W1-T2483).
 * Folding broke test/rule-15-16-filing-misattribution.test.ts's three-line citation window:
 * proximity belongs to the renderer. Evidence: docs/forensics/retro.md. */
function joinRuleLines(lines: string[]): string {
  const cleaned = lines.map(cleanRuleLine);
  while (cleaned.length > 0 && cleaned[cleaned.length - 1] === "") cleaned.pop();
  return cleaned.join("\n");
}

/** Extract the numbered "never-do" invariants from MASTER-PLAN.md's `## 12. Standing rules` — a
 *  pure text extraction, so ORIENTATION.md's list cannot drift from the source by hand-copy.
 *  Returns `[]` when the heading is not found: generation must not abort a retro over a rename. */
export function extractStandingRules(masterPlanMd: string): string[] {
  const lines = masterPlanMd.split("\n");
  const startIdx = lines.findIndex((l) => /^## 12\. Standing rules\s*$/.test(l));
  if (startIdx === -1) return [];
  let endIdx = lines.findIndex((l, i) => i > startIdx && /^## /.test(l));
  if (endIdx === -1) endIdx = lines.length;
  const section = lines.slice(startIdx + 1, endIdx);

  const rules: string[] = [];
  let current: string[] = [];
  const isRuleStart = (l: string) => /^\d+[A-Z]?\.\s+\S/.test(l);
  const isBullet = (l: string) => /^[-*]\s+\S/.test(l);
  const flush = (): void => {
    if (current.length > 0) rules.push(joinRuleLines(current));
    current = [];
  };
  for (const raw of section) {
    const line = raw.trim();
    if (isRuleStart(line)) {
      flush();
      current = [line];
    } else if (isBullet(line)) {
      // A markdown bullet is NOT a rule's wrapped continuation — it marks trailing prose after
      // the numbered list, and nothing past that list is a Standing rule.
      flush();
      break;
    } else if (current.length > 0) {
      // A continuation line — INCLUDING a blank one. Blanks before the first rule are still
      // ignored (nothing is open yet); inside a rule they are the paragraph breaks §12 writes.
      current.push(line);
    }
  }
  flush();
  return rules;
}

/** Everything {@link renderOrientation} needs to render docs/ORIENTATION.md. */
export interface OrientationInput {
  /** ISO timestamp of this retro run — injected by the caller (retro.ts is pure; it never calls Date itself). */
  generatedAt: string;
  /** The same deterministic gather the retro's plan-sync PR is built from. */
  gather: RetroGather;
  /** The next runnable task per the SAME DAG and GitHub-derived status `rmd drain` dispatches
   *  from; `undefined` when nothing is currently runnable. */
  nextTask?: Task;
  /** MASTER-PLAN §12 Standing rules, extracted via {@link extractStandingRules}. */
  standingRules: string[];
}

/** Render ONE standing rule as a markdown item that KEEPS its line breaks (W1-T2483): the first
 *  line carries the bullet, continuations are indented two spaces, and a blank line stays blank. */
function orientationBullet(rule: string): string[] {
  const [first, ...rest] = rule.split("\n");
  return [`- ${first}`, ...rest.map((l) => (l === "" ? "" : `  ${l}`))];
}

/** Render docs/ORIENTATION.md: current state, the next runnable task (matching `rmd drain`'s own
 *  pick) and the never-do invariants. Pure — the caller writes it to disk. */
export function renderOrientation(input: OrientationInput): string {
  const { gather, nextTask, standingRules } = input;
  const shippedLines = gather.shipped.length
    ? gather.shipped.map(
        (s) => `- ${s.taskId} → ${s.prUrl}${s.annotation ? ` (${s.annotation})` : ""}`,
      )
    : ["- (none since the last retro marker)"];
  const nextTaskBlock = nextTask
    ? [
        `**${nextTask.id}** — ${nextTask.title}`,
        "",
        `- risk: ${nextTask.risk ?? "medium"} · depends_on: ${nextTask.depends_on?.length ? nextTask.depends_on.join(", ") : "(none)"}`,
      ].join("\n")
    : "(none runnable right now — the DAG is exhausted, every remaining task is blocked/unmet, or awaits `verify: human`)";
  const invariantLines = standingRules.length
    ? standingRules.flatMap(orientationBullet)
    : ["- (none extracted — see MASTER-PLAN.md §12 Standing rules directly)"];

  return [
    "# ORIENTATION",
    "",
    `_MAINTAINED BY \`rmd retro\` — regenerated ${input.generatedAt}. Hand edits are overwritten on the` +
      " next retro; change MASTER-PLAN.md or plan/tasks.yaml instead, never this file directly._",
    "",
    "A fresh Architect session should be able to orient from THIS doc alone plus the plan index —",
    "not by re-deriving state from the full plan and ledger.",
    "",
    "## Current state",
    "",
    `${gather.totalRuns} run(s) since the last retro marker. Verdicts: ${JSON.stringify(gather.verdicts)}.`,
    "",
    "### Shipped since marker",
    ...shippedLines,
    "",
    "## Next runnable task",
    "",
    nextTaskBlock,
    "",
    "## Never-do invariants (MASTER-PLAN §12 Standing rules — extracted verbatim; §12 is authoritative)",
    "",
    ...invariantLines,
  ].join("\n");
}

// ── SHIPS-UNWIRED advisory floor — RETRO-TIME CONSUMER (W1-T322, design (iii)) ────────────

/** A backtick-quoted, function-shaped identifier a NET STATE sentence names — the retro-time
 *  mirror of review-time's `unwired_export`. DELIBERATELY NARROW, requiring an internal case
 *  transition or underscore, and silent about anything it cannot tell apart from prose. */
const BACKTICK_SYMBOL_RE = /`([a-zA-Z_][a-zA-Z0-9_]*)`/g;

function looksLikeSymbolName(name: string): boolean {
  return /[a-z][A-Z]|_/.test(name);
}

/** A short, human-legible window of `text` around `index` — whitespace collapsed and trimmed to
 *  roughly a sentence either side, never the whole paragraph-length NET STATE bullet. */
function snippetAround(text: string, index: number, radius = 140): string {
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + radius);
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

/** One NET STATE capability sentence naming a symbol {@link "./reachability.js".isExportReachable}
 *  reports as unreached — the retro-time `net_state_claim` reason code. */
export interface NetStateCapabilityAdvisory {
  symbol: string;
  file: string;
  snippet: string;
}

/** THE RETRO-TIME CONSUMER (W1-T322 design (iii)): the SAME reachability scan review-time uses,
 *  run over MASTER-PLAN's NET STATE prose instead of a diff. REPORTS, never REWRITES — editing
 *  MASTER-PLAN.md is out of scope. `checkoutDir` is the live tree, never a PR diff. */
export function netStateCapabilityAdvisories(netStateText: string, checkoutDir: string): NetStateCapabilityAdvisory[] {
  const out: NetStateCapabilityAdvisory[] = [];
  const seen = new Set<string>();
  for (const m of netStateText.matchAll(BACKTICK_SYMBOL_RE)) {
    const symbol = m[1];
    if (!looksLikeSymbolName(symbol) || seen.has(symbol)) continue;
    seen.add(symbol);
    const file = findExportDefinition(symbol, checkoutDir);
    if (!file) continue; // not a real export — silence, not a verdict
    if (isExportReachable(symbol, file, checkoutDir)) continue;
    out.push({ symbol, file, snippet: snippetAround(netStateText, m.index ?? 0) });
  }
  return out;
}

/** Render {@link netStateCapabilityAdvisories}'s findings — printed alongside the plan-health
 *  sweep and never blocking anything: this whole floor is advisory-only by design. */
export function renderNetStateUnwiredAdvisories(advisories: NetStateCapabilityAdvisory[]): string {
  if (advisories.length === 0) {
    return "## SHIPS-UNWIRED — NET STATE capability claims\n\nNo NET STATE claim names a symbol this scan finds unreached.";
  }
  return [
    "## SHIPS-UNWIRED — NET STATE capability claims (ADVISORY ONLY, W1-T322)",
    "",
    "Each line below names a MASTER-PLAN NET STATE capability sentence whose named symbol has no",
    "caller this scan can find — never a verdict on the claim's truth, only a pointer to re-check it:",
    "",
    ...advisories.map((a) => `- \`${a.symbol}\` (${a.file}) — "${a.snippet}"`),
  ].join("\n");
}

// ── PLAN-STATE TRUTH RUNG (W1-T410, split from W1-T392) ────────────────────
//
// Re-derives every task id MASTER-PLAN.md asserts UNBUILT against the merge resolver the retro
// gather already holds. No new network call, no new gateway.
//
// THE EXTRACTOR MUST BIND THE ASSERTION TO ITS SUBJECT (design (i)). A LINE-scoped extractor is
// refuted by measurement: one measured line carries five task ids that are sibling REJECTION
// COUNTS, not the unbuilt subject, which sits past an em-dash. A CLAUSE-scoped extractor reads it
// correctly and yields zero. Why, with the line verbatim: docs/forensics/retro.md.

/** One `not-shipped` phrase this rung recognises. No `g` flag: every use is a single-shot
 *  `.test()`, so global-flag `lastIndex` state can never leak between calls. */
const NOT_SHIPPED_PHRASE_RE = /not shipped|unbuilt|did not ship/i;

/** A task id in full (`W1-T149`) or bare (`T342`) form. `g`-flagged but consumed only via
 *  `String.prototype.match`, which resets `lastIndex` on every call, so reuse is safe. */
const TASK_ID_RE = /\b(?:W\d+-T\d+|T\d+)\b/g;

/** A proposal id (`P29`, `P29(i)`) — deliberately NOT `g`-flagged, because a `g`-flagged regex
 *  under repeated `.test()` carries `lastIndex` and silently alternates match and no-match.
 *  Presence only: this rung reports the SKIPPED COUNT rather than resolving the proposal. */
const PROPOSAL_ID_RE = /\bP\d+[A-Za-z]?(?:\([ivxlc]+\))?/i;

/** Strong clause delimiters this prose actually uses to separate an unbuilt phrase's subject from
 *  unrelated data. Narrow by design: splitting on an en-dash or comma would sever an assertion. */
const CLAUSE_SPLIT_RE = /[—;]/;

/** A bare `T\d+` is shorthand for `W1-T\d+` throughout this corpus (every measured occurrence
 *  — see the module doc above); a full `W\d+-T…` id is returned unchanged. */
function normalizeAssertedTaskId(raw: string): string {
  return /^W\d+-/.test(raw) ? raw : `W1-${raw}`;
}

/** {@link extractAssertedUnbuiltTaskIds}'s result: the bound task ids; how many phrase-bearing
 *  lines were examined (the size of the set examined); and how many bound a proposal id. */
export interface AssertedUnbuiltExtraction {
  ids: string[];
  examinedLines: number;
  proposalOnlyLines: number;
}

/** Extract every task id MASTER-PLAN.md prose ASSERTS unbuilt, bound to its subject by clause
 *  scoping — see the section doc for why a line-scoped extractor is measurably wrong. A clause
 *  carrying a PROPOSAL id but no task id is counted, never dropped and never resolved. */
export function extractAssertedUnbuiltTaskIds(masterPlanMd: string): AssertedUnbuiltExtraction {
  const ids = new Set<string>();
  let examinedLines = 0;
  let proposalOnlyLines = 0;
  for (const line of masterPlanMd.split("\n")) {
    if (!NOT_SHIPPED_PHRASE_RE.test(line)) continue;
    examinedLines++;
    let boundTaskId = false;
    let boundProposalOnly = false;
    for (const clause of line.split(CLAUSE_SPLIT_RE)) {
      if (!NOT_SHIPPED_PHRASE_RE.test(clause)) continue;
      const taskMatches = clause.match(TASK_ID_RE) ?? [];
      if (taskMatches.length > 0) {
        for (const m of taskMatches) ids.add(normalizeAssertedTaskId(m));
        boundTaskId = true;
        continue;
      }
      if (PROPOSAL_ID_RE.test(clause)) boundProposalOnly = true;
    }
    if (!boundTaskId && boundProposalOnly) proposalOnlyLines++;
  }
  return { ids: [...ids], examinedLines, proposalOnlyLines };
}

/** What the merge resolver the gather already holds reports for one task id, as a plain function
 *  so this rung stays keyed by raw STRING id: a prose-extracted id may resolve to no plan task.
 *  `undefined` means "the resolver has no opinion", never "unmerged". */
export type PlanStateTruthResolver = (taskId: string) => { merged: boolean; prUrl?: string } | undefined;

/** One task id the plan asserts unbuilt while the resolver reports it merged — design (v):
 *  "name the false claim, not the count". */
export interface PlanStateTruthFinding {
  taskId: string;
  prUrl?: string;
}

/** Plan-truth states (design (iii), (vi), (vii)): unavailable has no resolver; unexamined failed
 * its positive control; clean resolved extracted ids as unmerged; findings reports merged ids
 * asserted unbuilt. Findings block and outrank plan-health because they decide kick order. */
export type PlanStateTruthReport =
  | { kind: "unavailable" }
  | { kind: "unexamined"; reason: string; examinedLines: number; proposalOnlyLines: number }
  | { kind: "clean"; examinedLines: number; proposalOnlyLines: number; idsChecked: number }
  | {
      kind: "findings";
      findings: PlanStateTruthFinding[];
      examinedLines: number;
      proposalOnlyLines: number;
      idsChecked: number;
    };

/** W1-T410: resolve asserted-unbuilt task ids with gather's existing merge resolver.
 * No resolver means unavailable. Empty extraction or wholly unresolved ids blocks as unexamined
 * (design (iii)); proposal-only subjects instead count as proposalOnlyLines on a clean report. */
export function planStateTruthRung(masterPlanMd: string, resolve?: PlanStateTruthResolver): PlanStateTruthReport {
  if (!resolve) return { kind: "unavailable" };
  const { ids, examinedLines, proposalOnlyLines } = extractAssertedUnbuiltTaskIds(masterPlanMd);
  if (ids.length === 0) {
    return {
      kind: "unexamined",
      reason: `extraction yielded zero task ids across ${examinedLines} not-shipped-phrase-bearing line(s)`,
      examinedLines,
      proposalOnlyLines,
    };
  }
  const findings: PlanStateTruthFinding[] = [];
  let idsChecked = 0;
  for (const id of ids) {
    const resolution = resolve(id);
    if (!resolution) continue; // the resolver has no opinion on this id — not "unmerged"
    idsChecked++;
    if (resolution.merged) findings.push({ taskId: id, prUrl: resolution.prUrl });
  }
  if (idsChecked === 0) {
    return {
      kind: "unexamined",
      reason: `extracted ${ids.length} asserted-unbuilt id(s) but none resolved through the merge resolver at all`,
      examinedLines,
      proposalOnlyLines,
    };
  }
  if (findings.length > 0) return { kind: "findings", findings, examinedLines, proposalOnlyLines, idsChecked };
  return { kind: "clean", examinedLines, proposalOnlyLines, idsChecked };
}

/** Render {@link planStateTruthRung}'s report — four states, rendered distinctly. Printed ahead of
 *  the plan-health sweep: a contradiction here outranks that advisory floor. */
export function renderPlanStateTruth(report: PlanStateTruthReport): string {
  const header = "## Plan-state truth rung — MASTER-PLAN unbuilt assertions vs. merge state (W1-T410)";
  if (report.kind === "unavailable") {
    return `${header}\n\nUNAVAILABLE — no merge resolver in hand this run; the rung did not scan. Distinct from a clean result: this run is not vouching for MASTER-PLAN's unbuilt assertions at all.`;
  }
  const scanned = `(examined ${report.examinedLines} not-shipped-phrase-bearing line(s); ${report.proposalOnlyLines} proposal-subject line(s) skipped — proposal-subject assertions are outside this rung's reach, reported here rather than silently dropped)`;
  if (report.kind === "unexamined") {
    return `${header}\n\nUNEXAMINED — ${report.reason} ${scanned}. Treat as a scan failure, never as a clean result.`;
  }
  if (report.kind === "clean") {
    return `${header}\n\nNo contradiction: ${report.idsChecked} asserted-unbuilt id(s) resolved through the merge resolver, all still unmerged, agreeing with the plan's assertion ${scanned}.`;
  }
  return [
    header,
    "",
    `BLOCKING — the plan asserts ${report.findings.length} id(s) unbuilt that the merge resolver reports MERGED (this outranks the plan-health sweep below for KICK ORDER purposes — design (iv)):`,
    "",
    ...report.findings.map(
      (f) =>
        `- ${f.taskId}: MASTER-PLAN asserts UNBUILT, the merge resolver reports MERGED${f.prUrl ? ` via ${f.prUrl}` : " (no PR url on record)"}`,
    ),
    "",
    scanned,
  ].join("\n");
}

/** {@link planCoherenceRung}'s result — MIRRORS {@link PlanStateTruthReport}'s shape rather than
 *  inventing a second vocabulary. DELIBERATELY NO `unavailable` state: this rung reads no gateway.
 *  The one way it can fail to scan is an unlistable `plan/tasks.d/`, which is `unexamined`. */
/** What the caller found trying to ASSEMBLE the corpus. A discriminated union rather than
 *  `T[] | { reason }`, because `Array.isArray` does not narrow a `readonly T[] | object`. */
export type PlanCoherenceShardListing =
  | { ok: true; entries: readonly PlanCoherenceShardEntry[] }
  | { ok: false; reason: string };

export type PlanCoherenceReport =
  | { kind: "unexamined"; reason: string }
  | { kind: "clean"; shardsExamined: number; monolithRecordsExamined: number }
  | {
      kind: "findings";
      findings: PlanCoherenceFinding[];
      shardsExamined: number;
      monolithRecordsExamined: number;
    };

/** W1-T2642: compare task existence in plan/tasks.yaml and plan/tasks.d/*.yaml each cycle.
 * A failed corpus assembly (`shards.ok: false`) renders unexamined, never clean (P48).
 * A not-yet-existing shard directory remains a compatible zero-shard corpus (W1-T410 shape). */
export function planCoherenceRung(
  monolith: { path: string; text: string },
  shards: PlanCoherenceShardListing,
): PlanCoherenceReport {
  if (!shards.ok) {
    return { kind: "unexamined", reason: `the plan corpus could not be assembled: ${shards.reason}` };
  }
  let scan;
  try {
    scan = scanPlanCoherence(monolith, shards.entries);
  } catch (e) {
    // A blob that is not a parseable task list throws `PlanError`. THE MODULE STAYS STRICT AND THE
    // RUNG DEGRADES: report `unexamined` with the parser's message, never a `clean` (P48).
    return { kind: "unexamined", reason: `the plan corpus could not be parsed: ${String((e as Error)?.message ?? e)}` };
  }
  const counts = { shardsExamined: scan.shardsExamined, monolithRecordsExamined: scan.monolithRecordsExamined };
  if (scan.findings.length === 0) return { kind: "clean", ...counts };
  return { kind: "findings", findings: scan.findings, ...counts };
}

/** One {@link PlanCoherenceFinding} rendered as a single markdown bullet — one clause per
 *  finding kind, naming both disagreeing values and the path(s) involved. */
function renderPlanCoherenceFinding(f: PlanCoherenceFinding): string {
  switch (f.kind) {
    case "filename-id-mismatch":
      return `- ${f.path}: filename id "${f.filenameId}" disagrees with the record id inside it, "${f.recordId}"`;
    case "filing-count":
      return `- ${f.path}: holds ${f.recordCount} task record(s) (${f.recordIds.join(", ") || "none"}), expected exactly 1`;
    case "unparseable-path":
      return `- ${f.path}: does not match the plan/tasks.d/<id>-<slug>.yaml convention shardSlugFromPath expects — invisible to the duplicate-title corpus and every git log --grep recipe`;
    case "cross-file-duplicate":
      return `- ${f.id}: held by BOTH ${f.firstPath} and ${f.secondPath}`;
  }
}

/** Render {@link planCoherenceRung}'s report — three states, rendered distinctly. NEVER A BARE
 *  ZERO (P48): a clean corpus states the counts it examined. */
export function renderPlanCoherence(report: PlanCoherenceReport): string {
  const header = "## Plan-coherence rung — filename id vs. record id, one-task-per-file (W1-T2642)";
  if (report.kind === "unexamined") {
    return `${header}\n\nUNEXAMINED — ${report.reason}. Treat as a scan failure, never as a clean result.`;
  }
  const scanned = `${report.shardsExamined} shard(s) and ${report.monolithRecordsExamined} monolith record(s) examined`;
  if (report.kind === "clean") {
    return `${header}\n\nNo disagreements: ${scanned}, zero filename/record-id or one-task-per-file disagreements.`;
  }
  return [
    header,
    "",
    `${report.findings.length} disagreement(s) found (${scanned}):`,
    "",
    ...report.findings.map(renderPlanCoherenceFinding),
  ].join("\n");
}


// Retro publication escalation (W1-T2988): failed publication must retain the marker so runs
// remain unconsumed. On 2026-09-06 the marker was frozen at 2026-09-03T02:24:39: 172
// retro.triggered, ZERO retro.done, ~49 minutes burned per subprocess. Report repeated failure
// once per episode with its exit class. This is NOT a retry cap: return failures and keep firing.

/** How long one publication-failure EPISODE lasts. A second escalation inside this window is
 *  suppressed, so a daemon restart mid-episode cannot re-open the same needs-human issue — the
 *  identical guard {@link DISK_HEADROOM_EPISODE_MS} exists for in run-task.ts. */
export const RETRO_PUBLICATION_EPISODE_MS = 6 * 60 * 60 * 1000;

/** PRIMARY CONTROL: escalate after TWO failures in an episode (W1-T2988).
 * One may be transient; two indicate a pattern the retro cannot repair. No other mechanism
 * notices a stuck retro, so raising this threshold silences its only signal. */
export const RETRO_PUBLICATION_STRIKE_CAP = 2;

/** The only two fields this decision reads. Deliberately STRUCTURAL rather than `LedgerLine`: the
 *  shipped reader (status.ts's `readLedgerLines`) returns `Record<string, unknown>[]`, and widening
 *  to that shape here is what lets the real reader be injected without a cast at the call site. */
export interface RetroLedgerRowView {
  readonly step?: unknown;
  readonly ts?: unknown;
}

/** What {@link decideRetroPublicationEscalation} concluded, and why — the reason travels with the
 *  decision so the caller never re-derives it and the two cannot disagree. */
export interface RetroPublicationEscalationDecision {
  escalate: boolean;
  strikes: number;
  reason: string;
}

/**
 * PURE. Given the ledger rows and the current instant, decide whether a repeated publication
 * failure has earned an escalation. Reads two steps and nothing else: `retro.preflight_failed`
 * (the strikes) and `retro.publication.escalated` (the episode dedup).
 */
export function decideRetroPublicationEscalation(
  lines: readonly RetroLedgerRowView[],
  nowMs: number,
  opts: { episodeMs?: number; strikeCap?: number } = {},
): RetroPublicationEscalationDecision {
  const episodeMs = opts.episodeMs ?? RETRO_PUBLICATION_EPISODE_MS;
  const strikeCap = opts.strikeCap ?? RETRO_PUBLICATION_STRIKE_CAP;
  const inEpisode = (l: RetroLedgerRowView): boolean => {
    const ms = Date.parse(String((l as { ts?: unknown }).ts ?? ""));
    return Number.isFinite(ms) && nowMs - ms <= episodeMs && nowMs - ms >= 0;
  };
  const alreadyEscalated = lines.some((l) => l.step === "retro.publication.escalated" && inEpisode(l));
  const strikes = lines.filter((l) => l.step === "retro.preflight_failed" && inEpisode(l)).length;
  if (alreadyEscalated) {
    return { escalate: false, strikes, reason: "an escalation for this episode is already open" };
  }
  if (strikes < strikeCap) {
    return {
      escalate: false,
      strikes,
      reason: `${strikes} failure(s) in this episode is below the strike cap of ${strikeCap}`,
    };
  }
  return {
    escalate: true,
    strikes,
    reason: `${strikes} consecutive publication failures in one episode, at or above the strike cap of ${strikeCap}`,
  };
}

/** Context {@link escalateRetroPublicationFailure} needs. `issues` is injected so the decision and
 *  the ledger write are testable with no network. */
export interface RetroPublicationEscalationCtx {
  owner: string;
  repo: string;
  ledgerPath: string;
  runId: string;
  /** Absent: the real `gh` gateway for `owner/repo`, as every other run-task.ts escalation builds it. Before this
   *  default the only production caller passed none, so `tryEscalate` read `listOpen` off `undefined` and every
   *  retro publication escalation landed as `escalation.failed` with `delivered: false`. */
  issues?: Parameters<typeof tryEscalate>[1]["issues"];
  /** The raw `gh` stand-in for that default gateway (`ghIssueGateway`'s own `opts.exec`); tests only. */
  ghExec?: (args: string[]) => string;
  episodeMs?: number;
  strikeCap?: number;
  nowMs?: number;
  /** REQUIRED, and injected rather than imported: the reader lives in status.ts, and importing that
   *  here would pull the console's whole read model into the retro module for one function. The
   *  caller already holds it (run-task.ts), so it passes it in and this module stays cycle-free. */
  readLedger: (path: string) => readonly RetroLedgerRowView[];
}

/**
 * Escalate a REPEATED retro publication failure once per episode. Returns the decision so a caller
 * (and a test) can see why nothing was raised. NEVER touches the marker — the marker stays frozen
 * on failure by design, and advancing it here would discard the runs the retro exists to read.
 */
/** One `failing_tests`/`cancelled_tests` ledger field, read back as a bounded list of names.
 *  Tolerates the array form, the comma-joined string form and absence, because a row written by an
 *  older harness carries whichever of those it carried. */
function namedTestList(raw: unknown): string[] {
  return (Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? raw.split(",") : [])
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, 8);
}

export function escalateRetroPublicationFailure(
  info: { attempts: number },
  ctx: RetroPublicationEscalationCtx,
): RetroPublicationEscalationDecision {
  const nowMs = ctx.nowMs ?? Date.now();
  const lines = ctx.readLedger(ctx.ledgerPath);
  const decision = decideRetroPublicationEscalation(lines, nowMs, {
    episodeMs: ctx.episodeMs,
    strikeCap: ctx.strikeCap,
  });
  if (!decision.escalate) return decision;
  // The exit class and failing tests come from the NEWEST retro.preflight_failed row rather than
  // from the caller: RetroPrepublishResult carries neither (retro-preflight.ts), and the row is the
  // same source of truth the notice sends the reader to. No new plumbing, and they cannot disagree.
  const newestFailure = lines.filter((l) => l.step === "retro.preflight_failed").pop() as
    | (RetroLedgerRowView & {
        exit_class?: unknown;
        failing_tests?: unknown;
        cancelled_tests?: unknown;
        has_summary?: unknown;
      })
    | undefined;
  const exitClass = typeof newestFailure?.exit_class === "string" ? newestFailure.exit_class : undefined;
  const failing = namedTestList(newestFailure?.failing_tests);
  // W1-T2993: a CANCELLED suite is not a failing one, and the notice must not present it as such.
  // The incident this exists for: a file that blocked at scope was cancelled along with every
  // other in-flight subtest, this notice listed those subtests as "Failing tests", and three days
  // of diagnosis went to four files that pass on origin/main while the file that actually hung was
  // never named. Rendered as its own section, first, because it is where the reader should start.
  const cancelled = namedTestList(newestFailure?.cancelled_tests);
  const hasSummary = newestFailure?.has_summary !== false;
  const issueUrl = tryEscalate(
    {
      class: "BLOCKED",
      taskId: "RETRO",
      runId: ctx.runId,
      summary: `retro cannot publish: ${decision.strikes} consecutive prepublish failures`,
      detail:
        `W1-T2988: the retro's prepublish gate has failed ${decision.strikes} time(s) in this episode ` +
        `(newest run exited with class \`${exitClass ?? "unknown"}\` after ${info.attempts} attempt(s)). ` +
        "The marker is deliberately NOT advanced on failure, so every fire re-reads the same runs and " +
        "re-runs the same suite — a full LLM run and a multi-minute suite each time — and until now said " +
        "nothing. This notice does not stop the retro; it makes the repetition visible.\n\n" +
        (cancelled.length > 0
          ? `START HERE — suites the newest attempt CANCELLED (they did not run, and did not fail):\n- ${cancelled.join("\n- ")}\n\n` +
            "A cancelled suite blocks the runner and takes every in-flight subtest down with it, so the " +
            "failing list below is a SUBSET BY CONSTRUCTION and the tests in it may be innocent. Diagnose " +
            "the cancelled suite first.\n\n"
          : "") +
        (hasSummary
          ? ""
          : "The runner printed no `# tests` summary, so nothing below is a total — the attempt was " +
            "truncated and its failure list is a subset of what would have failed.\n\n") +
        (failing.length > 0
          ? `Failing tests reported by the newest attempt:\n- ${failing.join("\n- ")}`
          : "The newest attempt parsed no failing test names; see the retro.preflight_failed row for the bounded stdout/stderr excerpts.") +
        "\n\nWHY THE SUITE FAILS IN THE RETRO WORKTREE WHILE CI IS GREEN is the question to answer " +
        "first; the ledger rows carry the exit class, elapsed_ms, suite count and excerpts.",
      options: [
        {
          label: "fix the failing suite",
          detail:
            "The retro runs the full suite in its own worktree. A test that passes in CI and fails there is an " +
            "environment divergence, not a flake — reproduce it in that worktree before changing the test.",
        },
        {
          label: "narrow what the retro's prepublish gate runs",
          detail:
            "If the gate is broader than what the retro's own diff can break, the retro pays a full-suite " +
            "failure for a change it did not make.",
        },
      ],
      recommendation: "fix the failing suite",
    },
    { issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo, ctx.ghExec ? { exec: ctx.ghExec } : {}),
      ledgerPath: ctx.ledgerPath, runId: ctx.runId } as Parameters<typeof tryEscalate>[1],
  );
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: "RETRO",
    step: "retro.publication.escalated",
    strikes: decision.strikes,
    attempts: info.attempts,
    exit_class: exitClass ?? null,
    issue_url: issueUrl,
    delivered: issueUrl !== null,
  });
  return decision;
}
