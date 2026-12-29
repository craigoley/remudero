/**
 * lib/after-check.ts (W1-T18047): did the failure a record names go down after its merge?
 *
 * A merge proves that the tests pass, not that the failure went away. A record may say what it expects with
 * `after_check: {step, match?}`. Once its second window is complete, this pass counts that ledger step before and after the
 * merge and compares the fall with that of other steps of a similar size over the same hours.
 *
 * MEASURED 2026-12-22 on 24.4 million core rows: a step named in a merged fix's title halved after 43% of the fixes, and a
 * failure step that no fix named halved in 38% of the same windows. So a plain before-and-after count credits falls that
 * happen anyway, and `fell` here means that at most one in ten of the compared steps fell as far.
 *
 * New behaviour fails in another way: it merges with green tests and then never runs. A record that names `appears_when`
 * asks for that. Its `step` must appear once the merge is live, and `appears_when` counts the rows that show a chance to.
 * Silence without chances is not measured. Silence through enough of them is `never_ran`, and is handed to triage once.
 *
 * A gardener's own filing needs no `after_check` where its origin names the step it was filed for (W1-T19758). Its verdict
 * keeps where the step's fall ranks among the compared ones, and {@link measuredRemedies} hands that to the overseer.
 *
 * A record may carry `outside_cause: {affects, from, to}` (W1-T19792): hours in which something else made that step or cause occur.
 * MEASURED 2026-12-28: 59 rows of one step came in three hours after a build format changed, days after the scout had fixed
 * that step, and none since. Those hours are left out for the remedy and for all it is compared with. A record can't excuse
 * itself, and where they are more than half of a window nothing is measured.
 *
 * INVARIANT: the pass reopens nothing and changes no priority or dispatch decision, and a failure that did not become rarer
 * files nothing, because a plain count is weak evidence. Only a gardener's record of its own filings learns from a verdict.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { fixedClock, type Clock } from "./clock.js";
import { writeAtomic } from "./fs-race-safe.js";
import { ledgerRotationDigests, ledgerRotationEntries, openLedgerUnion, rotationStampIso, rotationStatKey } from "./ledger-union.js";
import type { AfterCheckSpec, LedgerRowSelector, Task } from "./plan.js";
import { mergeCredit } from "./remedy-effect.js";

export const AFTER_CHECK_VERDICT_STEP = "after_check.verdict";
/** A record whose verdict was given before another record that aims at the same step was merged. */
export const AFTER_CHECK_SHARED_STEP = "after_check.shared";
export const AFTER_CHECK_SCORECARD_STEP = "after_check.scorecard";

const HOUR_MS = 60 * 60_000;
const DAY_HOURS = 24;
const WINDOW_HOURS = 7 * DAY_HOURS;
/** A merge is live only after a restart, so the second window starts this long after it. */
const LIVE_AFTER_HOURS = 12;
/** Windows that began longer ago than this are not read: the scorecard covers this span, and older archives move to cold storage. */
const SCORECARD_DAYS = 30;
const MIN_ROWS_BEFORE = 10;
const MIN_COMPARED = 20;
const SIMILAR_SIZE_FACTOR = 4;
const MAX_SHARE_FALLING_AS_FAR = 0.1;
/** Bump when {@link readStepHours} counts differently: it keys the kept per-archive counts. */
const DIGEST_VERSION = "1";
/** A step taken from an origin is judged only this soon after its windows end, so the first pass reads no month of archives. */
const ORIGIN_CHECK_LATE_HOURS = 3 * DAY_HOURS;
/** `appears_when`: a daemon can hold a restart back, so chances count from a day after the merge, over a day or more. */
const CHANCES_AFTER_HOURS = DAY_HOURS;
const FIRST_LOOK_HOURS = 2 * DAY_HOURS;
const MIN_CHANCES = 10;

/** Rows per hour, by hour since 1970. */
type Hours = ReadonlyMap<number, number>;

export interface StepHours {
  steps: ReadonlyMap<string, Hours>;
  /** The hours of each `match` selection, by {@link selectionKey}. */
  matched: ReadonlyMap<string, Hours>;
  /** By record id, for a check that names chances: its rows in the week before the exact merge time, and since it. */
  appeared: ReadonlyMap<string, { before: number; after: number }>;
  /** Spans in hours whose archive could not be read. */
  unread: ReadonlyArray<readonly [from: number, to: number]>;
}

