/**
 * W1-T19795 — why a person had to repair a fleet pull request by hand, and whether a remedy made that rarer.
 *
 * MEASURED 2026-12-29, on GitHub: 91 of the 861 fleet pull requests merged from 2026-12-23 to 2026-12-28 held a commit
 * a person pushed after they opened (a plain merge of main is not counted). The fix-lane gardener read hand pushes only on
 * pull requests that already had a fix-lane defect, and charged each one to the last defect before it, so no class said what
 * the hand did. Sorted by what it changed, 30 of the 91 were one cause: the change outdated an older test it never touched.
 *
 * Three jobs, all pure but the book's two file calls: name a hand repair's class ({@link handChangeOf}, {@link laneBefore}),
 * keep a count per day that outlives the 14 days one pass reads ({@link HandRepairBook}), and judge a merged remedy by the
 * rate of repairs, against the classes nobody touched ({@link judgeHandRepairRemedy}).
 */
import { join } from "node:path";
import { CI_FRICTION_EFFECT_MAX_WINDOW_MS, CI_FRICTION_EFFECT_SETTLE_WINDOW_MS, judgeShareWindows, type RemedyEffect, type ShareWindow } from "./ci-friction-remedy.js";
import { fixedClock } from "./clock.js";
import type { CauseRules, Charge, LadderResult } from "./flow-remedy-gardener.js";
import { readFileIfExists, writeAtomic } from "./fs-race-safe.js";

export const HAND_REPAIR_PREFIX = "hand-repair:";
export const isHandRepairKey = (key: string): boolean => key.startsWith(HAND_REPAIR_PREFIX);

/** One file of a hand commit; `status` is GitHub's word for it (`added`, `modified`, ...). */
export interface HandFile { path: string; status?: string }

export type HandChange = "an older test" | "a test of its own" | "code of its own" | "code it left alone" | "a list or document";

const TEST_CODE = /^test\/.*\.(?:[cm]?[jt]sx?)$/;
const CODE = /^(?:src|scripts|bin|deploy|hooks|packages)\/.*\.(?:[cm]?[jt]sx?|sh)$/;

/**
 * What the hand changed, seen from the pull request: `own` is the files the fleet's change held before the first hand push.
 * Code outranks a list, and a list a test, since a repair of code usually carries its test. Undefined when no file is known.
 */
export function handChangeOf(files: readonly HandFile[], own: ReadonlySet<string>): HandChange | undefined {
  if (files.length === 0) return undefined;
  const code = files.filter(f => CODE.test(f.path));
  if (code.length > 0) return code.some(f => own.has(f.path)) ? "code of its own" : "code it left alone";
  if (files.some(f => !TEST_CODE.test(f.path))) return "a list or document";
  return files.some(f => !own.has(f.path) && f.status !== "added") ? "an older test" : "a test of its own";
}

type Row = Readonly<Record<string, unknown>>;
const tsOf = (row: Row): number => Date.parse(String(row.ts));

export type LaneBefore = "no repair had started" | "a repair was running" | "a repair ended with no push" | "a repair was pushed" |
  "a repair stood down" | "the check on older tests refused a repair" | "the check on loosened gates refused a repair" |
  "the task's file list refused a repair" | "another rule refused a repair";

/** The one refusal whose cure would loosen a check. Only the operator decides that. */
const LOOSENED_GATE: LaneBefore = "the check on loosened gates refused a repair";

function refusedBy(row: Row): LaneBefore {
  const reason = String(row.reason ?? "");
  if (/gate-loosening|census-map-key-added/.test(reason)) return LOOSENED_GATE;
  if (/assertion|test-deletion/.test(reason)) return "the check on older tests refused a repair";
  if ((Array.isArray(row.undeclared) && row.undeclared.length > 0) || /scope|declare/.test(reason)) return "the task's file list refused a repair";
  return "another rule refused a repair";
}

/** What the fix lane had done when the hand pushed: its last act on this pull request at or before `atMs`. `rows` are the
 *  lane's rows of this pull request. A refusal is written beside its round's `fix.done`, so it wins over that row. */
