/**
 * lib/flow-snapshot.ts — W1-T15009: EACH INSTANCE PUBLISHES A FLOW SNAPSHOT of its open pull requests by stage.
 *
 * No single place sizes the build, review and fix lanes, and nothing compares one instance's backlog with another's.
 * The allocation that will (W1-T15010) needs each instance's flow in one place. This module writes it: one JSON file
 * per instance under `flow-snapshot/`, beside the `review-demand/` rows (host-memory-priority.ts) in the same shared
 * host directory, replaced atomically on every sweep pass.
 *
 * (1) STAGES count EVERY owner. W1-T4465 keeps operator pull requests out of the build gate, but they still occupy the
 *     review and fix lanes, so the flow counts fleet and operator heads alike, each in its own column.
 * (2) THROUGHPUT is measured, never configured: completions per lane kind over the trailing day (a build pull request
 *     opened, a terminal review posted, a fix round whose worker started and ran to its end, each round once by its round
 *     id: A FINISHED FIX ROUND below) and merges per hour with the p50 open-to-merge lead time over the trailing week.
 *     The live ledger rotates within the hour, so each pass folds what it sees into a small instance-local history file,
 *     and every window is reported with the hours it actually covers. A completion or merge counts only at or after the
 *     history's start: the rotated live file keeps old rows (up to 200 merges) that a window of zero hours never covered.
 * (3) RUNNABLE work is the daemon's own last `lane.idle_changed` count of dispatchable tasks, with the time it was seen.
 *
 * OBSERVATION ONLY: nothing reads the snapshot to decide anything yet. {@link publishFlowSnapshot} never throws.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse } from "node:path";

import { fixedClock, systemClock, type Clock } from "./clock.js";
import { FIX_WORKER_START_STEP } from "./adaptive-wip.js";
import { writeAtomic } from "./fs-race-safe.js";
import { defaultInstance, type LedgerInstance } from "./host-memory-ledger.js";
import { isMergedLedgerRow, prUrlKey } from "./ledger-carry.js";
import { resolveTestSlotDir } from "./test-slot.js";

export const FLOW_SNAPSHOT_SUBDIR = "flow-snapshot";
export const FLOW_SNAPSHOT_STEP = "flow.snapshot";
export const FLOW_SNAPSHOT_HISTORY_FILE = "flow-snapshot-history.json";
const HOUR_MS = 3_600_000;
/** The design's windows: lane completions over the trailing day, merges and lead time over the trailing week. */
export const FLOW_COMPLETION_WINDOW_MS = 24 * HOUR_MS;
export const FLOW_MERGE_WINDOW_MS = 7 * 24 * HOUR_MS;

export type FlowStage = "checks_running" | "awaiting_review" | "failing" | "ready";
export type FlowOwner = "fleet" | "operator";
export type FlowLane = "build" | "review" | "fix";

/** One open pull request as the sweep's board holds it, with its owner already decided by the sweep's own rule. */
export interface FlowBoardPr {
  prUrl: string;
  checksState: "green" | "red" | "pending" | "none";
  reviewState: "success" | "failure" | "pending" | "none";
  owner: FlowOwner;
  createdAt?: string;
}

export type FlowStageCounts = Record<FlowStage, number>;

export interface FlowSnapshot {
  schema: 1;
  instance: string;
  instanceHostUnique: boolean;
  publishedAt: string;
  stages: Record<FlowOwner, FlowStageCounts>;
  open: Record<FlowOwner, number> & { total: number };
  runnableTasks: number | null;
  runnableObservedAt: string | null;
  completions: Record<FlowLane, number> & { windowHours: number };
  merges: { windowHours: number; count: number; perHour: number | null; p50LeadTimeMs: number | null; leadTimeSamples: number };
  historySince: string;
}

