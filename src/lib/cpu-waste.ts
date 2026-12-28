/**
 * lib/cpu-waste.ts — THE FLEET NOTICES THE CPU IT WASTES. The second measure beside memory-waste.ts, with its rule: a part is
 * compared with its own past, which is both the recent days and its best week, so a slow rise that lifts the recent days with
 * it is still seen. It records what it would file and files nothing yet.
 *
 * Once a UTC day has ended, it adds up that day's CPU rows by kind of work:
 *   daemon, container   per hour: the daemon's main thread by source file, and its container by work and program
 *   serve               per hour without a start, by thread
 *   child: <kind>       per run child, by source file; one child in {@link RUN_CHILD_CPU_ONE_IN} writes a row
 *   garden: <name>      per pass, with the programs it started
 *   Field Trials        per daily pass that took a snapshot, with the programs it started
 *
 * THREE FINDINGS, each on two days running; growth worth at least {@link GROWTH_CORES} on the host, a steady part {@link STEADY_CORES}.
 * - dearer: one run, pass or hour costs more. An hour must also cost more for each run child of its day, or the day was only
 *   busier; what grew with the work alone is named apart.
 * - more-often: a run or pass costs the same and there are more of them.
 * - steady: the costliest parts, though they did not grow.
 *
 * A NAME IS NOT A COST. A part is a source file, not a function, so a renamed or split function changes nothing. Code that moved
 * to another file makes that file dearer and its process not, so a part counts as dearer only when its whole kind rose too.
 * A row lists only its costliest functions: what is missing from it cost at most its smallest entry. That entry is added to
 * every earlier reading and never to the newest, so a function that was always near the cut does not seem to come from nothing.
 * When the code that counts a kind changes, that kind's earlier days no longer compare and are forgotten.
 *
 * FALSIFIER: test/dispatch/the-cpu-loop-names-the-part-that-grew-dearer-or-runs-more-often.test.ts.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clockFromMillisFn, systemClock, type Clock } from "./clock.js";
import { CONTAINER_CPU_STEP } from "./container-cpu-census.js";
import { acquireDrainLock, DrainLockError } from "./drain-lock.js";
import { FIELD_TRIALS_REFRESH_STEP } from "./field-trials-refresh.js";
import { writeAtomic } from "./fs-race-safe.js";
import { GARDEN_PASS_STEP } from "./garden-registry.js";
import { openLedgerUnion } from "./ledger-union.js";
import { framePlace } from "./frame-place.js";
import { DAEMON_LOOP_STALL_STEPS, THREAD_USE_FRAMES, THREAD_USE_ROW_MS } from "./loop-stall-profiler.js";
import { RUN_CHILD_CPU_FRAMES, RUN_CHILD_CPU_ONE_IN, RUN_CHILD_CPU_STEP } from "./run-child-cpu.js";
import { SERVE_CPU_LEVEL_FILE, type ServeCpuLevel } from "./serve-cpu-level.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const KEEP_DAYS = 28;
const WEEK = 7;
/** How far the first pass reads back: a week to compare with, and the two days a finding takes. */
const BACKFILL_DAYS = WEEK + 2;
/** Fewer earlier days than this say nothing about a level. */
const MIN_DAYS = 5;
/** Fewer hours or sampled children than this say nothing about a day. A garden may pass once a day, so one pass counts. */
const MIN_UNITS = { hour: 6, child: 10, pass: 1 } as const;
/** What growth costs the host at least: 0.6 core-hours a day. Replayed over 2026-12-12 to 12-26, 0.1 hid the machine judge's passes
 *  going from 23 s to 329 s and the queue judge's from 42 s to 522 s; this names both and nothing else; 0.02 adds ordinary swings. */
