/**
 * lib/memory-waste.ts — W1-T18929: THE FLEET FINDS ITS OWN MEMORY WASTE, FILES ONE TASK FOR IT AND CHECKS THE SAVING.
 *
 * The second kind of source of the efficiency garden (efficiency-gardener.ts). Once a UTC day has ended, it reads that day's
 * rows and keeps one median per process kind and per part of that kind's memory:
 *   daemon              `daemon.memory`: the live heap, each named holder, the share nothing names ({@link UNNAMED_PART}),
 *                       and what V8 counts outside the heap ({@link BUFFERS_PART}, {@link EXTERNAL_PART});
 *                       `daemon.alive`: the heap of its helper threads, by what they do
 *   serve, read-model   `serve.memory`: the web server's process and its child process, by holder and by thread, each
 *                       {@link SERVE_AGE_S one age} after its start (W1-T19768)
 *   build, review, fix  `run.agent_wait_heap` / `run.agent_wait_memory`: what a run child holds while its agent works
 *
 * TWO FINDINGS.
 * - growth: a part stayed above its own past for two days running. Its past is both the recent days and its best week, so a
 *   slow rise that lifts the recent days with it is still seen.
 * - steady: the part that cost the host most on two days, though it did not grow. One at a time, and none while any task here is open.
 *
 * ACCEPTED, NEVER GUESSED. A part stops being a finding only by a reviewed row in memory-decisions.ts, which names the task.
 * AFTER THE TASK. The part the task named is measured again on the first whole day of code that is new since the task closed,
 * at a load the earlier days also had. New code is what that kind of process ran: a run child takes main's newest engine while
 * the daemon waits for its restart. No saving: one more task that names the first. No saving again: the operator's inbox. No
 * comparable day: neither, because nothing was measured.
 * HELD, NOT FILED (W1-T18963). A finding waits while work on its part is under way: a cut of its code landed since the measured
 * day began, or an open task names it. When the code that counts a part changes ({@link countedBy}), the days before it no
 * longer compare: they are forgotten, and that part's history starts again. Whoever changes a count needs to do nothing here.
 * The host's low points of free memory are recorded beside it as context; they judge nothing, since load moves them too.
 *
 * FALSIFIER: test/gardeners/the-memory-loop-files-one-task-for-the-part-that-grew-or-costs-most.test.ts.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RUN_AGENT_WAIT_HEAP_STEP, RUN_AGENT_WAIT_MEMORY_STEP } from "./agent-wait-heap.js";
import { clockFromMillisFn, systemClock, type Clock } from "./clock.js";
import { DAEMON_THREAD_ROLES } from "./daemon-memory-telemetry.js";
import { DAEMON_HEAP_PROFILE_STEP } from "./daemon-heap-profiler.js";
import { CENSUS_FILING_BYTES, CENSUS_FILING_SHARE, DAEMON_MEMORY_STEP, quantile } from "./daemon-memory-census.js";
import { acquireDrainLock, DrainLockError } from "./drain-lock.js";
import { DraftRefusedError, type MeasuredShard } from "./efficiency-gardener.js";
import type { Escalation } from "./escalate.js";
import { slug } from "./feedback-docket.js";
import { writeAtomic } from "./fs-race-safe.js";
import { HOST_MEMORY_SHARED_STEP } from "./lane-governor.js";
import { openLedgerUnion } from "./ledger-union.js";
import { SERVE_MEMORY_STEP } from "./incident-invariants.js";
import { costPriority } from "./machine-filing.js";
import { MEMORY_DECISIONS, MEMORY_FILES_TASKS, type MemoryDecision } from "./memory-decisions.js";
import { SERVE_HEAP_PROFILE_STEP } from "./serve-heap-profile.js";
import { MAIN_THREAD_HEAP, WORKER_HEAP_PREFIX } from "./worker-heaps.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

const DAY_MS = 86_400_000;
const MIB = 1024 * 1024;
/** Days kept, and a week of measured days, whose median is a level. */
const KEEP_DAYS = 28;
const WEEK = 7;
/** How far the first pass reads back: a week to compare with, and the two days a growth takes. */
const BACKFILL_DAYS = WEEK + 2;
/** Fewer measured days than this, or fewer readings in a day, say nothing. */
const MIN_DAYS = 5;
const MIN_READINGS = 10;
/** The daemon's heap rises for its first half hour (OBSERVED 2026-12-24), so a day of many restarts would read as a small one. */
const SETTLED_UPTIME_S = 30 * 60;
/** A web server is replaced several times a day, so its size depends on its age: only readings of this age compare. OBSERVED 2026-12-28: a server lived 54 to 153 minutes. */
const SERVE_AGE_S = { from: 30 * 60, to: 90 * 60 };
/** A task whose saving meets no comparable day this long after it closed is reported as unmeasured. It says nothing about the
 *  saving, so it files and raises nothing: the check goes on, and other parts no longer wait for it. */
const CHECK_DAYS = 7;
const PARTS_KEPT = 24;
/** How long a part waits once its draft was refused, so that one part cannot keep the others from being offered. */
const REFUSED_DAYS = 3;
/** Drafts offered a day: each one costs a judge's call. */
const OFFERS_A_DAY = 3;

export const UNNAMED_PART = "unnamed";
export const TOTAL_PART = "total";
/** Buffers hold file bytes and serialized rows; V8 counts them outside its heap, so no heap figure has them. */
export const BUFFERS_PART = "buffers outside the heap";
export const EXTERNAL_PART = "other memory outside the heap";
const THREAD_PREFIX = "thread: ";
const SERVE = "serve", SERVE_CHILD = "read-model";
/** Kinds of one long-lived process: it is one at a time, and a part missing from its reading holds nothing. */
const LONG_LIVED: readonly string[] = ["daemon", SERVE, SERVE_CHILD];
export const MEMORY_WASTE_OFF = "EFFICIENCY_OFF";
const CHILD_SPAWNED_STEP = "run_child.spawned";
const CHILD_SETTLED_STEP = "run_child.settled";
/** How far before a day its read starts, to know the code of the children that began their wait early in it. */
const SPAWN_LEAD_MS = 6 * 60 * 60_000;
const DAEMON_ALIVE_STEP = "daemon.alive";
const READ_STEPS = [DAEMON_MEMORY_STEP, DAEMON_ALIVE_STEP, DAEMON_HEAP_PROFILE_STEP, RUN_AGENT_WAIT_HEAP_STEP, RUN_AGENT_WAIT_MEMORY_STEP, CHILD_SPAWNED_STEP, CHILD_SETTLED_STEP,
  HOST_MEMORY_SHARED_STEP, SERVE_MEMORY_STEP, SERVE_HEAP_PROFILE_STEP] as const;