export type AfterCheckGap = "no-step-named" | "no-merge-time" | "windows-too-old" | "logs-missing" | "too-few-rows-before" | "too-few-steps-to-compare"
  | "appeared-before-merge" | "too-few-chances" | "outside-cause-too-long";

export interface AfterCheckVerdict {
  verdict: "fell" | "did_not_fall" | "appeared" | "never_ran" | "not_measured";
  /** Present exactly when the verdict is `not_measured`. */
  why?: AfterCheckGap;
  before: number;
  after: number;
  /** Steps of a similar size, and how many of them fell at least as far. */
  compared: number;
  fell_as_far: number;
  /** Other merged records that name the same step in overlapping windows. With any, no record is credited alone. */
  shared_with: string[];
  /** W1-T19792: the records whose `outside_cause` hours were left out. */
  left_out_for?: string[];
  /** The `appears_when` rows while the merge was live; only a check that names them has a count. */
  chances?: number;
}

export interface MergedRecord { id: string; mergedMs: number | undefined; check: AfterCheckSpec }
type UnnamedRecord = Omit<MergedRecord, "check"> & { check: undefined }

interface Windows { before: readonly [number, number]; after: readonly [number, number] }

const windowsOf = (mergedMs: number): Windows => {
  const merged = Math.floor(mergedMs / HOUR_MS);
  const live = Math.ceil(mergedMs / HOUR_MS) + LIVE_AFTER_HOURS;
  return { before: [merged - WINDOW_HOURS, merged], after: [live, live + WINDOW_HOURS] };
};

const sum = (hours: Hours | undefined, [from, to]: readonly [number, number], leftOut: ReadonlySet<number> = new Set()): number => {
  let total = 0;
  for (let hour = from; hour < to; hour++) if (!leftOut.has(hour)) total += hours?.get(hour) ?? 0;
  return total;
};

/** W1-T19792: one record's `outside_cause`, in milliseconds. */
export interface OutsideCause { id: string; affects: string; fromMs: number; toMs: number }

/** The spans to leave out when `judged`'s remedy is measured. A record never excuses its own remedy. `names` says whether an
 *  `affects` is the measured cause: each gardener reads it as it reads the origin of a filing, so every spelling it files under counts. */
export function spansLeftOut(causes: readonly OutsideCause[], names: (affects: string) => boolean, judged: string): OutsideCause[] {
  return causes.filter((o) => o.id !== judged && names(o.affects));
}

/** `spans` without their overlaps, so that a time two records name counts once. */
function joined(spans: readonly OutsideCause[]): Array<{ fromMs: number; toMs: number }> {
  const out: Array<{ fromMs: number; toMs: number }> = [];
  for (const { fromMs, toMs } of [...spans].sort((a, b) => a.fromMs - b.fromMs)) {
    const last = out.at(-1);
    if (last && fromMs <= last.toMs) last.toMs = Math.max(last.toMs, toMs);
    else out.push({ fromMs, toMs });
  }
  return out;
}

/** Whether `spans` leave less than half of `[fromMs, toMs)` to measure. */
export function mostlyLeftOut(spans: readonly OutsideCause[], fromMs: number, toMs: number): boolean {
  const out = joined(spans).reduce((ms, s) => ms + Math.max(0, Math.min(s.toMs, toMs) - Math.max(s.fromMs, fromMs)), 0);
  return out * 2 > toMs - fromMs;
}

/** `items` without the parts of them inside `spans`. */
export function outsideSpans<T extends { start: number; end: number }>(items: readonly T[], spans: readonly OutsideCause[]): T[] {
  return joined(spans).reduce<T[]>((kept, { fromMs, toMs }) => kept.flatMap((item) => {
    // An item of no length is in or out as a whole.
    if (item.end <= fromMs && item.start < fromMs || item.start >= toMs) return [item];
    return [...(item.start < fromMs ? [{ ...item, end: fromMs }] : []), ...(item.end > toMs ? [{ ...item, start: toMs }] : [])];
  }), [...items]);
}

const selectionKey = (rows: LedgerRowSelector): string =>
  JSON.stringify([rows.step, Object.entries(rows.match ?? {}).sort(([a], [b]) => a.localeCompare(b)), [...(rows.has ?? [])].sort()]);
const narrows = (rows: LedgerRowSelector): boolean => rows.match !== undefined || rows.has !== undefined;
const selects = (rows: LedgerRowSelector, row: Record<string, unknown>): boolean =>
  row.step === rows.step && Object.entries(rows.match ?? {}).every(([field, value]) => row[field] === value) &&
  (rows.has ?? []).every((field) => row[field] !== undefined && row[field] !== null);
