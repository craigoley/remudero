/**
 * Flight signals (Layer 1) — MASTER-PLAN §4B, W1-T20.
 *
 * Deterministic, per-turn tripwires computed from the worker's stream-json.
 * These predicates FIRE; they never JUDGE (Standing rule 2/12) — a trip only
 * INVOKES the Layer-2 flight judge (W1-T21); on its own a trip decides
 * nothing. Every predicate here is a PURE function over a distilled
 * transcript: same input, same verdict, no side effects, no LLM — so each is
 * unit-testable off a recorded fixture without ever spawning a worker.
 *
 * Six predicates (§4B design):
 *   - burn rate            vs the task-type baseline (spend/turn against the mount's expectation)
 *   - diff growth          per turn (a diff ballooning turn-over-turn)
 *   - repeated tool calls   the same call (name + input) issued again and again
 *   - error-signature loop  count only occurrence N>=3 of a fingerprinted error
 *                           (the analyze-diagnostics discipline: one failure is
 *                           noise, three is a loop)
 *   - scope drift           files touched vs the task's declared files
 *   - stall timeout         no progress within a turn-count / wall-clock bound
 *
 * {@link evaluateFlightSignals} ORs their trips into one tripwire signal — it
 * decides nothing beyond "trip or no trip"; Layer 2 is the judgment layer.
 *
 * {@link TurnSnapshot} is the boundary between the RAW stream-json and these
 * predicates. {@link extractTurnSnapshots} reduces a raw SDK-shaped message
 * array (the same shape `collectWorkerResult` in worker.ts consumes) into
 * `TurnSnapshot[]`, so a real run's stream and a recorded test fixture both
 * feed the identical predicate surface.
 */

import { createHash } from "node:crypto";
import type { LedgerLine } from "./ledger.js";

/** One tool call as observed in a turn's stream-json (an assistant `tool_use` block). */
export interface TurnToolCall {
  name: string;
  input: unknown;
}

/**
 * Distilled per-turn facts pulled from the worker's stream-json. Predicates
 * operate ONLY on this shape — never on the raw stream directly — so a
 * fixture author can hand-build a transcript without reproducing full
 * SDK message envelopes.
 */
export interface TurnSnapshot {
  /** 1-based turn index, matching the SDK's `num_turns` counting. */
  turn: number;
  toolCalls: TurnToolCall[];
  /** Running total of diff lines (added+removed) through this turn. Monotonic non-decreasing. */
  cumulativeDiffLines: number;
  /** Running total of distinct files touched (Write/Edit/MultiEdit/NotebookEdit) through this turn. */
  filesTouched: string[];
  /** Fingerprinted error signatures surfaced THIS turn (empty when the turn was clean). */
  errorSignatures: string[];
  /** Running total spend through this turn, USD. Monotonic non-decreasing. */
  cumulativeCostUsd: number;
  /** Wall-clock ms since run start when this turn completed. Monotonic non-decreasing. */
  elapsedMs: number;
}

export interface FlightSignalConfig {
  /** The mount's task-type expectation, USD/turn (§4B "vs the task-type baseline"). */
  burnRateBaselineUsdPerTurn: number;
  /** A single turn's marginal spend trips at baseline * this multiplier. Default 3. */
  burnRateToleranceMultiplier?: number;
  /** A single turn's marginal diff-line growth trips above this. Default 400. */
  maxDiffLinesPerTurn?: number;
  /** Occurrences of an identical tool call (name+input) that trip repetition. Default 3 (N>=3). */
  repeatedToolCallThreshold?: number;
  /** Occurrences of an identical error signature that trip the error loop. Default 3 (N>=3). */
  errorSignatureThreshold?: number;
  /** Consecutive turns with no diff growth that trip the stall predicate. Default 8. */
  stallTurns?: number;
  /** Wall-clock ms since the last diff growth that trips the stall predicate. Default 15 minutes. */
  stallWallClockMs?: number;
  /**
   * Files/directories the task declared in scope. A touched path is in scope when it
   * equals a declared entry or sits under a declared directory prefix. EMPTY means "no
   * declared scope" — the predicate never trips (a caller that hasn't wired the task's
   * declared files yet gets no false positives, never a false "everything drifted").
   */
  declaredFiles?: string[];
}