type Row = Record<string, unknown>;
interface KindDay {
  readings: number;
  /** Processes of this kind alive at once, on average over the day: what one process holds, times this, is the host's cost. */
  alive: number;
  parts: Record<string, number>;
  /** The commits these processes ran on that day, oldest first. A run child runs main's newest engine, not the daemon's commit. */
  shas: string[];
}
export interface MemoryDay {
  day: string;
  /** Agent waits begun that day, over every kind: the load that day carried. */
  load: number;
  free_min_mib?: number;
  free_p5_mib?: number;
  /** The code that allocated the most of the daemon's live heap, from its last heap profile of the day. */
  frames: string[];
  /** The same for the web server's main heap. */
  serve_frames?: string[];
  kinds: Record<string, KindDay>;
}
interface Level { bytes: number; spread: number; day: string }
export interface MemoryFinding {
  reason: "growth" | "steady";
  kind: string;
  part: string;
  origin: string;
  /** One process's median that day, the level it is measured against, and what the difference or the part costs the host. */
  bytes: number;
  level: number;
  hostBytes: number;
  alive: number;
  day: string;
  /** For growth: the last commit under the level and the newest above it. */
  commits?: string;
  frames: string[];
  /** The task whose change brought no saving, on the second filing. */
  previous?: string;
  /** This part's own median of one process on each of the last days, oldest first: what a reader can check the finding against. */
  measured?: Array<{ day: string; bytes: number; readings: number }>;
}
interface Pending { finding: MemoryFinding; filing: string; tries: number; spread: number; loads: [number, number]; seen?: true; unmeasured?: true; recounted?: true; closed?: { day: string; shas: string[] } }
interface MemoryState {
  through?: string;
  days: MemoryDay[];
  best: Record<string, Level>;
  pending: Record<string, Pending>;
  /** Parts handed to the operator, at the size they had: only more than this is a finding again. */
  raised: Record<string, number>;
  /** Parts whose draft was refused, with the day it was. */
  refused?: Record<string, string>;
}

/** What main's history says about the code behind a measurement. */
export interface MemoryHistory {
  /** Whether any commit between two that ran changed how a part is counted. */
  changed: (from: string, to: string, by: CountedBy) => Promise<boolean>;
  /** The newest cut of these files on main since the commit, by its subject: a performance change, or a fix whose message matches
   *  `about`, which is a size unless given. */
  cut: (since: string, files: readonly string[], about?: string) => Promise<string | undefined>;
  /** An open task that names this part of this kind of process. */
  task: (kind: string, part: string) => Promise<string | undefined>;
}
/** The code that turns memory into one part's figure: whole files, and the lines in src that match a word. */
export interface CountedBy { files: readonly string[]; word?: string }
/** What {@link gitMemoryHistory} reads of a task that is still open in the catalog. */
export interface OpenTaskText { id: string; title: string; origin?: string; rationale?: string; design?: string }

/** The history from a checkout whose origin/main is current. A git failure is thrown, so an unread history files nothing. */
export function gitMemoryHistory(repoRoot: string, open: () => Promise<readonly OpenTaskText[]>): MemoryHistory {
  const log = async (...args: string[]): Promise<string> => (await hostWorktreeGitAsync(repoRoot, ["log", "-1", ...args])).trim();
  return {
    changed: async (from, to, { files, word }) => await log("--format=%H", `${from}...${to}`, "--", ...files) !== "" ||
      (word !== undefined && await log("--format=%H", `-G${word}`, `${from}...${to}`, "--", "src") !== ""),
    cut: async (since, files, about = "[0-9] ?[MG]i?B") => {
      const range = [`${since}..origin/main`, "--", ...files];
      return await log("--format=%s", "--extended-regexp", "--grep=^perf[(:!]", ...range) ||
        await log("--format=%s", "--extended-regexp", "--all-match", "--grep=^(fix|refactor)[(:!]", `--grep=${about}`, ...range) || undefined;
    },
    task: async (kind, part) => {
      for (const task of await open()) {
        if (task.origin?.startsWith("memory:") || !namesPart([task.title, task.rationale, task.design].join("\n"), kind, part)) continue;
        // A record can stay open in the catalog after its change landed; main's own commit names the task.
        if (await log("--format=%H", "--fixed-strings", `--grep=Remudero-Task: ${task.id}`, `--grep=(${task.id})`, "origin/main") === "") return task.id;
      }
      return undefined;
    },
  };
}

/** Whether a task's text is about this part. A holder or a thread has a name of its own; the other parts exist in every kind of
 *  process, so the text must say which kind too. {@link TOTAL_PART} is no part, and nobody names it. */
function namesPart(text: string, kind: string, part: string): boolean {
  if (part === TOTAL_PART) return false;
  if (part.startsWith(THREAD_PREFIX)) return text.includes(part) || text.includes(`${part.slice(THREAD_PREFIX.length)} thread`);
  if (kind === "daemon" && ![UNNAMED_PART, BUFFERS_PART, EXTERNAL_PART].includes(part)) return text.includes(part);
  return (part === UNNAMED_PART ? /\bunnamed (heap|memory)\b/.test(text) : text.includes(part)) && new RegExp(`\\b${kind === SERVE ? "(?:serve|web server)" : kind === SERVE_CHILD ? "read[ -]model" : `${kind.split("-")[0]}s?`}\\b`, "i").test(text);
}

export interface MemoryWastePorts {
  stateDir: string;
  history: MemoryHistory;
  log: (step: string, fields: Record<string, unknown>) => void;
  /** Each origin's task in either catalog, or a filing not landed yet. */
  tasks: () => Promise<ReadonlyMap<string, { id: string; state: "open" | "closed" | "withdrawn" }>>;
  /** Whether findings become tasks. Otherwise the loop only records what it would file. Default: {@link MEMORY_FILES_TASKS}. */
  filesTasks?: boolean;
  file: (finding: MemoryFinding) => Promise<string | undefined>;
  escalate: (e: Escalation) => string;
  clock?: Pick<Clock, "now">;
  rows?: (stateDir: string, since: string, onUnread: (path: string) => void) => AsyncIterable<Row>;
  decisions?: readonly MemoryDecision[];
}