const hoursOf = (rows: LedgerRowSelector, hours: StepHours): Hours | undefined => narrows(rows) ? hours.matched.get(selectionKey(rows)) : hours.steps.get(rows.step);
/** Whether an archive in this span could not be read, or a day of it holds no row at all. */
const logsMissing = (window: readonly [number, number], hours: StepHours, readTo = window[1]): boolean => {
  if (hours.unread.some(([from, to]) => from < readTo && window[0] < to)) return true;
  for (let from = window[0]; from < window[1]; from += DAY_HOURS) {
    if (![...hours.steps.values()].some((step) => sum(step, [from, Math.min(from + DAY_HOURS, window[1])]) > 0)) return true;
  }
  return false;
};

const overlap = (a: number, b: number): boolean => windowsOf(a).before[0] < windowsOf(b).after[1] && windowsOf(b).before[0] < windowsOf(a).after[1];

/** When the second window of a record merged at `mergedMs` is complete. */
export const afterCheckDueMs = (mergedMs: number): number => windowsOf(mergedMs).after[1] * HOUR_MS;

/** The other merged records whose windows overlap this one's. */
const nearTo = (record: MergedRecord, others: readonly MergedRecord[]): MergedRecord[] =>
  others.filter((o) => o.id !== record.id && o.mergedMs !== undefined && record.mergedMs !== undefined && overlap(o.mergedMs, record.mergedMs));
const sharedWith = (record: MergedRecord, near: readonly MergedRecord[]): string[] => record.check.appears_when !== undefined ? []
  : near.filter((o) => o.check.step === record.check.step && o.check.appears_when === undefined).map((o) => o.id).sort();

/** Whether the behaviour a merged record added has run, as far as the rows up to `nowMs` say. Undefined: ask again later. */
export function judgeAppearance(record: MergedRecord & { mergedMs: number }, chance: LedgerRowSelector, hours: StepHours, nowMs: number): AfterCheckVerdict | undefined {
  const merged = Math.ceil(record.mergedMs / HOUR_MS);
  if (nowMs < (merged + FIRST_LOOK_HOURS) * HOUR_MS) return undefined;
  const windows = windowsOf(record.mergedMs);
  const end = Math.min(Math.floor(nowMs / HOUR_MS), windows.after[1]);
  const { before, after } = hours.appeared.get(record.id) ?? { before: 0, after: 0 };
  const counts = { before, after, chances: sum(hoursOf(chance, hours), [merged + CHANCES_AFTER_HOURS, end]), compared: 0, fell_as_far: 0, shared_with: [] };
  const gap = (why: AfterCheckGap): AfterCheckVerdict => ({ verdict: "not_measured", why, ...counts });
  if (counts.before > 0) return gap("appeared-before-merge");
  if (counts.after > 0) return { verdict: "appeared", ...counts };
  const missing = logsMissing([windows.before[0], end], hours, Infinity);
  if (!missing && counts.chances >= MIN_CHANCES) return { verdict: "never_ran", ...counts };
  return nowMs < afterCheckDueMs(record.mergedMs) ? undefined : gap(missing ? "logs-missing" : "too-few-chances");
}

const rowsText = (rows: LedgerRowSelector): string => [`\`${rows.step}\` rows`,
  ...(rows.match === undefined ? [] : [`with ${Object.entries(rows.match).map(([field, value]) => `${field} = ${JSON.stringify(value)}`).join(", ")}`]),
  ...(rows.has === undefined ? [] : [`that carry ${rows.has.join(", ")}`])].join(" ");

/** What triage is handed about behaviour that merged and never ran: one incident for each task. */
export function neverRanIncident(record: MergedRecord & { mergedMs: number }, chance: LedgerRowSelector, verdict: AfterCheckVerdict): { id: string; raw: string; origin: string } {
  const fingerprint = createHash("sha256").update(`after-check:${record.id}`).digest("hex");
  return { origin: `incident#${fingerprint}`, id: `after-check-${fingerprint.slice(0, 16)}`, raw: [
    `after-check: the work of ${record.id} merged and has never run`, "",
    `Merged ${fixedClock(record.mergedMs).iso()}. Its record expects ${rowsText(record.check)}, and the ledger has none since the merge.`,
    `In the same time, from a day after the merge, it has ${verdict.chances} ${rowsText(chance)}, which the record names as its chances to run.`, "",
    `Read the record of ${record.id} and the code it merged, and trace the live path from the chance to the row. Tests that inject ` +
      "their own wiring can pass while the daemon never reaches the code. File the repair with a test that goes through the real wiring.",
    "If the row is written under another name, or the chances are not chances, the fault is in the record's after_check: close this and say so.",
  ].join("\n") };
}

