/**
 * W1-T18568 — what the scout reads to notice a fault that repeats without progress on any daemon.
 *
 * The scout reads only the core daemon's ledger, and only step names. OBSERVED 2026-12-23: "did not reproduce" threw
 * away twelve fix rounds of one pull request on one product, and builds on two others gave way for a restart and began
 * again up to 13 times a day. Both sat in the ending of an ordinary step, on a daemon that the scout cannot read.
 *
 * So the scout asks every daemon the `repeats` log request, four times a day, and keeps each answer as one row of its own
 * ledger. A cause is one step and one ending; it is repeated once a task or a pull request reaches its limit
 * ({@link REPEAT_LIMITS}) in one UTC day on one daemon.
 *
 * W1-T19001: an error step that comes back all day is a cause too. OBSERVED 2026-12-25: one product's daemon wrote the same
 * `escalation.not_filed` row 4,028 times, and none of its alerts reached a person. The scout reads such steps in core's
 * ledger only. For such a step an answer's subjects are hours of the day, its subject is the newest one, and the cause is the
 * step alone, on however many daemons.
 *
 * INVARIANT repeats-only-record: nothing here stops, holds or slows a build. A read that fails is one row, never a throw.
 */
import { clockFromMillisFn, type Clock } from "./clock.js";
import { slug } from "./feedback-docket.js";
import { logRequestBranch } from "./log-request-answers.js";
import { REPEAT_COLUMNS, REPEAT_ERROR_LIMIT, REPEAT_LIMITS } from "./log-request.js";
import type { SymptomReading } from "./mechanical-rulings.js";
import { privateRecordsDestination, registryInstanceNames, type EscalationRegistryRead } from "./plan-destination.js";
import { ghMirrorApi, type GhJsonCall, type MirrorApi } from "./review-reasons-mirror.js";

type Row = Record<string, unknown>;

/** One row per answer read, whether or not anything repeated. */
export const REPEATS_READ_STEP = "scout.repeats_read";
/** One row per exchange with the branch that failed; the next pass tries again. */
export const REPEATS_EXCHANGE_FAILED_STEP = "scout.repeats_exchange_failed";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** How often the running day is asked about. A finished day is always asked about once more, whole. */
const REPEATS_EVERY_HOURS = 6;
const REQUEST_ID = /^repeats-(\d{4})(\d{2})(\d{2})-(\d{2})-([a-z0-9-]+)$/;

export interface RepeatEnding { step: string; ending: string; rows: number; subjects: number; most: number; subject: string }

export interface RepeatPorts {
  destination: () => { owner: string; repo: string } | { off: string };
  api: MirrorApi;
  instances: () => readonly string[];
  log: (step: string, extra: Row) => void;
  clock: Clock;
}

const iso = (ms: number): string => clockFromMillisFn(() => ms).iso();

/** The requests due now, by name: the finished day whole, and the running day up to the last six-hour mark. */
export function dueRepeatRequests(nowMs: number, instances: readonly string[]): Map<string, string> {
  const day = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const mark = Math.floor((nowMs - day) / (REPEATS_EVERY_HOURS * HOUR_MS)) * REPEATS_EVERY_HOURS;
  const windows = [{ from: day - DAY_MS, hours: 24 }, ...(mark === 0 ? [] : [{ from: day, hours: mark }])];
  return new Map(windows.flatMap(({ from, hours }) => instances.map((instance) => [
    `repeats-${iso(from).slice(0, 10).replaceAll("-", "")}-${String(hours).padStart(2, "0")}-${instance}`,
    `${JSON.stringify({ instance, form: "repeats", since: iso(from), until: iso(from + hours * HOUR_MS) })}\n`] as const)));
}

const cells = (line: string): string[] => line.slice(1, -1).split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\([\\|])/g, "$1"));

/** The endings and the count of ends per step that an answer page holds; undefined when it answers no `repeats` request. */
export function readRepeatAnswer(page: string): { endings: RepeatEnding[]; ends: Record<string, number>; incomplete: boolean } | undefined {
  const lines = page.split("\n");
  const at = lines.indexOf(`| ${REPEAT_COLUMNS.join(" | ")} |`);
  if (at < 0) return undefined;
  const rows = lines.slice(at + 2);
  const end = rows.findIndex((line) => !line.startsWith("|"));
  return {
    endings: rows.slice(0, end < 0 ? rows.length : end).map(cells).map(([step, ending, n, subjects, most, subject]) =>
      ({ step: step!, ending: ending!, rows: Number(n), subjects: Number(subjects), most: Number(most), subject: subject! })),
    ends: Object.fromEntries([...page.matchAll(/^- Ends of (\S+): (\d+)$/gm)].map((m) => [m[1]!, Number(m[2])])),
    incomplete: page.includes("**This count is incomplete.**"),
  };
}