/** The instance-local fold that outlives the live ledger's rotation. Keys dedupe a row seen on many passes. */
interface FlowHistory {
  schema: 1;
  sinceMs: number;
  events: Record<FlowLane, Array<[string, number]>>;
  merges: Array<[string, number]>;
  opened: Record<string, number>;
  /** The fix rounds (`round:<id>`) whose worker started, kept so a round's end still counts after the live ledger rotated
   *  its start away. Absent from a history written before it, read as none. */
  fixStarted: Array<[string, number]>;
  /** The plan rounds dispatched and not yet ended, by the run and task their worker's start names: `[run\0task, round id,
   *  dispatched at]`, kept so a start read after the dispatch rotated away still finds its round. */
  planRoundsOpen: Array<[string, string, number]>;
  /** The merges whose time is only the ts of a row that names no `merged_at` (sweep.ts's credit backfill writes
   *  `verdict.merged` long after the merge): a later dated row replaces them. Absent from a history written before it. */
  undatedMerges: string[];
  /** When each pull request with a known open time was last on the board. A light pass sees a merged pull request gone
   *  before the full sweep writes its `pr.terminal`, so its open time is kept one merge window past this, not past its open
   *  age (an operator pull request open over a week would lose its lead time). Absent from a history written before it. */
  lastOnBoard: Record<string, number>;
}

export interface FlowSnapshotOptions {
  /** The shared host directory. Default: `<test slot dir>/host-memory`, where the review demand rows live. */
  location?: () => { dir: string; scope: "host" | "local" };
  root?: string;
  instance?: (root: string) => LedgerInstance;
  clock?: Clock;
  /** The instance-local history file. Default: beside the instance's ledger. */
  historyPath?: string;
  write?: (path: string, content: string) => void;
  read?: (path: string) => string;
  log?: (event: Record<string, unknown>) => void;
}

/** The stage a head is in: a red required check or a failed review is the fix lane's, green and passed is ready. */
export function flowStageOf(pr: Pick<FlowBoardPr, "checksState" | "reviewState">): FlowStage {
  if (pr.checksState === "red" || pr.reviewState === "failure") return "failing";
  if (pr.checksState !== "green") return "checks_running";
  return pr.reviewState === "success" ? "ready" : "awaiting_review";
}

const tsMs = (row: Readonly<Record<string, unknown>>): number => (typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN);

function prKeyOf(row: Readonly<Record<string, unknown>>): string | undefined {
  return prUrlKey(row.pr_url) ?? (typeof row.pr_number === "number" ? `#${row.pr_number}` : undefined);
}

/**
 * A FINISHED FIX ROUND, the one definition. A round has ONE identity key, its round id (`round:<id>`), and counts once when a
 * fix worker started for it and a terminal `fix.done` names it, however many `fix.done` rows that round wrote. Every
 * producer, by the key it writes:
 *
 *  - The fix rung's rounds (fix.ts runFixRung). The round id is minted per round (`<run>:<n>:<ms>`, a merge that did not
 *    start marked `:merge-refused:`). START: `worker.assignment` with `worker_rung: "fix"` and the round id as
 *    `repair_round_id` (run-task.ts fixWorkerReceipt, around every fix-rung spawn of the round: its worker, its ask, its
 *    self-check). END: `fix.done` with the round id as `round_id`, at every way a round ends. The landing refusal
 *    (fix.ts landRoundPush) also writes a `fix.done` naming only the fix run, never a round: it is a row of a round whose own
 *    row follows it (or of a generator push, which spawns no worker), so a row without a round id is never a round.
 *  - The plan rounds (run-task.ts runPlanScopedFixRound and its conflict mode, spawned by sweep.ts's plan-gate spawn). The
 *    round id is the same shape, on the `fix.dispatch` (`mode` plan-gate or plan-conflict) logged just before the round's one
 *    spawn and on its `fix.done`, both under the sweep's run id and the round's task id. START: that spawn's
 *    `worker.assignment` (benchmark-run.ts benchmarkNonDispatchSpawn, lane plan-gate, or sweep-fix behind the git-credential
 *    socket) names no rung and no round, only the same run and task, so it starts the plan round that run dispatched for that
 *    task and has not ended. A run's rounds on one task are serial: the round holds the branch claim of its pull request.
 *  - Not a round: a start no `fix.done` names (a census repair, a prerequisite worker under its own id).
 *
 * Not finished though its worker started: a round a pending recycle stopped (`round_yielded`, its work kept for a later
 * round). A round no worker started for (`admission_abandoned`, a merge that did not start, a failed spawn) has no start.
 */