const DEFAULTS = {
  burnRateToleranceMultiplier: 3,
  maxDiffLinesPerTurn: 400,
  repeatedToolCallThreshold: 3,
  errorSignatureThreshold: 3,
  stallTurns: 8,
  stallWallClockMs: 15 * 60 * 1000,
} as const;

export type PredicateName =
  | "burn_rate"
  | "diff_growth"
  | "repeated_tool_call"
  | "error_signature_loop"
  | "scope_drift"
  | "stall_timeout";

// worker.ts imports this module; the writer constant is pinned to this literal by a test.
export const FLIGHT_SIGNAL_TRIPPED_READ_STEP = "worker.flight_signal.tripped";

export type FlightSignalRunOutcome = "merged" | "not-merged";
export type FlightSignalTripCounts = Record<FlightSignalRunOutcome | "unknown", number>;

/** Measurement only: count distinct runs per predicate using supplied outcomes, never inferred verdicts. */
export function summarizeFlightSignalTrips(
  rows: readonly Readonly<LedgerLine>[],
  outcomes: ReadonlyMap<string, FlightSignalRunOutcome>,
): Record<PredicateName, FlightSignalTripCounts> {
  const empty = (): FlightSignalTripCounts => ({ merged: 0, "not-merged": 0, unknown: 0 });
  const counts: Record<PredicateName, FlightSignalTripCounts> = {
    burn_rate: empty(),
    diff_growth: empty(),
    repeated_tool_call: empty(),
    error_signature_loop: empty(),
    scope_drift: empty(),
    stall_timeout: empty(),
  };
  const seen = new Map<PredicateName, Set<string>>();
  for (const row of rows) {
    if (row.step !== FLIGHT_SIGNAL_TRIPPED_READ_STEP) continue;
    if (typeof row.predicate !== "string" || !Object.hasOwn(counts, row.predicate)) continue;
    const predicate = row.predicate as PredicateName;
    let runs = seen.get(predicate);
    if (!runs) {
      runs = new Set<string>();
      seen.set(predicate, runs);
    }
    if (runs.has(row.run_id)) continue;
    runs.add(row.run_id);
    counts[predicate][outcomes.get(row.run_id) ?? "unknown"] += 1;
  }
  return counts;
}

export interface PredicateVerdict {
  predicate: PredicateName;
  tripped: boolean;
  /** Human-readable evidence — what fired, or why nothing did. Never used for control flow. */
  evidence: string;
}

export interface FlightSignalVerdict {
  /** OR of every predicate's `tripped` — the single tripwire signal that invokes Layer 2. */
  tripped: boolean;
  /** All six predicate verdicts, in the fixed order above, tripped or not. */
  predicates: PredicateVerdict[];
}

function notTripped(predicate: PredicateName, evidence: string): PredicateVerdict {
  return { predicate, tripped: false, evidence };
}

/** Deterministic key ordering so `{a:1,b:2}` and `{b:2,a:1}` hash identically. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

/** A tool call's identity for repetition detection: name + stable-stringified input.
 *
 * LEDGER CONTRACT: the digest is lowercase-hex sha256 of `name`, one NUL byte, then the key-sorted JSON of `input`.
 * worker.ts's `toolCallFingerprint` HMACs that digest (of the canonicalised input) under a per-process key and ledgers
 * 16 hex characters of the result. test/nul-escape-equivalence.test.ts pins the digests; do not re-derive them. */