/** Asks what is due and records each answer that no row in `recorded` holds yet. Never throws. */
export async function exchangeRepeats(ports: RepeatPorts, recorded: ReadonlySet<string>): Promise<void> {
  try {
    const destination = ports.destination();
    if ("off" in destination) return;
    const branch = logRequestBranch(ports, destination);
    const head = await branch.head();
    // The core daemon creates the branch; without it nobody would answer.
    if (head === undefined) return;
    const files = await branch.files(head);
    const nowMs = ports.clock.now();
    const missing = [...dueRepeatRequests(nowMs, ports.instances())].filter(([id]) => !files.has(`requests/${id}.json`));
    if (missing.length > 0) {
      await branch.write(`log-requests: the scout asks for repeated faults, ${missing.length} request(s) (W1-T18568)`,
        Object.fromEntries(missing.map(([id, text]) => [`requests/${id}.json`, text])));
    }
    for (const [path, entry] of files) {
      const id = /^answers\/(.+)\.md$/.exec(path)?.[1] ?? "";
      const [, year, month, date, hours, instance] = REQUEST_ID.exec(id) ?? [];
      const day = `${year}-${month}-${date}`;
      if (instance === undefined || recorded.has(id) || nowMs - Date.parse(day) > 3 * DAY_MS) continue;
      const answer = readRepeatAnswer(await branch.text(entry));
      ports.log(REPEATS_READ_STEP, { request: id, day, through_hour: Number(hours), instance,
        ...(answer === undefined ? { answered: false } : { answered: true, ends: answer.ends, endings: answer.endings, ...(answer.incomplete ? { incomplete: true } : {}) }) });
    }
  } catch (e) {
    // deliberate: the scout's other work never waits for this read; the row says why it failed and the next pass repeats it.
    ports.log(REPEATS_EXCHANGE_FAILED_STEP, { error: String((e as Error)?.message ?? e).slice(0, 500) });
  }
}

/** The live ports of the core daemon: the private records repository, `gh`, and the instances the registry names. */
export function liveRepeatPorts(o: { stateDir: string; owner: string; repo: string; gh: GhJsonCall; clock: Clock; log: (step: string, extra?: Row) => void;
  registry?: EscalationRegistryRead }): RepeatPorts {
  return { destination: privateRecordsDestination({ stateDir: o.stateDir, code: `${o.owner}/${o.repo}`, reader: "scout-repeats", log: o.log, registry: o.registry }),
    api: ghMirrorApi(o.gh), instances: () => registryInstanceNames(o.registry), log: o.log, clock: o.clock };
}

/** The name a cause is filed under: a dotted word, so the scout's own rules for steps hold for it. */
export const repeatCause = (step: string, ending: string): string =>
  `repeat.${step.replaceAll(/[._]/g, "-")}${isAttemptEnd(step) ? `.${slug(ending, 60).replace(/-+$/, "")}` : ""}`;
/** Whether `step` ends a paid attempt; any other step an answer names is an error step (W1-T19001). */
export const isAttemptEnd = (step: string): boolean => REPEAT_LIMITS[step] !== undefined;
export const isRepeatCause = (step: string): boolean => step.startsWith("repeat.");

/** One daemon's day of one cause that is repeated somewhere. */
export interface RepeatDay extends Pick<RepeatEnding, "rows" | "most" | "subject"> { instance: string; day: string; ends: number }
/** Why a cause that reached its limit is not filed now: its daemons went on without it, or say nothing newer yet. */
export type RepeatHeld = "stopped" | "no-newer-ends";
export interface RepeatFault { cause: string; step: string; ending: string; limit: number; days: RepeatDay[]; held?: RepeatHeld }