export const GROWTH_CORES = 0.025;
/** What a part that did not grow costs at least: 2.4 core-hours a day. Less than that is not worth a build and its review. */
export const STEADY_CORES = 0.1;
/** A move within this share of the level is no finding, however steady the days were. */
const MIN_SHARE = 0.1;
const PARTS_KEPT = 40;
const TOTAL_PART = "total";
/** The efficiency garden's switch, and the least a thread costs to be listed in serve's row. Restated from memory-waste.ts and
 *  serve-supervisor.ts, which lead back to the CLI, so that importing them would close an import circle; the falsifier holds them equal. */
const EFFICIENCY_OFF = "EFFICIENCY_OFF";
export const SERVE_THREAD_FLOOR_CORES = 0.005;
const SHOWN = 12;

const MAIN_THREAD_STEP = DAEMON_LOOP_STALL_STEPS.cpu!;
const BOOT_STEP = "daemon.boot";
const SPAWNED_STEP = "run_child.spawned";
const SERVE_STEP = "serve.cpu_budget";
/** The rows that say which commit a program runs from then on. A child runs the engine it was started with, which can be newer than
 *  the daemon's, and serve's hours are counted by its supervisor, which can be older than the serve it started. */
const COMMIT_ROWS: Record<string, readonly [runner: keyof Running, field: string]> = {
  [BOOT_STEP]: ["daemon", "head_sha"], [SPAWNED_STEP]: ["child", "engine_sha"],
  "serve.supervisor_start": ["supervisor", "sha"], "serve.supervisor_ready": ["serve", "sha"], "serve.handoff_done": ["serve", "toSha"],
};
const READ_STEPS = [MAIN_THREAD_STEP, CONTAINER_CPU_STEP, SERVE_STEP, RUN_CHILD_CPU_STEP, GARDEN_PASS_STEP, FIELD_TRIALS_REFRESH_STEP, ...Object.keys(COMMIT_ROWS)];
/** Container lines that a kind of their own already splits. */
const SPLIT_ELSEWHERE = /^(?:daemon|run-child\.mjs|rmd garden)$/;
/** Children that write a run child's row and are counted elsewhere: each garden pass by its own row, a measurement by the container's. */
const NO_RUN_CHILD = /^(?:garden .*|measurement)$/;

type Row = Record<string, unknown>;
type Unit = keyof typeof MIN_UNITS;
export interface CpuKindDay {
  unit: Unit;
  /** Units in 24 hours: 24 for hours, else the runs or passes there were. */
  runs: number;
  /** CPU ms of one unit, whole and by part. */
  parts: Record<string, number>;
  /** The most that a part missing from {@link parts}, or listed in only some rows, can have cost beyond what is counted. */
  unseen: number;
  /** The commits whose work was measured, in the order they came. */
  shas: string[];
  /** The commits of the program that measured it, when that is another one. */
  countedBy?: string[];
}
export interface CpuDay {
  day: string;
  /** Run children started that day: the load it carried. */
  load: number;
  kinds: Record<string, CpuKindDay>;
}
/** The commit that each program runs, as far as the rows have told. */
export type Running = Partial<Record<"daemon" | "child" | "serve" | "supervisor", string>>;
interface Level { value: number; spread: number; day: string }
export interface CpuFinding {
  reason: "dearer" | "more-often" | "steady";
  kind: string;
  part: string;
  unit: Unit;
  /** CPU ms of one unit, or for `more-often` the units a day; and the level it is measured against. */
  now: number;
  level: number;
  /** Cores it costs the host: the rise alone, or for `steady` the whole. */
  cores: number;
  day: string;
  /** The last commit that this kind ran on the newest day under the level, and the newest of the finding's day. */
  commits?: string;
}
interface CpuState { through?: string; days: CpuDay[]; best: Record<string, Level>; running?: Running }

export interface CpuWastePorts {
  stateDir: string;
  log: (step: string, fields: Record<string, unknown>) => void;
  /** Whether a commit between two that ran changed any of these files. */
  changed: (from: string, to: string, files: readonly string[]) => Promise<boolean>;
  /** What is already under way on this part: a cut that landed since the commit, an open task or an open pull request. */
  underWay: (finding: CpuFinding, files: readonly string[], since: string) => Promise<string | undefined>;
  clock?: Pick<Clock, "now">;
  rows?: (stateDir: string, since: string, onUnread: (path: string) => void) => AsyncIterable<Row>;
}