const iso = (ms: number): string => clockFromMillisFn(() => ms).iso();
const dayOf = (ms: number): string => iso(ms).slice(0, 10);
const startOf = (day: string): number => Date.parse(`${day}T00:00:00.000Z`);
const num = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const sum = (...values: Array<number | undefined>): number | undefined => values.reduce((a, b) => a === undefined || b === undefined ? undefined : a + b);
const mib = (bytes: number): string => `${Math.round(bytes / MIB).toLocaleString("en-US")} MiB`;
const keyOf = (kind: string, part: string): string => `${kind}:${part}`;
export const memoryOrigin = (kind: string, part: string, tries = 1): string => `memory:${kind}:${slug(part)}${tries > 1 ? `:${tries}` : ""}`;

/** The code that allocated the most of a live heap, each with its nearest callers. */
const framesOf = (top: unknown, name: (frame: Row) => string, callers: (frame: Row) => string[]): string[] | undefined =>
  Array.isArray(top) ? (top as Row[]).slice(0, 5).map((f) => [`${mib(num(f.live_bytes) ?? 0)} ${name(f)}`, ...callers(f).slice(0, 3)].join(" < ")) : undefined;
const serveFrame = (f: Row): string => `${String(f.function)} ${String(f.module ?? f.url ?? "")}`.trim();

/** Each thread's used heap. One that could not be read is unknown, never nothing. */
const threadParts = (heaps: readonly Row[]): Record<string, number | undefined> => Object.fromEntries(heaps.map((heap) =>
  [`${THREAD_PREFIX}${String(heap.name).slice(WORKER_HEAP_PREFIX.length)}`, heap.error === undefined ? num(heap.used_bytes) : undefined]));

/** The parts of the web server's own process in one `serve.memory` row. */
function serveParts(row: Row): Record<string, number | undefined> {
  const all = Array.isArray(row.holders) ? row.holders as Row[] : [];
  const holders = all.filter((h) => h.kind !== "worker-heap").map((h): [string, number | undefined] => [String(h.name), h.error === undefined ? num(h.bytes) : undefined]);
  const heap = num(row.heap_used_bytes), named = sum(0, ...holders.map(([, bytes]) => bytes));
  const buffers = num(row.array_buffers_bytes), external = num(row.external_bytes);
  return { [TOTAL_PART]: sum(num(row.rss_bytes), num(row.swap_bytes)), [UNNAMED_PART]: heap === undefined || named === undefined ? undefined : heap - named,
    [BUFFERS_PART]: buffers, [EXTERNAL_PART]: buffers === undefined || external === undefined ? undefined : external - buffers,
    ...Object.fromEntries(holders), ...threadParts(all.filter((h) => h.kind === "worker-heap")) };
}