export function hashToolCall(call: TurnToolCall): string {
  return createHash("sha256").update(`${call.name}\0${stableStringify(call.input)}`).digest("hex");
}

// ── Predicates ──────────────────────────────────────────────────────────

/** Marginal (last-turn) spend vs the task-type baseline. */
export function burnRatePredicate(
  snapshots: TurnSnapshot[],
  config: FlightSignalConfig,
): PredicateVerdict {
  if (snapshots.length === 0) return notTripped("burn_rate", "no turns observed");
  const tolerance = config.burnRateToleranceMultiplier ?? DEFAULTS.burnRateToleranceMultiplier;
  const limit = config.burnRateBaselineUsdPerTurn * tolerance;
  const last = snapshots[snapshots.length - 1];
  const prevCost = snapshots.length >= 2 ? snapshots[snapshots.length - 2].cumulativeCostUsd : 0;
  const marginal = last.cumulativeCostUsd - prevCost;
  const tripped = marginal > limit;
  return {
    predicate: "burn_rate",
    tripped,
    evidence: `turn ${last.turn} spent $${marginal.toFixed(4)} vs baseline $${config.burnRateBaselineUsdPerTurn.toFixed(4)} × ${tolerance} = $${limit.toFixed(4)} limit`,
  };
}

/** Marginal (last-turn) diff-line growth vs a per-turn cap. */
export function diffGrowthPredicate(
  snapshots: TurnSnapshot[],
  config: FlightSignalConfig,
): PredicateVerdict {
  if (snapshots.length === 0) return notTripped("diff_growth", "no turns observed");
  const cap = config.maxDiffLinesPerTurn ?? DEFAULTS.maxDiffLinesPerTurn;
  const last = snapshots[snapshots.length - 1];
  const prevLines = snapshots.length >= 2 ? snapshots[snapshots.length - 2].cumulativeDiffLines : 0;
  const marginal = last.cumulativeDiffLines - prevLines;
  const tripped = marginal > cap;
  return {
    predicate: "diff_growth",
    tripped,
    evidence: `turn ${last.turn} grew the diff by ${marginal} lines vs a ${cap}-line/turn cap`,
  };
}

/** Any identical tool call (name+input) issued `repeatedToolCallThreshold`+ times. */
export function repeatedToolCallPredicate(
  snapshots: TurnSnapshot[],
  config: FlightSignalConfig,
): PredicateVerdict {
  const threshold = config.repeatedToolCallThreshold ?? DEFAULTS.repeatedToolCallThreshold;
  const counts = new Map<string, { count: number; name: string }>();
  for (const snap of snapshots) {
    for (const call of snap.toolCalls) {
      const key = hashToolCall(call);
      const entry = counts.get(key);
      if (entry) entry.count += 1;
      else counts.set(key, { count: 1, name: call.name });
    }
  }
  let worst: { count: number; name: string } | undefined;
  for (const entry of counts.values()) {
    if (!worst || entry.count > worst.count) worst = entry;
  }
  const tripped = (worst?.count ?? 0) >= threshold;
  return {
    predicate: "repeated_tool_call",
    tripped,
    evidence: worst
      ? `tool "${worst.name}" issued with identical input ${worst.count}× (threshold ${threshold})`
      : "no tool calls observed",
  };
}

/** Fingerprinted error occurring `errorSignatureThreshold`+ times across the transcript. */
export function errorSignatureLoopPredicate(
  snapshots: TurnSnapshot[],
  config: FlightSignalConfig,
): PredicateVerdict {
  const threshold = config.errorSignatureThreshold ?? DEFAULTS.errorSignatureThreshold;
  const counts = new Map<string, number>();
  for (const snap of snapshots) {
    for (const sig of snap.errorSignatures) {
      counts.set(sig, (counts.get(sig) ?? 0) + 1);
    }
  }
  let worstSig: string | undefined;
  let worstCount = 0;
  for (const [sig, count] of counts) {
    if (count > worstCount) {
      worstCount = count;
      worstSig = sig;
    }
  }
  const tripped = worstCount >= threshold;
  return {
    predicate: "error_signature_loop",
    tripped,
    evidence: worstSig
      ? `error "${worstSig}" recurred ${worstCount}× (threshold ${threshold})`
      : "no errors observed",
  };
}

