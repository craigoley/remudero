/** `rmd retro`: deterministic ledger/LEARNINGS gather for an Architect plan-only PR; publication stays human-owned. */

import { findingNextActionStates } from "./review-finding-routes.js";
import { fixDispatchCountsAttributed } from "./workflow-mining.js";
import { filingDatesFromPlanHistory } from "./dispatch-value.js";
import { quietOpenState } from "./plan-gardener.js";
import { DEFAULT_PLAN_HEALTH_QUIET_AGE_DAYS, installPolicyPath, loadPolicy } from "./policy.js";
import { acquireDrainLock, DrainLockError, type DrainLockInfo } from "./drain-lock.js";
import { hostWorktreeGit } from "./worktree-git.js";
import { mergeOrKeep } from "./knowledge-dedup.js";
import { ghExec, ghTextAsync, type GhAsyncExecutor } from "./github-transport.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
// DEFAULT import: tests' `t.mock.method` cannot mock non-configurable named `node:fs` bindings (W1-T207).
import fsMarker from "node:fs";
import { dirname, join, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import { updateProposalRegistry, updateProposalRegistryAsync, type EvidenceAnchor, type Proposal, type UpdateProposalRegistryOpts } from "./inbox.js";
import { ghIssueGateway, tryEscalate } from "./escalate.js";
import { appendLedger, RETRO_COMPLETION_LEDGER_STEPS, type LedgerLine, type LedgerWriterDeps } from "./ledger.js";
import { promotionTaint } from "./learnings.js";
import type { Lifecycle, LearningEntry, PromotionResult, PromotionTaintResult } from "./learnings.js";
import type { Mounts } from "./mounts.js";
import { isNeverWorkedVerdict } from "./never-worked.js";
import {
  scanPlanCoherence,
  type PlanCoherenceFinding,
  type PlanCoherenceShardEntry,
} from "./plan-coherence.js";
import { parseTasksFromYaml, type Task } from "./plan.js";
import { systemClock } from "./clock.js";
import { findExportDefinition, isExportReachable } from "./reachability.js";
import { REPLAY_RESULT_STEP } from "./replay.js";
import { utcWeekWindowMs } from "./time-window.js";
import { lintTask, MINTED_TASK_ID_RE, type LintOpts, type LintViolation } from "./task-linter.js";
import type { QuestionEntry } from "./worker.js";
import { renderSkillDraft, renderSkillDrafts, type SkillDraft } from "./skill-workshop.js";
import { notionalSpendUsd } from "./spend-rows.js";
import {
  latestRetroLedgerRead, ledgerRowsForSync, openLedgerUnion, RETRO_LEDGER_READ_STEP, RETRO_LEDGER_TRUNCATED_STEP,
  type LedgerRowsForSyncResult, type LedgerUnionStreamIO,
} from "./ledger-union.js";
import { findTaskInCatalogs, type TaskLookupOptions, type TaskLookupResult } from "./task-lookup.js";
import { closureByClass, guardFireCounts, guardZeroStreakRecord, renderClosureByClass, renderGuardFireCounts, type ClassClosure, type GuardFireCount } from "./retro-closure.js";

/** Hold the retro lane through async synthesis and publication; re-query pending sync PRs after acquisition.
 * Contenders defer a tick. Reuse dead-owner lock recovery, never an expiring lease. */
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

// W1-T3229: bound retained bytes first; marker windows only reduce I/O. On 2026-09-09, 646 rotations (2.7GB raw,
// 900,813 distinct rows, 641MB streaming heap) SIGABRT'd the 1792MB subprocess and froze state/last-retro.json for
// six days. A 30-day window excluded only 153 rows: volume caused the OOM (W1-T2833).

/** PRIMARY CONTROL: retained ndjson bytes, whatever the window; the subprocess also holds ~3x as text/objects. */
export const RETRO_LEDGER_MAX_BYTES = 96 * 1024 * 1024;

/** PRIMARY CONTROL: bounds identities, since tiny rows defeat a byte budget (W1-T3229). 350k covers the
 * 318,931-row read without the 900,813-entry Set; oldest rows are evicted and reported. */
export const RETRO_LEDGER_MAX_ROWS = 350_000;

/** No-marker lookback for {@link retroLedgerWindowSince}: avoids full decompression. Bytes bound memory. */
export const RETRO_LEDGER_NO_MARKER_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1_000;

/** Marker lead keeps runs that start before it; `buildGather` still discards `startTs <= sinceTs`. */
export const RETRO_LEDGER_WINDOW_LEAD_MS = 48 * 60 * 60 * 1_000;

/** What {@link readRetroLedgerNdjson} kept and dropped. Always report `droppedRows`: never hide truncation. */
interface RetroLedgerRetention {
  /** The retained rows as ndjson, oldest-first — the corpus every miner reads. */
  ndjson: string;
  /** The window actually applied, or `undefined` when the whole corpus was offered. */
  sinceTs: string | undefined;
  rowsKept: number;
  /** Rows dropped to stay under the budget. ALWAYS the OLDEST ones — see the loop below. */
  droppedRows: number;
  droppedBytes: number;
  /** Exact duplicates suppressed against a copy still in the retained window. */
  duplicatesCollapsed: number;
  /** Largest exact-string identity-map population reached; bounded by the configured row ceiling. */
  dedupeEntriesPeak: number;
}

export interface RetroLedgerRead extends RetroLedgerRetention {
  unreadRotations: number;
  /** On-disk sizes, including compressed sizes. Unknown if any skipped file could not be statted. */
  unreadRotationBytes: number | undefined;
  oldestKeptTs: string | undefined;
  order: "newest-first" | "oldest-first-fallback";
  fallbackRotation: string | undefined;
  rotationsOpened: number;
  rowsRead: number;
  /** Decompressed bytes, including rows outside the window and malformed lines. */
  bytesRead: number;
  ms: number;
  /** W1-T20556: set when the budget cut a marker's window, so the unread runs were read for themselves. */
  unreadRuns?: { kept: number; deferred: number; rows: number; bytes: number };
}

type ReportableRetroLedgerRead = RetroLedgerRetention & Partial<RetroLedgerRead>;

/** Format an injected epoch-ms as ISO-8601: this file's ONE `new Date(` site for that conversion, never a clock
 *  read (test/clock-signature-census.test.ts counts them per file, W1-T2897). */
function msToIso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Marker window, never clamped to the no-marker lookback: a frozen marker needs its history, and the byte
 * budget bounds the read and reports losses. */
export function retroLedgerWindowSince(markerTs: string | undefined, nowMs: number): string {
  const parsed = markerTs === undefined ? Number.NaN : Date.parse(markerTs);
  const fromMs = Number.isNaN(parsed) ? nowMs - RETRO_LEDGER_NO_MARKER_LOOKBACK_MS : parsed - RETRO_LEDGER_WINDOW_LEAD_MS;
  return msToIso(fromMs);
}

/** The window of one retro pass: what may be read, and the marker after which every run is still to be consumed. */
export function retroLedgerWindow(markerTs: string | undefined, nowMs: number): { sinceTs: string; markerTs: string | undefined } {
  return { sinceTs: retroLedgerWindowSince(markerTs, nowMs), markerTs };
}

/** Whether the budget left rows of the window out. They are its oldest ones, so the next runs to consume are among them. */
function windowHeadUnread(read: RetroLedgerRead): boolean {
  return read.droppedRows > 0 || read.unreadRotations > 0;
}

/** Steps written under another writer's run id about a run's task: its merge credit, its reviews and its repairs. */
const isTaskJoinedStep = (step: unknown): boolean =>
  typeof step === "string" && (GATHER_RUNS_LEDGER_STEPS.includes(step) || step === "review.finding" || step === "fix.dispatch");

interface UnreadRun { runId: string; startTs: string; rows: Map<string, number> }

/**
 * W1-T20556 — every row of the oldest runs started after the marker, as many as one pass consumes. Over budget, the
 * runs that started last leave WHOLE: a run kept is complete, and none kept started after one left for a later pass.
 */
async function readUnreadRuns(
  stateDir: string, markerTs: string, limits: { maxBytes: number; maxRows: number; maxRuns: number }, io?: LedgerUnionStreamIO,
) {
  const { maxBytes, maxRows, maxRuns } = limits;
  const runs = new Map<string, UnreadRun>();
  const byTask = new Map<string, UnreadRun>();
  const later = new Set<string>();
  let overBudget = false;
  const work = { rotationsOpened: 0, rowsRead: 0, bytesRead: 0 };
  let laterFrom: string | undefined;
  let bytes = 0;
  let rows = 0;
  const union = openLedgerUnion(stateDir, {
    sinceTs: markerTs,
    dedupe: false,
    suffixTraversal: {
      forceOldestFirst: true, onOrder: () => {}, stopBeforeRotation: () => false, onSkippedRotation: () => {}, onOrderLost: () => {},
      onSourceEnd: (source) => {
        if (source.rotation) work.rotationsOpened++;
        work.rowsRead += source.rows;
        work.bytesRead += source.bytes;
      },
    },
  }, io);
  for await (const row of union) {
    const runId = typeof row.run_id === "string" ? row.run_id : "";
    if (row.step === "run.start" && runId !== "" && typeof row.ts === "string" && row.ts > markerTs && !runs.has(runId)) {
      if (laterFrom !== undefined && row.ts >= laterFrom) later.add(runId);
      else {
        const started = { runId, startTs: row.ts, rows: new Map<string, number>() };
        runs.set(runId, started);
        if (typeof row.task_id === "string") byTask.set(row.task_id, started);
      }
    }
    if (later.has(runId)) continue; // Its task may have an earlier run here, which must not take its rows.
    const run = runs.get(runId) ?? (typeof row.task_id === "string" && isTaskJoinedStep(row.step) ? byTask.get(row.task_id) : undefined);
    if (run === undefined) continue;
    const line = JSON.stringify(row);
    if (run.rows.has(line)) continue;
    const cost = Buffer.byteLength(line, "utf8") + 1;
    run.rows.set(line, cost);
    bytes += cost;
    rows++;
    for (;;) {
      const cut = bytes > maxBytes || rows > maxRows;
      if (!cut && runs.size <= maxRuns) break;
      const starts = [...new Set([...runs.values()].map((one) => one.startTs))].sort();
      if (starts.length < 2) break; // The oldest run stays whatever its size, or the marker could never move.
      overBudget ||= cut;
      laterFrom = starts.at(-1)!;
      for (const last of [...runs.values()].filter((one) => one.startTs === laterFrom)) {
        runs.delete(last.runId);
        later.add(last.runId);
        for (const [task, one] of byTask) if (one === last) byTask.delete(task);
        for (const size of last.rows.values()) bytes -= size;
        rows -= last.rows.size;
      }
    }
  }
  // Runs past the pass's own limit stay known by the rows other reads keep: the limit already holds the marker back.
  // Once the budget holds fewer runs than the limit, no later run may count as read.
  const deferred = overBudget ? later : new Set<string>();
  return { lines: new Set([...runs.values()].flatMap((run) => [...run.rows.keys()])), kept: runs.size, deferred, bytes, work };
}

const lineTs = (line: string): string => /^\{"ts":"([^"\\]*)"/.exec(line)?.[1] ?? String((JSON.parse(line) as LedgerRecord).ts ?? "");

/**
 * The newest rows that fit the budget serve the sections that measure the fleet. When they do not fill the window, the
 * runs this pass consumes come first: all of their rows are kept, and the newest other rows fill the rest of the
 * budget. Without it the marker passed runs known only by the few rows that rotation carries forward (P108).
 */
async function keepUnreadRuns(
  read: RetroLedgerRead, stateDir: string, markerTs: string, limits: { maxBytes: number; maxRows: number; maxRuns: number }, io?: LedgerUnionStreamIO,
): Promise<RetroLedgerRead> {
  const { maxBytes, maxRows } = limits;
  const started = performance.now();
  const unread = await readUnreadRuns(stateDir, markerTs, limits, io);
  // A deferred run's start row must go too: with it alone the run would count as read.
  const others = read.ndjson.split("\n").filter((line) => {
    if (line === "" || unread.lines.has(line)) return false;
    if (unread.deferred.size === 0 || !line.includes('"run.start"')) return true;
    const row = JSON.parse(line) as LedgerRecord;
    return row.step !== "run.start" || !unread.deferred.has(String(row.run_id));
  });
  let bytes = unread.bytes;
  let first = others.length;
  while (first > 0 && others.length - first + unread.lines.size < maxRows) {
    const cost = Buffer.byteLength(others[first - 1]!, "utf8") + 1;
    if (bytes + cost > maxBytes) break;
    bytes += cost;
    first--;
  }
  const droppedBytes = others.slice(0, first).reduce((sum, line) => sum + Buffer.byteLength(line, "utf8") + 1, 0);
  // The folds keep the last row they meet. The runs' rows were gathered run by run, so order those by time, and merge
  // them into the others, which stay in read order.
  const rows: string[] = [];
  const own = [...unread.lines].map((line) => ({ line, ts: lineTs(line) })).sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  let next = 0;
  for (const line of others.slice(first)) {
    const ts = lineTs(line);
    while (next < own.length && own[next]!.ts <= ts) rows.push(own[next++]!.line);
    rows.push(line);
  }
  for (const rest of own.slice(next)) rows.push(rest.line);
  return {
    ...read,
    ndjson: rows.join("\n"),
    rowsKept: rows.length,
    droppedRows: read.droppedRows + first,
    droppedBytes: read.droppedBytes + droppedBytes,
    oldestKeptTs: rows[0] === undefined ? undefined : lineTs(rows[0]),
    rotationsOpened: read.rotationsOpened + unread.work.rotationsOpened,
    rowsRead: read.rowsRead + unread.work.rowsRead,
    bytesRead: read.bytesRead + unread.work.bytesRead,
    ms: read.ms + Math.round(performance.now() - started),
    unreadRuns: { kept: unread.kept, deferred: unread.deferred.size, rows: unread.lines.size, bytes: unread.bytes },
  };
}