/** Folds a stream of rows into days and keeps no row, so a week's read costs the garden no more heap than a day's. */
export async function foldMemoryDays(rows: AsyncIterable<Row>, fromDay: string, throughDay: string): Promise<MemoryDay[]> {
  interface Draft { day: MemoryDay; values: Map<string, { readings: number; parts: Map<string, number[]>; unread: Map<string, number> }>; aliveMs: Map<string, number>; shas: Map<string, Set<string>>; free: number[] }
  const drafts = new Map<string, Draft>();
  const waits = new Map<string, { kind: string; from: number; draft: Draft; heap: number | undefined }>();
  const engines = new Map<string, string>();
  const ran = (draft: Draft, kind: string, sha: unknown): void => {
    if (typeof sha === "string" && sha !== "") draft.shas.set(kind, (draft.shas.get(kind) ?? new Set()).add(sha));
  };
  let threadsDue = false; // One threads reading beside each settled heap reading, so both have the same weight in the day.
  const take = (draft: Draft, kind: string, parts: Record<string, number | undefined>, counts: boolean): void => {
    const held = draft.values.get(kind) ?? { readings: 0, parts: new Map<string, number[]>(), unread: new Map<string, number>() };
    draft.values.set(kind, held);
    if (counts) held.readings += 1;
    for (const [part, bytes] of Object.entries(parts)) {
      if (bytes === undefined) {
        held.unread.set(part, (held.unread.get(part) ?? 0) + 1);
        continue;
      }
      const list = held.parts.get(part) ?? [];
      held.parts.set(part, list);
      list.push(Math.max(0, bytes));
    }
  };
  for await (const row of rows) {
    const at = Date.parse(String(row.ts));
    if (!Number.isFinite(at)) continue;
    const task = String(row.task_id);
    if (row.step === CHILD_SPAWNED_STEP) {
      if (typeof row.engine_sha === "string") engines.set(task, row.engine_sha);
      continue;
    }
    const day = dayOf(at);
    if (day < fromDay || day > throughDay) continue;
    const draft: Draft = drafts.get(day) ?? { day: { day, load: 0, frames: [], kinds: {} }, values: new Map(), aliveMs: new Map(), shas: new Map(), free: [] };
    drafts.set(day, draft);
    if (row.step === HOST_MEMORY_SHARED_STEP) {
      const free = num(row.measured_mib);
      if (free !== undefined) draft.free.push(free);
    } else if (row.step === DAEMON_MEMORY_STEP) {
      ran(draft, "daemon", row.boot_head_sha);
      const live = num(row.live_after_gc_bytes);
      threadsDue = false;
      if (live === undefined || (num(row.uptime_s) ?? 0) < SETTLED_UPTIME_S) continue;
      const buffers = num(row.array_buffers_bytes), external = num(row.external_bytes);
      const parts: Record<string, number | undefined> = { [TOTAL_PART]: live, [UNNAMED_PART]: num(row.unattributed_live_bytes),
        [BUFFERS_PART]: buffers, [EXTERNAL_PART]: buffers === undefined || external === undefined ? undefined : external - buffers };
      for (const holder of Array.isArray(row.holders) ? row.holders as Row[] : []) {
        if (holder.error === undefined && holder.truncated !== true) parts[String(holder.name)] = num(holder.bytes);
      }
      take(draft, "daemon", parts, true);
      threadsDue = true;
    } else if (row.step === DAEMON_ALIVE_STEP) {
      const threads = (row.worker_heaps as Row | undefined)?.threads;
      if (!threadsDue || !Array.isArray(threads)) continue;
      threadsDue = false;
      const parts: Record<string, number> = {};
      for (const thread of threads as Row[]) {
        const used = num(thread.used_heap_bytes), part = `${THREAD_PREFIX}${String(thread.role === "unmapped" ? thread.site : thread.role)}`;
        if (used !== undefined && thread.state !== "exited") parts[part] = (parts[part] ?? 0) + used;
      }
      take(draft, "daemon", parts, false);
    } else if (row.step === DAEMON_HEAP_PROFILE_STEP) {
      draft.day.frames = framesOf(row.top, (f) => String(f.frame), (f) => Array.isArray(f.callers) ? f.callers.map(String) : []) ?? draft.day.frames;
    } else if (row.step === SERVE_HEAP_PROFILE_STEP) {
      const frames = framesOf(row.top, serveFrame, (f) => Array.isArray(f.callers) ? (f.callers as Row[]).map(serveFrame) : []);
      if (frames) draft.day.serve_frames = frames;
    } else if (row.step === SERVE_MEMORY_STEP) {
      ran(draft, SERVE, row.boot_head_sha);
      ran(draft, SERVE_CHILD, row.boot_head_sha);
      const age = num(row.uptime_s);
      if (age === undefined || age < SERVE_AGE_S.from || age > SERVE_AGE_S.to) continue;
      take(draft, SERVE, serveParts(row), true);
      for (const child of Array.isArray(row.child_processes) ? row.child_processes as Row[] : []) {
        if (child.name !== SERVE_CHILD || !Array.isArray(child.heaps)) continue; // Without its heaps no part of it is known.
        const { [`${THREAD_PREFIX}${MAIN_THREAD_HEAP.slice(WORKER_HEAP_PREFIX.length)}`]: ownHeap, ...threads } = threadParts(child.heaps as Row[]);
        take(draft, SERVE_CHILD, { [TOTAL_PART]: sum(num(child.rss_bytes), num(child.swap_bytes)), [UNNAMED_PART]: ownHeap, ...threads }, true);
      }
    } else if (row.step === RUN_AGENT_WAIT_HEAP_STEP) {
      const heap = num(row.heap_used_after_bytes);
      if (heap === undefined) continue;
      draft.day.load += 1;
      const kind = row.lane === "run-task" ? "build" : slug(String(row.waiting_on));
      take(draft, kind, { "heap at the agent's start": heap }, true);
      ran(draft, kind, engines.get(task));
      const wait = waits.get(task);
      if (wait) wait.heap = heap; // A later agent of the same child: it has been alive since the first.
      else waits.set(task, { kind, from: at, draft, heap });
    } else if (row.step === RUN_AGENT_WAIT_MEMORY_STEP) {
      const wait = waits.get(task);
      if (!wait) continue;
      const malloc = num(row.malloc_bytes), other = num(row.other_private_bytes), used = num(row.heap_used_bytes), total = num(row.heap_total_bytes);
      take(draft, wait.kind, {
        [TOTAL_PART]: malloc === undefined || other === undefined ? undefined : malloc + other,
        "heap added while the agent works": used === undefined || wait.heap === undefined ? undefined : used - wait.heap,
        "C allocator": malloc,
        [UNNAMED_PART]: other === undefined || total === undefined ? undefined : other - total,
      }, false);
    } else if (row.step === CHILD_SETTLED_STEP) {
      const wait = waits.get(task);
      if (!wait) continue;
      wait.draft.aliveMs.set(wait.kind, (wait.draft.aliveMs.get(wait.kind) ?? 0) + at - wait.from);
      waits.delete(task);
    }
  }
  return [...drafts.values()].sort((a, b) => a.day.day < b.day.day ? -1 : 1).map(({ day, values, aliveMs, shas, free }) => {
    for (const [kind, { readings, parts, unread }] of [...values].sort(([a], [b]) => a < b ? -1 : 1)) {
      // A long-lived process's holders and threads are missing from a row when they hold nothing; a run child's second reading is missing when the agent was quick.
      const medians = [...parts].filter(([, list]) => list.length >= MIN_READINGS)
        .map(([part, list]): [string, number] => [part, Math.round(quantile(LONG_LIVED.includes(kind) ? [...list, ...Array(Math.max(0, readings - list.length - (unread.get(part) ?? 0))).fill(0)] : list, 0.5))]);
      if (readings < MIN_READINGS) continue;
      day.kinds[kind] = { readings, alive: LONG_LIVED.includes(kind) ? 1 : Math.round((aliveMs.get(kind) ?? 0) / DAY_MS * 10) / 10,
        parts: Object.fromEntries(medians.sort((a, b) => b[1] - a[1]).slice(0, PARTS_KEPT)), shas: [...shas.get(kind) ?? []] };
    }
    if (free.length >= MIN_READINGS) {
      day.free_min_mib = Math.round(quantile(free, 0));
      day.free_p5_mib = Math.round(quantile(free, 0.05));
    }
    return day;
  });
}

interface Reading { day: MemoryDay; bytes: number }
const seriesOf = (days: readonly MemoryDay[], kind: string, part: string): Reading[] =>
  days.flatMap((day) => { const bytes = day.kinds[kind]?.parts[part]; return bytes === undefined ? [] : [{ day, bytes }]; });
const spreadOf = (list: readonly Reading[]): number => quantile(list.map((r) => r.bytes), 0.75) - quantile(list.map((r) => r.bytes), 0.25);
/** What a move must exceed to be one: the days' own spread, and never less than the census's share of the level. */
const margin = (level: number, spread: number): number => Math.max(spread, CENSUS_FILING_SHARE * level);

/** Lowers each part's best level to its newest week's median. Nothing here raises one: only a decision does. */
function keepBestWeeks(state: MemoryState): void {
  const newest = state.days.at(-1)!;
  for (const [kind, { parts }] of Object.entries(newest.kinds)) for (const part of Object.keys(parts)) {
    const week = seriesOf(state.days, kind, part).slice(-WEEK);
    if (week.length < WEEK) continue;
    const bytes = quantile(week.map((r) => r.bytes), 0.5);
    const key = keyOf(kind, part);
    if (state.best[key] === undefined || bytes < state.best[key].bytes) state.best[key] = { bytes, spread: spreadOf(week), day: newest.day };
  }
}

/** The size up to which a part is no finding: what a reviewed decision accepted, or what the operator was told of. */
function allowed(state: Pick<MemoryState, "raised">, decisions: readonly MemoryDecision[], kind: string, part: string): number {
  return Math.max(state.raised[keyOf(kind, part)] ?? 0, ...decisions.filter((d) => d.kind === kind && d.part === part && d.outcome === "accepted").map((d) => d.bytes), 0);
}

/** The heap profile that shows this kind's heap. The web server's child process has none. */
const heapFrames = (day: MemoryDay, kind: string): string[] => kind === "daemon" ? day.frames : kind === SERVE ? day.serve_frames ?? [] : [];
/** That profile covers the process's main heap, which holds neither a thread's heap nor memory outside the heap. */
const inMainHeap = (part: string): boolean => !part.startsWith(THREAD_PREFIX) && part !== BUFFERS_PART && part !== EXTERNAL_PART;