/** The verdict for one merged record whose windows are complete. */
export function judgeAfterCheck(record: MergedRecord | UnnamedRecord, others: readonly MergedRecord[], hours: StepHours, outside: readonly OutsideCause[] = []): AfterCheckVerdict {
  const { mergedMs, check } = record;
  const none = { before: 0, after: 0, compared: 0, fell_as_far: 0, shared_with: [] };
  if (check === undefined) return { verdict: "not_measured", why: "no-step-named", ...none };
  if (mergedMs === undefined) return { verdict: "not_measured", why: "no-merge-time", ...none };
  const near = nearTo(record, others);
  const shared_with = sharedWith(record, near);
  const windows = windowsOf(mergedMs);
  const counted = hoursOf(check, hours);
  const spans = spansLeftOut(outside, (affects) => affects === check.step || affects === `scout:${check.step}`, record.id).filter((s) => [windows.before, windows.after].some(([from, to]) => s.fromMs < to * HOUR_MS && s.toMs > from * HOUR_MS));
  const leftOut = new Set<number>();
  for (const s of spans) for (let hour = Math.floor(s.fromMs / HOUR_MS); hour * HOUR_MS < s.toMs; hour++) leftOut.add(hour);
  const count = (step: Hours | undefined, window: readonly [number, number]): number => sum(step, window, leftOut);
  const kept = ([from, to]: readonly [number, number]): number => to - from - [...leftOut].filter((hour) => hour >= from && hour < to).length;
  const before = count(counted, windows.before);
  const after = count(counted, windows.after);
  const named = spans.length === 0 ? {} : { left_out_for: spans.map((s) => s.id).sort() };
  const gap = (why: AfterCheckGap, compared = 0): AfterCheckVerdict => ({ verdict: "not_measured", why, before, after, compared, fell_as_far: 0, shared_with, ...named });

  if (kept(windows.before) * 2 < WINDOW_HOURS || kept(windows.after) * 2 < WINDOW_HOURS) return gap("outside-cause-too-long");
  if (logsMissing(windows.before, hours) || logsMissing(windows.after, hours)) return gap("logs-missing");
  if (before < MIN_ROWS_BEFORE) return gap("too-few-rows-before");

  const aimedAt = new Set([check.step, ...near.map((o) => o.check.step)]);
  let compared = 0;
  let fellAsFar = 0;
  for (const [step, counts] of hours.steps) {
    if (aimedAt.has(step)) continue;
    const size = count(counts, windows.before);
    if (size * SIMILAR_SIZE_FACTOR < before || size > before * SIMILAR_SIZE_FACTOR) continue;
    compared++;
    if (count(counts, windows.after) * before <= after * size) fellAsFar++;
  }
  if (compared < MIN_COMPARED) return gap("too-few-steps-to-compare", compared);
  // Per hour that was read, so hours left out on one side are no fall by themselves.
  const fell = after * 2 * kept(windows.before) <= before * kept(windows.after) && fellAsFar <= compared * MAX_SHARE_FALLING_AS_FAR;
  return { verdict: fell ? "fell" : "did_not_fall", before, after, compared, fell_as_far: fellAsFar, shared_with, ...named };
}

/**
 * Rows per step and hour since `sinceMs`. Rotation carries rows forward into the next file, so a row counts only in the
 * first file cut after it was written. Each archive's counts are kept beside the ledger, so it is read once.
 */