function inScope(file: string, declared: string[]): boolean {
  return declared.some((d) => file === d || file.startsWith(d.endsWith("/") ? d : `${d}/`));
}

/** Any touched file outside the task's declared scope. No-op when no scope was declared. */
export function scopeDriftPredicate(
  snapshots: TurnSnapshot[],
  config: FlightSignalConfig,
): PredicateVerdict {
  const declared = config.declaredFiles ?? [];
  if (declared.length === 0) {
    return notTripped("scope_drift", "no declared scope — nothing to drift against");
  }
  const allTouched = snapshots.length ? snapshots[snapshots.length - 1].filesTouched : [];
  const offenders = allTouched.filter((f) => !inScope(f, declared));
  return {
    predicate: "scope_drift",
    tripped: offenders.length > 0,
    evidence:
      offenders.length > 0
        ? `touched ${offenders.length} file(s) outside declared scope: ${offenders.join(", ")}`
        : `all ${allTouched.length} touched file(s) within declared scope`,
  };
}

/** No diff growth for `stallTurns`+ consecutive turns, or `stallWallClockMs`+ since the last growth. */
export function stallTimeoutPredicate(
  snapshots: TurnSnapshot[],
  config: FlightSignalConfig,
): PredicateVerdict {
  if (snapshots.length === 0) return notTripped("stall_timeout", "no turns observed");
  const stallTurns = config.stallTurns ?? DEFAULTS.stallTurns;
  const stallWallClockMs = config.stallWallClockMs ?? DEFAULTS.stallWallClockMs;

  // Walk forward tracking the last turn where the diff actually grew.
  let lastGrowthIndex = -1; // -1 = never grew
  for (let i = 0; i < snapshots.length; i++) {
    const prevLines = i > 0 ? snapshots[i - 1].cumulativeDiffLines : 0;
    if (snapshots[i].cumulativeDiffLines > prevLines) lastGrowthIndex = i;
  }

  const lastIndex = snapshots.length - 1;
  const turnsSinceGrowth =
    lastGrowthIndex === -1 ? snapshots.length : lastIndex - lastGrowthIndex;
  const msSinceGrowth =
    lastGrowthIndex === -1
      ? snapshots[lastIndex].elapsedMs
      : snapshots[lastIndex].elapsedMs - snapshots[lastGrowthIndex].elapsedMs;

  const tripped = turnsSinceGrowth >= stallTurns || msSinceGrowth >= stallWallClockMs;
  return {
    predicate: "stall_timeout",
    tripped,
    evidence: `${turnsSinceGrowth} turn(s) / ${msSinceGrowth}ms since the diff last grew (limits: ${stallTurns} turns / ${stallWallClockMs}ms)`,
  };
}

/** Run all six predicates and OR their trips into one tripwire signal. Decides nothing beyond that. */
export function evaluateFlightSignals(
  snapshots: TurnSnapshot[],
  config: FlightSignalConfig,
): FlightSignalVerdict {
  const predicates = [
    burnRatePredicate(snapshots, config),
    diffGrowthPredicate(snapshots, config),
    repeatedToolCallPredicate(snapshots, config),
    errorSignatureLoopPredicate(snapshots, config),
    scopeDriftPredicate(snapshots, config),
    stallTimeoutPredicate(snapshots, config),
  ];
  return { tripped: predicates.some((p) => p.tripped), predicates };
}