/** The part of each kind that grew the most, and has stayed above its past for two days. */
export function memoryGrowth(state: Pick<MemoryState, "days" | "best" | "raised">, decisions: readonly MemoryDecision[]): MemoryFinding[] {
  const [before, today] = state.days.slice(-2);
  if (!before || !today || startOf(today.day) - startOf(before.day) !== DAY_MS) return [];
  return Object.entries(today.kinds).flatMap(([kind, now]) => {
    const found = Object.keys(now.parts).flatMap((part): MemoryFinding[] => {
      const series = seriesOf(state.days, kind, part);
      const past = series.slice(0, -2), recent = series.slice(-2);
      if (past.length < MIN_DAYS || recent[0]!.day !== before) return [];
      const usual = quantile(past.map((r) => r.bytes), 0.75), best = state.best[keyOf(kind, part)];
      const lines = [{ level: usual, spread: spreadOf(past) }, ...(best ? [{ level: best.bytes, spread: best.spread }] : [])]
        .map((l) => ({ level: Math.max(l.level, allowed(state, decisions, kind, part)), spread: l.spread }));
      const crossed = lines.filter((l) => recent.every((r) => r.bytes > l.level + margin(l.level, l.spread)))
        .sort((a, b) => a.level - b.level)[0];
      if (!crossed) return [];
      const bytes = recent[1]!.bytes, hostBytes = (bytes - crossed.level) * now.alive;
      if (hostBytes < CENSUS_FILING_BYTES) return [];
      const under = past.filter((r) => r.bytes <= crossed.level + margin(crossed.level, crossed.spread)).at(-1);
      const from = under?.day.kinds[kind]?.shas.at(-1), to = now.shas.at(-1);
      return [{ reason: "growth", kind, part, origin: memoryOrigin(kind, part), bytes, level: crossed.level, hostBytes, alive: now.alive, day: today.day,
        ...(from !== undefined && to !== undefined ? { commits: `${from}..${to}` } : {}), frames: inMainHeap(part) ? heapFrames(today, kind) : [] }];
    });
    // The whole is named only when no part of it explains the rise.
    const parts = found.filter((f) => f.part !== TOTAL_PART);
    return (parts.length > 0 ? parts : found).sort((a, b) => b.hostBytes - a.hostBytes).slice(0, 1);
  });
}

/** Every part nobody decided on that cost the host at least {@link CENSUS_FILING_BYTES} on both of the last two days, costliest
 *  first. A part with a decision is only a finding when it grows past it, which {@link memoryGrowth} sees. */
export function steadyMemory(state: Pick<MemoryState, "days" | "raised">, decisions: readonly MemoryDecision[]): MemoryFinding[] {
  const [before, today] = state.days.slice(-2);
  if (!before || !today) return [];
  return Object.entries(today.kinds).flatMap(([kind, now]) => Object.entries(now.parts).flatMap(([part, bytes]): MemoryFinding[] => {
    const cost = (k: KindDay | undefined): number => (k?.parts[part] ?? 0) * (k?.alive ?? 0);
    const hostBytes = Math.min(cost(now), cost(before.kinds[kind]));
    if (part === TOTAL_PART || hostBytes < CENSUS_FILING_BYTES || allowed(state, decisions, kind, part) > 0) return [];
    return [{ reason: "steady", kind, part, origin: memoryOrigin(kind, part), bytes, level: 0, hostBytes, alive: now.alive, day: today.day, frames: inMainHeap(part) ? heapFrames(today, kind) : [] }];
  })).sort((a, b) => b.hostBytes - a.hostBytes);
}

const CENSUS_FILE = "src/lib/daemon-memory-census.ts";
/** The code that counts one part. A memo or a kept read brings its own size, on a line of the code that fills it. What no
 *  holder names is the rest, so every holder's count is part of it. */
function countedBy(kind: string, part: string): CountedBy {
  if (kind === SERVE_CHILD || (kind === SERVE && part.startsWith(THREAD_PREFIX))) return { files: ["src/lib/worker-heaps.ts"] };
  if (kind === SERVE) return { files: ["src/lib/serve-memory.ts"], ...(part === UNNAMED_PART ? { word: "memory\\.add\\(" } : {}) };
  if (kind !== "daemon") return { files: ["src/lib/agent-wait-heap.ts"] };
  if (part.startsWith(THREAD_PREFIX)) return { files: ["src/lib/daemon-memory-telemetry.ts", "src/lib/worker-heaps.ts"] };
  const sourceMaps = "src/lib/source-map-count.ts", ownSize = { files: [CENSUS_FILE, "src/lib/kept-reads.ts"], word: "approx_bytes|enterKeptRead" };
  if (part === UNNAMED_PART) return { ...ownSize, files: [...ownSize.files, sourceMaps] };
  if (part === "plan-copies" || /^(incremental-union|rotation-memo|union-read|memo|live-read|record-read):/.test(part)) return ownSize;
  return { files: part === "source-map-cache" ? [CENSUS_FILE, sourceMaps] : [CENSUS_FILE] };
}

/** Forgets what each part measured before the code that counts it last changed, and names the newest day forgotten. A day that ran both is forgotten too. */
async function forgetOldCounts(state: MemoryState, history: MemoryHistory): Promise<string[]> {
  const asked = new Map<string, Promise<boolean>>();
  const changed = (from: string, to: string, by: CountedBy): Promise<boolean> => {
    const key = JSON.stringify([from, to, by]);
    const answer = asked.get(key) ?? history.changed(from, to, by);
    asked.set(key, answer);
    return answer;
  };
  const forgotten = new Map<string, string[]>();
  for (const kind of new Set(state.days.flatMap((day) => Object.keys(day.kinds)))) {
    for (const part of new Set(state.days.flatMap((day) => Object.keys(day.kinds[kind]?.parts ?? {})))) {
      const measured = state.days.filter((day) => day.kinds[kind]?.parts[part] !== undefined);
      const ran = measured.flatMap(({ day, kinds }) => kinds[kind]!.shas.map((sha) => ({ day, sha })));
      const by = countedBy(kind, part);
      let last: string | undefined;
      if (ran.length === 0 || !await changed(ran[0]!.sha, ran.at(-1)!.sha, by)) continue;
      for (let i = ran.length - 1; i > 0 && last === undefined; i--) {
        const before = ran[i - 1]!, { sha } = ran[i]!;
        if (before.sha !== sha && await changed(before.sha, sha, by)) last = before.day;
      }
      if (last === undefined) continue;
      for (const { day, kinds } of measured) if (day <= last) delete kinds[kind]!.parts[part];
      delete state.best[keyOf(kind, part)];
      const pending = state.pending[keyOf(kind, part)];
      if (pending && pending.finding.day <= last) pending.recounted = true;
      const days = `${kind} to ${last}`;
      forgotten.set(days, [...forgotten.get(days) ?? [], part]);
    }
  }
  return [...forgotten].map(([days, parts]) => `${days}: ${parts.join(", ")}`);
}

