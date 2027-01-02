/**
 * The shadow comparator (Phase 1 design §5, P1-14). While a view's switch reads `shadow`, serve samples
 * its requests (one per minute per key), and the read-model worker diffs the legacy computation against
 * the read-model body, structurally and field by field. Each differing path is classified:
 *
 * - `dedupe`: the legacy reader counted duplicate rows, which the projector dedupes at ingestion;
 * - `timing`: the two sides read their sources at different ages, and ledger rows landed in between;
 * - `legacy_horizon`: operator ruling Q1, the view is right and a row older than legacy's retention
 *   horizon names the entity;
 * - `real`: nothing above explains it, so it is a bug. A diff no evidence explains is never waved through.
 *
 * A count carries no ids of its own, so the legacy side names its MEMBERS: the entity each side counted,
 * one entry per counted row. Each id the two sides count differently is judged on its own measured rows,
 * and one id nothing explains makes the whole count `real`. A count with no members is `real`.
 *
 * A sample with a `real` diff writes one `view.shadow_diff` ledger row naming each path and its class; the
 * explained classes are noise, so a sample with none writes nothing (W1-T5362: they were 51% of a day's
 * ledger bytes). Every class counts in each view's persisted counters and cutover-readiness summary,
 * shown by the `read-model` status view, and one `view.shadow_summary` row per view per hour carries them.
 *
 * The request path never pays for this: the route only notes the request after its response finished,
 * the legacy side is computed on a deferred turn, and the diff and its evidence run in the worker.
 */
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { readFileIfExists } from "./fs-race-safe.js";
import { READ_MODEL_DIRNAME, openShadowCounterDb, withWriteTransaction, type ReadModelDb, type ReadModelLease } from "./read-model-db.js";
import { computeViewBody, type ReadModelViewRoutesOptions, type ShadowReadingSpec, type SourcePhase, type ViewBody, type ViewDefinition, type ViewSource } from "./views.js";
import { readShadowCounters, saveShadowCounter, shadowCounterPath, SHADOW_KEY_RETIRE_MS, type ShadowClassification, type ShadowHours, type ShadowKeyChange, type ShadowPopulation, type ShadowPopulationEvidence, type ViewShadowState } from "./view-shadow-store.js";

export type { ShadowClassification, ShadowPopulation, ShadowPopulationEvidence, ViewShadowState } from "./view-shadow-store.js";

export const VIEW_SHADOW_DIFF_STEP = "view.shadow_diff";
export const VIEW_SHADOW_SUMMARY_STEP = "view.shadow_summary";
/** At most one summary row per view per this long, read on the comparator's clock. */
export const VIEW_SHADOW_SUMMARY_MS = 60 * 60_000;
/** Design §5: a sampled comparator, one comparison per minute per view key. */
export const VIEW_SHADOW_SAMPLE_MS = 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** How much of each side of a `real` diff its ledger row carries. */
const SHADOW_EXCERPT_CHARS = 400;
/**
 * The rule of three: zero failures in n independent samples bounds the failure rate below 3/n at 95%.
 * A view is ready when that bound, times its measured daily traffic, is under one wrong response a day.
 */
const RULE_OF_THREE = 3;
/** One full day of samples per key at the sampling cadence: the shadow driver samples every key at it. */
const CADENCE_SAMPLES_PER_DAY = DAY_MS / VIEW_SHADOW_SAMPLE_MS;
/**
 * PRIMARY CONTROL (W1-T18498): the second way to be ready, for a view whose lane sleeps unread and is compared for a few
 * minutes an hour: matching samples in this many different hours. A day of minutes would take it about two months.
 */
export const SHADOW_READY_HOURS = 72;
/** PRIMARY CONTROL: an unfinished count of hours starts again after this long with no matching sample. */
export const SHADOW_HOURS_GAP_MS = 6 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
/** PRIMARY CONTROL: report a skip-only episode after two hours, when another comparison skips. */
const VIEW_SHADOW_HELD_MS = 2 * HOUR_MS;
const ID_KEYS = ["taskId", "task_id", "instanceId", "id", "repo", "prNumber", "number", "name", "key"] as const;
/** Build and freshness stamps: they differ on every recompute, so they are never a diff. */
const TIME_KEYS: ReadonlySet<string> = new Set(["generatedAt", "generated_at", "asOf", "as_of"]);
const TIME_LEAF = /(At|_at|Ms|_ms|Age|_age)$/;

/** The phases in which a source says its side is still being built, so its body is not yet a comparable answer. */
const UNREADY_PHASES: ReadonlySet<SourcePhase> = new Set<SourcePhase>(["warming", "catching_up"]);

/**
 * Why a side's sources say it is not ready to be compared, from their structured `phase`: still warming or
 * catching up. A rebuild after a deploy or a cold start re-reads the ledger, and a body built mid-rebuild
 * differs from legacy by construction (2026-10-01 17:38Z). A bare `unavailable` can be structural (an
 * instance with no plan), so it is compared.
 */
export function unreadySources(sources: readonly ViewSource[] | undefined): string | undefined {
  const unready = (sources ?? []).filter((s) => s.phase !== undefined && UNREADY_PHASES.has(s.phase));
  return unready.length === 0 ? undefined : unready.map((s) => `${s.name} ${s.phase}`).join(", ");
}

export const SHADOW_CLASSIFICATIONS: readonly ShadowClassification[] = ["legacy_horizon", "timing", "dedupe", "real"];

export interface ShadowFieldDiff {
  path: string;
  legacy: unknown;
  view: unknown;
  /** The entity ids the path passes through, plus the elements two id lists disagree on. */
  ids: string[];
  /** A count's members, when the legacy side measured them for this path. */
  members?: ShadowMembers;
  /** A sum's rows, when the legacy side measured them for this path. */
  sum?: ShadowSum;
  /** The row a latest-time value is, on each side. */
  latest?: ShadowLatest;
  /** Per listed id, the row each side sorted it by, when the list is ordered by time. */
  sortKeys?: Readonly<Record<string, ShadowLatest>>;
  /** The row each side took the value from, when one row decides it (a pull request's disposition). */
  from?: ShadowLatest;
}

/** The rows each side added into one sum, `[identity, amount]`; `precision` is the rounding the value carries. */
export interface ShadowSum {
  legacy: ReadonlyArray<readonly [string, number]>;
  view: ReadonlyArray<readonly [string, number]>;
  precision?: number;
}

/** The row (`<entity>#<row>`) whose time each side reports as a latest-time value. */
export interface ShadowLatest {
  legacy: string | null;
  view: string | null;
}

/** The entity ids each side counted at one aggregate path, one entry per counted row. A member
 *  `<id>#<row>` names the entity `<id>` and one row of it, so a row counted twice is a duplicate. */
export interface ShadowMembers {
  legacy: readonly string[];
  view: readonly string[];
}

