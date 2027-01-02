import { createIncrementalLedgerUnion } from "./ledger-union.js";

/** W1-T10921: deterministic gate health from durable observations, including rotated history. */
type Row = Record<string, unknown>;
const step = "implement.preopen_gate";
const windowMs = 7 * 24 * 60 * 60_000;
const coldStartMs = 15 * 60_000;
// PRIMARY CONTROL: a non-pass streak must have at most this probability under the last passing window.
const unhealthyProbability = 0.01;

export const PROJECT_ADMISSION_STEP = "project:admission";
/** The first line from boundedSuiteLeaf when the supervisor ends a product command. */
export const PROJECT_SUITE_KILLED_LINE = /^FAIL — project:[^\r\n]+ exceeded its \d+ms wall-clock ceiling; its process group was killed with SIGKILL\. The suite's failure set is UNVERIFIED\./;

const readHistory = createIncrementalLedgerUnion({ holder: "preopen-gate-health", reducerVersion: "5",
  project: row => Object.fromEntries(["ts", "step", "run_id", "result", "reason", "duration_ms", "light_duration_ms", "backstop_ms", "backstop_basis",
    "failed", "failed_detail", "environment_steps", "environment_line", "action", "streak_first_ts", "health_state",
    "decided_by", "hosted_outcome", "hosted_agrees", "hosted_queue_ms", "hosted_run_ms", "suites_ms"].filter(key => row[key] !== undefined).map(key => [key, row[key]])) });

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

function countsTowardStreak(row: Row): boolean {
  if (row.result === "fail") return true;
  if (row.result !== "unmeasured" || !Array.isArray(row.environment_steps)) return false;
  if (row.environment_steps.includes(PROJECT_ADMISSION_STEP)) return true;
  const lines = row.environment_line;
  return lines !== null && typeof lines === "object" && row.environment_steps.some(name => {
    if (typeof name !== "string" || !name.startsWith("project:")) return false;
    const line = (lines as Row)[name];
    return typeof line === "string" && PROJECT_SUITE_KILLED_LINE.test(line);
  });
}

/** What a step's name starts with when it is an older test that the hosted run saw this build break. The test's path follows. */
export const BROKEN_SUITE_STEP = "older-test: ";

/**
 * The row of the fast gate alone. A test the build broke is no step of the host's gate, and says nothing about its sandbox:
 * a gate that failed for such tests only did pass.
 */
export function hostGateRow(row: Row): Row {
  if (row.result !== "fail" || !Array.isArray(row.failed)) return row;
  const failed = row.failed.filter(name => !String(name).startsWith(BROKEN_SUITE_STEP));
  if (failed.length === row.failed.length) return row;
  return { ...row, failed, ...(failed.length === 0 ? { result: "pass" } : {}) };
}

/** One recent run: how long it took, or (not `complete`) a time it is known to have needed at least. */
interface RunTime { ms: number; complete: boolean }

/**
 * W1-T17893: an unmeasured run counts for the time its finished steps took. That is less than it ran, so a run stuck
 * in one step barely counts and a run that finished none does not: neither can raise the bound that will end it.
 * W1-T18964: a failed run counts for nothing. Its time says how soon it failed, not how long the gate takes.
 */