/** Why a finding is recorded and not filed, or undefined when nothing is under way on its part. */
async function heldBy(state: MemoryState, { kind, part }: MemoryFinding, history: MemoryHistory): Promise<string | undefined> {
  const code = ownCode(kind, part), since = state.days.at(-1)!.kinds[kind]!.shas[0];
  if (since === undefined) return "a day whose rows name no commit";
  return await history.cut(since, code.length > 0 ? code : ["src"]) ?? history.task(kind, part);
}

type Verdict = "recounted" | "saved" | "accepted" | "withdrawn" | "not-landed" | "no-saving" | "unmeasured";

/** Settles one filed task, or returns undefined while its day has not come. */
function judge(state: MemoryState, pending: Pending, task: { state: string } | undefined, decisions: readonly MemoryDecision[]): { verdict: Verdict; bytes?: number; day?: string } | undefined {
  const { kind, part, bytes: before } = pending.finding;
  const today = state.days.at(-1)!;
  if (task !== undefined) pending.seen = true;
  if (task?.state === "open") return undefined;
  if (task?.state === "withdrawn") return { verdict: "withdrawn" };
  // A filing no catalog ever showed has not landed: it is waited for, then dropped, and the part may be found again.
  if (!pending.seen) return startOf(today.day) - startOf(pending.finding.day) >= CHECK_DAYS * DAY_MS ? { verdict: "not-landed" } : undefined;
  pending.closed ??= { day: today.day, shas: state.days.findLast((d) => d.kinds[kind] !== undefined)?.kinds[kind]!.shas ?? [] };
  if (pending.recounted) return { verdict: "recounted" }; // Before and after were counted in two ways.
  const closed = pending.closed;
  const accepted = allowed(state, decisions, kind, part);
  if (accepted > 0 && before <= accepted + margin(accepted, 0)) return { verdict: "accepted" };
  for (const day of state.days.filter((d) => d.day > closed.day)) {
    const held = day.kinds[kind], bytes = held?.parts[part];
    const measured = held !== undefined && held.shas.length > 0 && !held.shas.some((sha) => closed.shas.includes(sha));
    if (!measured || day.load < pending.loads[0] || day.load > pending.loads[1]) continue;
    const after = bytes ?? 0; // The kind was measured and the part is gone from it.
    return { verdict: after < before - margin(before, pending.spread) ? "saved" : "no-saving", bytes: after, day: day.day };
  }
  return !pending.unmeasured && startOf(today.day) - startOf(closed.day) >= CHECK_DAYS * DAY_MS ? { verdict: "unmeasured" } : undefined;
}

function raise(ports: MemoryWastePorts, pending: Pending, bytes: number): string {
  const { kind, part, bytes: before } = pending.finding;
  return ports.escalate({
    class: "MANUAL", taskId: `memory-${slug(`${kind}-${part}`)}`,
    summary: `two tasks did not reduce the memory that the ${kind} process holds as "${part}"`,
    detail: `Before: ${mib(before)} in one process. Now: ${mib(bytes)}. The tasks: ${pending.finding.previous ?? "unknown"} and ${pending.filing}. No third task is filed. It is reported again only if it grows.`,
    options: [{ label: "accept", detail: `accept this size in src/lib/memory-decisions.ts, with the reason`, kind: { type: "operator-only" } },
      { label: "redesign", detail: "choose another design for this part", kind: { type: "operator-only" } }],
    recommendation: "redesign", headDedup: "independent",
  });
}

async function* ledgerRows(stateDir: string, since: string, onUnread: (path: string) => void): AsyncIterable<Row> {
  yield* openLedgerUnion(stateDir, { since, step: READ_STEPS, onUnreadArchive: onUnread, onUnreadLive: onUnread, onUnreadDirectory: onUnread });
}