export async function readStepHours(stateDir: string, sinceMs: number, checks: readonly LedgerRowSelector[],
  appearing: ReadonlyArray<MergedRecord & { mergedMs: number }> = []): Promise<StepHours> {
  const steps = new Map<string, Map<number, number>>();
  const matched = new Map<string, Map<number, number>>();
  const appeared = new Map(appearing.map(({ id }) => [id, { before: 0, after: 0 }]));
  const unread: Array<readonly [number, number]> = [];
  const add = (into: Map<string, Map<number, number>>, key: string, hour: number, n: number): void => {
    if (hour * HOUR_MS < sinceMs) return;
    const held = into.get(key) ?? new Map<number, number>();
    held.set(hour, (held.get(hour) ?? 0) + n);
    into.set(key, held);
  };
  const timeOf = (row: Record<string, unknown>, cutMs: number): number | undefined => {
    const ms = typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN;
    return ms > cutMs && typeof row.step === "string" ? ms : undefined;
  };
  const hourOf = (row: Record<string, unknown>, cutMs: number): number | undefined => {
    const ms = timeOf(row, cutMs);
    return ms === undefined ? undefined : Math.floor(ms / HOUR_MS);
  };
  const stampMs = (path: string): number => Date.parse(rotationStampIso(basename(path)) ?? "");

  let cutMs = -Infinity;
  const digests = ledgerRotationDigests(stateDir, (rows) => {
    const counts: Record<string, Record<number, number>> = {};
    for (const row of rows) {
      const hour = hourOf(row, cutMs);
      if (hour === undefined) continue;
      const step = (counts[row.step as string] ??= {});
      step[hour] = (step[hour] ?? 0) + 1;
    }
    return [{ counts }];
  }, { holder: "after-check-hours", reducerVersion: DIGEST_VERSION, statKey: (path) => `${rotationStatKey(statSync(path))}|${cutMs}` });
  for (const entry of ledgerRotationEntries(readdirSync(stateDir), stateDir)) {
    const stamp = stampMs(entry.path);
    if (Number.isNaN(stamp)) continue;
    if (stamp >= sinceMs) {
      try {
        const [row] = digests.rotationRecords(entry, () => ({ rows: [], torn: 0, tornLines: [] })).rows;
        for (const [step, byHour] of Object.entries(row!.counts as Record<string, Record<string, number>>)) {
          for (const [hour, n] of Object.entries(byHour)) add(steps, step, Number(hour), n);
        }
      } catch {
        // deliberate: an unreadable archive is a gap that every verdict over its hours then names.
        unread.push([Math.floor(Math.max(cutMs, sinceMs) / HOUR_MS), Math.ceil(stamp / HOUR_MS)]);
      }
    }
    cutMs = stamp;
  }
  const since = fixedClock(sinceMs).iso();
  for await (const row of openLedgerUnion(stateDir, { since, dedupe: false, selectRotation: () => false })) {
    const hour = hourOf(row, cutMs);
    if (hour !== undefined) add(steps, row.step as string, hour, 1);
  }

  const selections = new Map(checks.filter(narrows).map((c) => [selectionKey(c), c]));
  if (selections.size + appearing.length > 0) {
    const named = new Set([...selections.values(), ...appearing.map((r) => r.check)].map((c) => c.step));
    let readTo = -Infinity;
    for await (const row of openLedgerUnion(stateDir, { since, dedupe: false, step: [...named],
      onSourceRead: ({ path }) => { readTo = Math.max(readTo, stampMs(path) || -Infinity); } })) {
      const ms = timeOf(row, readTo);
      if (ms === undefined) continue;
      for (const [key, check] of selections) if (selects(check, row)) add(matched, key, Math.floor(ms / HOUR_MS), 1);
      // By exact time, not by the hour: one row decides here, and it can share the clock hour of the merge or of this pass.
      for (const { id, check, mergedMs } of appearing) {
        if (ms >= mergedMs - WINDOW_HOURS * HOUR_MS && selects(check, row)) appeared.get(id)![ms < mergedMs ? "before" : "after"]++;
      }
    }
  }
  return { steps, matched, appeared, unread };
}