/** Where {@link cpuHistory} looks for work that is still open. */
export interface OpenWork {
  repo: string;
  tasks: () => Promise<ReadonlyArray<{ id: string; title: string; rationale?: string; design?: string; files?: readonly string[] }>>;
  github: (args: string[]) => Promise<unknown>;
}

/** A file such as the CLI is named by many open tasks, so work counts as under way on a part only when its text is about CPU too. */
const ABOUT_CPU = /\bcpu\b|^perf[(:!]/im;
/** The same word for `git log --grep`, whose patterns know no \b. */
const CPU_WORD = "(^|[^A-Za-z0-9_])[Cc][Pp][Uu]([^A-Za-z0-9_]|$)";

/** What the memory loop's history reads of a checkout whose origin/main is current. */
export interface CommitHistory {
  changed: (from: string, to: string, by: { files: readonly string[] }) => Promise<boolean>;
  cut: (since: string, files: readonly string[], about: string) => Promise<string | undefined>;
}

/** Both history ports. A failed read is thrown, so a pass that could not look says so. */
export function cpuHistory(git: CommitHistory, { repo, tasks, github }: OpenWork): Pick<CpuWastePorts, "changed" | "underWay"> {
  return {
    changed: (from, to, files) => git.changed(from, to, { files }),
    underWay: async (_finding, files, since) => {
      if (files.length === 0) return undefined; // A program or a garden names no file to look for.
      const cut = await git.cut(since, files, CPU_WORD);
      if (cut !== undefined) return cut;
      const touches = (named: readonly string[] | undefined): boolean => named?.some((file) => files.includes(file)) === true;
      const task = (await tasks()).find((open) => touches(open.files) && ABOUT_CPU.test([open.title, open.rationale, open.design].join("\n")));
      if (task !== undefined) return task.id;
      for (const { number, title, body } of await github(["api", `repos/${repo}/pulls?state=open&per_page=100`]) as Array<{ number: number; title: string; body: string | null }>) {
        if (!ABOUT_CPU.test(`${title}\n${body ?? ""}`)) continue;
        const changed = await github(["api", `repos/${repo}/pulls/${number}/files?per_page=100`]) as Array<{ filename: string }>;
        if (touches(changed.map((file) => file.filename))) return `#${number}`;
      }
      return undefined;
    },
  };
}

const iso = (ms: number): string => clockFromMillisFn(() => ms).iso();
const dayOf = (ms: number): string => iso(ms).slice(0, 10);
const startOf = (day: string): number => Date.parse(`${day}T00:00:00.000Z`);
const num = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const list = (value: unknown): Row[] => Array.isArray(value) ? value.filter((v): v is Row => typeof v === "object" && v !== null) : [];
/** The value that this share of the readings lies under, between the two nearest ones. */
function quantile(values: readonly number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b), at = (sorted.length - 1) * share, low = Math.floor(at);
  return sorted[low]! + (sorted[Math.ceil(at)]! - sorted[low]!) * (at - low);
}
const round = (value: number): number => Math.round(value * 100) / 100;

const addOnce = (shas: string[], sha: string | undefined): void => void (sha !== undefined && !shas.includes(sha) && shas.push(sha));

/** Folds a stream of rows into days and keeps no row, so a week's read costs no more heap than a day's. `running` says what ran
 *  before the first row, and is left at what ran after the last. */