const UNFINISHED_FIX_ROUND_SUBTYPES: ReadonlySet<unknown> = new Set(["round_yielded"]);
const PLAN_ROUND_MODES: ReadonlySet<unknown> = new Set(["plan-gate", "plan-conflict"]);
const PLAN_ROUND_SPAWN_LANES: ReadonlySet<unknown> = new Set(["plan-gate", "sweep-fix"]);

const nonEmpty = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);
const runTaskKey = (row: Readonly<Record<string, unknown>>): string | undefined => {
  const run = nonEmpty(row.run_id);
  const task = nonEmpty(row.task_id);
  return run === undefined || task === undefined ? undefined : `${run}\0${task}`;
};

/** The round a fix worker's start names, if it is one: its own `repair_round_id`, else the open plan round of its run and task. */
function startedRound(row: Readonly<Record<string, unknown>>, planOpen: ReadonlyMap<string, [string, number]>): string | undefined {
  if (row.step !== FIX_WORKER_START_STEP) return undefined;
  if (row.worker_rung === "fix") return nonEmpty(row.repair_round_id);
  if (row.worker_rung !== undefined || !PLAN_ROUND_SPAWN_LANES.has(row.lane)) return undefined;
  const key = runTaskKey(row);
  return key === undefined ? undefined : planOpen.get(key)?.[0];
}

/** The round a terminal `fix.done` finishes: the round it names, unless that round did not finish. */
function finishedRound(row: Readonly<Record<string, unknown>>): string | undefined {
  if (row.step !== "fix.done" || UNFINISHED_FIX_ROUND_SUBTYPES.has(row.subtype)) return undefined;
  return nonEmpty(row.round_id);
}

/** The lane a ledger row completes, if any, other than a fix round: a build's pull request, a terminal review. */
function completedLane(row: Readonly<Record<string, unknown>>): Exclude<FlowLane, "fix"> | undefined {
  if (row.step === "pr.opened") return row.lane === "run-task" ? "build" : undefined;
  if (row.step === "review.posted") return row.state === "success" || row.state === "failure" ? "review" : undefined;
  return undefined;
}

function emptyHistory(now: number): FlowHistory {
  return { schema: 1, sinceMs: now, events: { build: [], review: [], fix: [] }, merges: [], opened: {}, fixStarted: [],
    planRoundsOpen: [], undatedMerges: [], lastOnBoard: {} };
}

function parsedHistory(text: string, now: number): FlowHistory {
  const raw = JSON.parse(text) as Partial<FlowHistory>;
  if (raw?.schema !== 1 || !Number.isFinite(raw.sinceMs) || !raw.events || !Array.isArray(raw.merges) || !raw.opened) return emptyHistory(now);
  return { ...raw, fixStarted: Array.isArray(raw.fixStarted) ? raw.fixStarted : [],
    planRoundsOpen: Array.isArray(raw.planRoundsOpen) ? raw.planRoundsOpen : [],
    undatedMerges: Array.isArray(raw.undatedMerges) ? raw.undatedMerges : [],
    lastOnBoard: raw.lastOnBoard && typeof raw.lastOnBoard === "object" ? raw.lastOnBoard : {} } as FlowHistory;
}