export interface ShadowEvidence {
  legacyAsOfMs: number | null;
  viewAsOfMs: number | null;
  legacyHorizonMs?: number;
  /** Of the diff's ids, the ones any ledger row names; an id no row names says nothing. */
  named: ReadonlySet<string>;
  /** Named by a row legacy's read could not see: older than its horizon, or one its own rows lack. */
  namedBeforeHorizon: ReadonlySet<string>;
  /** Named by a row between the two sides' as-of times. Rows naming none of the ids explain nothing, so they are not counted. */
  namedInGap: ReadonlySet<string>;
  /** What the legacy reader counted more than once, when it reports it. */
  duplicateIds: ReadonlySet<string>;
  duplicateRows: number;
  /** Legacy's own rows, when it names them: a sort-key row they lack is one legacy could not see. */
  legacyRows?: LegacyRows;
  /** The rows legacy's sort keys and decided rows were read from, when narrower than `legacyRows`. */
  orderRows?: LegacyRows;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).filter((k) => obj[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(",")}}`;
  }
  return value === undefined ? "null" : JSON.stringify(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function arrayKey(items: readonly unknown[]): string | undefined {
  if (items.length === 0 || !items.every(isRecord)) return undefined;
  return ID_KEYS.find((k) => items.every((item) => ["string", "number"].includes(typeof (item as Record<string, unknown>)[k])));
}

function uniqueBy(items: readonly unknown[], k: string): Map<string, unknown> | undefined {
  const out = new Map<string, unknown>();
  for (const item of items) {
    const id = String((item as Record<string, unknown>)[k]);
    if (out.has(id)) return undefined;
    out.set(id, item);
  }
  return out;
}

const isFlatList = (items: readonly unknown[]): boolean => items.every((x) => !isRecord(x) && !Array.isArray(x));

/**
 * The elements two lists both hold that changed place: those outside one longest subsequence both
 * keep in the same order (patience sorting, n log n). `a` and `b` hold no duplicates.
 */
export function movedIds(a: readonly string[], b: readonly string[]): string[] {
  const at = new Map(b.map((x, i) => [x, i]));
  const common = a.filter((x) => at.has(x));
  const tails: number[] = [];
  const prev: number[] = [];
  common.forEach((x, i) => {
    const pos = at.get(x)!;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (at.get(common[tails[mid]!]!)! < pos) lo = mid + 1;
      else hi = mid;
    }
    prev[i] = lo > 0 ? tails[lo - 1]! : -1;
    tails[lo] = i;
  });
  const kept = new Set<string>();
  for (let i = tails.at(-1) ?? -1; i >= 0; i = prev[i]!) kept.add(common[i]!);
  return common.filter((x) => !kept.has(x));
}

function walk(a: unknown, b: unknown, path: string, ids: string[], out: ShadowFieldDiff[]): void {
  if (canonical(a) === canonical(b)) return;
  if (isRecord(a) && isRecord(b)) {
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      if (!TIME_KEYS.has(k)) walk(a[k], b[k], path ? `${path}.${k}` : k, ids, out);
    }
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const k = arrayKey([...a, ...b]);
    const left = k === undefined ? undefined : uniqueBy(a, k);
    const right = k === undefined ? undefined : uniqueBy(b, k);
    if (k !== undefined && left && right) {
      for (const id of [...new Set([...left.keys(), ...right.keys()])]) walk(left.get(id), right.get(id), `${path}[${k}=${id}]`, [...ids, id], out);
      return;
    }
    if (isFlatList(a) && isFlatList(b)) {
      const inA = new Set(a.map(String));
      const inB = new Set(b.map(String));
      const differ = [...new Set([...inA, ...inB])].filter((x) => inA.has(x) !== inB.has(x));
      out.push({ path, legacy: a, view: b, ids: [...ids, ...differ] });
      return;
    }
    if (a.length === b.length) {
      a.forEach((x, i) => walk(x, b[i], `${path}[${i}]`, ids, out));
      return;
    }
  }
  out.push({ path, legacy: a, view: b, ids });
}

/** Every path where the view's `data` differs from legacy's, times ignored; array items match by id. */
export function diffViewData(legacy: unknown, view: unknown): ShadowFieldDiff[] {
  const out: ShadowFieldDiff[] = [];
  walk(legacy, view, "", [], out);
  return out;
}

/** A value as a `real` diff's ledger row carries it, so the diff can be re-judged from the row alone. */
function excerpt(value: unknown): string {
  const text = JSON.stringify(value) ?? "undefined";
  return text.length > SHADOW_EXCERPT_CHARS ? `${text.slice(0, SHADOW_EXCERPT_CHARS)}…` : text;
}

function hasDuplicates(values: readonly unknown[]): boolean {
  return new Set(values.map(canonical)).size < values.length;
}

function uniqueInOrder(values: readonly unknown[]): unknown[] {
  const seen = new Set<string>();
  return values.filter((v) => !seen.has(canonical(v)) && Boolean(seen.add(canonical(v))));
}

function tally(ids: readonly string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const id of ids) out.set(id, (out.get(id) ?? 0) + 1);
  return out;
}

/** The ids the two sides counted a different number of times. */
export function memberDelta(members: ShadowMembers): string[] {
  const l = tally(members.legacy);
  const v = tally(members.view);
  return [...new Set([...l.keys(), ...v.keys()])].filter((id) => (l.get(id) ?? 0) !== (v.get(id) ?? 0)).sort();
}

const entityOf = (member: string): string => member.split("#")[0]!;

/** The entities whose rows the evidence must be read for: those of every differing member. */
export function memberEntities(members: ShadowMembers): string[] {
  return [...new Set(memberDelta(members).map(entityOf))];
}

/** One id's own measured explanation: a row between the two ages names it, else a row legacy's read could not see. */
function explainId(id: string, ev: ShadowEvidence): ShadowClassification {
  const entity = entityOf(id);
  return ev.namedInGap.has(entity) ? "timing" : ev.legacyHorizonMs !== undefined && ev.namedBeforeHorizon.has(entity) ? "legacy_horizon" : "real";
}

/**
 * A count diff, explained id by id from its measured members: legacy's extra counts of one id are
 * `dedupe`; an id only one side counts is `timing` when a row between the two ages names it, else
 * `legacy_horizon` when a row older than the horizon names it. Any unexplained id makes it `real`.
 */
function classifyAggregate(legacy: number, view: number, members: ShadowMembers, ev: ShadowEvidence): { classification: ShadowClassification; reason: string } {
  if (members.legacy.length !== legacy || members.view.length !== view) {
    return { classification: "real", reason: `the measured members (${members.legacy.length} legacy, ${members.view.length} view) do not account for ${legacy} vs ${view}` };
  }
  const l = tally(members.legacy);
  const v = tally(members.view);
  const units: Record<ShadowClassification, number> = { dedupe: 0, timing: 0, legacy_horizon: 0, real: 0 };
  const unexplained: string[] = [];
  for (const id of memberDelta(members)) {
    const dl = l.get(id) ?? 0;
    const dv = v.get(id) ?? 0;
    if (dv > 1) {
      units.real += Math.abs(dv - dl);
      unexplained.push(id);
      continue;
    }
    units.dedupe += Math.max(0, dl - 1);
    if (Math.min(dl, 1) === dv) continue;
    const cls = explainId(id, ev);
    units[cls]++;
    if (cls === "real") unexplained.push(id);
  }
  const breakdown = SHADOW_CLASSIFICATIONS.filter((c) => units[c] > 0).map((c) => `${units[c]} ${c}`).join(", ");
  if (units.real > 0) return { classification: "real", reason: `no measured row explains ${unexplained.join(" ")} (${breakdown})` };
  const top = (["dedupe", "timing", "legacy_horizon"] as const).reduce((a, b) => (units[b] > units[a] ? b : a));
  return { classification: top, reason: `every counted row differing is explained (${breakdown})` };
}

function amountsById(rows: ReadonlyArray<readonly [string, number]>): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const [id, amount] of rows) out.set(id, [...(out.get(id) ?? []), amount]);
  return out;
}

/** The entities of every row one sum's two sides added differently. */
export function sumEntities(sum: ShadowSum): string[] {
  const l = amountsById(sum.legacy);
  const v = amountsById(sum.view);
  const differ = [...new Set([...l.keys(), ...v.keys()])].filter((id) => canonical(l.get(id) ?? []) !== canonical(v.get(id) ?? []));
  return [...new Set(differ.map(entityOf))];
}

/**
 * A sum diff, explained by the rows each side added: a row legacy added again with the same amount is
 * `dedupe`; a row only one side added is `timing` or `legacy_horizon` by its entity's rows. Every other
 * amount is the residual, and a residual beyond the value's rounding makes it `real`.
 */
function classifySum(legacy: number, view: number, sum: ShadowSum, ev: ShadowEvidence): { classification: ShadowClassification; reason: string } {
  const tolerance = (sum.precision ?? 0) / 2 + 1e-9;
  const total = (rows: ShadowSum["legacy"]): number => rows.reduce((acc, [, amount]) => acc + amount, 0);
  if (Math.abs(total(sum.legacy) - legacy) > tolerance || Math.abs(total(sum.view) - view) > tolerance) {
    return { classification: "real", reason: `the summed rows (${total(sum.legacy)} legacy, ${total(sum.view)} view) do not account for ${legacy} vs ${view}` };
  }
  const l = amountsById(sum.legacy);
  const v = amountsById(sum.view);
  const amounts: Record<ShadowClassification, number> = { legacy_horizon: 0, timing: 0, dedupe: 0, real: 0 };
  const unexplained: string[] = [];
  for (const id of [...new Set([...l.keys(), ...v.keys()])].sort()) {
    const ls = l.get(id) ?? [];
    const vs = v.get(id) ?? [];
    if (canonical(ls) === canonical(vs)) continue;
    const one = ls[0] ?? vs[0]!;
    if (vs.length > 1 || ![...ls, ...vs].every((amount) => amount === one)) {
      amounts.real += Math.abs(total(ls.map((a) => [id, a])) - total(vs.map((a) => [id, a])));
      unexplained.push(id);
      continue;
    }
    amounts.dedupe += Math.abs(one) * Math.max(0, ls.length - 1);
    if (Math.min(ls.length, 1) === vs.length) continue;
    const cls = explainId(id, ev);
    amounts[cls] += Math.abs(one);
    if (cls === "real") unexplained.push(id);
  }
  const breakdown = SHADOW_CLASSIFICATIONS.filter((c) => amounts[c] > 0).map((c) => `${c} ${amounts[c]}`).join(", ");
  if (amounts.real > tolerance) return { classification: "real", reason: `a residual of ${amounts.real} no measured row explains (${unexplained.join(" ")}; ${breakdown})` };
  const top = (["dedupe", "timing", "legacy_horizon"] as const).reduce((a, b) => (amounts[b] > amounts[a] ? b : a));
  return { classification: top, reason: `every differing row is explained (${breakdown})` };
}

/** A latest-time diff: the later side's row must be one the other side could not yet, or ever, see. */
function classifyLatest(legacy: string, view: string, latest: ShadowLatest, ev: ShadowEvidence): { classification: ShadowClassification; reason: string } {
  const row = Date.parse(view) > Date.parse(legacy) ? latest.view : latest.legacy;
  const entity = row === null ? undefined : entityOf(row);
  if (entity !== undefined && ev.namedInGap.has(entity)) return { classification: "timing", reason: `the later row ${row} landed between the two ages` };
  if (entity !== undefined && ev.legacyHorizonMs !== undefined && ev.namedBeforeHorizon.has(entity)) return { classification: "legacy_horizon", reason: `the later row ${row} names an entity older than the legacy horizon` };
  return { classification: "real", reason: `no measured row explains the later ${row ?? "value"}` };
}

/**
 * A list of ids (a board group), judged member by member as a count is: an id only one side lists is
 * explained by its own rows. An order diff is explained when the ids whose sort-key rows explain
 * nothing keep the same relative order on both sides; every explained id that moved counts once.
 * A duplicate legacy listed is `dedupe`; one the view listed is `real`.
 */
/**
 * Why one id sorts differently, from the row each side sorted it by: the later row landed between the
 * two ages (`timing`), or it is the view's and legacy's own rows lack it (`legacy_horizon`). Checked in
 * memory, so judging a thousand-id order costs no read.
 */
function explainOrder(key: ShadowLatest | undefined, ev: ShadowEvidence): ShadowClassification {
  const ms = (row: string | null): number => (row === null ? Number.NEGATIVE_INFINITY : Date.parse(row.slice(row.indexOf("#") + 1)));
  if (!key || ms(key.legacy) === ms(key.view)) return "real";
  const viewLater = ms(key.view) > ms(key.legacy);
  const at = ms(viewLater ? key.view : key.legacy);
  const [lo, hi] = [Math.min(ev.legacyAsOfMs ?? 0, ev.viewAsOfMs ?? 0), Math.max(ev.legacyAsOfMs ?? 0, ev.viewAsOfMs ?? 0)];
  if (at > lo && at <= hi) return "timing";
  const id = entityOf((key.view ?? key.legacy)!);
  const rows = ev.orderRows ?? ev.legacyRows;
  const seen = (rows?.[id] ?? []).some((row) => Number(row.split("|")[0]) === at);
  return viewLater && rows !== undefined && !seen && at <= (ev.legacyAsOfMs ?? Number.POSITIVE_INFINITY) ? "legacy_horizon" : "real";
}

function classifyList(legacy: readonly unknown[], view: readonly unknown[], ev: ShadowEvidence, sortKeys: Readonly<Record<string, ShadowLatest>> = {}): { classification: ShadowClassification; reason: string } {
  const [l, v] = [[...new Set(legacy.map(String))], [...new Set(view.map(String))]];
  const units: Record<ShadowClassification, number> = { dedupe: legacy.length - l.length, timing: 0, legacy_horizon: 0, real: view.length - v.length };
  const unexplained: string[] = units.real > 0 ? ["(a view duplicate)"] : [];
  const judge = (id: string, cls = explainId(id, ev)): void => {
    units[cls]++;
    if (cls === "real") unexplained.push(id);
  };
  const [inL, inV] = [new Set(l), new Set(v)];
  for (const id of [...new Set([...l, ...v])].filter((x) => inL.has(x) !== inV.has(x)).sort()) judge(id);
  const [cl, cv] = [l.filter((id) => inV.has(id)), v.filter((id) => inL.has(id))];
  const order = (id: string): ShadowClassification => explainOrder(sortKeys[id], ev);
  const fixed = new Set(cl.filter((id) => order(id) === "real"));
  const skeleton = movedIds(cl.filter((id) => fixed.has(id)), cv.filter((id) => fixed.has(id)));
  for (const id of skeleton) judge(id, "real");
  const slots = (ids: readonly string[]): Map<string, number> => {
    const out = new Map<string, number>();
    let n = 0;
    for (const id of ids) if (fixed.has(id)) n++; else out.set(id, n);
    return out;
  };
  const [sl, sv] = [slots(cl), slots(cv)];
  const among = new Set(movedIds(cl.filter((id) => !fixed.has(id)), cv.filter((id) => !fixed.has(id))));
  for (const id of cl) if (!fixed.has(id) && (sl.get(id) !== sv.get(id) || among.has(id))) judge(id, order(id));
  const breakdown = SHADOW_CLASSIFICATIONS.filter((c) => units[c] > 0).map((c) => `${units[c]} ${c}`).join(", ");
  const named = unexplained.length > 10 ? `${unexplained.slice(0, 10).join(" ")} and ${unexplained.length - 10} more` : unexplained.join(" ");
  if (units.real > 0) return { classification: "real", reason: `no measured row explains ${named} (${breakdown})` };
  if (breakdown === "") return { classification: "real", reason: "the lists hold the same ids in the same order, so they differ in element type" };
  const top = (["dedupe", "timing", "legacy_horizon"] as const).reduce((a, b) => (units[b] > units[a] ? b : a));
  return { classification: top, reason: `every listed id differing or moved is explained (${breakdown})` };
}

/** An instant from an ISO string or an epoch-ms number; null for anything else. */
function instantMs(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value.trim() === "") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Whether the sources' as-of gap explains a time leaf's two values: both are instants (or both are
 * ages/durations in ms) and either sit within the gap of each other, or the side read LATER holds the newer
 * value and it was stamped inside the gap (after the earlier read, by the later one): a reading rewritten
 * between the two reads (a value the earlier read lacked, as `explainOrder` treats a missing row, is older
 * than any). A time value days wrong, or one that is not a time at all, is not explained.
 */
function timeDiffWithin(legacy: unknown, view: unknown, legacyAsOfMs: number, viewAsOfMs: number): boolean {
  const lacks = (value: unknown): boolean => value === null || value === undefined;
  const [a, b] = [lacks(legacy) ? Number.NEGATIVE_INFINITY : instantMs(legacy), lacks(view) ? Number.NEGATIVE_INFINITY : instantMs(view)];
  if (a === null || b === null || (a === b)) return false;
  if (Math.abs(a - b) <= Math.abs(legacyAsOfMs - viewAsOfMs)) return true;
  const [lateSeen, earlySeen, early, late] = legacyAsOfMs > viewAsOfMs ? [a, b, viewAsOfMs, legacyAsOfMs] : [b, a, legacyAsOfMs, viewAsOfMs];
  return lateSeen > earlySeen && lateSeen > early && lateSeen <= late;
}

/**
 * Classifies one differing path. Checked in order, each on its own evidence: `dedupe`, then `timing`,
 * then `legacy_horizon`; anything left is `real`. A diff is judged on its own ids or members only, so a
 * busy ledger or a duplicate elsewhere cannot explain away a diff no measured row names.
 */
export function classifyShadowDiff(diff: ShadowFieldDiff, ev: ShadowEvidence): { classification: ShadowClassification; reason: string } {
  const ids = diff.ids.filter((id) => ev.named.has(id));
  const any = (set: ReadonlySet<string>): boolean => ids.some((id) => set.has(id));
  const { legacy, view } = diff;
  if (diff.members && typeof legacy === "number" && typeof view === "number") return classifyAggregate(legacy, view, diff.members, ev);
  if (diff.sum && typeof legacy === "number" && typeof view === "number") return classifySum(legacy, view, diff.sum, ev);
  if (diff.latest && typeof legacy === "string" && typeof view === "string") return classifyLatest(legacy, view, diff.latest, ev);
  if (diff.from) {
    const classification = explainOrder(diff.from, ev);
    const rows = `view ${diff.from.view ?? "none"}, legacy ${diff.from.legacy ?? "none"}`;
    return { classification, reason: classification === "real" ? `no measured row explains the rows it was read from (${rows})` : `read from ${rows}: the later row is ${classification}` };
  }
  if (Array.isArray(legacy) && Array.isArray(view) && hasDuplicates(legacy) && canonical(uniqueInOrder(legacy)) === canonical(view)) {
    return { classification: "dedupe", reason: `legacy lists ${legacy.length - view.length} duplicate element(s)` };
  }
  if (Array.isArray(legacy) && Array.isArray(view) && isFlatList(legacy) && isFlatList(view)) return classifyList(legacy, view, ev, diff.sortKeys);
  if (typeof legacy === "number" && typeof view === "number" && legacy > view
    && any(ev.duplicateIds)) {
    return { classification: "dedupe", reason: `legacy counted ${legacy - view} more; it read ${ev.duplicateRows} duplicate row(s)` };
  }
  const agesDiffer = ev.legacyAsOfMs !== null && ev.viewAsOfMs !== null && ev.legacyAsOfMs !== ev.viewAsOfMs;
  const leaf = diff.path.split(/[.[]/).at(-1) ?? "";
  if (agesDiffer) {
    const gapMs = Math.abs(ev.legacyAsOfMs! - ev.viewAsOfMs!);
    const explained = any(ev.namedInGap) || (TIME_LEAF.test(leaf) && timeDiffWithin(legacy, view, ev.legacyAsOfMs!, ev.viewAsOfMs!));
    if (explained) return { classification: "timing", reason: `sources ${gapMs} ms apart` };
  }
  if (ev.legacyHorizonMs !== undefined && any(ev.namedBeforeHorizon)) {
    return { classification: "legacy_horizon", reason: "a row older than the legacy horizon names it (ruling Q1: the view is right)" };
  }
  return { classification: "real", reason: "no horizon, timing or duplicate evidence explains it" };
}

function namedBy(db: ReadModelDb, ids: readonly string[], where: string, params: number[]): string[] {
  const out: string[] = [];
  for (let at = 0; at < ids.length; at += 400) {
    const chunk = ids.slice(at, at + 400);
    const sql = `SELECT DISTINCT task_id FROM fact WHERE task_id IN (${chunk.map(() => "?").join(",")})${where}`;
    for (const row of db.prepare(sql).all(...chunk, ...params)) out.push(String(row.task_id));
  }
  return out;
}

/** The rows legacy read, by the id each names, as `<tsMs>|<step>`: what its read saw, so what it could not. */
export type LegacyRows = Readonly<Record<string, readonly string[]>>;

/** Indexes a legacy read's rows by the task and the pull request each names. */
export function legacyRowIndex(rows: ReadonlyArray<Record<string, unknown>>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const row of rows) {
    const ms = typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN;
    if (!Number.isFinite(ms)) continue;
    const task = typeof row.task_id === "string" ? row.task_id : row.task;
    for (const id of [task, row.pr_number]) if (typeof id === "string" || typeof id === "number") (out[String(id)] ??= []).push(`${ms}|${String(row.step)}`);
  }
  return out;
}

/**
 * The `ids` named by a fact row between legacy's horizon and its read time that legacy's own rows lack:
 * compaction prunes the live file per step and per pull request, so legacy misses rows newer than its
 * oldest one too. A row older than the horizon is unseen already, and is not read again.
 */
function unseenBy(db: ReadModelDb, ids: readonly string[], rows: LegacyRows, fromMs: number, asOfMs: number): string[] {
  const out = new Set<string>();
  const seen = new Map<string, Set<string>>();
  for (let at = 0; at < ids.length; at += 400) {
    const chunk = ids.slice(at, at + 400);
    const sql = `SELECT task_id, step, ts_ms FROM fact WHERE task_id IN (${chunk.map(() => "?").join(",")}) AND ts_ms >= ? AND ts_ms <= ?`;
    for (const row of db.prepare(sql).all(...chunk, fromMs, asOfMs)) {
      const id = String(row.task_id);
      const keys = seen.get(id) ?? seen.set(id, new Set(rows[id] ?? [])).get(id)!;
      if (!keys.has(`${String(row.ts_ms)}|${String(row.step)}`)) out.add(id);
    }
  }
  // W1-T9356: a run's newest non-fact row is kept only in run_activity, which dates the task on the view's side;
  // compaction prunes it from the live file like any other step, so legacy holding no row at its instant is unseen.
  if (db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'run_activity'").get() === undefined) return [...out];
  const instants = new Map<string, Set<string>>();
  for (let at = 0; at < ids.length; at += 400) {
    const chunk = ids.slice(at, at + 400);
    const sql = `SELECT task_id, ts_ms FROM run_activity WHERE task_id IN (${chunk.map(() => "?").join(",")}) AND ts_ms >= ? AND ts_ms <= ?`;
    for (const row of db.prepare(sql).all(...chunk, fromMs, asOfMs)) {
      const id = String(row.task_id);
      const held = instants.get(id) ?? instants.set(id, new Set((rows[id] ?? []).map((key) => key.slice(0, key.indexOf("|"))))).get(id)!;
      if (!held.has(String(row.ts_ms))) out.add(id);
    }
  }
  return [...out];
}

/** The evidence the read model itself holds: which rows name the diff's ids, and when; `legacyRows` adds legacy's own read. */
export function readShadowEvidence(
  dbs: readonly ReadModelDb[],
  input: { ids: readonly string[]; legacyAsOfMs: number | null; viewAsOfMs: number | null; legacyHorizonMs?: number; duplicates?: { rows: number; ids: readonly string[] }; legacyRows?: LegacyRows; orderRows?: LegacyRows },
): ShadowEvidence {
  const ids = [...new Set(input.ids)];
  const named = new Set<string>();
  const before = new Set<string>();
  const inGap = new Set<string>();
  const lo = Math.min(input.legacyAsOfMs ?? 0, input.viewAsOfMs ?? 0);
  const hi = Math.max(input.legacyAsOfMs ?? 0, input.viewAsOfMs ?? 0);
  const gap = input.legacyAsOfMs !== null && input.viewAsOfMs !== null && lo < hi;
  const live = input.legacyRows;
  for (const id of live ? ids : []) {
    if (!live![id]) continue;
    named.add(id);
    if (gap && live![id]!.some((key) => Number(key.split("|")[0]) > lo && Number(key.split("|")[0]) <= hi)) inGap.add(id);
  }
  for (const db of dbs) {
    for (const id of namedBy(db, ids, "", [])) named.add(id);
    if (input.legacyHorizonMs !== undefined) for (const id of namedBy(db, ids, " AND ts_ms < ?", [input.legacyHorizonMs])) before.add(id);
    if (live) for (const id of unseenBy(db, ids.filter((id) => !before.has(id)), live, input.legacyHorizonMs ?? 0, input.legacyAsOfMs ?? Number.MAX_SAFE_INTEGER)) before.add(id);
    if (!gap) continue;
    for (const id of namedBy(db, ids, " AND ts_ms > ? AND ts_ms <= ?", [lo, hi])) inGap.add(id);
  }
  return {
    legacyAsOfMs: input.legacyAsOfMs, viewAsOfMs: input.viewAsOfMs,
    ...(input.legacyHorizonMs !== undefined ? { legacyHorizonMs: input.legacyHorizonMs } : {}),
    named, namedBeforeHorizon: before, namedInGap: inGap,
    duplicateIds: new Set(input.duplicates?.ids ?? []), duplicateRows: input.duplicates?.rows ?? 0,
    ...(live ? { legacyRows: live } : {}), ...(input.orderRows ? { orderRows: input.orderRows } : {}),
  };
}

/** The legacy computation of one sampled request, projected to the view's `data` shape. */
export interface ShadowLegacy {
  /** Trusted identity of the producer that computed this side; absent on older producers. */
  qualificationGeneration?: string;
  data: unknown;
  asOfMs: number | null;
  /** The oldest row legacy's read could see (its retention horizon), when it has one. */
  horizonMs?: number;
  duplicates?: { rows: number; ids: readonly string[] };
  /** Per aggregate path, what each side counted there; a count diff without them is `real`. */
  members?: Readonly<Record<string, ShadowMembers>>;
  /** Per sum path, the rows each side added; a sum diff without them is `real`. */
  sums?: Readonly<Record<string, ShadowSum>>;
  /** Per latest-time path, the row each side's value is. */
  latest?: Readonly<Record<string, ShadowLatest>>;
  /** The rows legacy's read held ({@link legacyRowIndex}): a row it lacks is one it could not see. */
  rows?: LegacyRows;
  /** The rows its sort keys and `from` rows were read from, when narrower than `rows` (a day's spend reads more). */
  orderRows?: LegacyRows;
  /** Per time-ordered list path, each id's sort-key row on each side (`<id>#<ts>`). */
  sortKeys?: Readonly<Record<string, Readonly<Record<string, ShadowLatest>>>>;
  /** Per path one row decides, the row (`<id>#<ts>`) each side took it from. */
  from?: Readonly<Record<string, ShadowLatest>>;
  /** A value computed only from other paths (a rate from two counts): explained exactly when they are. */
  derived?: Readonly<Record<string, readonly string[]>>;
  /** What each side was computed from (a plan generation, a probe instant), carried onto the diff row as evidence. */
  inputs?: Readonly<Record<string, unknown>>;
  /** Per data path, the reading (or each reading) legacy copied it from ({@link ViewDefinition.shadowReadings}). */
  readings?: Readonly<Record<string, ShadowReadingSpec | readonly ShadowReadingSpec[]>>;
  /** When legacy read and judged those readings: the instant serve rendered it. */
  readAtMs?: number;
  /** W1-T18618: legacy's read of this key before this one, and the body source that dates the view's ({@link ViewDefinition.shadowPrevious}). `earlierReadAtMs`: the read before that. */
  previous?: { data: unknown; readAtMs: number; viewReadAt: string; earlierReadAtMs?: number };
  /** Why legacy's own sources say it is not ready ({@link unreadySources}): the sample is skipped, not compared. */
  unready?: string;
  /** Per data path, the source it is computed from wholly and the as-of legacy read it at: a diff there when the
   *  body read that source at another as-of compared two different inputs, so it is `timing`, never `real`. A path
   *  merged from several sources lists each, and differs in input when the body read ANY of them at another as-of. */
  paired?: Readonly<Record<string, ShadowPairedRead | readonly ShadowPairedRead[]>>;
}