export function laneBefore(rows: readonly Row[], atMs: number): LaneBefore {
  const past = rows.filter(row => tsOf(row) <= atMs && row.outcome !== "handed_off").sort((a, b) => tsOf(a) - tsOf(b));
  const started = past.findLastIndex(row => row.step === "fix.dispatch");
  const last = past.slice(Math.max(started, 0));
  const refused = last.findLast(row => row.step === "fix.commit_refused");
  if (refused) return refusedBy(refused);
  const done = last.findLast(row => row.step === "fix.done");
  if (done) return typeof done.pushed_head_sha === "string" ? "a repair was pushed" : "a repair ended with no push";
  if (last.some(row => row.step === "fix.stood_down")) return "a repair stood down";
  return started >= 0 ? "a repair was running" : "no repair had started";
}

/** The class of one hand push: what it changed, and whether it did what the check on loosened gates had refused. The rest of
 *  what the lane did is evidence, never part of the class: a class a week cannot fill is one no remedy can be judged by. */
export const handRepairKey = (change: HandChange, lane: LaneBefore): string =>
  `${HAND_REPAIR_PREFIX}${change}${lane === LOOSENED_GATE ? ` after ${lane}` : ""}`;

/** Where each class's remedy starts, first and second time. An older test is outdated by the build, before any repair runs. */
const OWNERS: Readonly<Record<HandChange, readonly [string, string]>> = {
  "an older test": ["src/lib/build-test-scope.ts", "src/lib/fix-test-scope.ts"],
  "a test of its own": ["src/lib/build-test-scope.ts", "src/lib/fix-progress-judge.ts"],
  "code of its own": ["src/lib/fix-progress-judge.ts", "src/lib/preopen-gate-health.ts"],
  "code it left alone": ["src/lib/preopen-gate-health.ts", "src/lib/fix-progress-judge.ts"],
  "a list or document": ["scripts/census-precheck.mjs", "src/lib/preopen-gate-health.ts"],
};

/** The fewest pull requests in which people repaired the same file before a task is filed. */
export const FEWEST_PRS_WITH_ONE_CAUSE = 3;

/**
 * The repairs of one class that share a file. A class says what the hand changed, never why, so most of its repairs have
 * nothing in common. MEASURED 2026-12-31: the filing judge had ruled on three tasks filed for such a class, and sent all three
 * to a person because the repairs they cite share no cause. Code does not count: the largest modules are repaired often,
 * since most changes touch them.
 */
export function repairsWithOneCause(charges: readonly Charge[]): { charges: Charge[] } | { none: string } {
  const byFile = new Map<string, Charge[]>();
  for (const charge of charges) for (const file of new Set(charge.files)) if (!CODE.test(file)) byFile.set(file, [...(byFile.get(file) ?? []), charge]);
  const prs = (of: readonly Charge[]) => new Set(of.map(c => c.pr)).size;
  const most = [...byFile.values()].reduce<Charge[]>((best, of) => (prs(of) > prs(best) ? of : best), []);
  return prs(most) >= FEWEST_PRS_WITH_ONE_CAUSE ? { charges: most }
    : { none: `no test, list or document was repaired by hand in ${FEWEST_PRS_WITH_ONE_CAUSE} pull requests, so the repairs name no shared cause` };
}

/** What the ladder does differently for a hand-repair class. */
export function handRepairRules(key: string): CauseRules | undefined {
  if (!isHandRepairKey(key)) return undefined;
  const [change, refusal] = key.slice(HAND_REPAIR_PREFIX.length).split(" after ");
  const owners = OWNERS[change as HandChange];
  return {
    ...(owners === undefined ? {} : { ownerFile: (rung: number) => owners[Math.min(rung, owners.length) - 1] }),
    ...(refusal === undefined ? {} : { question: `${refusal}, and a person then made the change by hand. A remedy would let a repair change what a check demands, so it needs the operator's yes` }),
    sharedCause: repairsWithOneCause,
    task: "The repairs below changed the same file. Read the hand commits and find the earliest step at which the fleet could have made the same change itself. " +
      "Read which trials already run in the owner file first: when one aims at this cause, wait for its verdict. " +
      "The remedy may not loosen a check, and may not stop a person from pushing.",
    measuredBy: "Effect compares hand repairs of this class per merged fleet pull request, over equal windows before and after its build merge, " +
      "with the classes no remedy aimed at; a debit reopens one rung up.",
  };
}

// ── The book: a count per day ──────────────────────────────────────────────────────────────

export const HAND_REPAIR_BOOK_FILE = "hand-repairs.json";
/** A remedy is measured over one full window before its merge and one after; the third is slack for a late pass. */
const BOOK_KEEPS_MS = 3 * CI_FRICTION_EFFECT_MAX_WINDOW_MS;
const DAY = 24 * 3_600_000;
const dayOf = (ms: number): string => fixedClock(ms).iso().slice(0, 10);