/** PURE: fold the live rows and the board into the history, pruned to the design's windows. */
export function foldFlowHistory(
  history: FlowHistory, lines: ReadonlyArray<Readonly<Record<string, unknown>>>, board: readonly FlowBoardPr[], now: number,
): FlowHistory {
  const events = { build: new Map(history.events.build), review: new Map(history.events.review), fix: new Map(history.events.fix) };
  const merges = new Map(history.merges);
  const undated = new Set(history.undatedMerges);
  // Observed: at or after the history's start. A row before it is one the window never covered, and the rounds and pull
  // requests it finished are finished before the history, so a later row of the same one does not count it either.
  const observed = (at: number) => at >= history.sinceMs;
  const finishedBefore = new Set<string>();
  // A dated row sets the merge's time, replacing a time an undated row only bounded; an undated row fills only a gap.
  const foldMerge = (key: string, mergedAt: number, at: number): void => {
    const dated = Number.isFinite(mergedAt);
    if (!dated && (merges.has(key) || finishedBefore.has(`merge:${key}`))) return;
    if (dated && merges.has(key) && !undated.has(key)) return;
    const time = dated ? mergedAt : at;
    merges.delete(key);
    undated.delete(key);
    if (!observed(time)) {
      finishedBefore.add(`merge:${key}`);
      return;
    }
    merges.set(key, time);
    if (!dated) undated.add(key);
  };
  const opened = new Map(Object.entries(history.opened));
  // Every start first, in ledger order: a plan round's start is known only by the dispatch before it, and a round's start
  // and its end may otherwise be read in either order.
  const fixStarted = new Map(history.fixStarted);
  const planOpen = new Map(history.planRoundsOpen.map(([key, round, at]) => [key, [round, at] as [string, number]]));
  for (const row of lines) {
    const at = tsMs(row);
    if (!Number.isFinite(at)) continue;
    const key = runTaskKey(row);
    const round = nonEmpty(row.round_id);
    if (row.step === "fix.dispatch" && PLAN_ROUND_MODES.has(row.mode) && key !== undefined && round !== undefined) {
      planOpen.set(key, [round, at]);
      continue;
    }
    if (row.step === "fix.done" && key !== undefined && round !== undefined && planOpen.get(key)?.[0] === round) planOpen.delete(key);
    const started = startedRound(row, planOpen);
    if (started !== undefined) fixStarted.set(`round:${started}`, Math.max(fixStarted.get(`round:${started}`) ?? at, at));
  }
  for (const pr of board) {
    const key = prUrlKey(pr.prUrl) ?? pr.prUrl;
    const created = pr.createdAt === undefined ? Number.NaN : Date.parse(pr.createdAt);
    if (Number.isFinite(created) && !opened.has(key)) opened.set(key, created);
  }
  for (const row of lines) {
    const at = tsMs(row);
    if (!Number.isFinite(at)) continue;
    const lane = completedLane(row);
    if (lane && observed(at)) events[lane].set(`${row.step}|${row.ts}|${row.run_id ?? ""}|${row.pr_url ?? row.pr_number ?? ""}`, at);
    // One key per round: its first finishing row counts it, and every later row of it (or a re-read) is the same round.
    const finished = finishedRound(row);
    if (finished !== undefined && !observed(at)) finishedBefore.add(`round:${finished}`);
    else if (finished !== undefined && fixStarted.has(`round:${finished}`) && !events.fix.has(`round:${finished}`)
      && !finishedBefore.has(`round:${finished}`)) {
      events.fix.set(`round:${finished}`, at);
    }
    const key = prKeyOf(row);
    if (key === undefined) continue;
    if (row.step === "pr.opened" && !opened.has(key)) opened.set(key, at);
    if (isMergedLedgerRow(row)) foldMerge(key, typeof row.merged_at === "string" ? Date.parse(row.merged_at) : Number.NaN, at);
  }
  const onBoard = new Set(board.map((pr) => prUrlKey(pr.prUrl) ?? pr.prUrl));
  const within = (windowMs: number) => (entry: [string, number]) => now - entry[1] <= windowMs;
  const keptMerges = new Map([...merges].filter(within(FLOW_MERGE_WINDOW_MS)));
  // An open time is kept while its pull request is on the board, merged, opened within the window, or seen on the board
  // within the window: a merge row that lands after it left still finds it, and one closed unmerged ages out.
  const lastOnBoard = new Map(Object.entries(history.lastOnBoard));
  for (const key of onBoard) lastOnBoard.set(key, now);
  const keptOpened = [...opened].filter(([key, at]) => onBoard.has(key) || merges.has(key) || now - at <= FLOW_MERGE_WINDOW_MS
    || now - (lastOnBoard.get(key) ?? Number.NEGATIVE_INFINITY) <= FLOW_MERGE_WINDOW_MS);
  const keptKeys = new Set(keptOpened.map(([key]) => key));
  return {
    schema: 1,
    sinceMs: history.sinceMs,
    events: {
      build: [...events.build].filter(within(FLOW_COMPLETION_WINDOW_MS)),
      review: [...events.review].filter(within(FLOW_COMPLETION_WINDOW_MS)),
      fix: [...events.fix].filter(within(FLOW_COMPLETION_WINDOW_MS)),
    },
    merges: [...keptMerges],
    opened: Object.fromEntries(keptOpened),
    fixStarted: [...fixStarted].filter(within(FLOW_COMPLETION_WINDOW_MS)),
    planRoundsOpen: [...planOpen].filter(([, [, at]]) => now - at <= FLOW_COMPLETION_WINDOW_MS)
      .map(([key, [round, at]]) => [key, round, at]),
    undatedMerges: [...undated].filter((key) => keptMerges.has(key)),
    lastOnBoard: Object.fromEntries([...lastOnBoard].filter(([key]) => keptKeys.has(key))),
  };
}