/** One source legacy read for a paired path, and the as-of it read it at. */
export interface ShadowPairedRead {
  source: string;
  asOf: string | null;
}

/** The diff under a {@link ShadowLegacy.paired} path one of whose sources the body read at another as-of, judged `timing`. */
function unpairedRead(path: string, paired: ShadowLegacy["paired"], sources: readonly ViewSource[] | undefined): { classification: ShadowClassification; reason: string } | undefined {
  for (const [under, reads] of Object.entries(paired ?? {})) {
    // A child is `<under>.field` or `<under>[key=…]`: a list's elements are keyed, not dotted.
    if (path !== under && !path.startsWith(`${under}.`) && !path.startsWith(`${under}[`)) continue;
    for (const read of ([] as ShadowPairedRead[]).concat(reads)) {
      const bodyRead = sources?.find((source) => source.name === read.source);
      if (bodyRead && bodyRead.asOf !== read.asOf) return { classification: "timing", reason: `legacy read ${read.source} as of ${read.asOf}, the body as of ${bodyRead.asOf}` };
    }
  }
  return undefined;
}

/** The value at a dotted path of plain objects. */
function valueAt(data: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((at, field) => (at !== null && typeof at === "object" ? (at as Record<string, unknown>)[field] : undefined), data);
}

/** Whether `path` is `under` itself or one of its children: `<under>.x`, or a keyed `<under>[...]`. */
function isUnder(path: string, under: string): boolean {
  return path === under || path.startsWith(`${under}.`) || path.startsWith(`${under}[`);
}