export async function foldCpuDays(rows: AsyncIterable<Row>, fromDay: string, throughDay: string, running: Running = {}): Promise<CpuDay[]> {
  interface Sum { unit: Unit; units: number; rows: number; scale: number; parts: Map<string, number>; unseen: number; shas: string[]; countedBy: string[] }
  const engines = new Map<unknown, string>();
  const drafts = new Map<string, { day: CpuDay; sums: Map<string, Sum> }>();
  let bootedAt = -Infinity;
  for await (const row of rows) {
    const at = Date.parse(String(row.ts));
    if (!Number.isFinite(at)) continue;
    if (row.step === BOOT_STEP) bootedAt = at;
    const [runner, field] = COMMIT_ROWS[String(row.step)] ?? [];
    if (runner !== undefined && typeof row[field!] === "string") running[runner] = row[field!] as string;
    if (row.step === SPAWNED_STEP && running.child !== undefined) engines.set(row.child_pid, running.child);
    const day = dayOf(at);
    if (day < fromDay || day > throughDay) continue;
    const draft = drafts.get(day) ?? { day: { day, load: 0, kinds: {} }, sums: new Map<string, Sum>() };
    drafts.set(day, draft);
    const add = (kind: string, unit: Unit, units: number, total: number, parts: Array<[string, number]>, unseen: number, sha = running.daemon, scale = 1): void => {
      const sum = draft.sums.get(kind) ?? { unit, units: 0, rows: 0, scale, parts: new Map<string, number>(), unseen: 0, shas: [], countedBy: [] };
      draft.sums.set(kind, sum);
      sum.units += units;
      sum.rows += 1;
      sum.unseen += unseen;
      addOnce(sum.shas, sha);
      if (kind === "serve") addOnce(sum.countedBy, running.supervisor);
      for (const [part, ms] of [[TOTAL_PART, total] as [string, number], ...parts]) sum.parts.set(part, (sum.parts.get(part) ?? 0) + ms);
    };
    const files = (frames: number): [Array<[string, number]>, number] => {
      const seen = list(row.top_callers).map((frame): [string, number] => [framePlace(frame) ?? "(other code)", num(frame.self_ms) ?? 0]);
      return [seen, seen.length < frames ? 0 : seen.at(-1)![1]];
    };
    // A daemon's first half hour is a start, not its work, so a day of many restarts would read as a dear one.
    const settled = at - bootedAt >= THREAD_USE_ROW_MS * 1.5;
    if (row.step === SPAWNED_STEP) {
      draft.day.load += 1;
    } else if (row.step === MAIN_THREAD_STEP) {
      const window = num(row.profiled_ms), busy = num(row.busy_ms);
      if (settled && window && busy !== undefined) add("daemon", "hour", window / HOUR_MS, busy, ...files(THREAD_USE_FRAMES));
    } else if (row.step === CONTAINER_CPU_STEP) {
      const window = num(row.window_ms), lines = list(row.lines);
      if (!settled || !window) continue;
      const parts = lines.map((line): [string, number] => [`${String(line.work)} / ${String(line.program)}`, num(line.cpu_ms) ?? 0]);
      add("container", "hour", window / HOUR_MS, num(row.container_ms) ?? num(row.attributed_ms) ?? 0, parts, num(row.omitted_lines) ? parts.at(-1)?.[1] ?? 0 : 0);
    } else if (row.step === SERVE_STEP) {
      const cores = num(row.steady_cores), hours = (num(row.window_ms) ?? 0) / HOUR_MS;
      // A start ends the processes that did the hour's work, so its row books nearly all of the hour to "children".
      if (cores === undefined || hours === 0 || num(row.boot_ms)) continue;
      add("serve", "hour", hours, cores * hours * HOUR_MS, list(row.threads).map((t): [string, number] => [`thread: ${String(t.name)}`, (num(t.cores) ?? 0) * hours * HOUR_MS]),
        SERVE_THREAD_FLOOR_CORES * hours * HOUR_MS, running.serve);
    } else if (row.step === RUN_CHILD_CPU_STEP) {
      const own = num(row.cpu_ms), started = num(row.children_cpu_ms) ?? 0;
      if (own === undefined || NO_RUN_CHILD.test(String(row.kind))) continue;
      const [parts, unseen] = files(RUN_CHILD_CPU_FRAMES);
      add(`child: ${String(row.kind)}`, "child", 1, own + started, [...parts, ["programs it started", started]], unseen, engines.get(row.actor_pid) ?? running.child, RUN_CHILD_CPU_ONE_IN);
    } else if (row.step === GARDEN_PASS_STEP || row.step === FIELD_TRIALS_REFRESH_STEP) {
      // The Field Trials row names no commit. Its pass brings the daemon's checkout up to date first, so the daemon's is the nearest known.
      const own = num(row.cpuMs), started = num(row.descendantCpuMs) ?? 0;
      if (own !== undefined) add(row.step === GARDEN_PASS_STEP ? `garden: ${String(row.name)}` : "Field Trials", "pass", 1, own + started, [["its own process", own], ["programs it started", started]], 0);
    }
  }
  return [...drafts.values()].sort((a, b) => a.day.day < b.day.day ? -1 : 1).map(({ day, sums }) => {
    for (const [kind, { unit, units, rows: count, scale, parts, unseen, shas, countedBy }] of [...sums].sort(([a], [b]) => a < b ? -1 : 1)) {
      if ((unit === "hour" ? units : count) < MIN_UNITS[unit]) continue;
      const kept = [...parts].sort((a, b) => b[1] - a[1]);
      day.kinds[kind] = { unit, runs: unit === "hour" ? 24 : count * scale, unseen: round(Math.max(unseen, kept[PARTS_KEPT]?.[1] ?? 0) / units),
        parts: Object.fromEntries(kept.slice(0, PARTS_KEPT).map(([part, ms]) => [part, round(ms / units)])), shas, ...(countedBy.length > 0 ? { countedBy } : {}) };
    }
    return day;
  });
}