/** What one hand commit changed, kept so GitHub is asked once per commit. A null `change` is a commit GitHub no longer has. */
export interface KnownHandCommit { at: string; change: HandChange | null; files: string[]; files_total?: number; insertions?: number; deletions?: number }
/** Fleet pull requests merged on one UTC day, and how many of them each hand-repair class held. */
export interface HandRepairDay { merged: number; repaired: Record<string, number> }
export interface HandRepairBook { days: Record<string, HandRepairDay>; commits: Record<string, KnownHandCommit> }

export function readHandRepairBook(stateDir: string): HandRepairBook {
  const text = readFileIfExists(join(stateDir, HAND_REPAIR_BOOK_FILE));
  if (text === undefined) return { days: {}, commits: {} };
  try {
    const book = JSON.parse(text) as Partial<HandRepairBook>;
    return { days: { ...book.days }, commits: { ...book.commits } };
  } catch {
    // deliberate: a torn book is counted again from GitHub, whose last 14 days are the part a verdict needs most.
    return { days: {}, commits: {} };
  }
}

export function writeHandRepairBook(stateDir: string, book: HandRepairBook): void {
  writeAtomic(join(stateDir, HAND_REPAIR_BOOK_FILE), JSON.stringify(book) + "\n");
}

/** A merged fleet pull request, with the classes of its hand repairs. */
export interface MergedFleetPr { pr: number; mergedMs: number; keys: readonly string[] }

/** `book` with every whole day since `sinceMs` counted again from `merged`, and what is too old to matter dropped. The list
 *  of pull requests starts at `sinceMs` by their OPENING, so a day near that end can read lower than it once did: the higher
 *  count of a day stands. */
export function countHandRepairs(book: HandRepairBook, merged: readonly MergedFleetPr[], sinceMs: number, nowMs: number): HandRepairBook {
  const oldest = dayOf(nowMs - BOOK_KEEPS_MS), firstWhole = dayOf(sinceMs + DAY);
  const fresh: Record<string, HandRepairDay> = {};
  for (let at = sinceMs + DAY; dayOf(at) <= dayOf(nowMs); at += DAY) fresh[dayOf(at)] = { merged: 0, repaired: {} };
  for (const { mergedMs, keys } of merged) {
    const day = dayOf(mergedMs) < firstWhole ? undefined : fresh[dayOf(mergedMs)];
    if (day === undefined) continue;
    day.merged += 1;
    for (const key of new Set(keys)) day.repaired[key] = (day.repaired[key] ?? 0) + 1;
  }
  const days: Record<string, HandRepairDay> = Object.fromEntries(Object.entries(book.days).filter(([day]) => day >= oldest));
  for (const [day, count] of Object.entries(fresh)) if (!((days[day]?.merged ?? 0) > count.merged)) days[day] = count;
  const commits = Object.fromEntries(Object.entries(book.commits).filter(([, commit]) => commit.at >= fixedClock(nowMs - BOOK_KEEPS_MS).iso()));
  return { days, commits };
}

/** Repairs of the classes `counts` names, and merged fleet pull requests, over the whole days `[fromMs, toMs)` begins in. */
function windowOf(book: HandRepairBook, fromMs: number, toMs: number, counts: (key: string) => boolean): { repaired: number; merged: number; days: number } {
  const from = dayOf(fromMs), to = dayOf(toMs);
  const out = { repaired: 0, merged: 0, days: 0 };
  for (const [day, { merged, repaired }] of Object.entries(book.days)) {
    if (day < from || day >= to) continue;
    out.days += 1; out.merged += merged;
    for (const [key, n] of Object.entries(repaired)) if (counts(key)) out.repaired += n;
  }
  return out;
}

/** The fewest repairs of untouched classes, before the remedy, that a comparison may rest on. */
export const FEWEST_UNTOUCHED_BEFORE = 5;

/**
 * The effect of a remedy merged at `mergedMs` on the class `key`. It holds only when hand repairs of the class became rarer
 * per merged fleet pull request AND fell by more than those of the classes in no `touched`: a week in which nobody had time
 * to repair by hand makes every class rarer, and is no remedy's work. Windows are whole UTC days of equal length on both
 * sides, seven at least, since weekdays differ; the day of the merge and today are in neither. A fall that the comparison
 * does not bear out is never credited. With too few untouched repairs before to tell, it is `unmeasurable`: the ladder goes
 * on measuring, and asks a person once the window is full.
 */