// ── stream-json reducer ────────────────────────────────────────────────
// Reduces the SAME raw SDK-shaped message stream `collectWorkerResult` (see
// worker.ts) consumes into TurnSnapshot[]. cost/elapsed are left at 0 here —
// per-turn $ and wall-clock are not carried on the assistant/tool_result
// envelopes themselves; a live control plane stamps those in (it already
// tracks wall-clock and can price token usage) before calling the predicates.
// Kept a separate, pure reducer so a recorded real-run fixture and a
// hand-built TurnSnapshot fixture exercise the identical predicate surface.

interface RawContentBlock {
  type?: string;
  name?: string;
  input?: unknown;
  is_error?: boolean;
  content?: unknown;
}

interface RawMessage {
  type?: string;
  message?: { content?: unknown };
}

/** Best-effort diff-line estimate from a single tool call's input, for the diff-growth proxy. */
function estimateDiffLines(name: string, input: unknown): number {
  const rec = (input ?? {}) as Record<string, unknown>;
  const lineCount = (s: unknown): number => (typeof s === "string" ? s.split("\n").length : 0);
  switch (name) {
    case "Write":
      return lineCount(rec.content);
    case "Edit":
      return lineCount(rec.old_string) + lineCount(rec.new_string);
    case "MultiEdit": {
      const edits = Array.isArray(rec.edits) ? (rec.edits as Record<string, unknown>[]) : [];
      return edits.reduce((sum, e) => sum + lineCount(e.old_string) + lineCount(e.new_string), 0);
    }
    case "NotebookEdit":
      return lineCount(rec.new_source);
    default:
      return 0;
  }
}

/** Normalize an error tool_result's content into a stable, low-cardinality fingerprint. */
function fingerprintError(content: unknown): string {
  const raw = typeof content === "string" ? content : JSON.stringify(content);
  return raw
    .replace(/\d+/g, "#") // collapse volatile numbers (line/col/pid/timestamps)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

/**
 * Reduce a raw SDK-shaped `stream-json` message array into `TurnSnapshot[]`.
 * One turn per `type:"assistant"` message; its `tool_use` blocks are that
 * turn's tool calls; a following `type:"user"` message's `tool_result` blocks
 * with `is_error:true` fingerprint into that same turn's `errorSignatures`.
 * `cumulativeCostUsd`/`elapsedMs` are always 0 — see the module note above.
 */
export function extractTurnSnapshots(rawMessages: unknown[]): TurnSnapshot[] {
  const snapshots: TurnSnapshot[] = [];
  let turn = 0;
  let cumulativeDiffLines = 0;
  const filesSeen = new Set<string>();

  for (const raw of rawMessages) {
    const msg = raw as RawMessage;
    if (msg.type === "assistant") {
      turn += 1;
      const content = Array.isArray(msg.message?.content)
        ? (msg.message!.content as RawContentBlock[])
        : [];
      const toolCalls: TurnToolCall[] = [];
      let diffDelta = 0;
      for (const block of content) {
        if (block?.type === "tool_use" && typeof block.name === "string") {
          toolCalls.push({ name: block.name, input: block.input });
          const input = block.input as Record<string, unknown> | undefined;
          if (input && typeof input.file_path === "string") filesSeen.add(input.file_path);
          diffDelta += estimateDiffLines(block.name, block.input);
        }
      }
      cumulativeDiffLines += diffDelta;
      snapshots.push({
        turn,
        toolCalls,
        cumulativeDiffLines,
        filesTouched: [...filesSeen],
        errorSignatures: [],
        cumulativeCostUsd: 0,
        elapsedMs: 0,
      });
    } else if (msg.type === "user" && snapshots.length > 0) {
      const content = Array.isArray(msg.message?.content)
        ? (msg.message!.content as RawContentBlock[])
        : [];
      const current = snapshots[snapshots.length - 1];
      for (const block of content) {
        if (block?.type === "tool_result" && block.is_error === true) {
          current.errorSignatures.push(fingerprintError(block.content));
        }
      }
    }
  }
  return snapshots;
}