/** The first merge of each task that changed more than plan files, from `git log` in {@link AFTER_CHECK_MERGE_LOG_ARGS}' shape. */
export function taskMergeTimes(log: string): Map<string, string> {
  const merged = new Map<string, string>();
  for (const entry of log.split("\x1e").slice(1)) {
    const [head = "", names = ""] = entry.split("\x1d");
    // A plan filing carries the trailer too. A path that git quotes keeps its leading characters after the quote.
    if (!names.split("\n").some((p) => p.trim() !== "" && !p.trim().replace(/^"/, "").startsWith("plan/"))) continue;
    // Newest first, so the last one written is the oldest.
    for (const m of head.matchAll(/^Remudero-Task:[ \t]+([A-Za-z0-9][A-Za-z0-9-]*)[ \t]*$/gm)) merged.set(m[1]!, head.slice(0, head.indexOf("\n")));
  }
  return merged;
}
export const AFTER_CHECK_MERGE_LOG_ARGS: readonly string[] = ["log", "--grep=^Remudero-Task:", "--format=%x1e%cI%n%B%x1d", "--name-only", "HEAD"];

/** The counts of the last scorecard, or its error: what {@link afterCheckDigestValue} reads, so the digest opens no ledger file. */
type Scorecard = Record<string, unknown>;
type JudgedVerdict = Pick<AfterCheckVerdict, "verdict" | "why" | "shared_with"> & { /** The UTC day the verdict was given. A verdict stored before W1-T19273 has none. */ day?: string;
  /** W1-T19758: only on a verdict whose step came from the record's origin. */
  remedy?: { origin: string } & Pick<AfterCheckVerdict, "before" | "after" | "compared" | "fell_as_far"> };
interface AfterCheckState { day?: string; judged: Record<string, JudgedVerdict>; scorecard?: Scorecard;
  /** W1-T19792: every record's `outside_cause`, for the gardeners that measure their own remedies. */
  outside?: OutsideCause[] }

/** The state file {@link afterCheckPass} keeps beside the ledger. */
export const AFTER_CHECK_STATE_FILE = "after-checks.json";

function readState(path: string): AfterCheckState {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as AfterCheckState;
    if (raw !== null && typeof raw === "object" && raw.judged !== null && typeof raw.judged === "object") return raw;
  } catch {
    // deliberate: no readable state means no verdict is remembered, so recent records are judged again and say the same.
  }
  return { judged: {} };
}

/** What one daily pass reads and writes. */
export interface AfterCheckPorts {
  stateDir: string;
  clock: Clock;
  /** Every record of this repository; it throws when a catalog could not be read. */
  tasks: () => Promise<ReadonlyArray<Pick<Task, "id" | "after_check" | "outside_cause" | "origin" | "acceptance">>>;
  /** W1-T19758: the step a gardener's filing was meant to make rarer, read from its origin; undefined when it names none. */
  originCheck?: (task: Pick<Task, "id" | "origin" | "acceptance">) => AfterCheckSpec | undefined;
  credited: () => ReadonlySet<string>;
  mergeLog: () => Promise<string>;
  record: (step: string, fields: Record<string, unknown>) => void;
  /** Gives triage one incident; the caller drops one whose origin is still open. It throws when the incident was not taken. */
  handoff: (incident: { id: string; raw: string; origin: string }) => void;
}

/** The daily pass: one verdict row for each record whose windows are complete, then one scorecard row. A pass that fails says
 *  so in its scorecard row and waits for the next day; it never throws, because the plan garden's own work runs beside it. */
export function afterCheckPass(ports: AfterCheckPorts): { due: () => boolean; run: () => Promise<void> } {
  const path = join(ports.stateDir, AFTER_CHECK_STATE_FILE);
  const today = (): string => ports.clock.iso().slice(0, 10);
  let doneDay: string | undefined;
  const due = (): boolean => doneDay !== today() && (doneDay = readState(path).day) !== today();
  const measure = async (state: AfterCheckState): Promise<Record<string, unknown>> => {
    const now = ports.clock.now();
    const tasks = await ports.tasks();
    const outside = state.outside = tasks.flatMap(({ id, outside_cause: o }) => (o === undefined ? [] : [{ id, affects: o.affects, fromMs: Date.parse(o.from), toMs: Date.parse(o.to) }]));
    const bodies = taskMergeTimes(await ports.mergeLog());
    const credited = ports.credited();
    const recent = (mergedMs: number): boolean => now - mergedMs <= SCORECARD_DAYS * DAY_HOURS * HOUR_MS;
    const fromOrigin = new Map<string, string>();
    const merged = tasks.map((task) => {
      const mergedMs = mergeCredit(task.id, { bodies });
      const late = mergedMs === undefined || now - afterCheckDueMs(mergedMs) > ORIGIN_CHECK_LATE_HOURS * HOUR_MS;
      const check = task.after_check !== undefined || task.origin === undefined || (late && state.judged[task.id] === undefined) ? undefined : ports.originCheck?.(task);
      if (check === undefined) return { task, mergedMs };
      fromOrigin.set(task.id, task.origin!);
      return { task: { ...task, after_check: check }, mergedMs };
    })
      .filter(({ task, mergedMs }) => mergedMs !== undefined || (task.after_check !== undefined && credited.has(task.id)));
    const named: MergedRecord[] = merged.flatMap(({ task, mergedMs }) => (task.after_check === undefined ? [] : [{ id: task.id, mergedMs, check: task.after_check }]));
    const dueMs = (r: MergedRecord & { mergedMs: number }): number => r.check.appears_when === undefined ? afterCheckDueMs(r.mergedMs)
      : (Math.ceil(r.mergedMs / HOUR_MS) + FIRST_LOOK_HOURS) * HOUR_MS;
    const ready = named.filter((r) => state.judged[r.id] === undefined && (r.mergedMs === undefined || dueMs({ ...r, mergedMs: r.mergedMs }) <= now));
    const readable = ready.filter((r): r is MergedRecord & { mergedMs: number } => r.mergedMs !== undefined && recent(r.mergedMs));
    const hours: StepHours = readable.length === 0 ? { steps: new Map(), matched: new Map(), appeared: new Map(), unread: [] }
      : await readStepHours(ports.stateDir, Math.min(...readable.map((r) => windowsOf(r.mergedMs).before[0])) * HOUR_MS, readable.map(({ check }) => check.appears_when ?? check), readable.filter(({ check }) => check.appears_when !== undefined));
    const handoffFailed: string[] = [];
    for (const r of ready) {
      const chance = r.check.appears_when;
      const timed = r.mergedMs === undefined || !recent(r.mergedMs) ? undefined : { ...r, mergedMs: r.mergedMs };
      const judged = chance !== undefined && timed !== undefined ? judgeAppearance(timed, chance, hours, now) : judgeAfterCheck(r, named, hours, outside);
      if (judged === undefined) continue;
      const verdict: AfterCheckVerdict = r.mergedMs !== undefined && timed === undefined ? { ...judged, verdict: "not_measured", why: "windows-too-old" } : judged;
      if (verdict.verdict === "never_ran") {
        try {
          ports.handoff(neverRanIncident(timed!, chance!, verdict));
        } catch {
          // deliberate: no verdict is kept, so tomorrow's pass judges the record again and hands it over then; the scorecard names it.
          handoffFailed.push(r.id);
          continue;
        }
      }
      ports.record(AFTER_CHECK_VERDICT_STEP, { checked_task: r.id, checked_step: r.check.step, ...(r.check.match === undefined ? {} : { match: r.check.match }),
        ...(r.check.has === undefined ? {} : { has: r.check.has }), ...(chance === undefined ? {} : { appears_when: chance }),
        ...(r.mergedMs === undefined ? {} : { merged_at: fixedClock(r.mergedMs).iso() }), ...verdict });
      state.judged[r.id] = { verdict: verdict.verdict, ...(verdict.why === undefined ? {} : { why: verdict.why }), shared_with: verdict.shared_with, day: today(),
        ...(!fromOrigin.has(r.id) ? {} : { remedy: { origin: fromOrigin.get(r.id)!, before: verdict.before, after: verdict.after,
          compared: verdict.compared, fell_as_far: verdict.fell_as_far } }) };
    }
    // Windows reach a week back from a merge, so a later fix can share the step of a record that was judged alone.
    for (const r of named) {
      const judged = state.judged[r.id];
      const late = judged === undefined ? [] : sharedWith(r, nearTo(r, named)).filter((id) => !judged.shared_with.includes(id));
      if (late.length === 0) continue;
      judged!.shared_with = [...judged!.shared_with, ...late].sort();
      ports.record(AFTER_CHECK_SHARED_STEP, { checked_task: r.id, checked_step: r.check.step, verdict: judged!.verdict, shared_with: judged!.shared_with });
    }
    const window = merged.filter(({ mergedMs }) => mergedMs !== undefined && recent(mergedMs)).map(({ task }) => task);
    const unnamed = window.filter((task) => task.after_check === undefined).map((task) => judgeAfterCheck({ id: task.id, mergedMs: undefined, check: undefined }, [], hours));
    const measured = window.flatMap((task) => (task.after_check === undefined ? [] : state.judged[task.id] ?? []));
    const verdicts = [...measured, ...unnamed];
    const why: Partial<Record<AfterCheckGap, number>> = {};
    for (const v of verdicts) if (v.why !== undefined) why[v.why] = (why[v.why] ?? 0) + 1;
    const count = (verdict: AfterCheckVerdict["verdict"], shared?: boolean): number =>
      verdicts.filter((v) => v.verdict === verdict && (shared === undefined || (v.shared_with.length > 0) === shared)).length;
    const names = window.length - unnamed.length;
    return { merged: window.length, named: names, unnamed: unnamed.length,
      waiting: names - measured.length, fell: count("fell", false), fell_shared: count("fell", true), did_not_fall: count("did_not_fall"),
      appeared: count("appeared"), never_ran: count("never_ran"), ...(handoffFailed.length === 0 ? {} : { handoff_failed: handoffFailed }),
      not_measured: count("not_measured"), not_measured_why: why };
  };
  return {
    due,
    run: async () => {
      if (!due()) return;
      const day = today();
      const state = readState(path);
      const outcome = await measure(state).catch((e: unknown) => ({ error: String((e as Error)?.message ?? e) }));
      const scorecard = { day, window_days: SCORECARD_DAYS, ...outcome };
      writeAtomic(path, JSON.stringify({ day, judged: state.judged, scorecard, ...(state.outside?.length ? { outside: state.outside } : {}) }));
      doneDay = day;
      ports.record(AFTER_CHECK_SCORECARD_STEP, scorecard);
    },
  };
}

/** One gardener's merged filing that was measured, for the overseer. */
export interface MeasuredRemedy { taskId: string; origin: string; before: number; after: number; compared: number; fellAsFar: number; verdict: "credit" | "debit" }

/**
 * The filings judged since `sinceDay` against steps that nobody aimed at (W1-T19758). A filing is a credit when fewer than half of
 * the compared steps fell as far as its own. A fix that does nothing lands in either half equally often, and even odds is
 * the point below which a gardener's class stops acting, so doing nothing earns nothing. A verdict that two records share, or
 * that lacked evidence, says nothing about one filing and is left out.
 */
export function measuredRemedies(stateDir: string, sinceDay: string): MeasuredRemedy[] {
  return Object.entries(readState(join(stateDir, AFTER_CHECK_STATE_FILE)).judged).flatMap(([taskId, v]) => {
    if (v.remedy === undefined || v.verdict === "not_measured" || v.shared_with.length > 0 || (v.day ?? "") < sinceDay) return [];
    const { origin, before, after, compared, fell_as_far: fellAsFar } = v.remedy;
    return [{ taskId, origin, before, after, compared, fellAsFar, verdict: fellAsFar * 2 < compared ? "credit" as const : "debit" as const }];
  });
}

/** Every `outside_cause` the last daily pass read. An unreadable file names none, as {@link readState} says. */
export function outsideCauses(stateDir: string): OutsideCause[] {
  return readState(join(stateDir, AFTER_CHECK_STATE_FILE)).outside ?? [];
}

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;

/**
 * The value of the digest's after-check line (W1-T19273), read only from the state file the daily pass keeps beside the ledger,
 * so it is the same after the ledger rotates and opens no archive. It does not use {@link readState}, which turns an unreadable
 * file into an empty one: here a missing file, an unreadable one and a failed pass are each named, and none reads as zero.
 * Report only: it files nothing and changes no verdict.
 */
export function afterCheckDigestValue(stateDir: string, nowMs: number): string {
  const file = AFTER_CHECK_STATE_FILE;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(stateDir, file), "utf8"));
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException)?.code === "ENOENT";
    return missing ? `NOT MEASURED - ${file} is missing, the daily pass has not written it (not zero)`
      : `NOT MEASURED - ${file} is unreadable: ${String((e as Error)?.message ?? e)} (not zero)`;
  }
  const state = raw as Partial<AfterCheckState> | null;
  if (state === null || typeof state !== "object") return `NOT MEASURED - ${file} is unreadable: not an object (not zero)`;
  const card = state.scorecard;
  if (card === undefined || card === null || typeof card !== "object") return `NOT MEASURED - ${file} holds no scorecard yet, the daily pass has not run since it began recording one (not zero)`;
  if (card.error !== undefined) return `NOT MEASURED - the last after-check pass failed: ${String(card.error)} (not zero)`;
  const { merged, named, window_days: days, never_ran: neverRan } = card;
  if (!isCount(merged) || !isCount(named) || !isCount(days)) return `NOT MEASURED - the scorecard in ${file} is unreadable: its counts are not numbers (not zero)`;
  const today = fixedClock(nowMs).iso().slice(0, 10);
  const yesterday = fixedClock(nowMs - DAY_HOURS * HOUR_MS).iso().slice(0, 10);
  const judged = state.judged !== null && typeof state.judged === "object" ? state.judged : {};
  const fresh = Object.entries(judged).filter(([, v]) => v?.verdict === "did_not_fall" && typeof v.day === "string" && v.day >= yesterday).map(([id]) => id).sort();
  const stale = typeof state.day === "string" && state.day < yesterday ? `; last pass ${state.day}, not today (${today})` : "";
  return `${named} of ${merged} merged records in ${days} days name one` +
    (fresh.length === 0 ? "" : `; did not fall since yesterday: ${fresh.join(", ")}`) +
    (isCount(neverRan) && neverRan > 0 ? `; never ran: ${neverRan}` : "") + stale;
}