export function judgeHandRepairRemedy(book: HandRepairBook, key: string, touched: ReadonlySet<string>, mergedMs: number, nowMs: number): RemedyEffect {
  const midnight = (ms: number) => Math.floor(ms / DAY) * DAY;
  const start = midnight(mergedMs) + DAY;
  const span = Math.min(Math.max(0, midnight(nowMs) - start), CI_FRICTION_EFFECT_MAX_WINDOW_MS);
  const windows = [[midnight(mergedMs) - span, midnight(mergedMs)], [start, start + span]] as const;
  const [mineBefore, mineAfter] = windows.map(([from, to]) => windowOf(book, from, to, k => k === key));
  const [othersBefore, othersAfter] = windows.map(([from, to]) => windowOf(book, from, to, k => k !== key && !touched.has(k)));
  const days = Math.min(mineBefore!.days, mineAfter!.days);
  const of = (w: { repaired: number; merged: number }): ShareWindow => ({ k: w.repaired, n: w.merged });
  if (span < CI_FRICTION_EFFECT_SETTLE_WINDOW_MS) {
    return { verdict: "pending", before: of(mineBefore!), after: of(mineAfter!), windowDays: span / DAY, z: 0, reason: `measuring: ${span / DAY} of the 7 whole days a verdict needs have passed` };
  }
  const rate = judgeShareWindows(of(mineBefore!), of(mineAfter!), days, key,
    { noun: "hand repair", share: "hand repairs per merged fleet pull request", sampleUnit: "count" });
  if (rate.verdict !== "credit") return rate;
  const beside = (mine: { repaired: number }, others: { repaired: number }): ShareWindow => ({ k: mine.repaired, n: mine.repaired + others.repaired });
  const against = judgeShareWindows(beside(mineBefore!, othersBefore!), beside(mineAfter!, othersAfter!), days, key,
    { noun: "hand repair", share: "share beside the untouched classes", sampleUnit: "count" });
  const line = `${rate.reason}; ${against.reason}`;
  if (against.verdict === "credit") return { ...rate, reason: line };
  return othersBefore!.repaired < FEWEST_UNTOUCHED_BEFORE
    ? { ...rate, verdict: "unmeasurable", reason: `only ${othersBefore!.repaired} hand repair(s) of untouched classes before, too few to compare with: ${line}` }
    : { ...rate, verdict: "pending", reason: `measuring, the untouched classes fell too: ${line}` };
}

/** A remedy of a hand-repair class, as the plan holds it. */
export interface HandRepairRemedy { taskId: string; key: string; mergedMs: number }

/** The classes a remedy merged for close enough to `mergedMs` to move them in the same windows. */
export function touchedClasses(remedies: readonly HandRepairRemedy[], mergedMs: number, nowMs: number): Set<string> {
  return new Set(remedies.filter(r => r.mergedMs > mergedMs - CI_FRICTION_EFFECT_MAX_WINDOW_MS && r.mergedMs <= nowMs).map(r => r.key));
}

/** Each measured remedy in the shape the overseer reads its verdicts from. One without a verdict yet is left out, since the
 *  overseer keeps the first it sees. */
export function handRepairResults(book: HandRepairBook, remedies: readonly HandRepairRemedy[], nowMs: number): LadderResult[] {
  return remedies.flatMap(({ taskId, key, mergedMs }) => {
    if (nowMs - mergedMs > BOOK_KEEPS_MS) return [];
    const touched = touchedClasses(remedies, mergedMs, nowMs);
    const { verdict, before, after } = judgeHandRepairRemedy(book, key, touched, mergedMs, nowMs);
    if (verdict !== "credit" && verdict !== "debit") return [];
    const rate = (w: ShareWindow) => (w.n > 0 ? w.k / w.n : 0);
    const others = [...new Set(Object.values(book.days).flatMap(day => Object.keys(day.repaired)))].filter(k => k !== key && !touched.has(k))
      .map(k => judgeHandRepairRemedy(book, k, touched, mergedMs, nowMs)).filter(o => o.before.k > 0);
    const fell = (w: { before: ShareWindow; after: ShareWindow }) => rate(w.after) / rate(w.before);
    return [{ task_id: taskId, cause: key, before: rate(before), after: rate(after), compared: others.length,
      fellAsFar: others.filter(o => fell(o) <= fell({ before, after })).length, verdict }];
  });
}