async function pass(ports: MemoryWastePorts): Promise<void> {
  const path = join(ports.stateDir, "memory-waste-state.json");
  const state: MemoryState = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as MemoryState : { days: [], best: {}, pending: {}, raised: {} };
  const through = dayOf((ports.clock ?? systemClock).now() - DAY_MS);
  if (state.through !== undefined && state.through >= through) return;
  const firstDay = Math.max(startOf(through) - (BACKFILL_DAYS - 1) * DAY_MS, state.through === undefined ? 0 : startOf(state.through) + DAY_MS);
  const unread: string[] = [];
  const days = await foldMemoryDays((ports.rows ?? ledgerRows)(ports.stateDir, iso(firstDay - SPAWN_LEAD_MS), (file) => void unread.push(file)), dayOf(firstDay), through);
  if (unread.length > 0) {
    ports.log("memory_waste.declined", { reason: "ledger read incomplete", unread: unread.length, failed: true });
    return;
  }
  const decisions = ports.decisions ?? MEMORY_DECISIONS;
  for (const day of days) {
    state.days = [...state.days, day].slice(-KEEP_DAYS);
    keepBestWeeks(state);
    ports.log("memory_waste.day", { ...day, frames: day.frames.length });
  }
  const recounted = await forgetOldCounts(state, ports.history);
  state.through = through;
  const save = (): void => void writeAtomic(path, JSON.stringify(state) + "\n");
  save();
  if (days.at(-1)?.day !== through) return; // Nothing ran on the newest day.

  const tasks = await ports.tasks();
  const findings: Array<{ finding: MemoryFinding; tries: number }> = [];
  for (const [key, pending] of Object.entries(state.pending)) {
    const settled = judge(state, pending, tasks.get(pending.finding.origin), decisions);
    if (!settled) continue;
    const { kind, part, bytes: before } = pending.finding;
    ports.log("memory_waste.checked", { kind, part, filing: pending.filing, before_bytes: before, ...(settled.bytes === undefined ? {} : { after_bytes: settled.bytes }),
      verdict: settled.verdict, on: settled.day, tries: pending.tries, free_min_mib: state.days.at(-1)!.free_min_mib, free_p5_mib: state.days.at(-1)!.free_p5_mib });
    if (settled.verdict === "unmeasured") {
      pending.unmeasured = true;
      continue;
    }
    delete state.pending[key];
    if (settled.verdict === "withdrawn") state.raised[key] = before; // Somebody ruled on it.
    if (settled.verdict !== "no-saving" || settled.bytes === undefined) continue;
    if (pending.tries >= 2) {
      state.raised[key] = settled.bytes;
      ports.log("memory_waste.raised", { kind, part, issue_url: raise(ports, pending, settled.bytes) });
      continue;
    }
    const bytes = settled.bytes;
    findings.push({ tries: 2, finding: { ...pending.finding, bytes, hostBytes: bytes * pending.finding.alive, day: through, origin: memoryOrigin(kind, part, 2), previous: pending.filing } });
  }
  save();
  const busy = (kind: string): boolean => Object.values(state.pending).some((p) => !p.unmeasured && p.finding.kind === kind) || findings.some((f) => f.finding.kind === kind);
  const show = (f: MemoryFinding): string => `${f.kind}: ${f.part}, ${mib(f.level)} to ${mib(f.bytes)}, ${mib(f.hostBytes)} on the host`;
  const held: string[] = [];
  const refused = state.refused = Object.fromEntries(Object.entries(state.refused ?? {}).filter(([, day]) => startOf(through) - startOf(day) < REFUSED_DAYS * DAY_MS));
  const offered = (f: MemoryFinding): boolean => refused[keyOf(f.kind, f.part)] === undefined;
  const free = async (finding: MemoryFinding): Promise<boolean> => {
    const by = await heldBy(state, finding, ports.history);
    if (by !== undefined) held.push(`${finding.reason} ${show(finding)}, held by ${by}`);
    return by === undefined;
  };
  for (const finding of memoryGrowth(state, decisions).filter((f) => !busy(f.kind) && offered(f))) if (await free(finding)) findings.push({ finding, tries: 1 });
  const steady = steadyMemory(state, decisions).filter((f) => state.pending[keyOf(f.kind, f.part)] === undefined);
  // One steady part becomes a task at a time. The next ones stand by, for the day the first one's draft is refused.
  const standby: typeof findings = [];
  if (findings.length === 0 && Object.values(state.pending).every((p) => p.unmeasured)) {
    for (const finding of steady.filter(offered)) if (standby.length < OFFERS_A_DAY && await free(finding)) standby.push({ finding, tries: 1 });
  }
  const first = findings.length > 0 ? findings : standby.slice(0, 1);
  ports.log("memory_waste.found", { day: through, would_file: first.map(({ finding }) => `${finding.reason} ${show(finding)}`), held, recounted, refused: Object.entries(refused).map(([part, day]) => `${part} on ${day}`), steady: steady.slice(0, 12).map(show) });
  if (!(ports.filesTasks ?? MEMORY_FILES_TASKS)) return save();
  for (const { finding: found, tries } of [...findings, ...standby]) {
    if (existsSync(join(ports.stateDir, MEMORY_WASTE_OFF))) return save(), ports.log("memory_waste.declined", { reason: MEMORY_WASTE_OFF });
    const { kind, part, origin } = found;
    const past = seriesOf(state.days, kind, part).slice(-WEEK);
    const finding: MemoryFinding = { ...found, measured: past.map(({ day, bytes }) => ({ day: day.day, bytes, readings: day.kinds[kind]!.readings })) };
    let filing = tasks.get(origin)?.state === "open" ? tasks.get(origin)!.id : undefined;
    try {
      filing ??= await ports.file(finding);
    } catch (error) {
      ports.log("memory_waste.declined", { kind, part, origin, reason: String(error), failed: true });
      if (error instanceof DraftRefusedError) refused[keyOf(kind, part)] = through;
      else if (standby.length > 0) break; // Nobody read the draft, so the next part's would fail the same way.
    }
    if (filing === undefined) {
      if (tries > 1) state.raised[keyOf(kind, part)] = finding.bytes;
      continue;
    }
    const loads = state.days.slice(-WEEK).map((d) => d.load);
    state.pending[keyOf(kind, part)] = { finding, filing, tries, spread: spreadOf(past), loads: [Math.min(...loads), Math.max(...loads)] };
    save();
    ports.log("memory_waste.filed", { ...finding, frames: finding.frames.length, filing, tries, next: steady.filter((f) => f.origin !== origin).slice(0, 5).map((f) => `${f.kind}: ${f.part}, ${mib(f.hostBytes)}`) });
    if (standby.length > 0) break;
  }
  save();
}

/** One look per ended UTC day; every other call returns at once. Shares the efficiency garden's off switch. */
export async function runMemoryWaste(ports: MemoryWastePorts): Promise<void> {
  if (existsSync(join(ports.stateDir, MEMORY_WASTE_OFF))) return;
  try {
    const lock = acquireDrainLock(join(ports.stateDir, "memory-waste-state.lock"));
    try { await pass(ports); }
    finally { lock.release(); }
  } catch (error) {
    const busy = error instanceof DrainLockError;
    ports.log("memory_waste.declined", { reason: busy ? "another memory pass is running" : String(error), failed: !busy });
  }
}

/** The module that starts a thread: a daemon's by its role, any other by the `<module>:<function>` in its name. */
function threadFile(part: string): string {
  const name = part.slice(THREAD_PREFIX.length);
  return `src/lib/${Object.entries(DAEMON_THREAD_ROLES).find(([, role]) => role === name)?.[0] ?? name.split(":")[0]}.ts`;
}

/** Where a part's code most likely is, with the test beside it. A build that needs another file asks for it, as every build can. */
function partFiles(kind: string, part: string): string[] {
  if (kind === SERVE || kind === SERVE_CHILD) {
    const own = kind === SERVE ? "src/lib/serve.ts" : "src/lib/read-model-worker.ts";
    return [...new Set([...(part.startsWith(THREAD_PREFIX) ? [threadFile(part)] : part.startsWith("board-snapshot") ? ["src/lib/board-snapshot-cache.ts"] : []), own]),
      ...(part === UNNAMED_PART && kind === SERVE ? ["src/lib/serve-memory.ts"] : []), "test/serve-memory-names-where-rss-lives.test.ts"];
  }
  if (kind !== "daemon") return ["src/lib/agent-wait-heap.ts", ...(kind === "build" ? ["src/cli/commands/run-task-verb.ts"] : ["src/run-child-main.ts"]),
    "test/worker/a-waiting-child-says-what-its-memory-is-made-of.test.ts"];
  const holder = part.startsWith("board-snapshot.") ? "src/lib/board-snapshot-cache.ts" : /^(incremental-union|rotation-memo):/.test(part) ? "src/lib/ledger-union.ts" : undefined;
  if (part.startsWith(THREAD_PREFIX)) return ["src/lib/daemon-memory-telemetry.ts", "src/cli/commands/daemon.ts", "test/the-daemon-names-what-holds-its-heap.test.ts"];
  return [...(holder ? [holder] : []), "src/lib/daemon-memory-census.ts", "test/the-daemon-names-what-holds-its-heap.test.ts"];
}