/** The daemon's last count of dispatchable tasks, from its own `lane.idle_changed` rows. */
function lastRunnable(lines: ReadonlyArray<Readonly<Record<string, unknown>>>): { count: number; at: string } | undefined {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const row = lines[i]!;
    if (row.step === "lane.idle_changed" && typeof row.dispatchable === "number" && typeof row.ts === "string") {
      return { count: row.dispatchable, at: row.ts };
    }
  }
  return undefined;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const hours = (ms: number): number => Math.round((ms / HOUR_MS) * 1000) / 1000;

/** PURE: the snapshot one pass publishes, from its board, its live rows and the folded history. */
export function buildFlowSnapshot(
  board: readonly FlowBoardPr[], lines: ReadonlyArray<Readonly<Record<string, unknown>>>, history: FlowHistory,
  instance: LedgerInstance, now: number, iso: string,
): FlowSnapshot {
  const zero = (): FlowStageCounts => ({ checks_running: 0, awaiting_review: 0, failing: 0, ready: 0 });
  const stages: Record<FlowOwner, FlowStageCounts> = { fleet: zero(), operator: zero() };
  for (const pr of board) stages[pr.owner][flowStageOf(pr)] += 1;
  const fleet = board.filter((pr) => pr.owner === "fleet").length;
  const covered = Math.max(0, now - history.sinceMs);
  const mergeWindowMs = Math.min(FLOW_MERGE_WINDOW_MS, covered);
  const leadTimes = history.merges.flatMap(([key, mergedMs]) => {
    const openedMs = history.opened[key];
    return openedMs !== undefined && mergedMs >= openedMs ? [mergedMs - openedMs] : [];
  });
  const runnable = lastRunnable(lines);
  return {
    schema: 1,
    instance: instance.name,
    instanceHostUnique: instance.hostUnique,
    publishedAt: iso,
    stages,
    open: { fleet, operator: board.length - fleet, total: board.length },
    runnableTasks: runnable?.count ?? null,
    runnableObservedAt: runnable?.at ?? null,
    completions: {
      windowHours: hours(Math.min(FLOW_COMPLETION_WINDOW_MS, covered)),
      build: history.events.build.length, review: history.events.review.length, fix: history.events.fix.length,
    },
    merges: {
      windowHours: hours(mergeWindowMs),
      count: history.merges.length,
      perHour: mergeWindowMs > 0 ? history.merges.length / (mergeWindowMs / HOUR_MS) : null,
      p50LeadTimeMs: median(leadTimes),
      leadTimeSamples: leadTimes.length,
    },
    historySince: fixedClock(history.sinceMs).iso(),
  };
}