/** One figure of a day: what a unit of a part costs, or how many units there were. `most` allows for what the rows left out. */
interface Reading { day: CpuDay; least: number; most: number }
const costs = (days: readonly CpuDay[], kind: string, part: string): Reading[] => days.flatMap((day) => {
  const held = day.kinds[kind];
  if (!held) return [];
  const least = held.parts[part] ?? 0;
  return [{ day, least, most: least + (part === TOTAL_PART ? 0 : held.unseen) }];
});
const counts = (days: readonly CpuDay[], kind: string): Reading[] =>
  days.flatMap((day) => day.kinds[kind] ? [{ day, least: day.kinds[kind].runs, most: day.kinds[kind].runs }] : []);
/** The same readings for each run child that the day started. A day that started none has no such figure. */
const perChild = (series: readonly Reading[]): Reading[] =>
  series.flatMap(({ day, least, most }) => day.load === 0 ? [] : [{ day, least: least * 24 / day.load, most: most * 24 / day.load }]);
const levelOf = (past: readonly Reading[], at: number): Omit<Level, "day"> => {
  const values = past.map((r) => r.most);
  return { value: quantile(values, at), spread: quantile(values, 0.75) - quantile(values, 0.25) };
};
const over = (level: Omit<Level, "day">): number => level.value + Math.max(level.spread, MIN_SHARE * level.value);

/** The level that the last two days both stayed above, or undefined. The lower one, when they passed both. */
function crossed(series: readonly Reading[], best: Level | undefined): Omit<Level, "day"> | undefined {
  const past = series.slice(0, -2), recent = series.slice(-2);
  if (past.length < MIN_DAYS || startOf(recent[1]!.day.day) - startOf(recent[0]!.day.day) !== DAY_MS) return undefined;
  return [levelOf(past, 0.75), ...(best ? [best] : [])].filter((level) => recent.every((r) => r.least > over(level)))
    .sort((a, b) => a.value - b.value)[0];
}

const RUNS = "(runs)";
const keyOf = (kind: string, part: string): string => `${kind}|${part}`;
const perChildKey = (kind: string, part: string): string => `${keyOf(kind, part)}|per child`;
const seriesOf = (days: readonly CpuDay[], kind: string, part: string): Reading[] => part === RUNS ? counts(days, kind) : costs(days, kind, part);