/** The last answer for each daemon's day: a later one holds all that an earlier one did. */
function latestDays(rows: readonly Row[]): Row[] {
  const latest = new Map<string, Row>();
  for (const row of rows) {
    if (row.step !== REPEATS_READ_STEP || row.answered !== true || !Array.isArray(row.endings)) continue;
    const key = `${String(row.instance)} ${String(row.day)}`;
    if (Number(row.through_hour) >= Number(latest.get(key)?.through_hour ?? 0)) latest.set(key, row);
  }
  return [...latest.values()];
}
const endingsOf = (row: Row): RepeatEnding[] => row.endings as RepeatEnding[];
const isRepeated = (e: RepeatEnding): boolean => isAttemptEnd(e.step) ? e.most >= REPEAT_LIMITS[e.step]! : e.rows >= REPEAT_ERROR_LIMIT.rows && e.subjects >= REPEAT_ERROR_LIMIT.hours;

/** A longer stretch than this also holds what happened before a fix, so it cannot show that a cause goes on. */
const NEWEST_STRETCH_MAX_HOURS = 2 * REPEATS_EVERY_HOURS;
/** W1-T19001: an error step still goes on when it landed in one of the last hours that the newest answer covers. */
const ERROR_STILL_SEEN_HOURS = 2;

/** W1-T18742: whether one daemon still ends that way: what its newest answer adds to the one before it on the same day.
 *  A stretch in which the step never ended (a parked or idle daemon) proves nothing, so the cause waits for a later one.
 *  `telling` passes over an incomplete answer that leaves the step out (W1-T19772). `until`: the end of the answered hours. */
function heldOn(rows: readonly Row[], instance: string, cause: string, step: string, telling = false): { held?: RepeatHeld; until: number } {
  const answers = rows.filter((r) => r.step === REPEATS_READ_STEP && r.answered === true && Array.isArray(r.endings) && String(r.instance) === instance &&
    !(telling && r.incomplete === true && !endingsOf(r).some((e) => e.step === step)))
    .sort((a, b) => String(a.day).localeCompare(String(b.day)) || Number(a.through_hour) - Number(b.through_hour));
  const newest = answers.at(-1)!;
  const until = coveredUntil(newest);
  if (!isAttemptEnd(step)) {
    const seen = endingsOf(newest).find((e) => e.step === step);
    // Below the limit so far in a new day: a later answer tells.
    if (seen === undefined) return { held: "no-newer-ends", until };
    return Date.parse(`${seen.subject}:00:00Z`) >= Date.parse(String(newest.day)) + (Number(newest.through_hour) - ERROR_STILL_SEEN_HOURS) * HOUR_MS ? { until } : { held: "stopped", until };
  }
  const before = answers.filter((r) => r.day === newest.day && Number(r.through_hour) < Number(newest.through_hour)).at(-1);
  const added = (count: (row: Row) => number): number => count(newest) - (before === undefined ? 0 : count(before));
  if (added((r) => Number(r.through_hour)) > NEWEST_STRETCH_MAX_HOURS || added((r) => Number((r.ends as Row | undefined)?.[step] ?? 0)) <= 0) return { held: "no-newer-ends", until };
  return added((r) => endingsOf(r).find((e) => repeatCause(e.step, e.ending) === cause)?.rows ?? 0) > 0 ? { until } : { held: "stopped", until };
}

/** Every cause that reached its limit, with every daemon's count of it: one at none beside one at many is the best clue. */
export function repeatFaults(rows: readonly Row[]): RepeatFault[] {
  const days = latestDays(rows);
  const faults = new Map<string, RepeatFault>();
  for (const e of days.flatMap(endingsOf).filter(isRepeated)) {
    const cause = repeatCause(e.step, e.ending);
    faults.set(cause, { cause, step: e.step, ending: e.ending, limit: REPEAT_LIMITS[e.step] ?? REPEAT_ERROR_LIMIT.rows, days: [] });
  }
  for (const fault of faults.values()) {
    const reached = days.filter((d) => endingsOf(d).some((e) => isRepeated(e) && repeatCause(e.step, e.ending) === fault.cause));
    const seenOn = new Set(reached.map((d) => d.day));
    for (const d of days.filter((row) => seenOn.has(row.day))) {
      const e = endingsOf(d).find((x) => repeatCause(x.step, x.ending) === fault.cause);
      fault.days.push({ instance: String(d.instance), day: String(d.day), ends: Number((d.ends as Row | undefined)?.[fault.step] ?? 0),
        rows: e?.rows ?? 0, most: e?.most ?? 0, subject: e?.subject ?? "" });
    }
    const instances = [...new Set(reached.map((d) => String(d.instance)))];
    const daemons = instances.map((instance) => heldOn(rows, instance, fault.cause, fault.step));
    // A parked daemon answers nothing newer, so what it last saw stays its last word. OBSERVED 2026-12-28: an error that a
    // merged fix had ended was filed again, because one daemon last answered an hour before the fix reached it. For an error
    // step, a daemon that still sees it counts only while no other daemon that had it answered for later hours without it.
    const later = isAttemptEnd(fault.step) ? -Infinity : Math.max(-Infinity,
      ...instances.map((instance) => heldOn(rows, instance, fault.cause, fault.step, true)).filter((d) => d.held !== undefined).map((d) => d.until));
    const held = daemons.map((d) => d.held);
    if (!daemons.some((d) => d.held === undefined && d.until >= later)) fault.held = held.includes("stopped") && !held.includes("no-newer-ends") ? "stopped" : "no-newer-ends";
    fault.days.sort((a, b) => b.most - a.most || b.rows - a.rows || b.ends - a.ends || a.instance.localeCompare(b.instance));
  }
  return [...faults.values()];
}