function defaultLocation(): { dir: string; scope: "host" | "local" } {
  const slot = resolveTestSlotDir();
  return { dir: join(slot.dir, "host-memory"), scope: slot.scope === "configured" || slot.scope === "host-scratch" ? "host" : "local" };
}

/** One instance's file name: its instance name, with anything outside a safe set replaced. */
export function flowSnapshotFileName(instance: string): string {
  return `${instance.replace(/[^A-Za-z0-9._-]/g, "_") || "_"}.json`;
}

/**
 * Publish this instance's flow snapshot, replacing its previous one, and fold its history. Called from each sweep pass.
 * NEVER throws: a failure logs one diagnostic and returns undefined, and the sweep proceeds unchanged.
 */
export function publishFlowSnapshot(
  board: readonly FlowBoardPr[], lines: ReadonlyArray<Readonly<Record<string, unknown>>>, ledgerPath: string,
  opts: FlowSnapshotOptions = {},
): FlowSnapshot | undefined {
  try {
    const root = opts.root ?? join(homedir(), "Remudero");
    const instance = (opts.instance ?? defaultInstance)(root);
    const clock = opts.clock ?? systemClock;
    const now = clock.now();
    const write = opts.write ?? ((target: string, content: string) => {
      mkdirSync(dirname(target), { recursive: true });
      writeAtomic(target, content);
    });
    const read = opts.read ?? ((path: string) => readFileSync(path, "utf8"));
    // W1-T16981: a ledger at the filesystem root (a test's "/unused") has no state directory, so nothing is published.
    // As root, "/" exists and the history would land there; as any other user the write fails. Both now read the same.
    const ledgerHome = dirname(ledgerPath);
    if (opts.historyPath === undefined && ledgerHome === parse(ledgerHome).root) {
      throw new Error(`the ledger ${ledgerPath} sits at the filesystem root: no state directory to hold a flow history`);
    }
    const historyPath = opts.historyPath ?? join(ledgerHome, FLOW_SNAPSHOT_HISTORY_FILE);
    let prior: FlowHistory;
    try {
      prior = parsedHistory(read(historyPath), now);
    } catch (error) {
      void error; // No history yet, or a torn one: the fold starts over and says so through `historySince`.
      prior = emptyHistory(now);
    }
    const history = foldFlowHistory(prior, lines, board, now);
    const snapshot = buildFlowSnapshot(board, lines, history, instance, now, clock.iso());
    // The history lives beside the ledger, so it never creates a directory the ledger does not live in: a sweep given
    // a ledger path with no directory (a test's "/unused/x") must not mkdir it on the real filesystem.
    const historyHome = opts.historyPath !== undefined || opts.write !== undefined || existsSync(dirname(historyPath));
    if (historyHome) write(historyPath, `${JSON.stringify(history)}\n`);
    write(join((opts.location ?? defaultLocation)().dir, FLOW_SNAPSHOT_SUBDIR, flowSnapshotFileName(instance.name)), `${JSON.stringify(snapshot)}\n`);
    return snapshot;
  } catch (error) {
    try {
      opts.log?.({ event: "flow.snapshot_error", reason: String((error as Error)?.message ?? error).slice(0, 160) });
    } catch (logError) {
      void logError; // The diagnostic of a diagnostic: the sweep must not hear of it.
    }
    return undefined;
  }
}