export async function readRetroLedgerNdjson(
  stateDir: string,
  opts: { sinceTs?: string; markerTs?: string; maxBytes?: number; maxRows?: number; maxRuns?: number } = {},
  io?: LedgerUnionStreamIO,
): Promise<RetroLedgerRead> {
  const maxBytes = opts.maxBytes ?? RETRO_LEDGER_MAX_BYTES;
  const maxRows = opts.maxRows ?? RETRO_LEDGER_MAX_ROWS;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error(`retro ledger maxBytes must be a positive safe integer, got ${maxBytes}`);
  if (!Number.isSafeInteger(maxRows) || maxRows < 1) throw new Error(`retro ledger maxRows must be a positive safe integer, got ${maxRows}`);
  const started = performance.now();
  const work = { rotationsOpened: 0, rowsRead: 0, bytesRead: 0 };
  let fallbackRotation: string | undefined;

  for (;;) {
    let newestFirst = false;
    let orderLost: string | undefined;
    let unreadRotations = 0;
    let unreadRotationBytes: number | undefined = 0;
    const newer = new Set<string>();
    const batches: string[][] = [];
    let retained = new Map<string, number>();
    // One live iterator per source window. Restarting entries() on each eviction walks deleted slots.
    let oldestRows = retained.entries();
    let bytes = 0;
    let droppedRows = 0;
    let droppedBytes = 0;
    let duplicatesCollapsed = 0;
    let dedupeEntriesPeak = 0;

    const union = openLedgerUnion(stateDir, {
      sinceTs: opts.sinceTs,
      dedupe: false,
      suffixTraversal: {
        forceOldestFirst: fallbackRotation !== undefined,
        onOrder: (unorderable) => {
          fallbackRotation ??= unorderable;
          newestFirst = fallbackRotation === undefined;
        },
        onSourceEnd: ({ rotation, rows, bytes: readBytes }) => {
          if (rotation) work.rotationsOpened++;
          work.rowsRead += rows;
          work.bytesRead += readBytes;
          if (!newestFirst || retained.size === 0) return;
          const batch = [...retained.keys()];
          batches.push(batch);
          for (const line of batch) newer.add(line);
          retained = new Map();
          oldestRows = retained.entries();
        },
        stopBeforeRotation: () => droppedRows > 0 || bytes >= maxBytes || newer.size >= maxRows,
        onSkippedRotation: (size) => {
          unreadRotations++;
          unreadRotationBytes = size === undefined || unreadRotationBytes === undefined
            ? undefined : unreadRotationBytes + size;
        },
        onOrderLost: (rotation) => { orderLost = rotation; },
      },
    }, io);
    for await (const row of union) {
      const line = JSON.stringify(row);
      if (newer.has(line)) {
        duplicatesCollapsed++;
        continue;
      }
      const cost = Buffer.byteLength(line, "utf8") + 1;
      if (retained.delete(line)) {
        duplicatesCollapsed++;
        bytes -= cost;
      }
      while (retained.size > 0 && (bytes + cost > maxBytes || newer.size + retained.size >= maxRows)) {
        const [oldest, oldCost] = oldestRows.next().value!;
        retained.delete(oldest);
        bytes -= oldCost;
        droppedRows++;
        droppedBytes += oldCost;
      }
      // The legacy reader keeps a lone oversized row. With newer rows already fixed, this
      // row instead marks the end of the suffix, even if a still older, smaller row could fit.
      if (newer.size > 0 && bytes + cost > maxBytes) {
        droppedRows++;
        droppedBytes += cost;
        continue;
      }
      retained.set(line, cost);
      bytes += cost;
      dedupeEntriesPeak = Math.max(dedupeEntriesPeak, newer.size + retained.size);
    }
    if (orderLost !== undefined) {
      // Compaction can put a replacement ahead of a source already read. Restart on a fresh
      // listing in legacy order and include both attempts in the I/O measurements.
      fallbackRotation = orderLost;
      continue;
    }
    const rows = newestFirst ? batches.reverse().flat() : [...retained.keys()];
    const oldest = rows[0] === undefined ? undefined : (JSON.parse(rows[0]) as LedgerRecord).ts;
    const read: RetroLedgerRead = {
      ndjson: rows.join("\n"),
      sinceTs: opts.sinceTs,
      rowsKept: rows.length,
      droppedRows,
      droppedBytes,
      duplicatesCollapsed,
      dedupeEntriesPeak,
      unreadRotations,
      unreadRotationBytes,
      oldestKeptTs: typeof oldest === "string" ? oldest : undefined,
      order: newestFirst ? "newest-first" : "oldest-first-fallback",
      fallbackRotation,
      ...work,
      ms: Math.round(performance.now() - started),
    };
    const { markerTs, maxRuns = RETRO_MAX_RUNS_PER_PASS } = opts;
    if (markerTs === undefined || Number.isNaN(Date.parse(markerTs)) || !windowHeadUnread(read)) return read;
    return keepUnreadRuns(read, stateDir, markerTs, { maxBytes, maxRows, maxRuns }, io);
  }
}