/**
 * The diff under a {@link ShadowLegacy.readings} part, judged `timing` only on the reading's own times. Two readings
 * are a change between the reads when the side that read LATER holds the newer one and it was observed after the
 * earlier read. One reading's verdict differs by time when its deadline falls between the two judging instants.
 * A reading with `fields` explains only those paths of its part. Anything else, a payload over one reading
 * included, is left to {@link classifyShadowDiff}.
 */
function unreadReading(path: string, legacy: ShadowLegacy, body: { data: unknown; sources?: readonly ViewSource[] }): { classification: ShadowClassification; reason: string } | undefined {
  for (const [under, specs] of Object.entries(legacy.readings ?? {})) {
    for (const spec of ([] as ShadowReadingSpec[]).concat(specs)) {
      if (!(spec.fields ? spec.fields.some((field) => isUnder(path, `${under}.${field}`)) : isUnder(path, under))) continue;
      const named = spec.fields ? `${under}.${spec.at}` : under;
      const viewRead = body.sources?.find((source) => source.name === spec.viewReadAt)?.asOf;
      const viewAt = viewRead ? Date.parse(viewRead) : Number.NaN;
      const legacyAt = legacy.readAtMs ?? Number.NaN;
      const [legacySeen, viewSeen] = [valueAt(legacy.data, `${under}.${spec.at}`), valueAt(body.data, `${under}.${spec.at}`)];
      const [legacyObserved, viewObserved] = [Date.parse(String(legacySeen)), Date.parse(String(viewSeen))];
      if (![viewAt, legacyAt, legacyObserved, viewObserved].every(Number.isFinite) || viewAt === legacyAt) continue;
      const [early, late] = [Math.min(viewAt, legacyAt), Math.max(viewAt, legacyAt)];
      if (legacyObserved !== viewObserved) {
        const [lateSeen, lateObserved, earlySeen, earlyObserved] = legacyAt > viewAt
          ? [legacySeen, legacyObserved, viewSeen, viewObserved] : [viewSeen, viewObserved, legacySeen, legacyObserved];
        if (lateObserved <= earlyObserved || lateObserved <= early || lateObserved > late) continue;
        const [legacyNamed, viewNamed] = legacyAt > viewAt ? [lateSeen, earlySeen] : [earlySeen, lateSeen];
        return { classification: "timing", reason: `legacy read the ${named} reading observed at ${String(legacyNamed)}, the body the one observed at ${String(viewNamed)}: rewritten between the two reads` };
      }
      for (const [verdict, deadlinePath] of Object.entries(spec.verdicts ?? {})) {
        if (path !== `${under}.${verdict}`) continue;
        const deadlineNamed = String(valueAt(legacy.data, `${under}.${deadlinePath}`));
        const deadline = Date.parse(deadlineNamed);
        if (deadline === Date.parse(String(valueAt(body.data, `${under}.${deadlinePath}`))) && early <= deadline && deadline < late) {
          return { classification: "timing", reason: `one reading judged either side of its deadline ${deadlineNamed}: the body at ${viewRead}, legacy at ${fixedClock(legacyAt).iso()}` };
        }
      }
    }
  }
  return undefined;
}

/** The value at a path {@link diffViewData} names, whose list elements are `[key=id]` or `[index]`. */
function valueAtDiffPath(data: unknown, path: string): unknown {
  let at: unknown = data;
  for (const [, field, key, id, index] of path.matchAll(/([^.[\]]+)|\[([^=\]]+)=([^\]]*)\]|\[(\d+)\]/g)) {
    if (field !== undefined) at = isRecord(at) ? at[field] : undefined;
    else if (!Array.isArray(at)) return undefined;
    else at = index !== undefined ? at[Number(index)] : at.find((item) => isRecord(item) && String(item[key!]) === id);
  }
  return at;
}

/**
 * W1-T18618: a value that moved between the two reads, on legacy's own word: the view's read came before this one of
 * legacy's, and legacy's previous read of the key held exactly what the view holds. A value legacy never read, and a
 * view that still holds the old value at the next sample, are left to {@link classifyShadowDiff}.
 */
function readBefore(diff: ShadowFieldDiff, legacy: ShadowLegacy, body: { data: unknown; sources?: readonly ViewSource[] }): { classification: ShadowClassification; reason: string } | undefined {
  const { previous, readAtMs } = legacy;
  if (previous === undefined || readAtMs === undefined || previous.readAtMs >= readAtMs) return undefined;
  const viewRead = body.sources?.find((source) => source.name === previous.viewReadAt)?.asOf;
  if (!viewRead || !(Date.parse(viewRead) < readAtMs)) return undefined;
  // A path this reads otherwise than the diff did proves nothing.
  const [legacySeen, viewSeen, before] = [legacy.data, body.data, previous.data].map((data) => canonical(valueAtDiffPath(data, diff.path)));
  if (legacySeen !== canonical(diff.legacy) || viewSeen !== canonical(diff.view) || before !== viewSeen) return undefined;
  return { classification: "timing", reason: `legacy read the view's value itself at ${fixedClock(previous.readAtMs).iso()}, and this one at ${fixedClock(readAtMs).iso()}: it changed between the two reads` };
}

/**
 * W1-T18763: why a body that missed one rebuild is not compared. Its read is older than legacy's PREVIOUS read, so a value
 * that moved between those two is held by neither of legacy's last two reads, and {@link readBefore} cannot prove it
 * (host, 2026-12-24 19:45:52Z: an 81 s old body in a serve being replaced reset 442 matches). The skip is counted and
 * named like any other, and the count of matches stands still. Only ONE missed rebuild is skipped: a body already
 * there at the read before that one is compared as ever, so a view that stops rebuilding still shows its real differences.
 */
function missedRebuild({ previous }: ShadowLegacy, sources: readonly ViewSource[] | undefined): string | undefined {
  const viewRead = Date.parse(sources?.find((source) => source.name === previous?.viewReadAt)?.asOf ?? "");
  if (previous === undefined || !(viewRead < previous.readAtMs) || viewRead < (previous.earlierReadAtMs ?? Number.NEGATIVE_INFINITY)) return undefined;
  return `${previous.viewReadAt} missed a rebuild: read at ${fixedClock(viewRead).iso()}, before legacy's previous read`;
}