/** The code of one part alone, where main's history can show a change of it. None for a share no holder names. */
function ownCode(kind: string, part: string): string[] {
  if (kind === SERVE && [UNNAMED_PART, BUFFERS_PART, EXTERNAL_PART, TOTAL_PART].includes(part)) return [];
  if (kind === SERVE || kind === SERVE_CHILD) return partFiles(kind, part).filter((file) => file.startsWith("src/"));
  if (kind !== "daemon") return ["src/lib/agent-wait-heap.ts", "src/lib/run-child-allocator.ts", "src/lib/rebuildable-caches.ts", "src/run-child-main.ts", "src/cli/commands/run-task-verb.ts"];
  if (part.startsWith(THREAD_PREFIX)) return [threadFile(part), "src/cli/commands/daemon.ts"];
  return partFiles(kind, part).filter((file) => file.startsWith("src/") && file !== CENSUS_FILE);
}

/** Where a part's figure comes from, for a reader who has only the task. */
function measuredIn(kind: string, part: string): string {
  const step = kind === SERVE || kind === SERVE_CHILD ? SERVE_MEMORY_STEP : kind !== "daemon" ? `${RUN_AGENT_WAIT_HEAP_STEP} or ${RUN_AGENT_WAIT_MEMORY_STEP}` : part.startsWith(THREAD_PREFIX) ? DAEMON_ALIVE_STEP : DAEMON_MEMORY_STEP;
  return `Each reading comes from one ${step} row of the ledger${part.startsWith(THREAD_PREFIX) ? ": the used heap that V8 reports for this one thread, apart from every other heap of the process" : ""}.`;
}

/** The task one finding becomes: cut the part, or accept it with a reason, and say which in memory-decisions.ts. */
export function memoryShard(finding: MemoryFinding, root: string): MeasuredShard {
  const { kind, part, bytes, level, hostBytes, alive, day } = finding;
  const measured = finding.measured ?? [];
  const files = ["src/lib/memory-decisions.ts", ...partFiles(kind, part).filter((file) => existsSync(join(root, file)))];
  const found = finding.reason === "growth"
    ? `"${part}" of the ${kind} process grew from ${mib(level)} to ${mib(bytes)} and stayed there for two days, to ${day}.`
    : `"${part}" of the ${kind} process holds ${mib(bytes)} at the median of ${day}. No decision accepts it.`;
  const rationale = [
    `OBSERVED ${found} With ${alive} alive at once on average, that is ${mib(hostBytes)} on the host.`,
    ...(measured.length === 0 ? [] : [`OBSERVED the median of "${part}" alone, in one ${kind} process, day by day: ${measured.map((m) => `${m.day} ${mib(m.bytes)} (${m.readings} readings)`).join(", ")}. ` +
      `${measuredIn(kind, part)}`]),
    `WHO CHECKS THE SAVING: the loop that filed this task (src/lib/memory-waste.ts). It measures "${part}" every day in the running fleet. After this task's change runs, it compares a day of like load with ${mib(bytes)}. ` +
      "A cut that shows no saving there brings one more task, and after that a question to a person. So a row in memory-decisions.ts alone never closes the matter.",
    ...(finding.commits ? [`The commits between the last day under that level and ${day}: ${finding.commits}.`] : []),
    ...(finding.previous ? [`An earlier task on this part brought no measured saving: ${finding.previous}. Read it first and take another way.`] : []),
    ...(finding.frames.length > 0 ? [`Code that allocated the most of the ${kind} process's live heap that day (code < its callers): ${finding.frames.join("; ")}.`] : []),
  ].join("\n");
  return {
    slug: slug(`memory-${kind}-${part}`, 72).replace(/-+$/, ""), title: `chore(plan): file the ${kind} process's "${part}" memory`, body: rationale, proof: finding.origin,
    record: (taskId) => ({
      title: `Cut or accept the memory the ${kind} process holds as "${part}"`, priority: costPriority(hostBytes / MIB), origin: finding.origin, files, risk: "high", band_meaning: "blast-radius",
      acceptance: [{ claim: "The part is made smaller, or accepted with its reason, and the decision is recorded for the loop that measures it",
        proof: `grep: task: "${taskId}" in src/lib/memory-decisions.ts` },
      { claim: "A test measures on made-up rows what the decision rests on. For a cut it fails without the change, because the part then still holds what was cut. For an accepted part it fails when one entry holds more bytes than the reason names",
        proof: `unit test: ${taskId}: the memory decision rests on a measured size` }],
      design: [
        "1. Find what holds the part, and measure it offline before and after the change.",
        "2. Free it, share it or read it when it is needed. Do not add a limit or a cap, and do not raise one.",
        `3. Add one row to MEMORY_DECISIONS: task "${taskId}", kind "${kind}", part "${part}". Say "cut" with the bytes expected now, or "accepted" with the bytes it needs and the reason, when every way to cut it costs more than it saves.`,
        `Name one test "${taskId}: the memory decision rests on a measured size" and measure there what this task decides on.`,
        ...(part === UNNAMED_PART && kind === "daemon" ? ["4. The census names no holder for this part. Start from the heap profile below. A holder that is found and stays is added to the census, so the next look can name it."] : []),
        ...(part === UNNAMED_PART && kind === SERVE ? ["4. No holder in serve.memory names this part. Start from serve's own heap profile below. A holder that is found and stays is added to serve's holders, so the next look can name it."] : []),
        ...(part === UNNAMED_PART && kind === SERVE_CHILD ? ["4. This is the main heap of the child process, not of its threads."] : []),
        ...(part === BUFFERS_PART || part === EXTERNAL_PART ? [`4. V8 counts this memory outside its heap, so the heap census and the heap profile do not show it. Start from what the ${kind === SERVE ? "web server" : "daemon"} keeps as a Buffer or as source text between ticks.`] : []),
        "NO-INVARIANTS: The code that holds this part is not known yet. The change may alter only what is kept in memory, never an answer.",
      ].join("\n"),
      rationale,
    }),
  };
}