/** The same answers as one row per daemon's day a cause was repeated, named by the cause, so survival counts them like any step. */
export const repeatRows = (rows: readonly Row[]): Row[] => latestDays(rows).flatMap((row) =>
  [...new Set(endingsOf(row).filter(isRepeated).map((e) => repeatCause(e.step, e.ending)))].map((step) => ({ ts: row.ts, step })));

/** The end of the hours that an answer covers. */
const coveredUntil = (row: Row): number => Date.parse(String(row.day)) + Number(row.through_hour) * HOUR_MS;

/** The hours up to its newest answer that one daemon answered for without a gap. An incomplete answer may leave a cause out. */
function unbrokenSpan(days: readonly Row[]): { from: number; through: number } | undefined {
  const newestFirst = days.filter((day) => day.incomplete !== true).sort((a, b) => coveredUntil(b) - coveredUntil(a));
  if (newestFirst.length === 0) return undefined;
  let from = coveredUntil(newestFirst[0]!);
  const through = from;
  for (const day of newestFirst) {
    if (coveredUntil(day) !== from) break;
    from = Date.parse(String(day.day));
  }
  return { from, through };
}

/**
 * How often a repeated cause was seen, for the judge that rules on its record. The cause is a name that no ledger row has.
 * OBSERVED 2026-12-26: the judge counted rows under that name, read 0, and retired both such records as stopped while one
 * error landed 103 times that day. The count is of the rows behind the cause on the days that reached its limit, so it
 * compares with a count of an ordinary step's rows. A zero says something only for the hours every daemon answered for.
 */
export function repeatReading(rows: readonly Row[], cause: string, nowMs: number, windowMs: number): SymptomReading {
  const inWindow = rows.filter((row) => row.step === REPEATS_READ_STEP && Date.parse(String(row.ts)) >= nowMs - windowMs);
  const days = latestDays(inWindow);
  const seen = days.map((day) => ({ day, rows: endingsOf(day).filter((e) => isRepeated(e) && repeatCause(e.step, e.ending) === cause)
    .reduce((sum, e) => sum + e.rows, 0) })).filter((d) => d.rows > 0);
  // With no answer that can be read, from one daemon or from all, the span is empty, so its zero is not a stop.
  const spans = [...new Set(inWindow.map((row) => String(row.instance)))].map((instance) =>
    unbrokenSpan(days.filter((day) => String(day.instance) === instance)) ?? { from: nowMs, through: nowMs });
  const from = spans.length === 0 ? nowMs : Math.max(...spans.map((span) => span.from));
  const through = Math.min(nowMs, ...spans.map((span) => span.through));
  return { count: seen.reduce((sum, d) => sum + d.rows, 0), windowMs, corpus: { from: iso(from), through: iso(through) },
    ...(seen.length > 0 ? { lastSeen: iso(Math.max(...seen.map((d) => coveredUntil(d.day)))) } : {}) };
}

/** The longest run of plain words in an ending: what the code that writes it, and a task about it, would hold. */
export const repeatPhrase = (ending: string): string => ending.split(/: |[<>]/).map((part) => part.trim()).sort((a, b) => b.length - a.length)[0]!;