/** What legacy read of each source its definition pairs ({@link ViewDefinition.shadowSources}). */
function pairedReads(declared: ViewDefinition["shadowSources"], sources: readonly ViewSource[]): ShadowLegacy["paired"] {
  const out: Record<string, ShadowPairedRead | ShadowPairedRead[]> = {};
  for (const [path, names] of Object.entries(declared ?? {})) {
    const reads = ([] as string[]).concat(names).flatMap((name) => {
      const read = sources.find((source) => source.name === name);
      return read ? [{ source: name, asOf: read.asOf }] : [];
    });
    if (reads.length > 0) out[path] = typeof names === "string" ? reads[0]! : reads;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** A derived path takes its inputs' classes: `real` unless an input differs and every differing input is explained. */
function classifyDerived(inputs: readonly string[], judged: ReadonlyArray<{ path: string; classification: ShadowClassification }>): { classification: ShadowClassification; reason: string } {
  const classes = judged.filter((d) => inputs.includes(d.path)).map((d) => d.classification);
  if (classes.length === 0 || classes.includes("real")) {
    return { classification: "real", reason: classes.length === 0 ? `none of its inputs (${inputs.join(" ")}) differ` : "an input it is computed from is real" };
  }
  const top = SHADOW_CLASSIFICATIONS.find((c) => classes.includes(c))!;
  return { classification: top, reason: `computed from ${inputs.join(" ")}, each explained (${classes.join(", ")})` };
}

export interface ShadowReadiness extends Omit<ViewShadowState, "streakKeys" | "hourly" | "held" | "summary" | "view" | "qualificationRefusal" | "population" | "projects"> {
  view: string;
  /** Required keys, from committed pages for project and paged views, or from the sampled streak. */
  keys: number;
  /** The committed page keys a per-project verdict covers. The worker keeps them with its status body; serve does not publish them. */
  projectPages?: string[];
  requestsPerDay: number | null;
  requiredSamples: number | null;
  ready: boolean;
  reason: string;
}

export interface ShadowStore {
  load(): Record<string, ViewShadowState>;
  /** When each loaded streak key of `view` was last sampled; absent for a store saved before W1-T11330. */
  keyTimes?(view: string): ReadonlyMap<string, number> | undefined;
  save(view: string, state: ViewShadowState, keys?: ShadowKeyChange): void;
  close?(): void;
}

/** On the persistent state disk beside the switch file: the DB may live on scratch a deallocate wipes. */
export function viewShadowPath(stateDir: string): string {
  return join(stateDir, READ_MODEL_DIRNAME, "view-shadow.json");
}

/** Counters survive a restart and a scratch wipe in `path`, written only behind the home read model's lease. */
export function fileShadowStore(path: string, db: ReadModelDb, lease: ReadModelLease, activeQualifications?: Readonly<Record<string, string>>, clock: Clock = systemClock): ShadowStore {
  // W1-T11330: keys an older build stored without a sample time count as sampled when this store loaded them.
  const loadedAtMs = clock.now();
  const counters = readShadowCounters(path, true, activeQualifications, loadedAtMs);
  const states = counters?.states ?? storedShadowStates(path, db, activeQualifications);
  const keyTimes = counters?.keyTimes;
  let connection: ReadModelDb | undefined;
  let closed = false;
  return {
    load: () => ({ ...states }),
    keyTimes: view => keyTimes?.get(view),
    save: (view, state, keys) => {
      if (closed) throw new Error("shadow store is closed");
      withWriteTransaction(db, lease, () => {
        connection ??= openShadowCounterDb(shadowCounterPath(path));
        saveShadowCounter(path, states, view, state, keys, connection, loadedAtMs);
      });
      states[view] = state;
    },
    close: () => { closed = true; connection?.close(); connection = undefined; },
  };
}

/** The file; until its first save, the `view_shadow` table an older build kept in the DB, so a streak carries over. */
function storedShadowStates(path: string, db: ReadModelDb, activeQualifications?: Readonly<Record<string, string>>): Record<string, ViewShadowState> {
  const counters = readShadowCounters(path, true, activeQualifications);
  if (counters) return counters.states;
  const text = readFileIfExists(path);
  if (text !== undefined) return JSON.parse(text) as Record<string, ViewShadowState>;
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'view_shadow'").get() === undefined) return {};
  return Object.fromEntries(db.prepare("SELECT view, state FROM view_shadow").all().map((row) => [String(row.view), JSON.parse(String(row.state)) as ViewShadowState]));
}

/** Readiness as the persisted counters say, read-only: it shows from boot, before this process compared anything. */
export function storedShadowReadiness(path: string, db: ReadModelDb, nowMs: number, qualifications: Readonly<Record<string, string>> = {}, populations?: ViewShadowOptions["populations"], populationViews?: readonly string[], projectPages?: ProjectPageReaders): ShadowReadiness[] {
  return readinessFromCounters(readShadowCounters(path, false, qualifications), path, db, nowMs, qualifications, populations, populationViews, projectPages);
}

function readinessFromCounters(counters: ReturnType<typeof readShadowCounters>, path: string, db: ReadModelDb, nowMs: number, qualifications: Readonly<Record<string, string>>, populations?: ViewShadowOptions["populations"], populationViews?: readonly string[], projectPages?: ProjectPageReaders): ShadowReadiness[] {
  return activeReadiness(new Map(Object.entries(counters?.states ?? storedShadowStates(path, db))), qualifications, nowMs, counters?.keyCounts, view => requiredPopulation(view, populations, populationViews), projectPages);
}

/**
 * W1-T13536: how long a thread that asks for stored readiness on every pass reuses the counters behind it. Readiness
 * turns on a day of samples, so counters this old change no answer that matters, and the store is opened and every
 * state parsed once per interval instead of on each 250 ms pass.
 */
export const STORED_READINESS_REFRESH_MS = 10_000;

/**
 * W1-T13536: {@link storedShadowReadiness} for a thread that asks on every pass. The counter store is read again once
 * {@link STORED_READINESS_REFRESH_MS} has passed, when the path or qualifications change, or when the clock goes back;
 * readiness itself is computed at each call's `nowMs`. A read that throws or finds no store is never kept.
 */
export function storedShadowReadinessReader(clock: Clock = systemClock, refreshMs = STORED_READINESS_REFRESH_MS, read: typeof readShadowCounters = readShadowCounters): typeof storedShadowReadiness {
  let memo: { key: string; atMs: number; counters: NonNullable<ReturnType<typeof readShadowCounters>> } | undefined;
  return (path, db, nowMs, qualifications = {}, populations, populationViews, projectPages) => {
    const key = JSON.stringify([path, qualifications]);
    const atMs = clock.now();
    if (memo === undefined || memo.key !== key || atMs - memo.atMs >= refreshMs || atMs < memo.atMs) {
      memo = undefined;
      const counters = read(path, false, qualifications);
      if (counters !== undefined) memo = { key, atMs, counters };
      return readinessFromCounters(counters, path, db, nowMs, qualifications, populations, populationViews, projectPages);
    }
    return readinessFromCounters(memo.counters, path, db, nowMs, qualifications, populations, populationViews, projectPages);
  };
}

const qualifiedStateKey = (view: string, generation: string | undefined): string => generation === undefined ? view : `\u0000qualification:${JSON.stringify([view, generation])}`;

/** Only the required generation is current; archived generations remain stored, never added or reset. */
function activeReadiness(states: ReadonlyMap<string, ViewShadowState>, qualifications: Readonly<Record<string, string>>, now: number, keyCounts?: ReadonlyMap<string, number>, population?: (view: string) => PopulationRequirement | undefined, projectPages?: ProjectPageReaders): ShadowReadiness[] {
  const views = new Set([...states].map(([key, state]) => state.view ?? key));
  return [...views].sort().flatMap((view) => {
    const generation = qualifications[view];
    const stored = states.get(qualifiedStateKey(view, generation));
    const state = generation === undefined || stored?.qualificationGeneration === generation ? stored : undefined;
    if (state === undefined && generation === undefined) return [];
    return [shadowReadiness(view, state ?? { ...emptyState(), qualificationGeneration: generation }, now, keyCounts?.get(qualifiedStateKey(view, generation)), population?.(view), projectPageRequirement(projectPages, view))];
  });
}

const noDiffs = (): Record<ShadowClassification, number> => ({ legacy_horizon: 0, timing: 0, dedupe: 0, real: 0 });

function emptyState(): ViewShadowState {
  return { requests: 0, firstRequestMs: null, samples: 0, diffs: noDiffs(), streakSamples: 0, streakSinceMs: null, lastRealMs: null, streakKeys: [] };
}

/** Whether a count of hours is full for a view of `keys` keys: one sample per key per hour, as the daily rule asks one per key per minute. */
function hoursFull(hourly: ShadowHours | undefined, keys: number): boolean {
  return hourly !== undefined && hourly.hours >= SHADOW_READY_HOURS && hourly.samples >= keys * SHADOW_READY_HOURS;
}

/**
 * One matching sample at `now` added to its hour. A gap restarts only an unfinished count: a view that earned readiness
 * is no longer woken for comparison, so a gap would otherwise take it back and the view would swing between the two.
 */
function countHour(hourly: ShadowHours | undefined, now: number, keys: number): ShadowHours {
  const hour = Math.floor(now / HOUR_MS);
  if (hourly === undefined || (now - hourly.newestMs > SHADOW_HOURS_GAP_MS && !hoursFull(hourly, keys))) return { hours: 1, samples: 1, newestHour: hour, newestMs: now };
  return { hours: hourly.hours + (hour > hourly.newestHour ? 1 : 0), samples: hourly.samples + 1, newestHour: Math.max(hour, hourly.newestHour), newestMs: Math.max(now, hourly.newestMs) };
}

/**
 * Ready only on SUSTAINED zero `real` diffs: the run of samples since the last one must span a full day
 * and hold a full day of continuous sampling, one sample per key per {@link VIEW_SHADOW_SAMPLE_MS}. The
 * sampler never exceeds that cadence, so the count alone proves the sampling ran for a day: a restart
 * or a stalled worker only delays it. Measured request traffic raises the floor to 3 x requests-per-day
 * (the rule of three), so a busy view needs more evidence than the cadence gives it.
 *
 * W1-T18498: matching samples in {@link SHADOW_READY_HOURS} different hours are a second way to be ready, under the same
 * bound from traffic. It counts only samples taken since the count began, and a paged view, judged per page, has no such count.
 */
export function shadowReadiness(view: string, state: ViewShadowState, nowMs: number, storedKeyCount?: number, requirement?: PopulationRequirement, projectRequirement?: ProjectPageRequirement): ShadowReadiness {
  const { streakKeys, held: _held, summary: _summary, view: _storedView, qualificationRefusal, population: _population, projects: _projects, hourly, ...s } = state;
  const keys = projectRequirement?.pages?.size ?? requirement?.population?.pages.length ?? Math.max(1, storedKeyCount ?? streakKeys?.length ?? 0);
  const spanMs = s.firstRequestMs === null ? 0 : nowMs - s.firstRequestMs;
  const requestsPerDay = spanMs >= DAY_MS ? (s.requests * DAY_MS) / spanMs : null;
  const trafficFloor = Math.ceil(RULE_OF_THREE * (requestsPerDay ?? 0));
  const requiredSamples = Math.max(keys * CADENCE_SAMPLES_PER_DAY, trafficFloor);
  const streakMs = s.streakSinceMs === null ? 0 : nowMs - s.streakSinceMs;
  let reason: string;
  if (streakMs < DAY_MS) reason = s.lastRealMs === null ? "zero real diffs, but for under a day" : "a real diff within the last day";
  else if (s.streakSamples < requiredSamples) reason = `${s.streakSamples} of ${requiredSamples} samples since the last real diff (a day at one per minute for ${keys} key(s))`;
  else reason = `zero real diffs in ${s.streakSamples} samples over ${Math.floor(streakMs / DAY_MS)} day(s)`;
  const populationRefusal = requirement === undefined ? undefined : currentPopulationRefusal(state, requirement, nowMs);
  const byDay = streakMs >= DAY_MS && s.streakSamples >= requiredSamples;
  const byHours = requirement === undefined && hoursFull(hourly, keys) && hourly!.samples >= RULE_OF_THREE * (requestsPerDay ?? 0);
  const projectResult = projectRequirement === undefined ? undefined : projectReadiness(projectRequirement, state, nowMs, trafficFloor);
  const ready = qualificationRefusal === undefined && populationRefusal === undefined && (projectResult?.ready ?? (byDay || byHours));
  if (!byDay && hourly !== undefined) reason = byHours ? `zero real diffs in ${hourly.samples} samples in ${hourly.hours} different hours`
    : `${reason}; matching samples in ${hourly.hours} of ${SHADOW_READY_HOURS} different hours`;
  if (projectResult !== undefined) reason = projectResult.reason;
  if (populationRefusal !== undefined) reason = populationRefusal;
  if (qualificationRefusal !== undefined) reason = qualificationRefusal;
  if (!ready && s.skipped) reason += `; ${s.skipped} sample(s) skipped while a side was not ready (last: ${s.lastSkipReason})`;
  return { view, ...s, ...projectResult, ...(requirement === undefined ? {} : { qualificationGeneration: requirement.population?.generation ?? `${s.qualificationGeneration ?? "unknown"}:pending` }), keys, requestsPerDay: requestsPerDay === null ? null : Math.round(requestsPerDay), requiredSamples, ready, reason };
}

type ProjectPageReaders = Readonly<Record<string, () => ReadonlyMap<string, string>>>;
type ProjectPageRequirement = { pages: ReadonlyMap<string, string>; reason?: never } | { pages?: never; reason: string };

function projectPageRequirement(readers: ProjectPageReaders | undefined, view: string): ProjectPageRequirement | undefined {
  if (!readers || !Object.hasOwn(readers, view)) return undefined;
  try { return { pages: readers[view]!() }; }
  catch (error) { return { reason: `cannot read committed project pages: ${error instanceof Error ? error.message : String(error)}` }; }
}

function projectReadiness(requirement: ProjectPageRequirement, state: ViewShadowState, now: number, trafficFloor: number): Pick<ShadowReadiness, "ready" | "reason" | "projectPages"> {
  const { pages, reason } = requirement;
  if (pages === undefined) return { ready: false, reason };
  if (pages.size === 0) return { ready: false, reason: "no committed project pages" };
  const projectPages = [...pages.keys()].sort();
  const keysByProject = new Map<string, number>();
  for (const project of pages.values()) keysByProject.set(project, (keysByProject.get(project) ?? 0) + 1);
  let matching = 0;
  for (const [project, keys] of keysByProject) {
    const evidence = Object.hasOwn(state.projects ?? {}, project) ? state.projects![project] : undefined;
    const byDay = evidence !== undefined && now - evidence.sinceMs >= DAY_MS && evidence.samples >= keys * CADENCE_SAMPLES_PER_DAY;
    const byHours = hoursFull(evidence?.hourly, keys);
    if (!byDay && !byHours) {
      const daily = `${evidence?.samples ?? 0} of ${keys * CADENCE_SAMPLES_PER_DAY} daily samples`;
      const hourly = `${evidence?.hourly.samples ?? 0} of ${keys * SHADOW_READY_HOURS} hourly samples in ${evidence?.hourly.hours ?? 0} of ${SHADOW_READY_HOURS} hours`;
      return { ready: false, reason: `project ${project} needs its own full count (${daily}, ${hourly})`, projectPages };
    }
    matching += byDay ? evidence!.samples : evidence!.hourly.samples;
  }
  if (matching < trafficFloor) return { ready: false, reason: `${matching} of ${trafficFloor} matching project samples required by view traffic`, projectPages };
  return { ready: true, reason: `every committed project has its own full count (${matching} matching samples)`, projectPages };
}

interface PopulationRequirement { population?: ShadowPopulation; refusal?: string }

/** Missing, throwing and malformed population evidence are distinct refusals, never an empty population. */
function requiredPopulation(view: string, read?: ViewShadowOptions["populations"], views?: readonly string[]): PopulationRequirement | undefined {
  if (!read || (views !== undefined && !views.includes(view))) return undefined;
  try {
    const populations = read();
    if (views === undefined && !Object.hasOwn(populations, view)) return undefined;
    const population = populations[view];
    if (population === undefined) return { refusal: "no committed current page population" };
    if (!isRecord(population) || typeof population.policy !== "string" || typeof population.generation !== "string" || population.generation.length === 0 || population.generation.length > 160 ||
      !/^[a-f0-9]{64}$/.test(population.snapshotKey) || !isRecord(population.scope) || typeof population.scope.instance !== "string" || !population.scope.instance ||
      typeof population.scope.repository !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(population.scope.repository) || !Array.isArray(population.pages) || population.pages.length === 0) {
      return { refusal: "current page population is malformed" };
    }
    const logical = new Set<string>(), routing = new Set<string>();
    for (const page of population.pages) {
      if (!isRecord(page) || typeof page.key !== "string" || typeof page.logicalKey !== "string" || !page.logicalKey || typeof page.incarnation !== "string" || !page.incarnation ||
        typeof page.section !== "string" || !Number.isSafeInteger(page.index) || page.index < 0 || logical.has(page.logicalKey) || routing.has(page.key)) return { refusal: "current page population has invalid or duplicate bindings" };
      logical.add(page.logicalKey); routing.add(page.key);
    }
    return { population };
  } catch (error) { return { refusal: `current page population source failed: ${(error as Error).message}` }; }
}

function populationEvidenceShape(saved: ShadowPopulationEvidence): boolean {
  return isRecord(saved) && typeof saved.generation === "string" && isRecord(saved.scope) && typeof saved.scope.instance === "string" && typeof saved.scope.repository === "string" && Array.isArray(saved.pages)
    && saved.pages.every(page => isRecord(page) && typeof page.logicalKey === "string" && typeof page.incarnation === "string" && Number.isSafeInteger(page.samples) && page.samples >= 0
      && (page.sinceMs === null || Number.isFinite(page.sinceMs)) && (page.lastSampleMs === null || Number.isFinite(page.lastSampleMs))
      && ((page.samples === 0 && page.sinceMs === null && page.lastSampleMs === null) || (page.samples > 0 && page.sinceMs !== null && page.lastSampleMs !== null)));
}

function samePopulation(saved: ShadowPopulationEvidence, current: ShadowPopulation): boolean {
  if (!populationEvidenceShape(saved)) return false;
  if (saved.generation !== current.generation || saved.scope.instance !== current.scope.instance || saved.scope.repository !== current.scope.repository || saved.pages.length !== current.pages.length) return false;
  const pages = new Map(saved.pages.map(page => [page.logicalKey, page.incarnation]));
  return pages.size === saved.pages.length && current.pages.every(page => pages.get(page.logicalKey) === page.incarnation);
}

function currentPopulationRefusal(state: ViewShadowState, requirement: PopulationRequirement, now: number): string | undefined {
  if (requirement.refusal !== undefined) return requirement.refusal;
  const current = requirement.population;
  if (!current || current.policy !== state.qualificationGeneration) return "current population names another qualification policy";
  const saved = state.population;
  if (!saved || !Array.isArray(saved.pages) || !isRecord(saved.scope) || !samePopulation(saved, current)) return "current page population has not committed matching shadow evidence";
  for (const page of saved.pages) {
    if (!Number.isSafeInteger(page.samples) || page.samples < 0 || page.sinceMs === null || !Number.isFinite(page.sinceMs) || page.sinceMs > now ||
      page.lastSampleMs === null || !Number.isFinite(page.lastSampleMs) || page.lastSampleMs > now || page.lastSampleMs < page.sinceMs ||
      now - page.sinceMs < DAY_MS || page.samples < CADENCE_SAMPLES_PER_DAY) return `current page ${page.logicalKey} still needs its own full day and cadence`;
  }
  return undefined;
}

export interface ViewShadowOptions {
  clock?: Clock;
  log: (step: string, extra: Record<string, unknown>) => void;
  onHeld?: (episode: { view: string; sinceMs: number; skipped: number; reason: string }) => void;
  evidence: (input: Parameters<typeof readShadowEvidence>[1] & { view: string; key: string }) => ShadowEvidence;
  store?: ShadowStore;
  /** Current producer identities; earlier generations' receipts cannot qualify these projections. */
  qualifications?: Readonly<Record<string, string>>;
  /** Complete committed producer populations, not a set inferred from sampled requests. */
  populations?: () => Readonly<Record<string, ShadowPopulation | undefined>>;
  /** Names that must explicitly refuse qualification when the population read is unavailable. */
  populationViews?: readonly string[];
  /** For per-instance views, the committed routing keys and the registered project that owns each. */
  projectPages?: ProjectPageReaders;
}

export interface ShadowComparison {
  view: string;
  key: string;
  diffs: Array<{ path: string; classification: ShadowClassification; reason: string }>;
  /** Why the sample was not compared: a side said it was not ready. */
  skipped?: string;
}

export interface ViewShadow {
  compare(input: { view: string; key: string; requests: number; legacy: ShadowLegacy; body: { data: unknown; asOf: string | null; sources?: readonly ViewSource[] }; qualificationGeneration?: string }): ShadowComparison;
  /** Traffic remains measured even when a retired routing body cannot supply a comparison. */
  observeRequests(view: string, requests: number): void;
  readiness(): ShadowReadiness[];
  close(): void;
}

/** The worker-side comparator: diff, classify, count, write the ledger row, persist the counters. */
export function createViewShadow(opts: ViewShadowOptions): ViewShadow {
  const clock = opts.clock ?? systemClock;
  const states = new Map<string, ViewShadowState>(Object.entries(opts.store?.load() ?? {}));
  /** Each streak's keys, least recently sampled first, with the time each was last sampled (W1-T11330). */
  const streakKeys = new Map<string, Map<string, number>>();
  const persistenceFailed = new Set<string>();
  const keysOf = (stateKey: string, state: ViewShadowState, now: number): Map<string, number> => {
    const known = streakKeys.get(stateKey);
    if (known) return known;
    // The file store times an older build's keys at its load (W1-T11330); a store with no times at all counts them as sampled now.
    const times = opts.store?.keyTimes?.(stateKey);
    const keys = new Map((state.streakKeys ?? []).map(key => [key, times?.get(key) ?? now] as const).sort((a, b) => a[1] - b[1]));
    streakKeys.set(stateKey, keys);
    return keys;
  };
  /** Retires keys unsampled for a day; the persisted list catches up once it holds twice the live keys, or before a full write. */
  const retireKeys = (stateKey: string, state: ViewShadowState, now: number, exact = false): void => {
    const keys = streakKeys.get(stateKey);
    if (!keys) return;
    for (const [key, sampled] of keys) {
      if (now - sampled < SHADOW_KEY_RETIRE_MS) break;
      keys.delete(key);
    }
    const listed = state.streakKeys?.length ?? 0;
    if (listed !== keys.size && (exact || listed >= 2 * keys.size)) state.streakKeys = (state.streakKeys ?? []).filter(key => keys.has(key));
  };
  const qualifications = opts.qualifications ?? {};
  const populationOf = (view: string) => requiredPopulation(view, opts.populations, opts.populationViews);
  const persist = (key: string, state: ViewShadowState, keys: ShadowKeyChange): void => {
    // A later delta cannot replay a lost append or reset. Reconcile exact membership once after failure.
    if (persistenceFailed.has(key)) retireKeys(key, state, clock.now(), true);
    try { opts.store?.save(key, state, persistenceFailed.has(key) ? undefined : keys); persistenceFailed.delete(key); }
    catch (error) { persistenceFailed.add(key); throw error; }
  };
  const stateOf = (view: string): ViewShadowState => {
    const generation = qualifications[view], key = qualifiedStateKey(view, generation);
    return states.get(key) ?? states.set(key, { ...emptyState(), ...(generation === undefined ? {} : { view, qualificationGeneration: generation }) }).get(key)!;
  };
  /** An archive of `view` under qualification `required`, carrying a well-formed population (W1-T11329); an
   * archive with no qualification generation belongs to no qualification. */
  const archivedPopulationOf = (archived: ViewShadowState, view: string, required: string | undefined): archived is ViewShadowState & { population: ShadowPopulationEvidence } =>
    archived.view === view && required !== undefined && typeof archived.qualificationGeneration === "string" && archived.qualificationGeneration.startsWith(`${required}:retired:`)
    && archived.population !== undefined && populationEvidenceShape(archived.population);
  /** Archived population records of this view's current qualification, newest life first per logical page (W1-T11329). */
  const retiredPages = (view: string, required: string | undefined): Map<string, ShadowPopulationEvidence["pages"][number]> => {
    const byKey = new Map<string, ShadowPopulationEvidence["pages"][number]>();
    if (required === undefined) return byKey;
    for (const archived of states.values()) {
      if (!archivedPopulationOf(archived, view, required)) continue;
      for (const page of archived.population.pages) {
        if (page.samples === 0 || page.lastSampleMs === null) continue;
        const seen = byKey.get(page.logicalKey);
        if (!seen || (seen.lastSampleMs ?? -Infinity) < page.lastSampleMs) byKey.set(page.logicalKey, page);
      }
    }
    return byKey;
  };
  /** The evidence a returning page left with, when it is the same incarnation, left under a day ago, and no real diff landed since. */
  const retiredPageEvidence = (view: string, required: string | undefined, logicalKey: string, incarnation: string, now: number,
    lastRealMs: number | null): ShadowPopulationEvidence["pages"][number] | undefined => {
    const left = retiredPages(view, required).get(logicalKey);
    if (!left || left.incarnation !== incarnation || left.lastSampleMs === null || now - left.lastSampleMs >= DAY_MS) return undefined;
    if (lastRealMs !== null && lastRealMs >= left.lastSampleMs) return undefined;
    return { ...left };
  };
  /** Paged views: current pages younger than a day, and how many of those had lived before (W1-T11329 criterion 2). A page
   * re-appeared when an archived population holds it and a later archived population lacks it: it left and came back. */
  const youngPages = (view: string, state: ViewShadowState, now: number): { pages_young: number; pages_young_reappeared: number } | undefined => {
    if (!state.population) return undefined;
    const lives: Array<{ atMs: number; keys: Set<string> }> = [];
    for (const archived of states.values()) {
      if (!archivedPopulationOf(archived, view, state.qualificationGeneration)) continue;
      const atMs = Math.max(...archived.population.pages.map(page => page.lastSampleMs ?? -Infinity), archived.streakSinceMs ?? -Infinity);
      if (Number.isFinite(atMs)) lives.push({ atMs, keys: new Set(archived.population.pages.map(page => page.logicalKey)) });
    }
    const reappeared = (key: string) => lives.some(held => held.keys.has(key) && lives.some(left => !left.keys.has(key) && left.atMs > held.atMs));
    const young = state.population.pages.filter(page => page.sinceMs === null || now - page.sinceMs < DAY_MS);
    return { pages_young: young.length, pages_young_reappeared: young.filter(page => reappeared(page.logicalKey)).length };
  };
  /** Adds one sample to the view's summary window, and writes the window's row once it spans an hour. */
  const summarize = (view: string, state: ViewShadowState, now: number, sample: { skipped?: boolean; diffs?: ReadonlyArray<{ classification: ShadowClassification }> }): void => {
    const w = state.summary ??= { sinceMs: now, samples: 0, skipped: 0, diffs: noDiffs() };
    if (sample.skipped) w.skipped++;
    else w.samples++;
    for (const d of sample.diffs ?? []) w.diffs[d.classification]++;
    if (now - w.sinceMs < VIEW_SHADOW_SUMMARY_MS) return;
    const { streakSamples, streakSinceMs, lastRealMs, ready } = shadowReadiness(view, state, now, undefined, populationOf(view), projectPageRequirement(opts.projectPages, view));
    opts.log(VIEW_SHADOW_SUMMARY_STEP, { view, ...(state.qualificationGeneration === undefined ? {} : { qualificationGeneration: state.qualificationGeneration }), ...w, streakSamples, streakSinceMs, lastRealMs, ready,
      ...youngPages(view, state, now) });
    state.summary = { sinceMs: now, samples: 0, skipped: 0, diffs: noDiffs() };
  };
  return {
    observeRequests(view, requests) {
      if (!Number.isSafeInteger(requests) || requests < 0) throw new Error("shadow request count must be a nonnegative safe integer");
      if (requests === 0) return;
      const state = stateOf(view);
      state.requests += requests;
      state.firstRequestMs ??= clock.now();
      persist(qualifiedStateKey(view, qualifications[view]), state, { reset: false });
    },
    compare({ view, key, requests, legacy, body, qualificationGeneration }) {
      const now = clock.now();
      const state = stateOf(view);
      state.requests += requests;
      state.firstRequestMs ??= now;
      const viewUnready = unreadySources(body.sources) ?? missedRebuild(legacy, body.sources);
      const required = qualifications[view];
      const requirement = populationOf(view), population = requirement?.population;
      const projects = projectPageRequirement(opts.projectPages, view);
      const project = projects?.pages?.get(key);
      const projectUnready = projects !== undefined && project === undefined ? projects.reason ?? "comparison has no committed registered project page" : undefined;
      const matchedGeneration = population?.generation ?? required;
      const page = population?.pages.find(page => page.key === key);
      const dataMatches = (data: unknown) => isRecord(data) && data.snapshotKey === population?.snapshotKey && data.section === page?.section && isRecord(data.page) && data.page.index === page?.index;
      const populationUnready = requirement === undefined ? undefined : requirement.refusal ?? (state.population !== undefined && !populationEvidenceShape(state.population) ? "persisted current page evidence is malformed"
        : population?.policy !== required ? "current population names another qualification policy"
        : !page || !dataMatches(body.data) || !dataMatches(legacy.data) ? "comparison is not bound to a current exact routing page and snapshot" : undefined);
      const generationUnready = populationUnready ?? (matchedGeneration !== undefined && (qualificationGeneration !== matchedGeneration || legacy.qualificationGeneration !== matchedGeneration)
        ? `current generation ${matchedGeneration} requires both matched producers (legacy ${legacy.qualificationGeneration ?? "unknown"}, body ${qualificationGeneration ?? "unknown"})` : undefined);
      if (generationUnready === undefined) delete state.qualificationRefusal;
      else state.qualificationRefusal = generationUnready;
      const unready = generationUnready ?? projectUnready ?? (legacy.unready !== undefined ? `legacy ${legacy.unready}` : viewUnready === undefined ? undefined : `view ${viewUnready}`);
      const stateKey = qualifiedStateKey(view, required);
      if (unready !== undefined) {
        Object.assign(state, { skipped: (state.skipped ?? 0) + 1, lastSkippedMs: now, lastSkipReason: unready });
        const episode = state.held ??= { sinceMs: now, skipped: 0, reported: false };
        episode.skipped++;
        summarize(view, state, now, { skipped: true });
        if (episode.reported || now - episode.sinceMs < VIEW_SHADOW_HELD_MS) {
          persist(stateKey, state, { reset: false });
        } else {
          // Leave the live episode eligible to report if the counter transaction fails.
          const saved = { ...state, held: { ...episode, reported: true } };
          persist(stateKey, saved, { reset: false });
          states.set(stateKey, saved);
          const alert = { view, sinceMs: episode.sinceMs, skipped: episode.skipped, reason: unready };
          opts.log("view.shadow_held", alert);
          opts.onHeld?.(alert);
        }
        return { view, key, diffs: [], skipped: unready };
      }
      let populationChanged = false;
      if (population && (!state.population || !samePopulation(state.population, population))) {
        const previous = state.population;
        retireKeys(stateKey, state, now, true);
        if (previous || state.samples > 0 || (state.streakKeys?.length ?? 0) > 0) {
          const digest = createHash("sha256").update(JSON.stringify([previous, state.streakSamples, state.streakKeys])).digest("hex");
          const archiveGeneration = `${required}:retired:${digest}`, archiveKey = qualifiedStateKey(view, archiveGeneration);
          const { held: _held, ...evidence } = state;
          const archive = structuredClone({ ...evidence, view, qualificationGeneration: archiveGeneration });
          try { persist(archiveKey, archive, { reset: true, replace: archive.streakKeys ?? [] }); }
          catch (error) { persistenceFailed.add(stateKey); throw error; }
          states.set(archiveKey, archive);
        }
        const old = new Map(previous?.pages.map(page => [page.logicalKey, page]) ?? []);
        state.population = { generation: population.generation, scope: { ...population.scope }, pages: population.pages.map(page => {
          const kept = old.get(page.logicalKey);
          if (kept?.incarnation === page.incarnation) return { ...kept };
          // W1-T11329: a page absent from the previous population that returns with its own incarnation gets back the
          // evidence it measured before it left, unless a real diff landed since or it has been gone a day.
          const returned = kept === undefined ? retiredPageEvidence(view, required, page.logicalKey, page.incarnation, now, state.lastRealMs) : undefined;
          return returned ?? { logicalKey: page.logicalKey, incarnation: page.incarnation, samples: 0, sinceMs: null, lastSampleMs: null };
        }) };
        state.streakKeys = population.pages.map(page => page.logicalKey);
        populationChanged = true;
      }
      state.samples++;
      delete state.held;
      state.streakSinceMs ??= now;
      const raw = diffViewData(legacy.data, body.data).map((d) => {
        const members = legacy.members?.[d.path];
        const sum = legacy.sums?.[d.path];
        const latest = legacy.latest?.[d.path];
        const sortKeys = legacy.sortKeys?.[d.path];
        const from = legacy.from?.[d.path];
        return { ...d, ...(members ? { members } : {}), ...(sum ? { sum } : {}), ...(latest ? { latest } : {}), ...(sortKeys ? { sortKeys } : {}), ...(from ? { from } : {}) };
      });
      const viewAsOf = body.asOf === null ? null : Date.parse(body.asOf);
      const ev = opts.evidence({
        view, key, ids: raw.flatMap((d) => [...d.ids, ...(d.members ? memberEntities(d.members) : []), ...(d.sum ? sumEntities(d.sum) : []),
          ...(d.latest ? [d.latest.legacy, d.latest.view].flatMap((row) => (row === null ? [] : [entityOf(row)])) : [])]), legacyAsOfMs: legacy.asOfMs, viewAsOfMs: Number.isFinite(viewAsOf) ? viewAsOf : null,
        ...(legacy.horizonMs !== undefined ? { legacyHorizonMs: legacy.horizonMs } : {}), ...(legacy.duplicates ? { duplicates: legacy.duplicates } : {}),
        ...(legacy.rows ? { legacyRows: legacy.rows } : {}), ...(legacy.orderRows ? { orderRows: legacy.orderRows } : {}),
      });
      const judged = raw.filter((d) => !legacy.derived?.[d.path])
        .map((d) => ({ path: d.path, ...(unpairedRead(d.path, legacy.paired, body.sources) ?? unreadReading(d.path, legacy, body) ?? readBefore(d, legacy, body) ?? classifyShadowDiff(d, ev)) }));
      const diffs = raw.map((d) => {
        const inputs = legacy.derived?.[d.path];
        return inputs ? { path: d.path, ...classifyDerived(inputs, judged) } : judged.find((j) => j.path === d.path)!;
      });
      for (const d of diffs) state.diffs[d.classification]++;
      const reset = diffs.some((d) => d.classification === "real");
      if (reset) {
        Object.assign(state, { streakSamples: 0, streakSinceMs: now, lastRealMs: now, hourly: undefined, streakKeys: population?.pages.map(page => page.logicalKey) ?? [] });
        delete state.projects;
        streakKeys.delete(stateKey);
        if (state.population) for (const page of state.population.pages) Object.assign(page, { samples: 0, sinceMs: null, lastSampleMs: null });
      } else if (population && page && state.population) {
        const own = state.population.pages.find(own => own.logicalKey === page.logicalKey && own.incarnation === page.incarnation)!;
        if (own.lastSampleMs === null || now - own.lastSampleMs >= VIEW_SHADOW_SAMPLE_MS) {
          own.sinceMs ??= now; own.lastSampleMs = now; own.samples++; state.streakSamples++;
        }
      } else {
        const keys = keysOf(stateKey, state, now);
        if (!keys.has(key)) (state.streakKeys ??= []).push(key);
        keys.delete(key); keys.set(key, now);
        retireKeys(stateKey, state, now);
        state.streakSamples++;
        state.hourly = countHour(state.hourly, now, keys.size);
        if (project !== undefined && projects?.pages) {
          const pages = [...projects.pages.values()];
          const current = new Set(pages);
          const previous = Object.hasOwn(state.projects ?? {}, project) ? state.projects![project] : undefined;
          state.projects = {
            ...Object.fromEntries(Object.entries(state.projects ?? {}).filter(([name]) => current.has(name))),
            [project]: {
              samples: (previous?.samples ?? 0) + 1,
              sinceMs: previous?.sinceMs ?? now,
              hourly: countHour(previous?.hourly, now, pages.filter(name => name === project).length),
            },
          };
        }
      }
      if (diffs.some((d) => d.classification === "real")) {
        const classes = Object.fromEntries(SHADOW_CLASSIFICATIONS.map((c) => [c, diffs.filter((d) => d.classification === c).length]));
        const sides = (path: string): { legacy: string; view: string } => {
          const d = raw.find((r) => r.path === path)!;
          return { legacy: excerpt(d.legacy), view: excerpt(d.view) };
        };
        opts.log(VIEW_SHADOW_DIFF_STEP, { view, key, ...(required === undefined ? {} : { qualificationGeneration: required }), classes, ...(legacy.inputs ? { inputs: legacy.inputs } : {}), ...(legacy.paired ? { paired: legacy.paired } : {}), diffs: diffs.map((d) => (d.classification === "real" ? { ...d, ...sides(d.path) } : d)) });
      }
      summarize(view, state, now, { diffs });
      persist(stateKey, state, population ? { reset: reset || populationChanged, ...(reset || populationChanged ? { replace: state.population!.pages.map(page => page.logicalKey) } : {}) } : { reset, ...(reset ? {} : { add: key, atMs: now }) });
      return { view, key, diffs };
    },
    readiness: () => {
      const now = clock.now();
      // Only the sampled-key rule retires a key for inactivity. Project readiness uses committed keys.
      for (const [key, state] of states) retireKeys(key, state, now);
      return activeReadiness(new Map([...states].map(([key, state]) => [key, persistenceFailed.has(key)
        ? { ...state, qualificationRefusal: "shadow persistence failed; current counters are not committed" } : state])), qualifications, now,
      new Map([...streakKeys].map(([key, keys]) => [key, keys.size])), populationOf, opts.projectPages);
    },
    close: () => opts.store?.close?.(),
  };
}

/** Offers one view key to the comparator; a `synthetic` offer is the shadow driver's and is no request. */
export type ShadowSample = (view: string, key: string, params: URLSearchParams, synthetic?: boolean) => void;
/** Undefined key means unverified evidence: retain traffic, without caching arbitrary raw cursor keys. */
export interface ShadowSampleIdentity { key?: string; sharedRequests: true }

/**
 * Serve's side: counts every shadow request and passes on at most one per {@link VIEW_SHADOW_SAMPLE_MS}
 * per view key, on a deferred turn after the response finished, with the request count it stands for.
 */
export function createShadowSampler(opts: {
  clock?: Clock;
  sampleMs?: number;
  defer?: (run: () => void) => void;
  identity?: (view: string, key: string) => ShadowSampleIdentity | undefined;
  send: (sample: { view: string; key: string; params: URLSearchParams; requests: number }) => void;
}): ShadowSample {
  const clock = opts.clock ?? systemClock;
  const defer = opts.defer ?? ((run: () => void) => void setImmediate(run));
  const last = new Map<string, number>();
  const pending = new Map<string, number>();
  const viewPending = new Map<string, number>();
  return (view, key, params, synthetic = false) => {
    const identity = opts.identity?.(view, key);
    if (identity?.sharedRequests) {
      viewPending.set(view, (viewPending.get(view) ?? 0) + (synthetic ? 0 : 1));
      if (identity.key === undefined) return;
      const id = `${view}\u0000qualified:${identity.key}`, now = clock.now();
      if (now - (last.get(id) ?? Number.NEGATIVE_INFINITY) < (opts.sampleMs ?? VIEW_SHADOW_SAMPLE_MS)) return;
      last.set(id, now);
      const requests = viewPending.get(view) ?? 0;
      viewPending.set(view, 0);
      defer(() => opts.send({ view, key, params, requests }));
      return;
    }
    const id = `${view}\u0000${key}`;
    const requests = (pending.get(id) ?? 0) + (synthetic ? 0 : 1);
    const now = clock.now();
    if (now - (last.get(id) ?? Number.NEGATIVE_INFINITY) < (opts.sampleMs ?? VIEW_SHADOW_SAMPLE_MS)) return void pending.set(id, requests);
    last.set(id, now);
    pending.set(id, 0);
    defer(() => opts.send({ view, key, params, requests }));
  };
}

/** One sampled request as serve posts it to the worker; `legacy` is absent when the worker computes that side. */
export interface ShadowRequest {
  view: string;
  key: string;
  requests: number;
  legacy?: ShadowLegacy;
  /** The heavy unit's matched inputs, returned to the one fast-lane comparator without changing its sample count. */
  paired?: { body: ViewBody; legacy: ShadowLegacy; qualificationGeneration?: string };
}

/** Legacy bodies serve's main thread already knows how to compute, rendered for a sampled request. */
export function legacyViewSampler(opts: { legacy: readonly ViewDefinition[]; post: (request: ShadowRequest) => void; clock?: Clock; defer?: (run: () => void) => void; identity?: (view: string, key: string) => ShadowSampleIdentity | undefined }): ShadowSample {
  const clock = opts.clock ?? systemClock;
  const legacy = new Map(opts.legacy.map((view) => [view.name, view]));
  // Legacy's last read of each key whose view asks for it.
  const lastRead = new Map<string, { data: unknown; readAtMs: number; earlierReadAtMs?: number }>();
  return createShadowSampler({
    clock, ...(opts.defer ? { defer: opts.defer } : {}), ...(opts.identity ? { identity: opts.identity } : {}),
    send: ({ view, key, params, requests }) => {
      const definition = legacy.get(view);
      // The comparator reads only the body, so the legacy side never pays for an entity tag (W1-T11328).
      const rendered = definition ? computeViewBody(definition, clock, params) : undefined;
      if (rendered === undefined || "error" in rendered) return opts.post({ view, key, requests });
      const asOf = rendered.body.asOf === null ? Number.NaN : Date.parse(rendered.body.asOf);
      const unready = unreadySources(rendered.body.sources);
      const paired = pairedReads(definition!.shadowSources, rendered.body.sources);
      const readings = definition!.shadowReadings ? { readings: definition!.shadowReadings, readAtMs: Date.parse(rendered.body.generatedAt) } : {};
      const viewReadAt = definition!.shadowPrevious, readAtMs = Date.parse(rendered.body.generatedAt), stamp = `${view}\u0000${key}`;
      const before = viewReadAt === undefined ? undefined : lastRead.get(stamp);
      const previous = before && viewReadAt !== undefined ? { readAtMs, previous: { ...before, viewReadAt } } : {};
      if (viewReadAt !== undefined && !unready) lastRead.set(stamp, { data: rendered.body.data, readAtMs, ...(before ? { earlierReadAtMs: before.readAtMs } : {}) });
      opts.post({ view, key, requests, legacy: { data: rendered.body.data, asOfMs: Number.isFinite(asOf) ? asOf : clock.now(), ...(unready ? { unready } : {}), ...(paired ? { paired } : {}), ...readings, ...previous } });
    },
  });
}

/**
 * The view routes' options with the shadow sampler attached when serve runs a read-model worker. The
 * handle's shadow driver offers the same sampler every shadowed key on a cadence, so readiness accrues
 * with no console traffic; the per-key throttle is shared, so the driver never adds to its bound.
 */
export function withViewShadow(handle: { shadow(request: ShadowRequest): void; driveShadow?(sample: ShadowSample): void; shadowIdentity?(view: string, key: string): ShadowSampleIdentity | undefined } | undefined, opts: ReadModelViewRoutesOptions): ReadModelViewRoutesOptions {
  if (!handle) return opts;
  const shadow = legacyViewSampler({ legacy: opts.legacy, post: (request) => handle.shadow(request), identity: (view, key) => handle.shadowIdentity?.(view, key), ...(opts.clock ? { clock: opts.clock } : {}) });
  handle.driveShadow?.(shadow);
  return { ...opts, shadow };
}
