import { createIncrementalLedgerUnion } from "./ledger-union.js";

/** W1-T10921: deterministic gate health from durable observations, including rotated history. */
type Row = Record<string, unknown>;
const step = "implement.preopen_gate";
const windowMs = 7 * 24 * 60 * 60_000;
const coldStartMs = 15 * 60_000;
// PRIMARY CONTROL: a non-pass streak must have at most this probability under the last passing window.
const unhealthyProbability = 0.01;

const readHistory = createIncrementalLedgerUnion({ holder: "preopen-gate-health", reducerVersion: "2",
  project: row => Object.fromEntries(["ts", "step", "run_id", "result", "reason", "duration_ms", "light_duration_ms", "backstop_ms", "backstop_basis",
    "failed", "failed_detail", "action", "streak_first_ts", "health_state"].filter(key => row[key] !== undefined).map(key => [key, row[key]])) });

/** Read the same fleet history for gate admission and alert deduplication; never trust a partial corpus. */
export function readPreopenGateRows(stateDir: string): readonly Row[] {
  const read = readHistory(stateDir, { step: [step, `${step}.alert`], refuseIncomplete: true });
  if (!read.ok) throw new Error(`pre-open gate history unreadable: ${read.unread.join(", ")}`);
  return [...read.rows].sort((a, b) => timestamp(a) - timestamp(b));
}

export interface PreopenGateHealth {
  backstopMs: number;
  backstopBasis: "measured-p95-plus-iqr" | "persisted" | "cold-start";
  state: "healthy" | "unhealthy" | "unknown";
  nonPassStreak: number;
  lastPass?: string;
  passRate?: number;
  streakProbability?: number;
  failedSteps: { name: string; count: number; detail?: string }[];
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}
function timestamp(row: Row): number {
  return typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
}
function measured(row: Row): boolean {
  return row.result === "pass" || row.result === "fail";
}

/** One recent run: how long it took, or (not `complete`) a time it is known to have needed at least. */
interface RunTime { ms: number; complete: boolean }

/**
 * W1-T17893: an unmeasured run counts for the time its finished steps took. That is less than it ran, so a run stuck
 * in one step barely counts and a run that finished none does not: neither can raise the bound that will end it.
 */
function runTime(row: Row): RunTime | undefined {
  if (measured(row)) return positive(row.duration_ms) ? { ms: row.duration_ms, complete: true } : undefined;
  if (row.result !== "unmeasured" || !positive(row.light_duration_ms) || !positive(row.duration_ms)) return undefined;
  return { ms: Math.min(row.light_duration_ms, row.duration_ms), complete: false };
}

/** The time `fraction` of the runs finish within (Kaplan-Meier), or undefined when too few finished to say. */
function quantile(sorted: readonly RunTime[], fraction: number): number | undefined {
  let unfinished = 1;
  for (const [i, run] of sorted.entries()) {
    if (run.complete) unfinished *= 1 - 1 / (sorted.length - i);
    if (run.complete && unfinished <= 1 - fraction + 1e-9) return run.ms;
  }
  return undefined;
}

/**
 * P95 plus the interquartile spread, floored by every recent pass; rows persist the chosen bound. While too few runs
 * finish to read a P95, the longest time seen stands in for it and the bound is at least the cold-start one.
 */
export function preopenGateHealth(rows: readonly Row[], now: number): PreopenGateHealth {
  const gates = rows.filter(row => row.step === step && timestamp(row) <= now);
  const recent = gates.filter(row => timestamp(row) >= now - windowMs);
  const times = recent.map(runTime).filter(run => run !== undefined).sort((a, b) => a.ms - b.ms || Number(b.complete) - Number(a.complete));
  const learned = times.some(run => run.complete);
  const persisted = gates.findLast(row => positive(row.backstop_ms));
  const longest = times.at(-1)?.ms ?? 0;
  const [p25 = longest, p75 = longest, p95] = [0.25, 0.75, 0.95].map(fraction => quantile(times, fraction));
  const backstopMs = learned
    ? Math.ceil(Math.max((p95 ?? longest) + p75 - p25, p95 === undefined ? coldStartMs : 0,
      ...recent.filter(row => row.result === "pass" && positive(row.duration_ms)).map(row => row.duration_ms as number)))
    : persisted ? persisted.backstop_ms as number : coldStartMs;
  const lastPassIndex = gates.findLastIndex(row => row.result === "pass");
  const lastPassRow = gates[lastPassIndex];
  const trailing = gates.slice(lastPassIndex + 1);
  const nonPassStreak = trailing.filter(row => row.result === "fail").length;
  const baseline = lastPassRow ? gates.slice(0, lastPassIndex + 1)
    .filter(row => measured(row) && timestamp(row) >= timestamp(lastPassRow) - windowMs) : [];
  // Laplace smoothing keeps one historical pass from making every subsequent failure impossible.
  const passRate = baseline.length ? (baseline.filter(row => row.result === "pass").length + 1) / (baseline.length + 2) : undefined;
  const streakProbability = passRate === undefined ? undefined : Math.pow(1 - passRate, nonPassStreak);
  const failed = new Map<string, { name: string; count: number; detail?: string }>();
  for (const row of trailing) {
    const names = Array.isArray(row.failed) ? row.failed : [];
    for (const name of names) {
      if (typeof name !== "string") continue;
      const prior = failed.get(name);
      const detail = row.failed_detail && typeof row.failed_detail === "object" ? (row.failed_detail as Row)[name] : undefined;
      failed.set(name, { name, count: (prior?.count ?? 0) + 1,
        ...(typeof detail === "string" ? { detail } : prior?.detail ? { detail: prior.detail } : {}) });
    }
  }
  return {
    backstopMs, backstopBasis: learned ? "measured-p95-plus-iqr" : persisted ? "persisted" : "cold-start",
    state: streakProbability === undefined ? "unknown" : streakProbability <= unhealthyProbability ? "unhealthy" : "healthy",
    nonPassStreak, lastPass: lastPassRow?.ts as string | undefined, passRate, streakProbability,
    failedSteps: [...failed.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
  };
}