/** Lowers each part's best level to its newest week's median. Nothing raises one. */
function keepBestWeeks({ days, best }: CpuState): void {
  const newest = days.at(-1)!;
  for (const [kind, held] of Object.entries(newest.kinds)) for (const part of [...Object.keys(held.parts), ...(held.unit === "hour" ? [] : [RUNS])]) {
    const readings = seriesOf(days, kind, part);
    for (const [key, all] of [[keyOf(kind, part), readings], ...(held.unit === "hour" ? [[perChildKey(kind, part), perChild(readings)]] : [])] as Array<[string, Reading[]]>) {
      const week = all.slice(-WEEK);
      if (week.length < WEEK) continue;
      const level = levelOf(week, 0.5);
      if (best[key] === undefined || level.value < best[key].value) best[key] = { value: round(level.value), spread: round(level.spread), day: newest.day };
    }
  }
}

export interface CpuFindings { findings: CpuFinding[]; notes: string[] }

/** What grew on the newest day and the day before: at most the costliest part of each kind, and each kind that ran more often.
 *  `notes` says what rose and is no finding, and why. */
export function cpuGrowth({ days, best }: Pick<CpuState, "days" | "best">): CpuFindings {
  const today = days.at(-1), findings: CpuFinding[] = [], notes: string[] = [];
  if (!today) return { findings, notes };
  for (const [kind, held] of Object.entries(today.kinds)) {
    const series = (part: string): Reading[] => seriesOf(days, kind, part);
    const finding = (reason: "dearer" | "more-often", part: string, level: number): CpuFinding => {
      const now = series(part).at(-1)!.least, rise = now - level;
      const under = series(part).slice(0, -2).findLast((r) => r.least <= level)?.day.kinds[kind]!.shas.at(-1), to = held.shas.at(-1);
      return { reason, kind, part, unit: held.unit, now, level: round(level), day: today.day,
        cores: rise * (reason === "dearer" ? held.runs : held.parts[TOTAL_PART]!) / DAY_MS,
        ...(under !== undefined && to !== undefined ? { commits: `${under}..${to}` } : {}) };
    };
    const totals = series(TOTAL_PART);
    const wholeRise = totals.length > 2 ? totals.at(-1)!.least - quantile(totals.slice(0, -2).map((r) => r.least), 0.5) : 0;
    const dearer = Object.keys(held.parts).flatMap((part): CpuFinding[] => {
      const level = crossed(series(part), best[keyOf(kind, part)]);
      if (!level) return [];
      const found = finding("dearer", part, level.value);
      if (found.cores < GROWTH_CORES) return [];
      if (held.unit === "hour" && !crossed(perChild(series(part)), best[perChildKey(kind, part)])) {
        notes.push(`${describe(found)}: no more than the day's work grew`);
        return [];
      }
      if (part !== TOTAL_PART && wholeRise < (found.now - level.value) / 2) {
        notes.push(`${describe(found)}: its whole process did not grow, so work moved here from another part`);
        return [];
      }
      return [found];
    }).sort((a, b) => b.cores - a.cores);
    // The whole is named only when no part of it explains the rise.
    findings.push(...[dearer.find((f) => f.part !== TOTAL_PART) ?? dearer[0]].filter((f) => f !== undefined));
    if (held.unit === "hour") continue;
    const more = crossed(series(RUNS), best[keyOf(kind, RUNS)]);
    const found = more && finding("more-often", RUNS, more.value);
    if (found && found.cores >= GROWTH_CORES) findings.push(found);
  }
  return { findings: findings.sort((a, b) => b.cores - a.cores), notes };
}