/** Record the scan on every retro and surface any truncated window on the ledger and stderr. */
export function reportRetroLedgerTruncation(
  read: ReportableRetroLedgerRead,
  ctx: {
    ledgerPath: string;
    runId: string;
    append?: (path: string, row: Record<string, unknown>) => unknown;
    warn?: (message: string) => void;
  },
): boolean {
  const append = ctx.append ?? appendLedger;
  const identity = { run_id: ctx.runId, task_id: "RETRO" };
  const scope = {
    order: read.order,
    fallback_rotation: read.fallbackRotation,
    unread_rotations: read.unreadRotations,
    unread_rotation_bytes: read.unreadRotationBytes,
    oldest_kept_ts: read.oldestKeptTs,
  };
  if (read.order !== undefined) append(ctx.ledgerPath, {
    ...identity,
    step: RETRO_LEDGER_READ_STEP,
    ...scope,
    rotations_opened: read.rotationsOpened,
    rows_read: read.rowsRead,
    rows_kept: read.rowsKept,
    bytes_read: read.bytesRead,
    ms: read.ms,
    ...(read.unreadRuns === undefined ? {} : {
      unread_runs_kept: read.unreadRuns.kept, unread_runs_deferred: read.unreadRuns.deferred,
      unread_run_rows: read.unreadRuns.rows, unread_run_bytes: read.unreadRuns.bytes,
    }),
  });
  const unread = unreadRotationNote(read) + unreadRunNote(read);
  if (read.droppedRows <= 0 && !unread) return false;
  append(ctx.ledgerPath, {
    ...identity,
    step: RETRO_LEDGER_TRUNCATED_STEP,
    ...scope,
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
      `since ${String(read.sinceTs)}.${unread}`,
  );
  return true;
}

function unreadRotationNote(read: { unreadRotations?: number }): string {
  const count = read.unreadRotations ?? 0;
  return count > 0 ? ` ${count} older rotation(s) were not read.` : "";
}

function unreadRunNote(read: Pick<ReportableRetroLedgerRead, "unreadRuns">): string {
  if (read.unreadRuns === undefined) return "";
  const { kept, deferred } = read.unreadRuns;
  return ` Every row of the oldest ${kept} run(s) started after the marker was kept${deferred > 0 ? `; ${deferred} newer run(s) wait for a later pass` : ""}.`;
}

/** Identify the input to a fold. A cutoff alone does not tell us what the reader discarded. */
export function windowIdentity(read: Pick<ReportableRetroLedgerRead, "sinceTs"> &
  Partial<Pick<ReportableRetroLedgerRead, "rowsKept" | "droppedRows" | "droppedBytes" | "unreadRotations" | "oldestKeptTs">>) {
  const { sinceTs, rowsKept, droppedRows, droppedBytes, oldestKeptTs } = read;
  const unreadRotations = rowsKept === undefined ? undefined : read.unreadRotations ?? 0;
  return {
    label: sinceTs === undefined ? "the whole ledger corpus" : `the ledger since ${sinceTs}`,
    complete: sinceTs === undefined && droppedRows === 0 && droppedBytes === 0 && unreadRotations === 0,
    rowsKept, droppedRows, droppedBytes, unreadRotations, oldestKeptTs,
  };
}

/** Label {@link RetroLedgerRead.ndjson}'s scope: ratifyTelemetry's denominator covers this window only. */
export function retroLedgerScopeNote(read: ReportableRetroLedgerRead): string {
  const window = windowIdentity(read);
  const truncation =
    window.droppedRows !== undefined && window.droppedRows > 0
      ? ` ${window.droppedRows} older row(s) (${window.droppedBytes} bytes) were DROPPED to stay under the ` +
        `${RETRO_LEDGER_MAX_BYTES}-byte and ${RETRO_LEDGER_MAX_ROWS}-row read budgets, so this window is itself ` +
        `incomplete at its old end.`
      : "";
  return `\n_Scope: counted over ${window.label} — ${window.rowsKept} row(s), not over all history._${truncation}${unreadRotationNote(window)}${unreadRunNote(read)}`;
}

/** The reduced summary of ONE run (all lines sharing a run_id). */
export interface RunSummary {
  runId: string;
  taskId: string;
  type: string;
  startTs: string;
  verdict: string;
  costUsd: number;
  /** `none`: nothing priced the run (W1-T5526, or an unpriced codex row, W1-T5664): its 0 is unknown, not free. */
  costSource?: "none";
  numTurns: number;
  prUrl?: string;
  /** The claimed PR url a `correction.provenance` line overrode (W1-T51/P9-b; docs/forensics/retro.md). */
  correctedFromPrUrl?: string;
  /** `run.start` risk band (§9); {@link mineOverrunClasses} groups by (type, risk), mounts.yaml's axis. */
  risk?: string;
  /** `run.start` routing CLASS (W1-T167), which {@link aggregateByClass} groups on. */
  taskClass?: string;
  /** The worker-error `subtype` off the terminal `verdict` line; a clean or non-error one has none. */
  subtype?: string;
  /** Terminal `verdict` prose, the {@link resolveGuardCheck} fallback for pre-structured lines (W1-T91/P23). */
  reason?: string;
  /** Guard class from a guard block's `verdict` line; {@link resolveGuardCheck} tolerates its absence. */
  guard?: string;
  /** The specific probe the guard ran (`inherited-functions`, ...), alongside `guard` above. */
  check?: string;
  /** What the probe OBSERVED: proven-holding, proven-broken or UNPROVEN, never a boolean. */
  observed?: string;
  /** `TokenUsage.output` summed over DONE_STEPS; optional for old fixtures, absent reads as 0 (W1-T930). */
  outputTokens?: number;
  turnInputRows?: number;
  outputTokenInputRows?: number;
  verdictSource?: "ledger-credit";
  observedVerdict?: string;
  creditTs?: string;
  mergeTs?: string;
  creditMatch?: "pr_url" | "task_id";
  /** W1-T4711: its verdict row {@link isNeverWorkedVerdict} — a run, but no sample of its class. */
  neverWorked?: true;
}

const DONE_STEPS = RETRO_COMPLETION_LEDGER_STEPS;

/** The run's `correction.provenance` url (P9-iv), honoured by every reducer. Last one wins. */
function correctionFor(lines: LedgerRecord[]): string | undefined {
  let url: string | undefined;
  for (const l of lines) {
    if (l.step === "correction.provenance" && typeof l.actual_pr_url === "string") url = l.actual_pr_url;
  }
  return url;
}

/** `l.tokens.output`, absent for any shape that is not real `TokenUsage`. */
function outputTokensOf(l: LedgerRecord): number | undefined {
  const t = l.tokens;
  if (t && typeof t === "object" && "output" in t) {
    const v = (t as { output?: unknown }).output;
    if (typeof v === "number") return v;
  }
  return undefined;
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

/** Ledger steps {@link gatherRuns} reads: named ones, then every step that can carry a run's first `pr_url`
 *  (its fallback). Step-filtered union reads feeding it spread this list. */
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
    // W1-T15747: the expedite settlement is written under its writer's run_id; it belongs to the build it names.
    const runId = r.step === "dispatch.expedite_past_wip_settled" && typeof r.build_run_id === "string"
      ? r.build_run_id : r.run_id;
    if (!runId) continue;
    const arr = byRun.get(runId) ?? [];
    arr.push(r);
    byRun.set(runId, arr);
  }
  const runs: RunSummary[] = [];
  for (const [runId, lines] of byRun) {
    const start = lines.find((l) => l.step === "run.start");
    if (!start) continue; // a run with no start is a torn fragment — skip
    const verdictLine = lines.find((l) => l.step === "verdict");
    const done = lines.filter((l) => l.step && DONE_STEPS.has(l.step));
    const turnInputs = done.filter((l) => typeof l.num_turns === "number");
    const numTurns = turnInputs.reduce((s, l) => s + (l.num_turns as number), 0);
    // DONE_STEPS scope, as numTurns: this run's own worker spend (a reviewer call has its own run_id).
    const outputInputs = done.map(outputTokensOf).filter((n): n is number => n !== undefined);
    const outputTokens = outputInputs.reduce((s, n) => s + n, 0);
    // W1-T5526: with no verdict, DONE_STEPS rows price the run, never probe/anomaly/judge/warning rows. Codex cash
    // is 0 by construction, so use notional; unpriced leaves it unknown, never free (W1-T5664).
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
      turnInputRows: turnInputs.length,
      outputTokenInputRows: outputInputs.length,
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

/** Below this share of runs with nonzero `numTurns`, per-merge figures are caveated (docs/forensics/retro.md). */
export const MIN_TURN_COVERAGE_FOR_PER_MERGE = 0.5;

/** Per task CLASS (W1-T167), plus `mergeRate`. Per-MERGE fields (W1-T930) join per-run ones: turns per run are
 *  gameable by short refusals (docs/forensics/retro.md). */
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
  /** Recorded completion rows contributing to each numerator, including recorded zeroes. */
  turnInputRows: number;
  outputTokenInputRows: number;
  /** Fraction of runs with nonzero `numTurns`; see {@link MIN_TURN_COVERAGE_FOR_PER_MERGE}. */
  turnCoverage: number;
  /** What `mergedForDenominator` counts: `"shipped"` (trailer union) or `"ledger"` (verdicts). */
  mergeSource: "ledger" | "shipped";
  /** The merge count the per-merge fields divide by — NOT always `merged` (see `mergeSource`). */
  mergedForDenominator: number;
  /** All turns (refused runs included) per MERGED PR; `null`, never 0, at a zero denominator. */
  turnsPerMerge: number | null;
  /** Output tokens per MERGED PR, same discipline as `turnsPerMerge`; `null` at a zero denominator. */
  outputTokensPerMerge: number | null;
  /** W1-T4711: `neverWorked` runs of this class kept out of every figure above; absent when none. */
  excludedCount?: number;
}

/** {@link aggregateByType} grouped on `taskClass` (else `"unknown"`); `shipped` joins back by `runId` (W1-T167). */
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
      turnInputRows: rs.reduce((s, r) => s + (r.turnInputRows ?? 0), 0),
      outputTokenInputRows: rs.reduce((s, r) => s + (r.outputTokenInputRows ?? 0), 0),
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

/** A recorded model's share of this week's burn (P34 (d), W1-T250), measured in turns. */
export interface ModelClassWeeklyBurn {
  /** Model recorded for the run, or `"unattributed"` when model evidence is missing. */
  model: string;
  runs: number;
  turnsThisWeek: number;
  /** Imputed-dollar context only (clause c) — never the share driver. */
  costUsdThisWeek: number;
  /** `turnsThisWeek` over all turns this week; `0` for an empty week. */
  shareOfWeeklyBurn: number;
}

/** Group runs in the UTC week by their recorded model. Runs with only a start route or no model are unattributed. */
export function aggregateWeeklyBurnByModelClass(
  runs: RunSummary[], modelsByRun: ReadonlyMap<string, RunModelAttribution>, now: number,
): ModelClassWeeklyBurn[] {
  const [weekStart, weekEnd] = utcWeekWindowMs(now);
  const inWeek = runs.filter((r) => {
    const ts = Date.parse(r.startTs);
    return Number.isFinite(ts) && ts >= weekStart && ts < weekEnd;
  });
  const byModel = new Map<string, RunSummary[]>();
  for (const r of inWeek) {
    const attribution = modelsByRun.get(r.runId);
    const model = attribution && attribution.source !== "run.start.mount.model" ? attribution.model : UNATTRIBUTED_MODEL;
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

type CreditRow = { runId: string; prUrl?: string };

function creditedKey(row: CreditRow): string {
  return `${row.runId}|${row.prUrl ?? ""}`;
}

export function withoutCredited<T extends CreditRow>(rows: T[], keys?: ReadonlySet<string>): T[] {
  return keys?.size ? rows.filter((row) => !keys.has(creditedKey(row))) : rows;
}

// ── W1-T51: the SHIPPED union (ledger ∪ GitHub-derived trailered merges) ──
// `mergedSince` misses a PR merged GATE-SIDE after its run's verdict; `shippedSince` unions both (P11).

/** A run's own worktree branch — deterministic, matches run-task.ts's `run-<runId>` naming. */
export function ownBranchOf(runId: string): string {
  return `run-${runId}`;
}

/** ONE `gh api rate_limit` probe per retro before crediting, so a throttle is NAMED, not read as "no evidence"
 *  (W1-T132). Never throws. TRAP: the `<= 0` threshold COPIES `isBucketExhausted` to avoid a cycle (W1-T2305). */
/** A GitHub call for {@link probeGithubThrottle}, injectable for tests; really `gh` via {@link ghExec}. */
export type ThrottleProbeRun = (args: readonly string[]) => { ok: boolean; stdout: string; stderr: string };

const defaultThrottleProbeRun: ThrottleProbeRun = (args) => {
  try {
    return { ok: true, stdout: ghExec([...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), stderr: "" };
  } catch (e) {
    const err = e as { stderr?: Buffer | string; message?: string };
    return { ok: false, stdout: "", stderr: String(err.stderr ?? err.message ?? "").trim() };
  }
};

/** A rate-limit refusal body. Match TEXT, not status: primary and secondary share wording, and 403 is also an
 *  ordinary permissions failure. */
export const GITHUB_THROTTLE_REFUSAL_RE = /rate limit|secondary rate|abuse detection/i;

/** Probe quota AND a real call (W1-T132): secondary limits are absent from /rate_limit. On 2026-09-08 core read
 * 5000/5000 while reads returned 403, and quota alone labelled refused fetches `source: github` (W1-T3132). */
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

/** (2) The call the buckets cannot speak for. Only a refusal NAMING rate limiting counts; 404s, network drops
 *  and permission errors are not throttles. */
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

/** Real {@link ThrottleProbeRunAsync} over {@link ghTextAsync} (paced, bounded); a kill NAMES the timeout. */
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

/** `shippedSince`'s queries: trailer lookup, and PR head branch for the P9 ownership assert. */
export interface ShippedGithub {
  /** Find a MERGED PR whose body contains `Remudero-Task: <taskId>`. null if none. */
  findMergedByTrailer(taskId: string): { number: number; url: string; mergedAt?: string } | null;
  /** The PR's head branch name, or undefined if it cannot be resolved. */
  headRefName(prUrl: string): string | undefined;
  /** DEGRADE LOUDLY (W1-T132): a reason naming a throttle or error, `undefined` when healthy. {@link buildGather}
   *  checks it before rendering credit, so zero never passes as "nothing shipped". */
  unavailable?(): string | undefined;
  /** Every commit merged into the default branch, backing {@link runlessMergesSince}. Optional; absent adds no
   *  merges and never throws (W1-T2288). */
  mergedCommits?(): GitLogCommit[];
  mergedCommitChanges?(): GitLogChange[];
  cachedMerged?(): ShippedGithub | undefined;
}

/** The result of the SHIPPED union: what got credited, and every named discrepancy. */
export interface ShippedResult {
  shipped: ShippedRecord[];
  discrepancies: string[];
}

/** The task id every retro ledger row carries (the retro lane shares one constant key). */
export const RETRO_LANE_TASK_ID = "RETRO";

/** The key a run's GitHub trailer is read under: a retro row's own run key (`RETRO-<epoch>`, the value
 *  `ensureTaskTrailer` writes), the task id for every other row. */
export function retroRunCreditKey(r: RunSummary): string {
  return r.taskId === RETRO_LANE_TASK_ID ? r.runId : r.taskId;
}

/** UNION ledger and GitHub merges by merge time, whenever the run began (W1-T5113). P9 requires the PR head to
 *  match the run's branch. Missing merge times are named, never replaced by run start. */
export function shippedSince(
  runs: RunSummary[],
  sinceTs: string | undefined,
  github: ShippedGithub,
): ShippedResult {
  const shipped: ShippedRecord[] = [];
  const discrepancies: string[] = [];
  const sinceMs = sinceTs ? Date.parse(sinceTs) : undefined;
  // W1-T5649: select candidates LOCALLY before any gateway call (each can spawn `gh` on the daemon's event loop),
  // so work is bounded by candidates, not history. Trailer dates are read lazily, once, off `git log`.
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
    const merged = trailerMergeOf(retroRunCreditKey(r));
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
      const pr = github.findMergedByTrailer(retroRunCreditKey(r));
      if (!pr) continue; // no GitHub evidence either — genuinely not shipped
      const head = github.headRefName(pr.url);
      if (head !== ownBranch) {
        discrepancies.push(
          `${r.taskId} (${r.runId}): REJECTED — GitHub trailer names ${pr.url} but its head branch ` +
            `("${head ?? "unresolved"}") is not this run's own branch ("${ownBranch}") — stale/foreign trailer, never credited`,
        );
        continue;
      }
      // Merge time is `mergedAt` or the trailer commit's date, never a per-PR `gh pr view` spawn (W1-T5649).
      const mergeTs = pr.mergedAt ?? (sinceTs ? trailerMergeOf(retroRunCreditKey(r))?.iso : undefined);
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

/** Thrown by an awaitable gateway instead of a blocking read: {@link shippedSinceAsync} awaits `load`, re-walks. */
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

/** {@link shippedSince}, awaited: same body, re-run after each {@link ShippedReadPending} load. */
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

// ── W1-T2288: the retro TRIGGER's merges beyond shippedSince's reach ──
// `shippedSince` iterates ledger runs, so a run-less merge (plan, triage, feedback) is unreachable.
// `runlessMergesSince` is the DISJOINT complement, read off `git log`, which cannot rotate out.

/** The anchored trailer form status.ts and autonomy.ts use — reused so no credit path disagrees. */
const RETRO_TRAILER_RE = /^Remudero-Task:\s*(\S+)\s*$/m;

/** Commits after `sinceTs` with no run: untrailered, or trailered outside `taskIdsWithRuns` (the rest are
 * {@link shippedSince}'s, avoiding double credit). No head branches or P9 assert. */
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

export interface GitLogChange {
  sha: string;
  date: string;
  subject: string;
  body: string;
  files: string[];
}

type ChangedFileClass = "plan-only" | "code" | "other";

export function classifyChangedFiles(files: readonly string[]): ChangedFileClass {
  if (files.some((file) => /^(src|test|scripts|\.github)\//.test(file))) return "code";
  if (files.every((file) => /^(plan|docs|doctrine)\/|^[^/]*\.md$/.test(file))) return "plan-only";
  return "other";
}

export function uncreditedMergesSince(
  changes: readonly GitLogChange[],
  sinceTs: string | undefined,
  creditedTaskIds: ReadonlySet<string>,
) {
  const listed: { sha: string; subject: string; taskId: string; fileClass: ChangedFileClass }[] = [];
  const unidentifiedByClass = { "plan-only": 0, code: 0, other: 0 };
  const sinceMs = Date.parse(sinceTs ?? "");
  for (const { sha, date, subject, body, files } of changes) {
    if (!(Date.parse(date) > sinceMs)) continue;
    const taskId = RETRO_TRAILER_RE.exec(body)?.[1] ?? /\bW1-T\d+\b/.exec(subject)?.[0];
    if (taskId && creditedTaskIds.has(taskId)) continue;
    const fileClass = classifyChangedFiles(files);
    if (taskId) listed.push({ sha, subject, taskId, fileClass });
    else unidentifiedByClass[fileClass]++;
  }
  return { listed, unidentifiedByClass };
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
// MASTER-PLAN §9's CAPABILITY reason for G-17 was never measured on this ledger. This feeds the retro only:
// {@link assertArchitectAboveWorker} still throws and no mounts.yaml row is touched (docs/forensics/retro.md).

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

/** One model's rows in a lane; `viaRun` counts those attributed through the run's other rows. */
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
  /** Sum of `cost_usd`, else `total_cost_usd`. NOTIONAL, API-equivalent price, never billed spend. */
  costUsd: number;
  /** Codex rows without `notional_cost_usd`, omitted from `costUsd`; absent when all priced (W1-T5629). */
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

/** Precedence: served beats resolved; `verdict` beats rotation-bounded `implement.done`, then
 * `run.start.mount.model`. Fallbacks may replace the resolved model (W1-T2704, W1-T2572). */
export const MODEL_ATTRIBUTION_SOURCES = [
  "verdict.served_model",
  "verdict.model",
  "implement.done.served_model",
  "implement.done.model",
  "run.start.mount.model",
] as const;
export type ModelAttributionSource = (typeof MODEL_ATTRIBUTION_SOURCES)[number];

/** A run's model and which {@link MODEL_ATTRIBUTION_SOURCES} supplied it, so served and resolved stay distinct. */
export interface RunModelAttribution {
  model: string;
  source: ModelAttributionSource;
}

/** run_id -> model by priority (W1-T3080): verdict.served_model > verdict.model > implement.done.served_model >
 * implement.done.model > run.start.mount.model (docs/forensics/retro.md, P53). */
export function runModelAttribution(records: LedgerRecord[]): Map<string, RunModelAttribution> {
  // Lowest priority first, so a later `.set` for a run_id overwrites a weaker one.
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

/** {@link runModelAttribution} as run_id -> model string, for `architectLaneShare`'s join. */
export function runModelIndex(records: LedgerRecord[]): Map<string, string> {
  return new Map([...runModelAttribution(records)].map(([runId, a]) => [runId, a.model]));
}

function laneSpendOf(lane: string, step: string, rows: LedgerRecord[], byRun: ReadonlyMap<string, string>): LaneSpend {
  const models = new Map<string, { rows: number; viaRun: number }>();
  let newestTs: string | undefined;
  let costUsd = 0;
  let unpricedRows = 0;
  for (const r of rows) {
    // W1-T5629: codex `cost_usd` is 0 and `model` the alias; price is notional, the model is `routed_model`.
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

/** G-17 evidence: six lanes, the Architect share, and the window seen, so a stale corpus is visible. */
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

/** PURE reduction of `records` into the Architect-lane spend share; each row lands in at most one lane. */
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

// ── MAST-coded verdicts (W1-T89, ratifies P18's mineable core) ──
// MAST (Cemri et al., NeurIPS 2025 [research: mast-neurips2025]): 14 failure modes, three categories.
// plan/mast-mapping.yaml maps verdicts as DATA (Rule 2, never LLM), READ-SIDE (docs/forensics/retro.md).

/** One plan/mast-mapping.yaml row: verdict (optionally `subtype`) to MAST mode and category. */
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

/** Pure parse of {@link MastMapping} YAML; a malformed row fails LOUDLY, never guessed. */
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

/** The run's row, (verdict, subtype) before bare verdict; undefined means unmapped, never guessed. */
export function mastRowFor(mapping: MastMapping, run: Pick<RunSummary, "verdict" | "subtype">): MastMappingRow | undefined {
  if (run.subtype) {
    const exact = mapping.rows.find((r) => r.verdict === run.verdict && r.subtype === run.subtype);
    if (exact) return exact;
  }
  return mapping.rows.find((r) => r.verdict === run.verdict && r.subtype === undefined);
}

/** How a census learned each member's live merge state (Standing rule 28). */
export type MergeStateSource = "github" | "ledger-only" | "unavailable";

/** Run ids the SHIPPED union credited, and its source: the join every failure census takes (Standing rule 28). */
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
  unmappedMembers: Pick<RunSummary, "runId" | "taskId" | "verdict" | "subtype">[];
  /** Standing rule 28: members whose PR merged despite a blocked verdict, never counted above. */
  reconciled: ReconciledCensusMember[];
  /** Members the census could not join to merge state — unconfirmed, never counted as failures. */
  unconfirmed: Record<string, number>;
  mergeStateSource: MergeStateSource;
}

function sortedCountRecord(m: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(m).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Credited outcomes are not MAST failures, infrastructure events or defects: `merged`, `already_satisfied`
 * (W1-T272), `task_already_merged` (W1-T319). */
const CREDITED_VERDICTS: ReadonlySet<string> = new Set(["merged", "already_satisfied", "task_already_merged"]);

/** Reduce a cycle's runs to a {@link MastCategoryDistribution} (mapping is DATA). SHIPPED-credited members are
 *  reconciled, not failures; guard-fired blocks stay host signals. */
export function mastCategoryDistribution(
  runs: RunSummary[],
  mapping: MastMapping,
  mergeState: CensusMergeState = LEDGER_ONLY_MERGE_STATE,
): MastCategoryDistribution {
  const byCategory: Record<string, number> = {};
  const unmapped: Record<string, number> = {};
  const unmappedMembers: MastCategoryDistribution["unmappedMembers"] = [];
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
      unmappedMembers.push({ runId: r.runId, taskId: r.taskId, verdict: r.verdict,
        ...(r.subtype !== undefined ? { subtype: r.subtype } : {}) });
    }
  }
  reconciled.sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
  return {
    byCategory: sortedCountRecord(byCategory),
    unmapped: sortedCountRecord(unmapped),
    unmappedMembers,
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
    ...(dist.unmappedMembers.length ? ["", "Unmapped verdict members:",
      ...dist.unmappedMembers.map((m) => `- ${m.taskId} (${m.runId}): verdict=${m.verdict}${m.subtype !== undefined ? `, subtype=${m.subtype}` : ""}`)] : []),
    "",
    ...mergeStateLines(dist, unavailableReason),
  ].join("\n");
}

// ── W1-T91/P23: guard-fired blocks classify as INFRASTRUCTURE, never a task defect ──
// A guard firing is the preflight catching a HOST condition before task work. plan/mast-mapping.yaml's
// `category: infrastructure` rows ARE the classifier (Rule 2): remove one and runs report unmapped.

/** DATA fallback (Rule 2) for `verdict` lines without `guard`/`check`: a prose pattern per verdict class,
 *  never inferred from the bare verdict. */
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

/** Guard and check from structured fields, else prose fallback; undefined when neither resolves. */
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

/** Runs the mapping codes `category: infrastructure`; an unresolved guard/check counts as "unknown". */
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

/** Recurrence of one (guard, check) pair across runs: a host signal worth trending, not a task defect. */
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

/** Per-task non-merged runs EXCLUDING guard-fired events (W1-T91/P23 ii), by the same mapping `category`. */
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
// Keep MUTATION_GATE_VERDICT_STEP in DECISION_RELEVANT_LEDGER_STEPS so rotation cannot reset the count.

/** The ledger step for `mutation-ratchet`'s PR-gate verdict: one line per REAL Stryker run. */
export const MUTATION_GATE_VERDICT_STEP = "mutation.ratchet_verdict";

/** Fields {@link mutationGateVerdictLine} carries: Stryker totals plus the binary conclusion. */
export interface MutationGateVerdictInput {
  /** CI run identity (head sha or Actions run id): the gate has no Remudero `run_id`. */
  runId: string;
  taskId?: string;
  prUrl?: string;
  /** Ratchet pass/fail for this run, the decision variable; `killed`/`survived` never stand in. */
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

/** Append a {@link mutationGateVerdictLine}. UNWIRED: the call site belongs in `mutation-ratchet.mjs`/`ci.yml`. */
export function recordMutationGateVerdict(input: MutationGateVerdictInput, deps: LedgerWriterDeps): void {
  const writeLedger = deps.writeLedger ?? appendLedger;
  writeLedger(deps.ledgerPath, mutationGateVerdictLine(input));
}

/** One PR on which `mutation-ratchet` concluded FAILURE — clause (ii)'s escape count, named. */
export interface MutationGateEscape {
  runId: string;
  prUrl?: string;
}

/** D-10's fold. `positiveControl: false` is UNMEASURED, never "zero escapes" (P48). */
export interface MutationGateLifetimeReport {
  positiveControl: boolean;
  runCount: number;
  killed: number;
  survived: number;
  escapeCount: number;
  escapes: MutationGateEscape[];
  window?: ReturnType<typeof windowIdentity>;
}

/** Fold every supplied verdict, including verdicts before the gather marker. */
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
  const window = r.window?.complete ? undefined : r.window;
  const suffix = window ? ` - folded over ${window.label}, not all history` : "";
  const windowLines = window
    ? [window.rowsKept === undefined
      ? "Window: truncation not reported."
      : `Window: kept ${window.rowsKept} row(s), dropped ${window.droppedRows} older row(s) (${window.droppedBytes} bytes), ` +
        `${window.unreadRotations} older rotation(s) unread, oldest kept timestamp ${window.oldestKeptTs ?? "unavailable"}.`]
    : [];
  if (!r.positiveControl) {
    return [
      `## Mutation gate lifetime (D-10, W1-T393) — NO POSITIVE CONTROL: 0 verdicts recorded${suffix}`,
      ...windowLines,
      "",
      window
        ? `No \`${MUTATION_GATE_VERDICT_STEP}\` ledger line was found in this window. The escape count is unmeasured.`
        : "This is NOT \"zero escapes\" — it is an unmeasured history (P48: no naked zero). No " +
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
    `## Mutation gate lifetime (D-10, W1-T393): ${r.runCount} run(s) recorded${suffix}`,
    ...windowLines,
    "",
    `Has \`mutation-ratchet\`${window ? "" : " EVER"} concluded FAILURE on a PR${window ? " in this window" : ""}: ` +
      `${r.escapeCount > 0 ? "YES" : "NO"} (${r.escapeCount} escape(s))`,
    `Killed ${r.killed} / survived ${r.survived} (supporting totals — never a stand-in for the escape count above)`,
    "",
    "Escapes:",
    ...escapeLines,
  ].join("\n");
}

// ── §5A/§9 replay pass-rate (W1-T165) ──
// READ ONLY: folds `recordReplayResults`' {@link REPLAY_RESULT_STEP} lines for THIS CYCLE only.

/** Cycle pass-rate; `ranThisCycle: false` (P48) means unmeasured, never 0%. */
export interface ReplayCalibration {
  ranThisCycle: boolean;
  total: number;
  passed: number;
  rate: number;
}

/** Fold replay lines since `sinceTs` (undefined: all-time); non-boolean `passed` is not counted. */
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

/** Runs whose `dispatch.task_record` row reads absent (W1-T16481). No marker row is unmeasured, never zero (P48). */
export type ReconWithoutSpec = { kind: "unmeasured" } | { kind: "measured"; runIds: string[] };

function reconWithoutSpec(records: LedgerRecord[], runs: RunSummary[]): ReconWithoutSpec {
  const inScope = new Set(runs.map((r) => r.runId));
  const marks = records.filter((r) => r.step === "dispatch.task_record" && inScope.has(r.run_id ?? ""));
  if (marks.length === 0) return { kind: "unmeasured" };
  return { kind: "measured", runIds: [...new Set(marks.filter((r) => r.state === "absent" && r.delivery !== "inline").map((r) => r.run_id!))].sort() };
}

function renderReconWithoutSpec(r: ReconWithoutSpec): string {
  if (r.kind === "unmeasured") return "RECON WITHOUT SPEC — unmeasured";
  return r.runIds.length === 0
    ? "RECON WITHOUT SPEC — none (0)"
    : `RECON WITHOUT SPEC — ${r.runIds.length}: ${r.runIds.join(", ")}`;
}

/** PRIMARY CONTROL: caps one retro pass so an OOM retry cannot re-scope a larger window. */
export const RETRO_MAX_RUNS_PER_PASS = 40;

export function retroRunWindow(runs: RunSummary[], sinceTs?: string, runCap = RETRO_MAX_RUNS_PER_PASS) {
  const inWindow = sinceTs ? runs.filter((run) => run.startTs > sinceTs) : runs;
  const scoped = inWindow.length > runCap ? inWindow.slice(0, runCap) : inWindow;
  const consumedThroughTs = scoped.at(-1)?.startTs ?? sinceTs;
  // The next window starts strictly after the cursor. A run tied with it has this pass to publish.
  const deferredRunIds = new Set(inWindow.slice(scoped.length)
    .filter((run) => consumedThroughTs === undefined || run.startTs > consumedThroughTs)
    .map((run) => run.runId));
  return { scoped, consumedThroughTs, runsDeferred: inWindow.length - scoped.length, deferredRunIds };
}

export function retroCreditsForPass<T extends CreditRow>(
  rows: T[], deferredRunIds: ReadonlySet<string>, creditedKeys?: ReadonlySet<string>,
): T[] {
  return withoutCredited(rows.filter((row) => !deferredRunIds.has(row.runId)), creditedKeys);
}

export interface RetroGather {
  sinceTs?: string;
  totalRuns: number;
  unmovedGoals?: LedgerRecord[];
  consumedThroughTs?: string;
  runsDeferred: number;
  creditTimes: ReadonlyMap<string, number>;
  byType: TypeCalibration[];
  byClass: ClassCalibration[];
  /** This week's burn by recorded model (W1-T250), present only with `mounts`. */
  weeklyBurnByModelClass?: ModelClassWeeklyBurn[];
  verdicts: Record<string, number>;
  mergedSince: RunSummary[];
  /** The SHIPPED union (W1-T51) — ledger ∪ GitHub-derived, ownership-asserted, correction-aware. */
  shipped: ShippedRecord[];
  /** Every named discrepancy the union found (gate-side additions AND rejected foreign trailers). */
  discrepancies: string[];
  uncredited?: ReturnType<typeof uncreditedMergesSince>;
  /** W1-T73: every MERGED run whose `review.posted` matched a degraded-success signal. */
  degradedSuccess: DegradedSuccessFinding[];
  /** Merged-run shapes shared by 2+ runs: procedural-learning candidates (W1-T87/P13). */
  proceduralCandidates: ProceduralCandidate[];
  /** Bounded, marker-scoped `unmet_criteria`/`reasons` from failed reviews (W1-T2928). */
  failedReviewFeedback: FailedReviewFeedback[];
  /** Review reasons recurring across tasks, proposed for ratification; no corpus write (W1-T2928). */
  failedReviewCandidates: FailedReviewReasonCandidate[];
  /** Drafted SKILL.md per procedural candidate (W1-T2766). Never written; only `rmd approve` ratifies. */
  skillDrafts: SkillDraft[];
  learningsNow: number;
  learningsAtMarker: number;
  /** Set when `github.unavailable()` named a reason; `shipped` is then not a complete count (W1-T132). */
  githubUnavailable?: string;
  /** Failure distribution by MAST category (W1-T89/P18); with no mapping, all report unmapped. */
  mast: MastCategoryDistribution;
  /** Prior cycle's `mast.byCategory` for the trend; absent on the first MAST-coded retro. */
  priorMastCategoryCounts?: Record<string, number>;
  /** Guard-fired blocks this cycle, off the same mapping and window as `mast` (W1-T91/P23). */
  infrastructureEvents: InfrastructureEvent[];
  /** W1-T91/P23: `infrastructureEvents` by (guard, check) — the trend naming a host signal. */
  infrastructureRecurrence: InfrastructureRecurrence[];
  /** W1-T91/P23: per-task defect counts over `scoped`, excluding every guard-fired event. */
  taskDefectCounts: Record<string, number>;
  /** W1-T105: unharvested follow-ups over the FULL ledger, deduped against `opts.openTitles`. */
  followups: FollowupHarvest;
  findingNextActions?: ReturnType<typeof findingNextActionStates>;
  /** Read failures in the retained window, including before publication advanced the marker. */
  followupRecordCheckErrors?: string[];
  /** Mutation kill/survive/escape record over all retained rows (W1-T393/D-10). */
  mutationGateLifetime: MutationGateLifetimeReport;
  /** Golden replay pass-rate for THIS cycle ({@link replayPassRateForCycle}, W1-T165). */
  replay: ReplayCalibration;
  /** G-17 Architect-lane spend share over the FULL `records`; see its window fields (W1-T2239). */
  architectLaneShare: ArchitectLaneShareReport;
  /** Plan-coherence census, ALWAYS present (W1-T2642): without `opts.planCoherence` it is a stated `unexamined`,
   *  since omission would read as "nothing calls this". */
  planCoherence: PlanCoherenceReport;
  closureByClass: ClassClosure[];
  guardFireCounts: GuardFireCount[];
  reconWithoutSpec: ReconWithoutSpec;
  priorLedgerRead?: string;
}

/** The deterministic gather. Pure over injected `github`; without it `shipped` is ledger-only, unasserted. */
export function buildGather(opts: {
  ledgerNdjson: string;
  ledgerRead?: RetroLedgerRead;
  learningsMd: string;
  sinceTs?: string;
  creditedKeys?: ReadonlySet<string>;
  maxRunsPerPass?: number;
  learningsAtMarker?: number;
  /** GitHub gateway for the SHIPPED union (W1-T51/P9). Omit to fall back ledger-only. */
  github?: ShippedGithub;
  /** Loaded verdict -> MAST mapping (W1-T89/P18); omit and failures report unmapped. */
  mastMapping?: MastMapping;
  /** The prior cycle's `mast.byCategory` for the trend column; the marker is never read here. */
  priorMastCategoryCounts?: Record<string, number>;
  /** Open titles and proposal text for follow-up dedup (W1-T105 iv); omit and every follow-up mints. */
  openTitles?: string[];
  planOrigins?: { id: string; origin?: string }[];
  /** Loaded mounts table (W1-T250); omit and `weeklyBurnByModelClass` is omitted. */
  mounts?: Mounts;
  /** Epoch ms defining "this week", injected so buildGather stays pure. Ignored without `mounts`. */
  now?: number;
  /** Follow-up harvest's own archive ∪ live ndjson, scoped to {@link mineFollowups}' steps (W1-T1013); other
   *  miners keep `ledgerNdjson`. */
  followupLedgerNdjson?: string;
  /** Census inputs: monolith plus shard listing, or why unlistable (W1-T2642). Omitted reads `unexamined`. */
  planCoherence?: { monolith: { path: string; text: string }; shards: PlanCoherenceShardListing };
  openTaskClasses?: string[];
  priorGuardZeroStreak?: Record<string, number>;
}): RetroGather {
  const records = parseLedger(opts.ledgerNdjson);
  const mutationGate = mutationGateLifetime(records);
  if (opts.ledgerRead || opts.sinceTs !== undefined) {
    mutationGate.window = windowIdentity(opts.ledgerRead ?? { sinceTs: opts.sinceTs });
  }
  const followupRecords = opts.followupLedgerNdjson !== undefined ? parseLedger(opts.followupLedgerNdjson) : records;
  const priorRead = latestRetroLedgerRead(records);
  const priorLedgerRead = priorRead && [priorRead.rotations_opened, priorRead.unread_rotations, priorRead.rows_read,
    priorRead.rows_kept, priorRead.bytes_read, priorRead.ms].every((value) => typeof value === "number")
    ? `Previous ledger read opened ${priorRead.rotations_opened} rotations, skipped ${priorRead.unread_rotations}, ` +
      `and kept ${priorRead.rows_kept} of ${priorRead.rows_read} lines read (${priorRead.bytes_read} bytes, ${priorRead.ms} ms).`
    : undefined;
  const runs = gatherRuns(records);
  const { scoped, consumedThroughTs, runsDeferred, deferredRunIds } = retroRunWindow(runs, opts.sinceTs, opts.maxRunsPerPass);
  const merged = mergedSince(runs, opts.sinceTs);
  const union = opts.github
    ? shippedSince(runs, opts.sinceTs, opts.github)
    : { shipped: ledgerOnlyShipped(runs, opts.sinceTs), discrepancies: [] as string[] };
  const shipped = union.shipped;
  const creditedKeys = opts.creditedKeys ?? new Set<string>();
  const publishedMerged = retroCreditsForPass(merged, deferredRunIds, creditedKeys);
  const publishedShipped = retroCreditsForPass(shipped, deferredRunIds, creditedKeys);
  const publishedKeys = new Set([...publishedMerged, ...publishedShipped].map(creditedKey));
  const startTimes = new Map(runs.map((run) => [run.runId, run.startTs]));
  const creditTimes = new Map<string, number>();
  // Carry still-live prior keys as well as newly published ones.
  for (const row of [...merged, ...shipped]) {
    const key = creditedKey(row);
    if (!publishedKeys.has(key) && !creditedKeys.has(key)) continue;
    const time = Date.parse(row.mergeTs ?? startTimes.get(row.runId) ?? "");
    if (time > (creditTimes.get(key) ?? -Infinity)) creditTimes.set(key, time);
  }
  const discrepancies = [...union.discrepancies, ...ledgerCreditDiscrepancies(runs, opts.sinceTs)];
  // Checked ONCE, after the union so a healthy one gets full credit; a reason means reads are untrusted (W1-T132).
  const githubUnavailable = opts.github?.unavailable?.();
  // Computed once, shared by the events list and its recurrence trend — never two reads.
  const mapping = opts.mastMapping ?? { rows: [] };
  const mergeState = censusMergeStateFrom(shipped, opts.github, githubUnavailable);
  const infraEvents = infrastructureEvents(scoped, mapping, mergeState);
  // Mined ONCE for both candidates and drafts, so no draft lacks an observed candidate.
  const proceduralCandidates = mineProceduralCandidates(merged, records);
  const failedReviewFeedback = failedReviewFeedbackForRuns(scoped, records);
  const followups = mineFollowups(followupRecords, opts.openTitles ?? []);
  const findingNextActions = findingNextActionStates(followupRecords.filter(row => row.step === "review.finding_routed"), opts.planOrigins ?? []);
  const followupRecordCheckErrors = records
    .filter(r => r.step === "followup.record_check_unavailable")
    .map(r => `${r.ts ?? "unknown time"}: ${String(r.error)}`);
  const planCoherence = planCoherenceRung(
    opts.planCoherence?.monolith ?? { path: "plan/tasks.yaml", text: "" },
    opts.planCoherence?.shards ?? { ok: false,
      reason: "buildGather's opts.planCoherence was not supplied (no caller has wired plan/tasks.yaml + plan/tasks.d/ reads in yet)" },
  );
  const publicById = publicPlanById(opts.planCoherence);
  if (publicById !== undefined) publicPlanByHarvest.set(followups, publicById);
  return {
    sinceTs: opts.sinceTs,
    totalRuns: scoped.length,
    ...(priorLedgerRead === undefined ? {} : { priorLedgerRead }),
    consumedThroughTs,
    runsDeferred,
    creditTimes,
    byType: aggregateByType(scoped),
    // `shipped` is ALWAYS passed: it is the more-accurate-or-equal merge count, so the per-merge
    // figures never divide by the ledger-verdict count MASTER-PLAN says undercounts by over half.
    byClass: aggregateByClass(scoped, shipped),
    // FULL `runs`, never `scoped`: "this week" is an absolute calendar window, so a fresh
    // `sinceTs` must not truncate a week in progress. Omitted entirely without a `mounts` table.
    ...(opts.mounts ? {
      weeklyBurnByModelClass: aggregateWeeklyBurnByModelClass(runs, runModelAttribution(records), opts.now ?? Date.now()),
    } : {}),
    verdicts: verdictDistribution(scoped),
    unmovedGoals: [...new Map(records.filter((r) => ["goal.unmoved", "goal.moved", "goal.unmeasured"].includes(r.step ?? "") && typeof r.goal_id === "string").map((r) => [r.goal_id, r])).values()].filter((r) => r.step !== "goal.moved"),
    mergedSince: publishedMerged,
    shipped: publishedShipped,
    discrepancies,
    ...(opts.sinceTs && opts.github?.mergedCommitChanges ? {
      uncredited: uncreditedMergesSince(opts.github.mergedCommitChanges(), opts.sinceTs, new Set(shipped.map((row) => row.taskId))),
    } : {}),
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
    findingNextActions,
    ...(followupRecordCheckErrors.length > 0 ? { followupRecordCheckErrors } : {}),
    mutationGateLifetime: mutationGate,
    // `opts.sinceTs`-scoped, unlike `mutationGateLifetime`: W1-T165 asks for a per-cycle figure.
    replay: replayPassRateForCycle(records, opts.sinceTs),
    // FULL `records`: a measurement of the fleet's own allocation must not truncate (W1-T2239).
    architectLaneShare: architectLaneShare(records),
    // UNCONDITIONAL, never gated on `opts.planCoherence`. The `{ ok: false, reason }` default
    // renders `unexamined` with a stated reason, never a silent omission or a bare zero (P48).
    planCoherence,
    closureByClass: closureByClass(runs, shipped, opts.openTaskClasses ?? [], opts.sinceTs),
    reconWithoutSpec: reconWithoutSpec(records, scoped),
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

/** A thin-coverage figure is printed and flagged; only zero merges renders non-numeric, never `0` or `NaN`. */
function perMergeCell(value: number | null, turnCoverage: number): string {
  if (value === null) return `n/a (0 merges)`;
  if (turnCoverage < MIN_TURN_COVERAGE_FOR_PER_MERGE) {
    return `${value} ⚠ ${(turnCoverage * 100).toFixed(0)}% coverage — DO NOT USE`;
  }
  return `${value}`;
}

/** Per-class table (W1-T167); per-merge columns are appended after per-run ones (W1-T930). */
export function classCalibrationTable(byClass: ClassCalibration[]): string {
  const rows = byClass.map(
    (c) =>
      `| ${c.taskClass} | ${c.runs} | ${c.merged} | ${(c.mergeRate * 100).toFixed(0)}% | $${c.avgCostUsd.toFixed(3)} | ${c.avgTurns} | $${c.totalCostUsd.toFixed(3)} | ` +
      `${c.totalOutputTokens} | ${c.mergeSource} (n=${c.mergedForDenominator}) | ` +
      `${perMergeCell(c.turnsPerMerge, c.turnCoverage)} (input rows: ${c.turnInputRows}; merges: ${c.mergedForDenominator}) | ` +
      `${perMergeCell(c.outputTokensPerMerge, c.turnCoverage)} (input rows: ${c.outputTokenInputRows}; merges: ${c.mergedForDenominator}) |`,
  );
  return [
    "| task_class | runs | merged | merge rate | avg $ | avg turns | total $ | output tokens | merge source | turns/merge | output tokens/merge |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

/** Weekly burn by recorded model (W1-T250). */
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
  // A throttled, errored or absent gateway says so by name: an empty list reads INDETERMINATE, not "(none)".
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
    ...(g.priorLedgerRead === undefined ? [] : [g.priorLedgerRead]),
    `Verdicts: ${JSON.stringify(g.verdicts)}`,
    `LEARNINGS entries: ${g.learningsNow} now (${g.learningsNow - g.learningsAtMarker} added since marker)`,
    renderReconWithoutSpec(g.reconWithoutSpec),
    "",
    "## Goals needing another remedy or measurement repair — propose changes through the governed plan",
    ...(g.unmovedGoals?.length
      ? g.unmovedGoals.map((row) => `- ${row.goal_id}: ${row.baseline} -> ${row.value} (${row.measurement}, ${row.windowDays} days); ${row.pricedUsd} priced ledger USD + ${row.unpricedRows} unpriced rows; cost complete: ${row.costComplete}; tasks: ${JSON.stringify(row.tasks)}; receipt ${row.key}. ` +
          (row.step === "goal.unmeasured"
            ? `Unmeasured: ${row.reason ?? "reason not recorded"}; this observation is not causal attribution.`
            : "Propose a lower priority or another remedy through plan review; this observation is not causal attribution."))
      : ["No pending goal observations (goal.unmoved or goal.unmeasured) in this gather."]),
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
    ...(g.uncredited ? [
      "",
      "## MERGED BUT CREDITED NOWHERE",
      ...g.uncredited.listed.map(({ taskId, fileClass, sha, subject }) => `- ${taskId} · ${fileClass} · ${sha.slice(0, 12)} · ${subject}`),
      `Merges without a task ID by changed-file class — ${Object.entries(g.uncredited.unidentifiedByClass).map(([key, count]) => `${key} ${count}`).join(", ")}`,
    ] : []),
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
    ...(g.findingNextActions ?? []).map(row => `Finding ${row.finding_id}: ${row.state}${"linkedTaskId" in row ? ` ${row.linkedTaskId}` : ""}; owner ${row.task_id} ${row.pr_url}; next: ${row.next_action}`),
    ...(g.followupRecordCheckErrors?.length ? [
      "", "Origin/main record checks were unavailable; the absent-record routing arm was inactive:",
      ...g.followupRecordCheckErrors.map(error => `- ${error}`),
    ] : []),
    // W1-T2642: ALWAYS printed — `g.planCoherence` is never undefined (see its own field doc).
    "",
    renderPlanCoherence(g.planCoherence),
  ].join("\n");
}

// ── §5C plan-health sweep (W1-T20d, Standing rule 20) ──
// Authoring-time rules are forward-only, so every retro re-lints the WHOLE open queue (docs/forensics/retro.md).

/** Shipped statuses of the DECORATIVE yaml `status:` field, used only by {@link yamlMergedFallback}: real merge
 *  state is DERIVED FROM GITHUB (W1-T367). */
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

/** A corrective task per violating open task, DATA for the Architect's PR (§12 rule 27 permits auto-filing). */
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
  /** The quiet-open class (W1-T16306): counted, never re-linted, proposed, retired or dispatched. */
  quietOpen: QuietOpenCensus;
}

/** `undated` counts possibly-quiet drafts that history could not date; they are linted as before. */
export type QuietOpenCensus =
  | { kind: "counted"; count: number; oldestAgeDays: number | null; undated: number }
  | { kind: "unreadable"; reason: string };

/** What quietOpenState needs beyond merge credit, which the sweep's own `isMerged` decides. */
export type QuietFacts = Omit<Parameters<typeof quietOpenState>[1], "merged">;

export type QuietFactsRead =
  | { kind: "read"; facts: ReadonlyMap<string, QuietFacts> }
  | { kind: "unreadable"; reason: string };

/** The filed contract a later edit of `files:` or `acceptance:` rescopes. */
function contractOf(task: Task): string {
  return JSON.stringify([task.files ?? [], task.acceptance ?? []]);
}

/** Lower-cased names of the recorded recon reports; a finding for a task is a report named after its id. */
function reconReportNames(root: string): string[] {
  return ["plan/recon", "docs/recon"]
    .map((dir) => join(root, dir))
    .filter((dir) => fsMarker.existsSync(dir))
    .flatMap((dir) => fsMarker.readdirSync(dir))
    .map((name) => name.toLowerCase());
}

/**
 * Age and filed contract from first-parent plan history, findings from the recon report directories.
 * A task with no `sourcePath` or no filing commit gets no facts; history that cannot be read is `unreadable`.
 */
export function readQuietFactsFromPlanHistory(tasks: readonly Task[], nowMs: number = systemClock.now()): QuietFactsRead {
  const located = tasks.flatMap((task) => (task.sourcePath ? [{ task, path: task.sourcePath }] : []));
  const facts = new Map<string, QuietFacts>();
  if (located.length === 0) return { kind: "read", facts };
  // Records live at `<root>/plan/tasks.yaml` or `<root>/plan/tasks.d/<shard>.yaml`.
  const parent = dirname(located[0]!.path);
  const planDir = parent.endsWith("tasks.d") ? dirname(parent) : parent;
  const root = dirname(planDir);
  try {
    if (hostWorktreeGit(root, ["rev-parse", "--is-shallow-repository"], { stdio: "pipe" }).trim() !== "false") {
      return { kind: "unreadable", reason: "the checkout is shallow, so it holds no filing dates" };
    }
    // The monolith is read too: a record moved into a shard was filed there.
    const paths = new Set([join(planDir, "tasks.yaml"), ...located.map((l) => l.path)].map((p) => relative(root, p)));
    const history = hostWorktreeGit(
      root,
      ["log", "--first-parent", "--reverse", "--format=filing:%ct%ncommit %H", "--no-renames", "-p", "--unified=0", "HEAD", "--", ...paths],
      { maxBuffer: 1 << 27, stdio: "pipe" },
    );
    const wanted = new Set(located.map((l) => l.task.id));
    const filings = new Map<string, { at: number; commit: string; path: string }>();
    for (const block of history.split(/^(?=filing:\d+$)/m)) {
      const [header = "", ...sections] = block.split(/^diff --git /m);
      const commit = /^commit ([0-9a-f]+)$/m.exec(header)?.[1];
      for (const section of sections) {
        const path = /^\+\+\+ b\/(.+)$/m.exec(section)?.[1];
        if (commit === undefined || path === undefined) continue;
        for (const [id, at] of filingDatesFromPlanHistory(`${header}\n${section}`)) {
          if (wanted.has(id) && !filings.has(id)) filings.set(id, { at, commit, path });
        }
      }
    }
    const reports = reconReportNames(root);
    for (const { task } of located) {
      const filing = filings.get(task.id);
      if (!filing) continue;
      const text = hostWorktreeGit(root, ["show", `${filing.commit}:${filing.path}`], { maxBuffer: 1 << 27, stdio: "pipe" });
      const filed = parseTasksFromYaml(text, filing.path).find((t) => t.id === task.id);
      if (!filed) continue;
      const id = task.id.toLowerCase();
      facts.set(task.id, {
        ageDays: Math.floor((nowMs - filing.at) / 86_400_000),
        rescoped: contractOf(filed) !== contractOf(task),
        findingRecorded: reports.some((name) => name === `${id}.md` || name.startsWith(`${id}-`)),
      });
    }
  } catch (error) {
    return { kind: "unreadable", reason: `plan history could not be read: ${String((error as Error)?.message ?? error).split("\n")[0]}` };
  }
  return { kind: "read", facts };
}

/** Re-lint open tasks into Architect proposals (Standing rule 20). `isMerged` decides shipped state,
 * yamlMergedFallback is test-only; unresolved reads stay advisory, retired tasks are excluded (W1-T3076(a)).
 * A quiet-open draft is counted instead of linted. */
export function planHealthSweep(
  tasks: Task[],
  optsFor: (task: Task) => LintOpts = () => ({}),
  isMerged: (task: Task) => boolean = yamlMergedFallback,
  readQuietFacts: (candidates: readonly Task[]) => QuietFactsRead = readQuietFactsFromPlanHistory,
  policyFile: string = installPolicyPath(),
): PlanHealthReport {
  const quietAgeDays = fsMarker.existsSync(policyFile)
    ? loadPolicy(policyFile).values.retro.planHealthQuietAgeDays ?? DEFAULT_PLAN_HEALTH_QUIET_AGE_DAYS
    : DEFAULT_PLAN_HEALTH_QUIET_AGE_DAYS;
  const flags: PlanHealthFlag[] = [];
  const correctiveTasks: CorrectiveTaskProposal[] = [];
  const open = tasks.filter(
    (task) => !isMerged(task) && task.retirement === undefined, // shipped, or an operator's closed ruling
  );
  // The classifier, granted every fact it could want: history is read only for a task that could be quiet.
  const candidates = open.filter(
    (task) =>
      quietOpenState(task, { ageDays: Infinity, merged: false, rescoped: false, findingRecorded: false }, quietAgeDays) ===
      "quiet-open",
  );
  const read = readQuietFacts(candidates);
  const quietAges: number[] = [];
  for (const task of open) {
    const facts = read.kind === "read" ? read.facts.get(task.id) : undefined;
    if (facts && quietOpenState(task, { ...facts, merged: false }, quietAgeDays) === "quiet-open") {
      quietAges.push(facts.ageDays);
      continue;
    }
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
  const quietOpen: QuietOpenCensus =
    read.kind === "unreadable"
      ? read
      : {
          kind: "counted",
          count: quietAges.length,
          oldestAgeDays: quietAges.length === 0 ? null : Math.max(...quietAges),
          undated: candidates.filter((task) => !read.facts.has(task.id)).length,
        };
  return { flags, correctiveTasks, quietOpen };
}

function quietOpenLine(census: QuietOpenCensus): string {
  if (census.kind === "unreadable") return `Quiet-open: not counted — ${census.reason}.`;
  const oldest = census.oldestAgeDays === null ? "none" : `${census.oldestAgeDays} days`;
  const undated = census.undated === 0 ? "" : `; ${census.undated} more could not be dated`;
  return `Quiet-open: ${census.count} (oldest: ${oldest})${undated}. Counted, not closed.`;
}

/** Render the plan-health report (markdown) — printed by `--dry-run` and fed to the Architect. */
export function renderPlanHealth(report: PlanHealthReport): string {
  if (report.flags.length === 0) {
    return `## Plan-health sweep\n\nNo violations across the open queue.\n\n${quietOpenLine(report.quietOpen)}`;
  }
  return [
    "## Plan-health sweep — OPEN queue re-graded against every standing rule",
    "",
    ...report.flags.map(
      (f) => `- ${f.taskId}: ${f.violations.map((v) => `[${v.check}] ${v.message}`).join("; ")}`,
    ),
    "",
    "### Corrective tasks proposed (for the Architect's plan-only PR)",
    ...report.correctiveTasks.map((c) => `- ${c.title} (origin: ${c.origin})`),
    "",
    quietOpenLine(report.quietOpen),
  ].join("\n");
}

// ── Mining overruns for a CLASS-level fix (W1-T20d, Standing rule 20/§5C) ──
// A CLASS that overruns gets a class fix, not per-task patches (W1-T6, W1-T9, W1-T12 were one class).

/** Non-merge overrun/blocked verdicts, excluding host guard failures (not a reason to decompose tasks).
 * {@link CREDITED_VERDICTS} and `awaiting_merge` are not mineable. docs/forensics/retro.md. */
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

/** ONE proposal per (type, risk) class with at least `opts.threshold` (default 2) overruns. */
export function mineOverrunClasses(
  runs: RunSummary[],
  opts: { threshold?: number } = {},
): ClassOverrunProposal[] {
  return mineOverrunClassesCounted(runs, opts).proposals;
}

/** {@link mineOverrunClasses} plus the count skipped as `neverWorked`, a host condition (W1-T4711). */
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

// Degraded-success mining (W1-T73): MERGED runs with weaker proof than required, read from
// review.posted.proof_exec; signals are DATA (docs/forensics/retro.md).

/** A run's LATEST `review.posted` facts; a run may re-post across fix strikes. */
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

/** Latest `review.posted` per run_id; never-posted runs have no entry. */
export function latestReviewPostedByRun(records: LedgerRecord[]): Map<string, ReviewPostedSummary> {
  return latestReviewPostedBy(records, (r) => (r.run_id ? String(r.run_id) : undefined));
}

/** Latest review by PR, else run_id: since 2026-09-13 review rows carry their own `review-PR<n>-…` run id. */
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

/** Recurrence key for a classifier-prefixed reason; free prose stays evidence, never grouped. */
export function reviewReasonClassifierKey(reason: string): string | undefined {
  const normalized = reason.trim().replace(/\s+/g, " ");
  const classifier = normalized.match(/^([a-z][a-z0-9 -]{1,60}):\s+(.+)$/i);
  if (!classifier) return undefined;
  const prefix = classifier[1]!.toLowerCase();
  if (prefix === "remudero-review") return undefined;
  return `${prefix}: ${classifier[2]!.toLowerCase()}`;
}

/** Pure projection of failed-review feedback for these runs. */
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

/** A classifier reason repeated across independent tasks, awaiting ratification. */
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

/** Bucket key for a finding category; no space after the colon, so never a {@link reviewReasonClassifierKey}. */
export function reviewFindingCategoryKey(category: string): string {
  return `finding-category:${category.trim().toLowerCase()}`;
}

/** Threshold counts DISTINCT task ids, so one task re-posting cannot manufacture a candidate. */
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
    // W1-T15531: posted reasons rarely share a classifier key; finding categories recur, so bucket each.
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

/** Render candidates for Architect ratification; this module never writes `learnings/`. */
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

/** Signal table: row 1 is the canonical fixture (RETRO-1784213948025 / W1-T65), row 2 W1-T73's second class. */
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

/** Claimed PASSes on MERGED runs matching a {@link DegradedSuccessSignal}, one finding per signal (W1-T73). */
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

// Procedural-success mining (W1-T87/P13): clean first-attempt merges with every criterion OBSERVED, shapes
// computed from DATA; phraseProceduralCandidate is the only LLM seam (docs/forensics/retro.md).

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

/** Shapes shared by `opts.threshold`+ merged runs (default 2; one is anecdote). Pure, no LLM or I/O. */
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

// ── Follow-up harvest (W1-T105) ──
// Operator requirement: follow-up research, actions and tasks "get added to the plan". run-task.ts ledgers each
// `## Follow-ups` entry as `report.followups`; this mines them into proposals (§12 rule 27, W1-T2456).

/** One followup entry off a `report.followups` event, with provenance and a stable `entryId`. */
export interface FollowupCandidate {
  entryId: string;
  type: "research" | "task" | "action";
  text: string;
  runId: string;
  taskId: string;
  /** A harvest refusal reason for decorative status flips and same-pass near-copies. */
  reason?: string;
  /** Entry kept when this candidate duplicates an earlier request in the same pass. */
  siblingOf?: string;
  prUrl?: string;
  headSha?: string;
}

/** What to show, what was covered, and lines the CALLER appends; `--dry-run` stays a pure read. */
export interface FollowupHarvest {
  candidates: FollowupCandidate[];
  deduped: FollowupCandidate[];
  harvestLines: LedgerLine[];
  /** W1-T17172: each candidate's {@link FollowupEvidence}, by entryId; set only by {@link attachFollowupEvidence}. */
  evidence?: Record<string, FollowupEvidence>;
}

/** Significant words only (>=3 chars), so "a"/"is"/"to" noise cannot inflate overlap. */
function significantWords(s: string): Set<string> {
  return new Set((s.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []));
}

/** 60% of `text`'s significant words appear in `titleWords`; asymmetric since notes are terser than titles. */
function followupMatchesTitle(text: string, titleWords: Set<string>): boolean {
  const textWords = significantWords(text);
  if (textWords.size === 0) return false;
  let overlap = 0;
  for (const w of textWords) if (titleWords.has(w)) overlap++;
  return overlap / textWords.size >= 0.6;
}

// W1-T2638: refuse decorative yaml status flips BEFORE minting an id. W1-T367's GitHub projection governs
// eligibility. Refuse only edits toward merged-meaning or invalid TASK_STATUSES; ambiguity HARVESTS.

/** TASK_STATUSES (plan.ts:15-26), mirrored so this leaf needs no plan-loader dependency. */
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

/** plan.ts's `MERGED_STATUSES`: hand-setting `status:` to either is what W1-T367 refutes. */
const MERGED_MEANING_STATUSES = new Set(["merged", "done"]);

/** An entry naming the yaml `status:` field (colon spelling), not `retirement:` or bare "status". Exported
 *  for both-arm tests (`_RE` census). */
export const STATUS_FIELD_RE = /`?status:`?\s*field/i;

/** The value asked for, or `undefined` when unclear; ambiguity always harvests. */
function statusFlipTarget(text: string): string | undefined {
  const fromTo = text.match(/field\s+from\s+[`'"]?[a-z0-9]+[`'"]?\s+to\s+[`'"]?([a-z0-9]+)[`'"]?/i);
  if (fromTo) return fromTo[1]!.toLowerCase();
  const bareTo = text.match(/status:`?\s*field[^.]*?\bto\s+[`'"]?([a-z0-9]+)[`'"]?/i);
  if (bareTo) return bareTo[1]!.toLowerCase();
  return undefined;
}

/** The REASON to record (refutation, fail-close, remedy) for an in-scope decorative flip, else `undefined`. */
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

function dedupeWithinPass(candidate: FollowupCandidate, accepted: readonly FollowupCandidate[]): string | undefined {
  const lookupShaped = hasRecordLookupShape(candidate.text);
  // A record lookup's shared wording can hide a second action, even in its reason clause.
  const peers = accepted.filter((entry) => entry.type === candidate.type &&
    (entry.text === candidate.text || (!lookupShaped && !hasRecordLookupShape(entry.text))));
  const decision = mergeOrKeep(
    { id: candidate.entryId, text: candidate.text },
    peers.map(({ entryId, text }) => ({ id: entryId, text })),
  );
  return decision.action === "merge" ? decision.id : undefined;
}

function siblingDedupReason(entryId: string): string {
  return `same-pass near-copy of kept follow-up ${entryId}`;
}

/** Pure, idempotent harvest of unharvested report.followups; writes nothing. Tracking survives the marker.
 * Entry id run_id:ts:index (W1-T2252) prevents collisions across call sites. openTitles dedupes covered work. */
export function mineFollowups(records: LedgerRecord[], openTitles: string[] = []): FollowupHarvest {
  const processed = new Set<string>();
  const routeKey = (row: LedgerRecord) => JSON.stringify([row.finding_id, row.head_sha, row.review_decision_digest]);
  const unknownRoutes = new Set<string>();
  for (const r of records) {
    if (r.step === "review.finding_routed" && r.route === "unknown") unknownRoutes.add(routeKey(r));
    if (r.step === "followup.harvested" || r.step === "followup.deduped") {
      const id = typeof r.entry_id === "string" ? r.entry_id : undefined;
      if (id) processed.add(id);
    }
  }
  // Tokenized once per title, not per (entry × title).
  const openTitleWordSets = openTitles.map(significantWords);
  const candidates: FollowupCandidate[] = [];
  const deduped: FollowupCandidate[] = [];
  const harvestLines: LedgerLine[] = [];
  for (const r of records) {
    const routed = r.step === "review.finding_routed";
    if (routed && (r.route !== "follow-up" || unknownRoutes.has(routeKey(r)))) continue;
    if (r.step !== "report.followups" && !routed) continue;
    const entries = routed ? [{ type: "task", text: `Review finding ${r.finding_id}: ${r.pr_url} head ${r.head_sha}, ${r.path}:${r.line}. ${String(r.mechanism ?? "").slice(0, 500)}` }] :
      Array.isArray(r.entries) ? (r.entries as Array<{ type?: string; text?: string }>) : [];
    entries.forEach((e, i) => {
      const type = e?.type;
      const text = e?.text;
      if (type !== "research" && type !== "task" && type !== "action") return;
      if (typeof text !== "string" || !text.trim()) return;
      const entryId = routed ? `finding:${r.finding_id}` : `${r.run_id ?? "?"}:${r.ts ?? "?"}:${i}`;
      if (processed.has(entryId)) return;
      processed.add(entryId);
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
      const siblingOf = isDup ? undefined : dedupeWithinPass(candidate, candidates);
      const reason = siblingOf === undefined ? statusFlipReason : siblingDedupReason(siblingOf);
      if (isDup || siblingOf !== undefined) {
        deduped.push({
          ...candidate,
          ...(reason !== undefined ? { reason } : {}),
          ...(siblingOf !== undefined ? { siblingOf } : {}),
        });
        harvestLines.push({
          run_id: candidate.runId,
          task_id: candidate.taskId,
          step: "followup.deduped",
          entry_id: entryId,
          type,
          text,
          ...(reason !== undefined ? { reason } : {}),
        });
      } else {
        candidates.push(candidate);
        harvestLines.push({ run_id: candidate.runId, task_id: candidate.taskId, step: "followup.harvested", entry_id: entryId, type, text });
      }
    });
  }
  return { candidates, deduped, harvestLines };
}

/** W1-T17172: the ledger half of {@link FollowupEvidence}; an unread ledger is never an empty one. */
export type FollowupRetryRows =
  | { outcome: "found"; rows: Array<Record<string, unknown>> }
  | { outcome: "unreadable"; reason: string };

/** W1-T17172: what a follow-up harvest may read about one retry. Each half keeps its own outcome and reason. */
export interface FollowupEvidence {
  /** findTaskInCatalogs' answer for the task id, untouched (an unavailable record keeps its `reason`). */
  record: TaskLookupResult;
  /** The catalog that held the record, or undefined when no record was found. */
  catalog?: "public" | "ops";
  /** The retry run's ledger rows: found (possibly empty) or unreadable with the reader's reason. */
  rows: FollowupRetryRows;
}

export interface FollowupEvidenceReaders {
  lookup?: typeof findTaskInCatalogs;
  readRows?: typeof ledgerRowsForSync;
  lookupSources?: TaskLookupOptions;
}

/**
 * W1-T17172: resolve the task record and the retry run's ledger rows for a follow-up harvest, read-only. The two reads
 * are independent: a failed record read keeps its reason and leaves readable rows in place, and an unreadable ledger
 * is `unreadable`, never `found` with no rows. A readable ledger with no row for the run is `found` with an empty list.
 */
export async function resolveFollowupEvidence(
  input: { taskId: string; retryRunId: string; stateDir: string; byId?: Map<string, Task> },
  readers: FollowupEvidenceReaders = {},
): Promise<FollowupEvidence> {
  const lookup = readers.lookup ?? findTaskInCatalogs;
  const readRows = readers.readRows ?? ledgerRowsForSync;
  let record: TaskLookupResult;
  try {
    record = await lookup(input.taskId, { ...readers.lookupSources, stateDir: input.stateDir, byId: input.byId ?? new Map() });
  } catch (error: unknown) {
    record = { outcome: "unreadable", reason: error instanceof Error ? "task-lookup-error" : "task-lookup-thrown" };
  }
  let rows: FollowupRetryRows;
  try {
    const read: LedgerRowsForSyncResult = readRows(input.stateDir, { runIds: [input.retryRunId] }, { refuseIncomplete: true });
    rows = read.ok ? { outcome: "found", rows: read.rows } : { outcome: "unreadable", reason: "ledger-unread" };
  } catch (error: unknown) {
    rows = { outcome: "unreadable", reason: error instanceof Error ? "ledger-read-error" : "ledger-read-thrown" };
  }
  return { record, ...(record.outcome === "found" ? { catalog: record.catalog } : {}), rows };
}

/** W1-T17172: the public plan each harvest was mined beside, kept off the enumerable harvest so no serializer sees it. */
const publicPlanByHarvest = new WeakMap<FollowupHarvest, Map<string, Task>>();

/** The public plan's tasks by id, off the same plan bytes the census reads; undefined when none were supplied. */
function publicPlanById(input: { monolith: { path: string; text: string }; shards: PlanCoherenceShardListing } | undefined): Map<string, Task> | undefined {
  if (input === undefined || !input.shards.ok) return undefined;
  const byId = new Map<string, Task>();
  for (const { path, text } of [input.monolith, ...input.shards.entries]) {
    try {
      for (const task of parseTasksFromYaml(text, path, undefined, {}, "preserve-external")) byId.set(task.id, task);
    } catch (error: unknown) {
      // A blob that does not parse contributes no task; the lookup then answers from the catalogs it can read.
      void error;
    }
  }
  return byId;
}

/** One line naming what a candidate's evidence read found, never a verdict; a refusal keeps its reason. */
export function followupEvidenceSummary(evidence: FollowupEvidence): string {
  const record = evidence.record.outcome === "found" ? `${evidence.catalog} catalog`
    : evidence.record.outcome === "unreadable" ? `unreadable (${evidence.record.reason})` : "absent";
  const rows = evidence.rows.outcome === "found" ? `${evidence.rows.rows.length} row(s)` : `unreadable (${evidence.rows.reason})`;
  return `record: ${record}; retry rows: ${rows}`;
}

/**
 * W1-T17172: supply each unharvested candidate's retry-specific evidence, resolved from its own task and run ids. One
 * resolution per distinct (task, run); a failed half never stops the harvest, and nothing is written.
 */
export async function attachFollowupEvidence(harvest: FollowupHarvest, stateDir: string,
  readers: FollowupEvidenceReaders = {}): Promise<void> {
  const resolved = new Map<string, Promise<FollowupEvidence>>();
  const evidence: Record<string, FollowupEvidence> = {};
  for (const candidate of harvest.candidates) {
    const key = `${candidate.taskId}\0${candidate.runId}`;
    if (!resolved.has(key)) {
      resolved.set(key, resolveFollowupEvidence({ taskId: candidate.taskId, retryRunId: candidate.runId, stateDir,
        byId: publicPlanByHarvest.get(harvest) }, readers));
    }
    evidence[candidate.entryId] = await resolved.get(key)!;
  }
  if (harvest.candidates.length > 0) harvest.evidence = evidence;
}

/** Append harvest lines so neither candidate nor dedup match re-mints. Real retros only. */
export function recordFollowupHarvest(harvest: FollowupHarvest, deps: LedgerWriterDeps): void {
  const writeLedger = deps.writeLedger ?? appendLedger;
  for (const line of harvest.harvestLines) writeLedger(deps.ledgerPath, line);
}

/** Each line a CANDIDATE citing its origin, never a filing instruction (§12 rule 27, W1-T2456). */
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
  const titleMatches = harvest.deduped.filter((entry) => entry.siblingOf === undefined);
  if (titleMatches.length > 0) {
    lines.push(
      "",
      `(${titleMatches.length} entr${titleMatches.length === 1 ? "y" : "ies"} matched an existing open ` +
        "title and was not re-minted: " +
        titleMatches.map((d) => `"${d.text}"`).join("; ") +
        ")",
    );
  }
  for (const entry of harvest.deduped) {
    if (entry.siblingOf !== undefined) lines.push("", `"${entry.text}" — ${siblingDedupReason(entry.siblingOf)}.`);
  }
  return lines.join("\n");
}

// Follow-up routing (W1-T2458): mineFollowups -> the registry's single writer, then inbox tiering and
// `rmd approve`, deliberately less authority than §12 rule 27 permits (docs/forensics/retro.md).

/** Authority by type: research and task may become proposals; action asks a human. Declines stay harvested. */
export const FOLLOWUP_TYPE_ROUTES: Readonly<Record<FollowupCandidate["type"], "propose" | "not-plan-shaped">> = {
  research: "propose",
  task: "propose",
  action: "not-plan-shaped",
};

/** One routing outcome; a decline always NAMES its arm. */
export type FollowupRouteOutcome =
  | { candidate: FollowupCandidate; routed: true; proposalId: string }
  | {
      candidate: FollowupCandidate;
      routed: false;
      arm: "title-dedup" | "type-not-plan-shaped" | "self-referential" | "dispatch-only" | "settled-question" | "target-record-absent" | "record-lookup";
      reason: string;
    };

/** Leading, word-bounded "implement <taskId>" self-asks only; losing discoveries is worse than duplicates.
 * Shared by {@link isSelfReferentialFollowup} and {@link pruneSelfReferentialFollowups}. */
function textAsksToImplementItsOwnTask(text: string, taskId: string): boolean {
  const trimmed = taskId.trim();
  if (!trimmed || trimmed === "?") return false;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\s*implement\\s+${escaped}\\b`, "i").test(text);
}

/** Does the text just ask to implement its own task? Needs no new read or merge state (W1-T2563). */
export function isSelfReferentialFollowup(candidate: FollowupCandidate): boolean {
  return textAsksToImplementItsOwnTask(candidate.text, candidate.taskId);
}

// W1-T2613, dispatch-only refusal: originating task + bare-dispatch phrase + no other action verb. Cross-task
// asks still route. The heuristic can wrongly decline real work, and every decline reason says so.

/** Bare-dispatch-ask phrases; a heuristic with a known false-decline risk. */
const DISPATCH_ONLY_MARKERS: RegExp[] = [/\bready to implement\b/i, /\bready to build\b/i, /\bhand(?: it)? off\b/i];

/** Real-work verbs; any match overrides {@link DISPATCH_ONLY_MARKERS} (keeps the W1-T2470 control routed). */
const NAMES_REAL_WORK_MARKERS: RegExp[] = [/\bre-?run\b/i, /\bverify\b/i, /\bclose[ds]?\b/i, /\bcheck\b/i, /\baudit\b/i];

/** `undefined` unless a BARE dispatch ask for its own task; any id returned is `candidate.taskId`. */
function dispatchOnlyReferent(candidate: FollowupCandidate): string | undefined {
  if (candidate.taskId === "?" || candidate.taskId === "") return undefined;
  const escapedId = candidate.taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!new RegExp(`\\b${escapedId}\\b`).test(candidate.text)) return undefined;
  if (!DISPATCH_ONLY_MARKERS.some((re) => re.test(candidate.text))) return undefined;
  if (NAMES_REAL_WORK_MARKERS.some((re) => re.test(candidate.text))) return undefined;
  return candidate.taskId;
}

// W1-T15703, record-lookup refusal: ~30 filed tasks only asked "Locate the W1-T<n> record", which
// findTaskInCatalogs (src/lib/task-lookup.ts) answers. Decline only one id, a locate/recover verb and record
// noun; a verb denylist is never complete, so every word must be lookup vocabulary (ALLOWLIST), and words
// doubling as action verbs may not open a clause. Anything else routes.

const TASK_ID_MENTION = /\bW1-T\d+\b/g;
const LOCATE_VERB = /\b(?:locat(?:e|es|ed|ing)|recover(?:s|ed|ing)?)\b/i;
const RECORD_NOUN = /\b(?:records?|yaml|shard|acceptance criteria|catalog)\b/i;

function hasRecordLookupShape(text: string): boolean {
  return LOCATE_VERB.test(text) && RECORD_NOUN.test(text);
}

const RECORD_CORRECTION_VERBS = [/\bcorrect\b/i, /\brepair\b/i, /\bre-point\b/i, /\bre-path\b/i];
const RECORD_CORRECTION_TASK_ID_MENTION = new RegExp(`\\b${MINTED_TASK_ID_RE.source.slice(1, -1)}\\b`, "g");
/** Reporting verbs only say where the answer goes, so they may open a clause. */
const LOOKUP_VERBS = new Set(("locate locates located locating recover recovers recovered recovering " +
  "report record name note establish confirm").split(" "));
const LOOKUP_GLUE = new Set(("the a an its their it this that where what whether which is are was were has have " +
  "had been be not never of in on at from within for by and or then to missing lives exists landed merged " +
  "acceptance criteria criterion git ops yaml history status authoritative real before implementation").split(" "));
/** Record nouns that are also verbs: fine mid-clause, but after a clause boundary they name a second action. */
const VERB_SHAPED_NOUNS = new Set(
  "records task tasks file files shard catalog design test tests proof plan entry".split(" "));
const CLAUSE_BOUNDARY = new Set(["", "and", "then", "to", "or", ",", ";", ":", ".", "!", "?", "—", "–", "-", "("]);

// W1-T17151: real asks end in a reason and use a typographic apostrophe (71 missed, 2026-12-05 to 15). A reason
// gets its own allowlist of where-looked/not-found words; any other word may name work, so it routes.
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

// W1-T17621: asks also say where to look or why; those are set aside first. Each form is narrow: a code span
// counts only as a path or read-only command, so "and `npm run fix`" still names work.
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
  if (!hasRecordLookupShape(asked)) return undefined;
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

// W1-T2645, settled-question refusal (yaml-status dispatch misdiagnosis, fourth recurrence).
// SETTLED_QUESTIONS is DATA: add rows, not branches. Match proposed WRITES, not bare "status"; fail open.
// Decline promotion ONLY, never harvest (docs/forensics/retro.md).

/** A question the plan already answered: DATA, never a code branch. */
export interface SettledQuestionRow {
  id: string;
  /** True only for a proposed WRITE of the decided kind, so ambiguity routes. */
  matches: (text: string) => boolean;
  /** The deciding record, cited for verification. */
  decidedIn: string;
  /** Routing reason; names `decidedIn` verbatim. */
  reason: string;
}

/** A proposed hand-write of yaml `status:`; narrower than a bare mention, and needs no word "field" unlike
 *  `STATUS_FIELD_RE`. */
export const TASK_STATUS_FIELD_WRITE_RE =
  /\bstatus:\s*(?:`?\s*field`?\s+)?from\s+[`'"]?[a-z][\w-]*[`'"]?\s+to\s+[`'"]?[a-z][\w-]*[`'"]?/i;

/** One row, justified by four recurrences; a later question is another row. */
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

/** First matching row, or `undefined`; `rows` is a parameter so tests can prove it is DATA. */
export function findSettledQuestion(text: string, rows: readonly SettledQuestionRow[] = SETTLED_QUESTIONS): SettledQuestionRow | undefined {
  return rows.find((row) => row.matches(text));
}

/** Stable registry id from `entryId` (never `text`), so re-adds are refused. */
export function followupProposalId(candidate: FollowupCandidate): string {
  return `followup:${candidate.entryId}`;
}

/** Route follow-ups through inbox.ts's single writer, `updateProposalRegistry`. Named refusals: title-dedup
 * (harvest), type ({@link FOLLOWUP_TYPE_ROUTES}), settled-question (before drafting; W1-T2645), target-record-absent,
 * dispatch-only (W1-T2613), record-lookup (W1-T15703), self-referential (W1-T2617). Always `evidenceAnchors: []`: prose is not
 * grep evidence. {@link followupProposalId} makes publication idempotent. */
export function routeFollowupsToRegistry(harvest: FollowupHarvest, deps: FollowupRegistryDeps & {
  /** Defaults to {@link SETTLED_QUESTIONS}; `[]` disables the settled-question predicates. */
  settledQuestions?: readonly SettledQuestionRow[];
  /** Origin/main's plan records; unavailable means the target-record-absent arm is inactive. */
  recordResolves?: (taskId: string) => boolean;
}): FollowupRouteOutcome[] {
  const updateRegistry = deps.updateRegistry ?? updateProposalRegistry;
  const settledQuestions = deps.settledQuestions ?? SETTLED_QUESTIONS;
  const outcomes: FollowupRouteOutcome[] = [];

  for (const candidate of harvest.deduped) {
    outcomes.push({
      candidate,
      routed: false,
      arm: "title-dedup",
      reason: candidate.siblingOf === undefined
        ? "already declined by mineFollowups' own followupMatchesTitle dedup arm (harvest.deduped)"
        : siblingDedupReason(candidate.siblingOf),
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
    if (deps.recordResolves && RECORD_CORRECTION_VERBS.some(verb => verb.test(candidate.text)) &&
        RECORD_NOUN.test(candidate.text)) {
      const absentIds = [...new Set(candidate.text.match(RECORD_CORRECTION_TASK_ID_MENTION) ?? [])]
        .filter(id => !deps.recordResolves!(id));
      if (absentIds.length > 0) {
        outcomes.push({
          candidate,
          routed: false,
          arm: "target-record-absent",
          reason: `no plan record for ${absentIds.join(", ")} exists on origin/main in either surface ` +
            `(plan/tasks.yaml or plan/tasks.d/<id>-<slug>.yaml); a correction can be re-proposed once the ` +
            `record is filed or its id is fixed by an operator`,
        });
        continue;
      }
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
            `${c.prUrl ? `, ${c.prUrl}` : ""}${c.headSha ? `, head ${c.headSha}` : ""})` +
            (harvest.evidence?.[c.entryId] ? ` [${followupEvidenceSummary(harvest.evidence[c.entryId]!)}]` : ""),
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

/** The retro caller owns this signal across publication and disposes handlers on every arm. No lock timeout:
 * termination cancels the waiter instead of leaving an orphan write. */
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

/** As synchronous publication, but lock acquisition yields; outcomes and marks stay private until committed. */
export async function publishFollowupHarvestAsync(harvest: FollowupHarvest,
  deps: Omit<Parameters<typeof routeFollowupsToRegistry>[1], "updateRegistry"> & Parameters<typeof recordFollowupHarvest>[1],
  wait: UpdateProposalRegistryOpts, evidenceReaders?: FollowupEvidenceReaders): Promise<FollowupRouteOutcome[]> {
  const pending: LedgerLine[] = [];
  // W1-T17172: the instance state dir is the ledger's own directory; the reads are read-only and never block publication.
  await attachFollowupEvidence(harvest, dirname(deps.ledgerPath), evidenceReaders);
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

/** Publish BEFORE marking harvested: a failed write stays retryable, and replay dedups by stable id. */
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

// Follow-up retirement (W1-T2563): routing only appended. With `evidenceAnchors: []` nothing can prove drift, so
// parse the originating task from the summary and retire on its merge; every outcome names the risk of
// retiring LIVE work left undone (docs/forensics/retro.md).

/** One batched merged-referent read per pass. `"unreadable"` retires nothing: WAIT (W1-T130). */
export type FollowupReferentRead =
  | {
      kind: "ok";
      merged: ReadonlySet<string>;
      /** Merged PR numbers, for PR referents (W1-T3524: 62 of 114 follow-ups). Absent leaves the PR arm silent. */
      mergedPrs?: ReadonlySet<number>;
    }
  | { kind: "unreadable" };

/** Originating task id parsed from a minted summary; `undefined` for foreign or non-`followup:` proposals. */
export function followupOriginatingTaskId(proposal: Proposal): string | undefined {
  if (!proposal.id.startsWith("followup:")) return undefined;
  return /— from (\S+) \(run /.exec(proposal.summary)?.[1];
}

/** PR-<n> at the same summary position as {@link followupOriginatingTaskId}, so both readers agree. Task-id
 * retirement never matched PR referents: 62/114 open follow-ups on 2026-09-13 (11 of 12 sampled had merged). */
export function followupOriginatingPr(proposal: Proposal): number | undefined {
  const referent = followupOriginatingTaskId(proposal);
  const digits = /^PR-(\d+)$/.exec(referent ?? "")?.[1];
  return digits === undefined ? undefined : Number(digits);
}

/** A retired proposal, what settled it, and the false-positive risk. */
export interface FollowupRetireOutcome {
  proposalId: string;
  taskId: string;
  reason: string;
}

/** Shared registry writer for follow-up routing, retirement and pruning. */
export interface FollowupRegistryDeps {
  registryPath: string;
  /** Injectable; production uses {@link updateProposalRegistry}. */
  updateRegistry?: (
    registryPath: string,
    update: (current: Proposal[]) => Proposal[] | null,
    opts?: UpdateProposalRegistryOpts,
  ) => Proposal[] | null;
}

/** Retire follow-ups whose originating task merged; unlike board-review this removes the entry, since registry
 *  SIZE is the problem. `"unreadable"` retires nothing. */
export function retireSettledFollowups(read: FollowupReferentRead, deps: FollowupRegistryDeps): FollowupRetireOutcome[] {
  if (read.kind === "unreadable") return [];

  const updateRegistry = deps.updateRegistry ?? updateProposalRegistry;
  let outcomes: FollowupRetireOutcome[] = [];

  updateRegistry(deps.registryPath, (current) => {
    const settled: FollowupRetireOutcome[] = [];
    for (const p of current) {
      const taskId = followupOriginatingTaskId(p);
      if (taskId === undefined) continue;
      // W1-T3524: a PR referent settles when that PR MERGED, with the same false-positive risk.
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

// ── Self-referential follow-up prune (W1-T2617) ──
// {@link isSelfReferentialFollowup} only stops FUTURE mints. Per the W1-T190 doctrine (heal existing drift too),
// this prunes existing rows in ONE write through the same writer.

/** A routed follow-up's text parsed from `summary`; `undefined` if not the minted shape. */
function followupSummaryText(summary: string): string | undefined {
  return /^follow-up harvest \[[a-z]+\]: ([\s\S]*) — from \S+ \(run /.exec(summary)?.[1];
}

/** A pruned proposal and what matched; mirrors {@link FollowupRetireOutcome}. */
export interface FollowupPruneOutcome {
  proposalId: string;
  taskId: string;
  reason: string;
}

/** Prune self-asks by {@link isSelfReferentialFollowup} in one write. Foreign summaries stay; idempotent. */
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

/** Injected phrasing: receives ONLY the mined candidate; the model only phrases. */
export interface ProceduralPhraseDeps {
  phrase: (candidate: ProceduralCandidate) => string | Promise<string>;
}

/** A draft shaped like a `LearningEntry`, no parallel store; tagged `subsystem: "procedural"`. */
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

/** The ONLY step touching an LLM; `deps.phrase` sees just the mined candidate. */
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

// ── PROMOTION CANDIDATE GATE (W1-T1059) ──
// The promotion pass and report section are RETIRED (2026-09-29, DECISIONS.md: nothing read the output). This
// gate stays with learnings.ts for the rebuild that decision names.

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
// Recency silently won over a CONTRADICTING learning. {@link keyContradictionCandidates} pairs entries without an
// LLM; {@link flagContradictions} asks an advisory judge whether they OPPOSE; {@link applyContestedLifecycle}
// marks both `contested`, which `selectLearnings` excludes. Only an Architect-authored resolution picks a winner.

/** Two `active` entries sharing a `subsystem` and a `files` glob; `key` is scan-order stable. */
export interface ContradictionCandidatePair {
  key: string;
  a: LearningEntry;
  b: LearningEntry;
}

/** The `files` globs two entries share, sorted (empty ⇒ no overlap, no pair). */
function sharedFileGlobs(a: string[], b: string[]): string[] {
  return a.filter((g) => b.includes(g)).sort();
}

/** Pure mining over `active` entries, SORTED BY ID so `key` ignores array order. */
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

/** The judge dependency: it only judges the deterministic pair. */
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

/** Return only pairs judged opposing; refinements keep recency-overwrite. Nothing is mutated. */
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

/** NEVER AUTO-RESOLVED: returns a new array with both entries of each finding `contested`, naming partners.
 *  Findings come only from `active` pairs, so no prior decision is overwritten. */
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

/** A finding as a §2 QUESTION for the backlog; both entries stay excluded, never won by recency. */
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

/** An Architect decision for one pair; never derived from the judge or recency. */
export interface ContradictionResolution {
  activeId: string;
  supersededId: string;
  by?: string;
  reason?: string;
}

/** Re-admit `activeId`, supersede `supersededId`, ledger `contradiction.resolved` with `by` and `reason`: the
 *  ONLY resolver of `contested` entries. */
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

// Citation mining (W1-T419, W1-T2760): selectLearnings ranks by cited, but hand-stamped dates left it dead. Mine
// learnings.injected.matched_ids and git-log learnings#<id>; stamp only ACTIVE entries (docs/forensics/retro.md).
// INJECTION is not USE: learnings.used rows (worker.ts's parseLearningsUsed) are tagged, aggregated and stamped
// SEPARATELY, NEVER SUMMED. mineGitLogCitations is unchanged; an absent kind is "injected".

/** One citation of a learning id; `kind` absent means `"injected"` (pre-W1-T2760 producers). */
export interface CitationEvidence {
  id: string;
  /** ISO date (or full timestamp); only lexicographic ("latest wins") order matters. */
  date: string;
  /** `"injected"` (put in a prompt, or git-log mention) or `"used"` (a `LEARNINGS_USED` claim checked by
   *  {@link parseLearningsUsed}). */
  kind?: "injected" | "used";
}

/** Injected and used ids mined separately; malformed or unknown rows are ignored without throwing. */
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

/** A git-log commit as {@link mineGitLogCitations} needs it; this module reduces already-read text. */
export interface GitLogCommit {
  date: string;
  message: string;
}

/** One evidence per (commit, id), so subject-and-body mentions count once. */
export function mineGitLogCitations(commits: GitLogCommit[]): CitationEvidence[] {
  const out: CitationEvidence[] = [];
  // Ids are alphanumeric plus hyphen, so the class excludes `.` (a sentence-ending period).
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

/** Per-kind totals and latest dates (W1-T2760): `citedCount`/`cited` injected, `usedCount`/`used` used. */
export interface CitationStamp {
  citedCount?: number;
  cited?: string;
  usedCount?: number;
  used?: string;
}

/** One {@link CitationStamp} per id; the kinds are never summed, and a kind with no evidence has no field. */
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

/** {@link LearningEntry} plus the USED fields, a `retro.ts`-local extension until persistence needs more. */
export type StampedLearningEntry = LearningEntry & { used?: string; usedCount?: number };

/** Stamp ACTIVE entries into a new array; others and unevidenced halves are untouched (W1-T2760). */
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

/** Ids whose stamps moved (either kind), returning only changed halves to avoid no-op diffs (W1-T1248). */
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

/** Edit only `cited`/`cited_count` lines (stringifying would reflow). Missing ids are no-ops; an absent
 * `cited_count` is added after `cited`. */
interface EntryBlockLocation {
  start: number;
  end: number;
  block: string;
}

/** One entry's `- id:` block; shared by write and baseline compare so both agree on its extent. */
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

/** Read-only {@link locateEntryBlock}, for baselines and fresh reads (W1-T1267). */
export function extractEntryBlock(text: string, id: string): string | undefined {
  return locateEntryBlock(text, id)?.block;
}

/** Write one date/count pair (cited or used) into `block`, identically for either half. */
function stampDateCountPair(block: string, dateKey: string, date: string, countKey: string, count: number): string {
  const dateLine = `  ${dateKey}: "${date}"`;
  const countLine = `  ${countKey}: ${count}`;
  const dateLineRe = new RegExp(`^  ${dateKey}:.*$`, "m");
  const countLineRe = new RegExp(`^  ${countKey}:.*$`, "m");
  if (dateLineRe.test(block)) {
    block = block.replace(dateLineRe, dateLine);
  } else {
    // No prior date line: append before trailing whitespace, as quarantineEntryInText does.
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

/** Stamp cited and used halves independently in raw YAML, preserving unstamped ones (W1-T2760). */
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

/** Each id's raw block as the decision saw it, captured right after computing `changed` (W1-T1267). */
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

/** A baseline-vs-fresh mismatch, named so the ledger row explains it without opening the shard. */
export interface CitationBaselineRefusal {
  id: string;
  /** First differing YAML key (e.g. `"lifecycle"`), or `"block"` if the line count changed. */
  field: string;
  before: string;
  after: string;
}

// The pass owns `used`/`used_count` too, so the compare ignores them like `cited` (W1-T2760).
const CITATION_STAMP_LINE_RE = /^ {2}(cited|cited_count|used|used_count):.*$/;

/** Drop the lines {@link stampCitationInShardText} owns; compare everything ELSE. */
function withoutCitationStampLines(block: string): string[] {
  return block.split("\n").filter((line) => !CITATION_STAMP_LINE_RE.test(line));
}

/** `undefined` when nothing outside the stamp lines moved, else id, first differing field and values. */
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
  // Unreachable in practice after the loop; a defined fallback so a mismatch never reads as unchanged.
  return { id, field: "block", before: "(present)", after: "(missing)" };
}

/** Fetch once, then read `origin/main:<relPath>`, not stale files. No remote or path gives undefined
 * (best-effort), avoiding false refusals. */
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
  /** Ids actually written; an id in no shard is skipped, since the corpus on disk is the truth. */
  stampedIds: string[];
  /** Ids refused because `origin/main` moved from the baseline; not retried, always present (W1-T1267). */
  refused: CitationBaselineRefusal[];
  /** `git show` of the new commit (patch + stat) — omitted when `committed` is false. */
  diff?: string;
}

/** Stamp and stage changed shards, commit only a nonempty stage; never add, drop or re-lifecycle entries.
 * An empty map short-circuits. A baselined id whose non-evidence text moved is refused alone (W1-T1267). */
export function stampCitationsAndCommit(opts: {
  worktreePath: string;
  /** Absolute path, typically `join(worktreePath, "learnings")`. */
  learningsDir: string;
  changed: Map<string, CitationStamp>;
  commitMessage?: string;
  /** Per-id baseline block (design ii), from {@link captureCitationBaselines}. */
  baselines?: Map<string, string>;
  /** Injectable for tests; default {@link defaultFreshShardTextReader}. */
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
          // `fresh === undefined` (offline, or not yet on origin/main) is no signal: stamp as if unbaselined.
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
  credited_keys?: string[];
  /** This cycle's `mast.byCategory` for the next trend; old markers yield no trend (W1-T89/P18). */
  mast_category_counts?: Record<string, number>;
  guard_zero_streak?: Record<string, number>;
}

export function markerForPublishedGather(gather: RetroGather, ts: string): RetroMarker {
  const markerTime = Date.parse(ts);
  return {
    ts,
    learnings_count: gather.learningsNow,
    runs_seen: gather.totalRuns,
    mast_category_counts: gather.mast.byCategory,
    guard_zero_streak: guardZeroStreakRecord(gather.guardFireCounts),
    credited_keys: [...gather.creditTimes].filter(([, time]) => time > markerTime).map(([key]) => key),
  };
}

/** state/last-retro.json exists but will not parse. Not "absent": that would replay the consumed window and
 *  double-count. */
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

/** Load the last-retro marker: ENOENT -> undefined (the only first-ever signal); unparseable -> throws
 *   {@link MarkerCorruptError}; else the RetroMarker. */
export function loadMarker(path: string): RetroMarker | undefined {
  let raw: string;
  try {
    raw = fsMarker.readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw e;
  }
  try {
    const marker = JSON.parse(raw) as RetroMarker;
    if (marker?.credited_keys !== undefined &&
        (!Array.isArray(marker.credited_keys) || !marker.credited_keys.every((key) => typeof key === "string"))) {
      throw new TypeError("credited_keys must be an array of strings");
    }
    return marker;
  } catch (e) {
    throw new MarkerCorruptError(path, e);
  }
}

/** The three states `resolveMarkerForGather` distinguishes for a retro caller. */
export type MarkerResolution =
  | { kind: "absent" }
  | { kind: "corrupt"; error: MarkerCorruptError }
  | { kind: "ok"; marker: RetroMarker };

/** Branch on `.kind`: absent widens to full history, corrupt aborts, ok scopes `sinceTs`. Never collapse
 * to marker | undefined. */
export function resolveMarkerForGather(path: string): MarkerResolution {
  try {
    const marker = loadMarker(path);
    return marker === undefined ? { kind: "absent" } : { kind: "ok", marker };
  } catch (e) {
    if (e instanceof MarkerCorruptError) return { kind: "corrupt", error: e };
    throw e;
  }
}

/** Atomic save (temp file, then `renameSync`): a torn read was once taken for first-ever-retro. */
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

// ── W1-T160: retro cadence trigger + integrity gate ──
// A pure TRIGGER the daemon polls against the marker, and an INTEGRITY GATE the unattended path runs before
// writing: the gather must credit the window's merges. Thresholds are POLICY DATA (Rule 2).

/** Merges since the marker that fire; override via {@link RetroTriggerPolicy}, never a call-site literal. */
export const DEFAULT_RETRO_MERGES_THRESHOLD = 25;

/** Days since the marker that fire regardless: a quiet-week staleness floor. */
export const DEFAULT_RETRO_DAYS_THRESHOLD = 7;

/** Trigger policy-as-data (Rule 2), `?? DEFAULT` overrides as in daemon.ts. */
export interface RetroTriggerPolicy {
  mergesThreshold: number;
  daysThreshold: number;
  /** Optional (W1-T2289): fire on this many unharvested candidates, the retro's own input depth. Undefined
   *  reuses `mergesThreshold`; a distinct number belongs in policy.yaml. */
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

/** Pure trigger (W1-T160): merges OR days (no marker is infinite), plus pending follow-ups (W1-T2289,
 * default 0). Reason precedence: merges, days, followups. */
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

/** Unattended integrity gate (W1-T160): abort if the trigger saw merges but the gather credits none (throttle,
 * ownership rejection, outage). Operator-run `rmd retro` is human-watched. */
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

// W1-T4664: unpublished retros keep the marker, so unchanged counts refired: 24 of 37 within an hour, each a
// 379-suite Opus attempt (2026-09-25..28). The wait now doubles per failure in a marker cycle with NO CEILING;
// another threshold of merges exits early, and publication resets.

/** A recorded attempt; `markerTs` is `null` (not `undefined`) for no marker so it round-trips JSON. */
export interface RetroAttemptRecord {
  retroAttemptAt: string;
  markerTs: string | null;
  /** Merges seen at this attempt: the floor for the next merges-based exit. */
  mergesSinceMarker: number;
  /** Consecutive failures in this marker cycle, this one included. */
  streak: number;
}

/** Backoff policy-data (Rule 2), `?? DEFAULT` override shape. */
export interface RetroBackoffPolicy {
  /** The 1st failure's wait, in ms — doubles per ADDITIONAL consecutive failure, no ceiling. */
  baseDelayMs: number;
  /** A further this-many-merges since the failed attempt also opens an early exit. */
  mergesThreshold: number;
}

/** Default matches the old flat 6h fence, so only a second failure waits longer. */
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

/** Pure (W1-T4664): no attempt or a moved marker is a fresh cycle; else the doubling delay or merges floor
 * opens first, both uncapped. */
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
  // Six hours doubled passes Date's range at streak 30. Eligibility compares the original deadline and merge
  // floor: never clamp to a fake date or let formatting throw.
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

/** PURE (W1-T4664): the next record for an attempt at `at`; the streak grows in the same marker cycle, else
 *  resets to 1. */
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

/** Absent or damaged reads `undefined` (permits retry; a soft fence, not a lock), unlike {@link loadMarker}. */
export function loadRetroAttemptRecord(path: string): RetroAttemptRecord | undefined {
  let raw: string;
  try {
    raw = fsMarker.readFileSync(path, "utf8");
  } catch {
    // Deliberately erased: ENOENT or any read failure leaves nothing to fence, and must not stall the retro.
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
    // As above: a damaged record permits a retry rather than wedging the trigger.
    return undefined;
  }
}

/** Atomic save, staged then renamed, as {@link saveMarker}. */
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

// ── docs/ORIENTATION.md: the Architect handoff doc (W1-T39) ──
// Current state, next runnable task and never-do invariants; MAINTAINED BY `rmd retro`, never hand-edited.

/** Normalise ONE line: drop `**TITLE**` emphasis, squeeze whitespace; never join lines. */
function cleanRuleLine(s: string): string {
  return s.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
}

/** Keep line breaks and interior blanks (W1-T2483): folding broke the three-line citation window in
 * test/rule-15-16-filing-misattribution.test.ts. */
function joinRuleLines(lines: string[]): string {
  const cleaned = lines.map(cleanRuleLine);
  while (cleaned.length > 0 && cleaned[cleaned.length - 1] === "") cleaned.pop();
  return cleaned.join("\n");
}

/** The numbered invariants of MASTER-PLAN.md `## 12. Standing rules`, so ORIENTATION.md cannot drift; `[]` if
 *  the heading is gone, so a rename never aborts a retro. */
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
      // A bullet is trailing prose after the numbered list, not a wrapped rule line.
      flush();
      break;
    } else if (current.length > 0) {
      // Continuation lines, blanks included (ignored before the first rule; paragraph breaks inside one).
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
  /** Next runnable task, by the same DAG and GitHub status as `rmd drain`; `undefined` if none. */
  nextTask?: Task;
  /** MASTER-PLAN §12 Standing rules, extracted via {@link extractStandingRules}. */
  standingRules: string[];
}

/** One rule as a markdown item keeping line breaks (W1-T2483): bulleted first line, indented continuations. */
function orientationBullet(rule: string): string[] {
  const [first, ...rest] = rule.split("\n");
  return [`- ${first}`, ...rest.map((l) => (l === "" ? "" : `  ${l}`))];
}

/** Pure render of docs/ORIENTATION.md; the caller writes it. */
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

/** A backtick-quoted function-shaped identifier in NET STATE prose (retro-time `unwired_export`). Narrow: needs
 *  a case transition or underscore. */
const BACKTICK_SYMBOL_RE = /`([a-zA-Z_][a-zA-Z0-9_]*)`/g;

function looksLikeSymbolName(name: string): boolean {
  return /[a-z][A-Z]|_/.test(name);
}

/** Roughly a sentence around `index`, whitespace collapsed. */
function snippetAround(text: string, index: number, radius = 140): string {
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + radius);
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

/** A NET STATE symbol {@link "./reachability.js".isExportReachable} reports unreached (`net_state_claim`). */
export interface NetStateCapabilityAdvisory {
  symbol: string;
  file: string;
  snippet: string;
}

/** Review-time's reachability scan over MASTER-PLAN NET STATE prose (W1-T322 iii). Reports, never rewrites;
 *  `checkoutDir` is the live tree. */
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

/** Advisory only; never blocks. */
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

// ── PLAN-STATE TRUTH RUNG (W1-T410, split from W1-T392) ──
// Re-derives ids MASTER-PLAN.md asserts UNBUILT against the gather's merge resolver; no new gateway. The
// extractor BINDS the assertion to its subject by CLAUSE: a line scope picks up sibling counts
// (docs/forensics/retro.md).

/** A `not-shipped` phrase. No `g` flag, so `.test()` carries no `lastIndex`. */
const NOT_SHIPPED_PHRASE_RE = /not shipped|unbuilt|did not ship/i;

/** Full or bare task id; `g`-flagged but used only via `match`, which resets `lastIndex`. */
const TASK_ID_RE = /\b(?:W\d+-T\d+|T\d+)\b/g;

/** A proposal id, deliberately not `g` (`.test()` would alternate). Only the SKIPPED COUNT is reported. */
const PROPOSAL_ID_RE = /\bP\d+[A-Za-z]?(?:\([ivxlc]+\))?/i;

/** Strong clause delimiters only; en-dash or comma splits would sever assertions. */
const CLAUSE_SPLIT_RE = /[—;]/;

/** Bare `T\d+` is `W1-T\d+` in this corpus; full ids pass through. */
function normalizeAssertedTaskId(raw: string): string {
  return /^W\d+-/.test(raw) ? raw : `W1-${raw}`;
}

/** Bound ids, phrase-bearing lines examined, and how many bound a proposal id. */
export interface AssertedUnbuiltExtraction {
  ids: string[];
  examinedLines: number;
  proposalOnlyLines: number;
}

/** Ids MASTER-PLAN.md asserts unbuilt, clause-bound; proposal-only clauses are counted, never resolved. */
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

/** The gather's merge resolver by raw string id; `undefined` is "no opinion", never "unmerged". */
export type PlanStateTruthResolver = (taskId: string) => { merged: boolean; prUrl?: string } | undefined;

/** An id asserted unbuilt but reported merged: name the false claim, not the count. */
export interface PlanStateTruthFinding {
  taskId: string;
  prUrl?: string;
}

/** States: unavailable (no resolver), unexamined (positive control failed), clean, findings (merged ids
 * asserted unbuilt). Findings block and outrank plan-health. */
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

/** Resolve asserted-unbuilt ids (W1-T410). Empty extraction or all unresolved blocks as unexamined;
 * proposal-only subjects count as proposalOnlyLines on a clean report. */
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

/** Four states, rendered distinctly, ahead of plan-health since a contradiction outranks it. */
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

/** Mirrors {@link PlanStateTruthReport}; no `unavailable` since no gateway is read, and an unlistable
 *  `plan/tasks.d/` is `unexamined`. */
/** A discriminated union: `Array.isArray` cannot narrow `readonly T[] | object`. */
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

/** Compare task existence across plan/tasks.yaml and plan/tasks.d/*.yaml (W1-T2642). `shards.ok: false` is
 * unexamined, never clean (P48); a missing shard directory is zero shards. */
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
    // An unparseable blob throws `PlanError`: the module stays strict and the rung reports `unexamined` (P48).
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

/** Three states, rendered distinctly; never a bare zero (P48), so clean states its counts. */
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


// Retro publication escalation (W1-T2988): failure retains the marker. On 2026-09-06 it was frozen three days
// (172 triggers, no done, ~49 min per subprocess). Report once per episode; NOT a retry cap.

/** One failure episode; a second escalation inside it is suppressed, so a restart cannot re-open the issue (as
 *  run-task.ts's {@link DISK_HEADROOM_EPISODE_MS}). */
export const RETRO_PUBLICATION_EPISODE_MS = 6 * 60 * 60 * 1000;

/** PRIMARY CONTROL: escalate after TWO failures (W1-T2988). One may be transient; nothing else notices a
 * stuck retro, so raising this silences its only signal. */
export const RETRO_PUBLICATION_STRIKE_CAP = 2;

/** The fields read; structural (not `LedgerLine`) so status.ts's `readLedgerLines` injects without a cast. */
export interface RetroLedgerRowView {
  readonly step?: unknown;
  readonly ts?: unknown;
}

/** The decision with its reason, so the two cannot disagree. */
export interface RetroPublicationEscalationDecision {
  escalate: boolean;
  strikes: number;
  reason: string;
}

/** PURE. Whether repeated publication failure earns escalation, from `retro.preflight_failed` (strikes) and
 * `retro.publication.escalated` (episode dedup) rows. */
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

/** Context for {@link escalateRetroPublicationFailure}; injected `issues` keeps tests off the network. */
export interface RetroPublicationEscalationCtx {
  owner: string;
  repo: string;
  ledgerPath: string;
  runId: string;
  /** Absent: the real `gh` gateway for `owner/repo`. Without this default the only production caller passed none
   *  and every escalation landed `escalation.failed` with `delivered: false`. */
  issues?: Parameters<typeof tryEscalate>[1]["issues"];
  /** The raw `gh` stand-in for that default gateway (`ghIssueGateway`'s own `opts.exec`); tests only. */
  ghExec?: (args: string[]) => string;
  episodeMs?: number;
  strikeCap?: number;
  nowMs?: number;
  /** REQUIRED and injected: importing status.ts's reader would pull in the console's read model. */
  readLedger: (path: string) => readonly RetroLedgerRowView[];
}

/** Escalate a repeated publication failure once per episode, returning why. NEVER touches the marker:
 * advancing it would discard the unread runs. */
/** A `failing_tests`/`cancelled_tests` field as names; tolerates array, comma string or absence (old rows). */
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
  // Exit class and tests come from the NEWEST retro.preflight_failed row (RetroPrepublishResult carries neither),
  // the same source the notice points to.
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
  // W1-T2993: CANCELLED is not failing. Listing cancelled subtests as "Failing tests" once cost three days of
  // diagnosis on the wrong files, so they get their own section, first.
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