function runTime(row: Row): RunTime | undefined {
  // W1-T18857: the time a hosted answer took says nothing about how long the host's own gate needs.
  if (row.decided_by === "hosted") return undefined;
  if (row.result === "pass") return positive(row.duration_ms) ? { ms: row.duration_ms, complete: true } : undefined;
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
 * finish to read a P95, the longest time seen stands in for it.
 * TRAP: never under the cold-start bound (W1-T18964). Products learned bounds of 2 to 28 s from runs that failed in
 * their first seconds, and every later run was cut off before its tests ended. Few or old passes can mislead the same way.
 */
export function preopenGateHealth(rows: readonly Row[], now: number): PreopenGateHealth {
  const gates = rows.filter(row => row.step === step && timestamp(row) <= now).map(hostGateRow);
  const recent = gates.filter(row => timestamp(row) >= now - windowMs);
  const times = recent.map(runTime).filter(run => run !== undefined).sort((a, b) => a.ms - b.ms || Number(b.complete) - Number(a.complete));
  const learned = times.some(run => run.complete);
  const persisted = gates.findLast(row => positive(row.backstop_ms));
  const longest = times.at(-1)?.ms ?? 0;
  const [p25 = longest, p75 = longest, p95] = [0.25, 0.75, 0.95].map(fraction => quantile(times, fraction));
  const backstopMs = learned
    ? Math.ceil(Math.max((p95 ?? longest) + p75 - p25, coldStartMs,
      ...recent.filter(row => row.result === "pass" && row.decided_by !== "hosted" && positive(row.duration_ms)).map(row => row.duration_ms as number)))
    : persisted ? Math.max(persisted.backstop_ms as number, coldStartMs) : coldStartMs;
  const lastPassIndex = gates.findLastIndex(row => row.result === "pass");
  const lastPassRow = gates[lastPassIndex];
  const trailing = gates.slice(lastPassIndex + 1);
  const nonPassStreak = trailing.filter(countsTowardStreak).length;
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

/** W1-T18857: whether the hosted gate's answer may decide a build now. */
export interface HostedGateStanding {
  decides: boolean;
  /** Why the host's own gate decides, when it does. */
  reason?: string;
  /** How long an answer is worth waiting for: the longest any run in the window took from its event to its end. */
  waitMs: number;
}

/** PRIMARY CONTROL: the share of comparisons in which the two gates may differ, set when the hosted gate was planned (W1-T17962). */
const acceptedDisagreement = 1 / 50;

/** The chance of `count` or more disagreements in `pairs` comparisons when each has `share` chance of one. */
function chanceOfAtLeast(count: number, pairs: number, share: number): number {
  let exactly = Math.pow(1 - share, pairs);
  let fewer = 0;
  for (let k = 0; k < count; k++) {
    fewer += exactly;
    exactly *= ((pairs - k) / (k + 1)) * (share / (1 - share));
  }
  return 1 - fewer;
}

/**
 * The hosted answer decides while the last seven days hold a comparison with the host's own gate, their disagreements are no more
 * than the accepted share explains, and the newest run that was sent was answered. Otherwise both gates run and the host's
 * decides, which is also what brings new comparisons and shows that answers come again.
 */
export function hostedGateStanding(rows: readonly Row[], now: number): HostedGateStanding {
  const sent = rows.filter(row => row.step === step && timestamp(row) <= now && timestamp(row) >= now - windowMs
    && typeof row.hosted_outcome === "string" && row.hosted_outcome !== "not_pushed");
  const waitMs = Math.max(0, ...sent.map(row => positive(row.hosted_run_ms) ? row.hosted_run_ms + (positive(row.hosted_queue_ms) ? row.hosted_queue_ms : 0) : 0));
  const pairs = sent.filter(row => typeof row.hosted_agrees === "boolean");
  const disagreed = pairs.filter(row => row.hosted_agrees === false).length;
  if (pairs.length === 0) return { decides: false, reason: "no comparison in seven days", waitMs };
  const newest = sent.at(-1)!;
  if (newest.hosted_outcome !== "answered") return { decides: false, reason: `the newest hosted run was ${String(newest.hosted_outcome)}`, waitMs };
  if (chanceOfAtLeast(disagreed, pairs.length, acceptedDisagreement) <= unhealthyProbability) {
    return { decides: false, reason: `the two gates disagreed on ${disagreed} of ${pairs.length} heads`, waitMs };
  }
  return { decides: true, waitMs };
}

/**
 * How long after its event a hosted run's suite reports are worth waiting for: the longest its parts took in the last seven
 * days, queue included, as {@link hostedGateStanding} counts it. Undefined without one. A wait that ends too soon does not stay
 * so: a build that the host's own gate decides takes longer than the suites, and records their time.
 */
export function hostedSuitesWaitMs(rows: readonly Row[], now: number): number | undefined {
  const times = rows.filter(row => row.step === step && timestamp(row) <= now && timestamp(row) >= now - windowMs).map(row => row.suites_ms).filter(positive);
  return times.length === 0 ? undefined : Math.max(...times);
}