/** The parts that cost the host at least {@link STEADY_CORES} on both of the last two days, costliest first. */
export function steadyCpu(days: readonly CpuDay[]): CpuFinding[] {
  const [before, today] = days.slice(-2);
  if (!before || !today) return [];
  return Object.entries(today.kinds).flatMap(([kind, held]) => Object.entries(held.parts).flatMap(([part, now]): CpuFinding[] => {
    const earlier = before.kinds[kind];
    const cores = Math.min(now * held.runs, (earlier?.parts[part] ?? 0) * (earlier?.runs ?? 0)) / DAY_MS;
    if (part === TOTAL_PART || cores < STEADY_CORES || (kind === "container" && SPLIT_ELSEWHERE.test(part.split(" / ")[1]!))) return [];
    return [{ reason: "steady", kind, part, unit: held.unit, now, level: 0, cores, day: today.day }];
  })).sort((a, b) => b.cores - a.cores);
}

/** What serve's hourly alarm compares with: its middle cost of the last week, and how it grew. Undefined until it has enough days. */
function serveLevel(days: readonly CpuDay[], findings: readonly CpuFinding[]): ServeCpuLevel | undefined {
  const week = costs(days, "serve", TOTAL_PART).slice(-WEEK);
  if (week.length < MIN_DAYS || week.at(-1)!.day !== days.at(-1)) return undefined;
  const grew = findings.find((finding) => finding.kind === "serve");
  return { day: week.at(-1)!.day.day, cores: round(levelOf(week, 0.5).value / HOUR_MS), ...(grew ? { grew: describe(grew) } : {}) };
}

/** One finding in one line. */
export function describe({ reason, kind, part, unit, now, level, cores }: CpuFinding): string {
  if (reason === "more-often") return `${kind} runs more often: ${Math.round(level)} to ${Math.round(now)} a day, ${round(cores)} cores`;
  const s = (ms: number): string => `${(ms / 1_000).toFixed(1)} s`;
  return reason === "steady" ? `${kind}: ${part}, ${s(now)} each ${unit}, ${round(cores)} cores` : `${kind}: ${part} is dearer, ${s(level)} to ${s(now)} each ${unit}, ${round(cores)} cores`;
}

/** The code that turns CPU into one kind's figures: small files, so that a change to other code forgets nothing. */
function countedBy(kind: string): string[] {
  const names = "src/lib/loop-stall-profiler.ts", places = "src/lib/frame-place.ts";
  if (kind === "daemon") return [names, places];
  if (kind.startsWith("child: ")) return ["src/lib/run-child-cpu.ts", names, places];
  if (kind === "container") return ["src/lib/container-cpu-census.ts", "src/lib/started-processes.ts"];
  return kind === "serve" ? ["src/lib/serve-cpu-meter.ts"] : ["src/lib/garden-child-cpu.ts"];
}

/** Forgets what each kind measured before the code that counts it last changed, the day that ran both included. */
async function forgetOldCounts(state: CpuState, changed: CpuWastePorts["changed"]): Promise<string[]> {
  const asked = new Map<string, Promise<boolean>>();
  const differs = (from: string, to: string, files: readonly string[]): Promise<boolean> => {
    const key = [from, to, ...files].join(" ");
    const answer = asked.get(key) ?? changed(from, to, files);
    asked.set(key, answer);
    return answer;
  };
  const forgotten: string[] = [];
  for (const kind of new Set(state.days.flatMap((day) => Object.keys(day.kinds)))) {
    const measured = state.days.filter((day) => day.kinds[kind]);
    const ran = measured.flatMap(({ day, kinds }) => (kinds[kind]!.countedBy ?? kinds[kind]!.shas).map((sha) => ({ day, sha })));
    const files = countedBy(kind);
    let last: string | undefined;
    if (ran.length === 0 || !await differs(ran[0]!.sha, ran.at(-1)!.sha, files)) continue;
    for (let i = ran.length - 1; i > 0 && last === undefined; i--) {
      if (ran[i - 1]!.sha !== ran[i]!.sha && await differs(ran[i - 1]!.sha, ran[i]!.sha, files)) last = ran[i - 1]!.day;
    }
    if (last === undefined) continue;
    for (const day of measured) if (day.day <= last) delete day.kinds[kind];
    for (const key of Object.keys(state.best)) if (key.startsWith(`${kind}|`)) delete state.best[key];
    forgotten.push(`${kind} to ${last}`);
  }
  return forgotten;
}

async function* ledgerRows(stateDir: string, since: string, onUnread: (path: string) => void): AsyncIterable<Row> {
  yield* openLedgerUnion(stateDir, { since, step: READ_STEPS, onUnreadArchive: onUnread, onUnreadLive: onUnread, onUnreadDirectory: onUnread });
}

async function pass(ports: CpuWastePorts): Promise<void> {
  const path = join(ports.stateDir, "cpu-waste-state.json");
  const state: CpuState = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as CpuState : { days: [], best: {} };
  const through = dayOf((ports.clock ?? systemClock).now() - DAY_MS);
  if (state.through !== undefined && state.through >= through) return;
  const firstDay = Math.max(startOf(through) - (BACKFILL_DAYS - 1) * DAY_MS, state.through === undefined ? 0 : startOf(state.through) + DAY_MS);
  const unread: string[] = [];
  const running: Running = { ...state.running };
  // An hour earlier, for the boot that a day's first rows belong to.
  const days = await foldCpuDays((ports.rows ?? ledgerRows)(ports.stateDir, iso(firstDay - HOUR_MS), (file) => void unread.push(file)), dayOf(firstDay), through, running);
  if (unread.length > 0) return ports.log("cpu_waste.declined", { reason: "ledger read incomplete", unread: unread.length, failed: true });
  for (const day of days) {
    state.days = [...state.days, day].slice(-KEEP_DAYS);
    keepBestWeeks(state);
    ports.log("cpu_waste.day", { ...day });
  }
  const recounted = await forgetOldCounts(state, ports.changed);
  state.through = through;
  state.running = running;
  writeAtomic(path, JSON.stringify(state) + "\n");
  const today = days.at(-1);
  if (today?.day !== through) return; // Nothing ran on the newest day.
  const { findings, notes } = cpuGrowth(state);
  const level = serveLevel(state.days, findings);
  if (level) writeAtomic(join(ports.stateDir, SERVE_CPU_LEVEL_FILE), JSON.stringify(level) + "\n");
  const wouldFile: string[] = [], held: string[] = [];
  const steady = steadyCpu(state.days);
  const free = async (finding: CpuFinding): Promise<boolean> => {
    const files = /^(?:src|scripts)\//.test(finding.part) ? [finding.part] : [];
    const since = today.kinds[finding.kind]!.shas[0];
    const by = since === undefined ? "a day whose rows name no commit" : await ports.underWay(finding, files, since);
    if (by !== undefined) held.push(`${describe(finding)}, held by ${by}`);
    return by === undefined;
  };
  for (const finding of findings) if (await free(finding)) wouldFile.push(`${describe(finding)}${finding.commits ? `, ${finding.commits}` : ""}`);
  if (wouldFile.length === 0) for (const finding of steady) if (await free(finding)) { wouldFile.push(describe(finding)); break; }
  ports.log("cpu_waste.found", { day: through, would_file: wouldFile, held, not_findings: notes.slice(0, SHOWN), recounted, steady: steady.slice(0, SHOWN).map(describe) });
}

/** One look per ended UTC day; every other call returns at once. Shares the efficiency garden's off switch. */
export async function runCpuWaste(ports: CpuWastePorts): Promise<void> {
  if (existsSync(join(ports.stateDir, EFFICIENCY_OFF))) return;
  try {
    const lock = acquireDrainLock(join(ports.stateDir, "cpu-waste-state.lock"));
    try { await pass(ports); }
    finally { lock.release(); }
  } catch (error) {
    const busy = error instanceof DrainLockError;
    ports.log("cpu_waste.declined", { reason: busy ? "another CPU pass is running" : String(error), failed: !busy });
  }
}
