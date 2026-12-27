/**
 * W1-T19199 — the `changes` view: what merged in each repository over the last days, for a person who wants to know in a
 * minute what changed and then drill into one repository, one day and one change.
 *
 * TWO KINDS OF KEY. `""` is the overview: per repository, merges per hour by kind and area, titles that read
 * plainly, repairs of an earlier merge, and changes whose author wrote that something was not checked. `day=<YYYY-MM-DD>&instance=<i>` is every merge of one repository in
 * one UTC day. A finished day's body no longer moves, so a merge re-posts today's body and the overview, not the week.
 *
 * SORTED BY RULE, from the pull request's own title and text ({@link changeKind}): no model, no GitHub read, no ledger
 * read. `summary` quotes the author's first sentences, or else the first promise the pull request made; `from` says which.
 * WRITTEN TEXT (W1-T19254): a small model writes one short text per finished day and repository (changes-summary.ts, stored by
 * that repository's own daemon). This view hands on the stored text and calls no model. A finished day with merges and no
 * usable text says why, so a reader can tell "not written yet" from "nothing to write about".
 *
 * MERGED ONLY: the view does not know whether a change is live or works, and says neither.
 *
 * SMALL AT ITS PEAK. The saved board file is passed over in chunks and only the rows of the kept days are parsed
 * ({@link readRecentMergedRows}); of those the view keeps the fields below, never a whole text.
 *
 * IMPORTS NO VIEW MODULE: serve reads this file, so a type taken from views.ts would add it to serve's import cycle.
 *
 * INVARIANT inputs-not-clock: a body is rebuilt when a repository's saved rows change or the UTC day turns, or a
 * stored text changes. A new text reads its own file again, never the saved rows. The time the
 * rows were last seen is each source's `asOf`, judged by serve per request, so an old or missing file shows as such.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readRecentMergedRows, recentMergedRowsIdentity, recentMergedRowsObservedAt, type RecentMergedRows } from "./board-snapshot-cache.js";
import { fixedClock } from "./clock.js";

export const CHANGES_VIEW_NAME = "changes";
export const CHANGES_VIEW_VERSION = 1;
/** Whole UTC days kept before today: a rolling seven days in any time zone reads complete days. */
export const CHANGES_DAYS_BACK = 7;
/** PRIMARY CONTROL: rows of each short list in the overview; every row is in its day's body. */
export const CHANGES_OVERVIEW_ROWS = 12;
/** PRIMARY CONTROL: plain titles kept per repository and half UTC day, so that any stretch of the week has some. */
export const CHANGES_PLAIN_TITLES = 4;
const HALF_DAY_MS = 43_200_000;
/** PRIMARY CONTROL: characters of a quoted summary or note. */
export const CHANGES_QUOTE_CHARS = 240;
const DAY_MS = 86_400_000;

export type ChangeKind = "change" | "upkeep" | "plan" | "dependencies";

export interface ChangeRow {
  number: number;
  title: string;
  kind: ChangeKind;
  /** The title's own scope, `review` in `fix(review): ...`; absent when the title names none. */
  area?: string;
  taskId?: string;
  mergedAt: string;
  author?: string;
  /** Quoted from the pull request: its opening sentences (`text`), or the first thing it promised (`promise`). */
  summary?: { from: "text" | "promise"; text: string };
  /** The title without its head, task id and cut end, when what is left reads without knowing the code ({@link plainTitle}). */
  plainTitle?: string;
  /** The earlier pull request of this repository whose effect this one repairs or takes back, by its own account. */
  repairs?: number;
  /** The author's own sentences that say something was not checked, at most two. */
  unchecked?: string[];
}

export interface ChangeHour {
  /** The UTC hour, `2026-12-26T17`. */
  hour: string;
  kinds: Partial<Record<ChangeKind, number>>;
  /** Changes (kind `change` only) per area the titles name, and how many name none. */
  areas?: Record<string, number>;
  noArea?: number;
}

export type PlainChange = Required<Pick<ChangeRow, "number" | "plainTitle" | "mergedAt">> & Pick<ChangeRow, "area">;

export type RepositoryChanges = { instance: string; repository: string } & (
  | { state: "ok"; hours: ChangeHour[]; plain: PlainChange[]; repairs: ChangeRow[]; unchecked: ChangeRow[]; written?: WrittenHeadline[] }
  | { state: "unavailable"; reason: string });

export interface SummaryTheme { title: string; what: string; prs: number[]; impact: "noticeable" | "internal" }
export interface SummaryCheck { do: string; why: string; prs: number[] }

/** What is stored for one finished day. `waiting`: nothing yet. `nothing`: only upkeep, dependency updates or plan records merged. `failed`: the calls
 *  gave no usable text, or cost too much. `unreadable`: a file is there and does not hold a whole text, for the reason named. */
export type WrittenDay =
  | { state: "waiting" | "nothing" | "failed" }
  | { state: "unreadable"; reason: string }
  | { state: "written"; headline: string; themes: SummaryTheme[]; check: SummaryCheck[]; cited: number; changes: number };
/** The overview's part of a day's text. `cited` of the day's `changes` are named by the text. */
export type WrittenHeadline = { day: string } & (
  | Exclude<WrittenDay, { state: "written" }>
  | { state: "written"; headline: string; cited: number; changes: number });

export const summaryDirectory = (stateDir: string): string => join(stateDir, "changes-summary");
export const summaryDayPath = (stateDir: string, day: string): string => join(summaryDirectory(stateDir), `${day}.json`);

const NOT_WRITTEN: Readonly<Record<string, "waiting" | "nothing" | "failed">> = { not_ready: "waiting", trying: "waiting", no_changes: "nothing", failed: "failed", over_limit: "failed" };

const NOT_WHOLE = { state: "unreadable", reason: "the stored text is not whole" } as const;

/** The stored text of `day`, for a reader. A text whose shape is not whole is `unreadable`, never shown in part. */
export function writtenDay(stateDir: string, day: string): WrittenDay {
  let text: string;
  try {
    text = readFileSync(summaryDayPath(stateDir, day), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? { state: "waiting" } : { state: "unreadable", reason: `the stored text cannot be read (${code})` };
  }
  try {
    const { day: about, state, summary, input } = JSON.parse(text);
    if (about !== day) return { state: "unreadable", reason: "the stored text is about another day" };
    if (state !== "written") return NOT_WRITTEN[state] ? { state: NOT_WRITTEN[state] } : { state: "unreadable", reason: "the stored state is not known" };
    const said = (value: unknown): value is string => typeof value === "string" && value !== "";
    const cites = (prs: unknown): prs is number[] => Array.isArray(prs) && prs.length > 0 && prs.every((number) => Number.isSafeInteger(number) && number > 0);
    const themes: SummaryTheme[] = summary.themes.map(({ title, what, prs, impact }: SummaryTheme) => ({ title, what, prs, impact }));
    const check: SummaryCheck[] = summary.check.map(({ do: act, why, prs }: SummaryCheck) => ({ do: act, why, prs }));
    const whole = said(summary.headline) && themes.length > 0 && themes.every((t) => said(t.title) && said(t.what) && cites(t.prs) && (t.impact === "noticeable" || t.impact === "internal"))
      && check.every((c) => said(c.do) && said(c.why) && cites(c.prs));
    const changes = input.listed.length + input.leftOut;
    if (!whole || !Number.isSafeInteger(changes)) return NOT_WHOLE;
    return { state: "written", headline: summary.headline, themes, check, cited: new Set([...themes, ...check].flatMap(({ prs }) => prs)).size, changes };
  } catch {
    // Text that is no JSON and a missing part are one case to a reader: the writer stores each file in one step.
    return NOT_WHOLE;
  }
}

/** Changes when a stored day does; `0` is no file, and a file that cannot be looked at is asked for again by the reader. */
function writtenIdentity(stateDir: string, day: string): string {
  try {
    const file = statSync(summaryDayPath(stateDir, day), { throwIfNoEntry: false });
    return file ? `${file.mtimeMs}:${file.size}` : "0";
  } catch (error) {
    // The code differs from every file's identity, so the reader looks again and names the reason itself.
    return String((error as NodeJS.ErrnoException).code);
  }
}

export interface ChangesOverview { from: string; repositories: RepositoryChanges[] }
export interface ChangesDay { instance: string; repository: string; day: string; changes: ChangeRow[]; written?: WrittenDay }
export type ChangesViewData = ChangesOverview | ChangesDay;

/** The conventional head of a title: `type(scope)!: rest`. */
const TITLE_HEAD = /^([a-z]+)(?:\(([^)]+)\))?!?:\s*/i;
const UPKEEP_TYPES = new Set(["ci", "test", "docs", "chore", "build", "refactor", "style"]);
/** Scopes that name how a repository is built or checked, whatever the type before them: `fix(vercel)`, `perf(ci)`. */
const UPKEEP_SCOPES = new Set(["ci", "vercel", "test", "docs"]);
/** A title that files a task record: `feat: file W1-T18863, ...`. */
const FILES_A_TASK = /^files? [A-Z][A-Z0-9]*-T\d+/i;
/** Titles the fleet's own gardeners write for work on the code's upkeep. */
const UPKEEP_TITLES = /uncovered recurring symptom|compress the \d+ comment lines/i;

/** Which of four groups a merged pull request belongs to, by its author and title alone. */
export function changeKind(title: string, author?: string): ChangeKind {
  if (/^(?:dependabot|renovate)\b/i.test(author ?? "")) return "dependencies";
  const [, type = "", scope = ""] = TITLE_HEAD.exec(title) ?? [];
  if (/^plan$/i.test(type) || /^plan$/i.test(scope) || FILES_A_TASK.test(title.replace(TITLE_HEAD, ""))) return "plan";
  if (/^deps(?:-dev)?$/i.test(scope)) return "dependencies";
  return UPKEEP_TYPES.has(type.toLowerCase()) || UPKEEP_SCOPES.has(scope.toLowerCase()) || UPKEEP_TITLES.test(title) ? "upkeep" : "change";
}

/** What a code name looks like: punctuation of code, a task id, a pull request number, a file name, a date or camelCase. */
const CODE_NAME = /[`_/\\{}<>=()[\]:]|--|#\d|\b[A-Za-z][A-Za-z0-9]*-[Tt]\d|\.[a-z]{2,4}\b|[a-z][A-Z]|\d{4}-\d{2}-\d{2}/;

/** The part of a title a person can read without knowing the code, or nothing. A cut title keeps its whole clauses. */
export function plainTitle(title: string): string | undefined {
  let rest = title.replace(TITLE_HEAD, "").replace(/(?:\s*\((?:#\d+|[A-Z][A-Z0-9]*-T\d+)\))+$/, "").replace(/^(?:[a-z][a-z ]{0,20}:\s+)+/i, "").trim();
  if (/(?:…|\.\.\.)$/.test(rest)) {
    rest = rest.slice(0, Math.max(0, rest.lastIndexOf(",")));
    // What is left of a cut sentence that opened with a condition, or is short, says nothing by itself.
    if (/^(?:when|if|after|on an?)\b/i.test(rest) || rest.split(" ").length < 7) return undefined;
  }
  return rest.length <= 90 && rest.split(" ").length >= 4 && !CODE_NAME.test(rest) ? rest : undefined;
}

/** Plain words of one stretch of Markdown, on one line. */
function plain(text: string): string {
  return text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/(?:pull|issues)\/(\d+)/g, "#$1").replace(/[*`]+/g, "").replace(/^\s*(?:[-+>]\s+)?(?:\[[ x]\]\s+)?/i, "").replace(/\s+/g, " ").trim().replace(/:$/, ".");
}

/** At most {@link CHANGES_QUOTE_CHARS} characters, cut after a sentence when one ends in the second half, else after a word. */
function quote(text: string): string {
  if (text.length <= CHANGES_QUOTE_CHARS) return text;
  const head = text.slice(0, CHANGES_QUOTE_CHARS - 1);
  const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("? "), head.lastIndexOf("! "));
  if (sentence >= CHANGES_QUOTE_CHARS / 2) return head.slice(0, sentence + 1);
  const word = head.lastIndexOf(" ");
  return `${(word > 0 ? head.slice(0, word) : head).replace(/[,;:]$/, "")}…`;
}

const NOT_CHECKED = /\bnot (?:yet |been )?(?:checked|tested|measured|verified|tried)\b|^nobody has (?:yet )?(?:checked|tested|tried|listened|played)\b/i;
/** Sections after the author's account of the change: proofs, decisions and trailers. */
const AFTER_ACCOUNT = /^(?:#+\s*)?(?:Acceptance|Decisions|Checklist)\b.*$/im;

/** The text without its HTML comments. One that is never closed hides the rest, as it does on GitHub. */
function withoutComments(text: string): string {
  return text.split("<!--").map((part, at) => (at === 0 ? part : part.includes("-->") ? part.slice(part.indexOf("-->") + 3) : "")).join("");
}

/** What a pull request's own text says: a short summary, and what its author wrote was not checked. */
export function changeText(body: string): Pick<ChangeRow, "summary" | "unchecked" | "taskId"> {
  const text = withoutComments(body.replace(/\r/g, ""));
  const taskId = /^Remudero-Task:\s*(\S+)\s*$/m.exec(text)?.[1];
  const prose = (part: string): string[] => part.split(/\n\s*\n/).map((block) => block.split("\n")
    .filter((line) => !/^\s*(?:#|\||```|_Requested by|Remudero-|https?:|🤖)/.test(line)).join("\n").trim()).filter((block) => block !== "");
  const opening = prose(text.split(AFTER_ACCOUNT)[0])[0];
  const promise = /^\s*-\s+(?!invariant:)(?:claim:\s*)?(.+)$/im.exec(/^(?:#+\s*)?Acceptance\b[^\n]*\n([\s\S]*)$/im.exec(text)?.[1] ?? "")?.[1];
  const summary = opening ? { from: "text" as const, text: quote(plain(opening)) }
    : promise ? { from: "promise" as const, text: quote(plain(promise.split(" | ")[0].replace(/^"|"$/g, ""))) } : undefined;
  // A proof line quotes what a test checks, so only prose counts.
  const unchecked = prose(text.replace(/^.*(?: \| (?:unit test|grep):|claim:|proof:).*$/gim, "")).flatMap((block) => block.split(/\n(?=\s*[-*]\s)|(?<=[.!?])\s+/))
    .map(plain).filter((sentence) => NOT_CHECKED.test(sentence)).slice(0, 2).map(quote);
  return { ...(taskId && !/^PR-\d+$/.test(taskId) ? { taskId } : {}), ...(summary?.text ? { summary } : {}), ...(unchecked.length > 0 ? { unchecked } : {}) };
}

/** "Since #N ..." in a fix, or "Reverts #N": the earlier pull request of `repository` that this one names as the cause. */
export function repairedChange(row: Pick<SavedRow, "number" | "title" | "body">, repository: string): number | undefined {
  const back = /^revert\b/i.test(row.title);
  if (!back && !/^fix\b/i.test(row.title)) return undefined;
  const account = withoutComments(row.body).split(AFTER_ACCOUNT)[0].replaceAll(`https://github.com/${repository}/pull/`, "#").replaceAll(`${repository}#`, "#");
  const named = Number((back ? /\breverts?\b[^.\n]{0,60}?(?<![\w/])#(\d+)/i : /\bsince\b[^.\n]{0,60}?(?<![\w/])#(\d+)/i).exec(account)?.[1]);
  return named > 0 && named < row.number ? named : undefined;
}

type SavedRow = Extract<RecentMergedRows, { ok: true }>["rows"][number];

export function changeRow(row: Pick<SavedRow, "number" | "title" | "body" | "mergedAt" | "authorLogin">, repository = ""): ChangeRow {
  const kind = changeKind(row.title, row.authorLogin);
  const area = TITLE_HEAD.exec(row.title)?.[2];
  const [short, repairs] = [kind === "change" ? plainTitle(row.title) : undefined, repairedChange(row, repository)];
  const made: ChangeRow = { number: row.number, title: row.title, kind, ...(area ? { area } : {}), mergedAt: row.mergedAt!,
    ...(row.authorLogin ? { author: row.authorLogin } : {}), ...(short ? { plainTitle: short } : {}), ...(repairs ? { repairs } : {}), ...changeText(row.body) };
  // A field cut from the text is a slice that keeps the whole text in memory; a round trip through JSON is a copy of its own.
  return JSON.parse(JSON.stringify(made)) as ChangeRow;
}

function hoursOf(changes: readonly ChangeRow[]): ChangeHour[] {
  const hours = new Map<string, ChangeHour>();
  for (const change of changes) {
    const hour = change.mergedAt.slice(0, 13);
    const at = hours.get(hour) ?? { hour, kinds: {} };
    hours.set(hour, at);
    at.kinds[change.kind] = (at.kinds[change.kind] ?? 0) + 1;
    if (change.kind !== "change") continue;
    if (change.area) (at.areas ??= {})[change.area] = (at.areas[change.area] ?? 0) + 1;
    else at.noArea = (at.noArea ?? 0) + 1;
  }
  return [...hours.values()];
}

/** Of each half UTC day, the newest plain title of every area first, then the next newest, up to {@link CHANGES_PLAIN_TITLES}. */
function plainOf(changes: readonly ChangeRow[]): PlainChange[] {
  const halves = new Map<number, ChangeRow[]>();
  for (const change of changes) {
    if (!change.plainTitle) continue;
    const half = Math.floor(Date.parse(change.mergedAt) / HALF_DAY_MS);
    halves.set(half, [...(halves.get(half) ?? []), change]);
  }
  return [...halves.values()].flatMap((rows) => {
    const first = rows.filter((row, at) => rows.findIndex(({ area }) => area === row.area) === at);
    const kept = new Set([...new Set([...first, ...rows])].slice(0, CHANGES_PLAIN_TITLES));
    return rows.filter((row) => kept.has(row)).map(({ number, plainTitle: said, area, mergedAt }) => ({ number, plainTitle: said!, ...(area ? { area } : {}), mergedAt }));
  });
}

/** `ledgerDir` is the instance's state directory, where its daemon stores the written days. */
export interface ChangesInstance { name: string; boardRoot?: string; repo?: string; ledgerDir?: string }
/** A source as this view posts it; serve adds the kind, the instance and the bound when it judges it per request. */
export interface ChangesSource { name: string; asOf: string | null; state: "fresh" | "unavailable"; reason?: string }
type Bodies = Array<{ key: string; data: ChangesViewData; sources: ChangesSource[] }>;
interface Held { identity: string; content?: Extract<RecentMergedRows, { ok: true }>["content"]; savedAt?: string; entry: RepositoryChanges; days: ChangesDay[]; texts?: { identity: string; entry: RepositoryChanges; days: ChangesDay[] } }

export const changesDayKey = (instance: string, day: string): string => `day=${encodeURIComponent(day)}&instance=${encodeURIComponent(instance)}`;

export function createChangesView(opts: { instances: readonly ChangesInstance[] }): {
  name: string;
  version: number;
  inputsFingerprint(ctx: { now: number }): string;
  materialize(ctx: { now: number }): Bodies;
  /** Test seam: how many saved files were passed over. */
  reads(): number;
} {
  const targets = opts.instances.flatMap(({ name, boardRoot, repo, ledgerDir }) => {
    const [owner, short] = repo?.split("/") ?? [];
    return boardRoot && owner && short ? [{ instance: name, root: boardRoot, owner, short, repository: repo!, stateDir: ledgerDir }] : [];
  });
  const held = new Map<string, Held>();
  let reads = 0;
  let overview: ChangesOverview | undefined;
  const fromOf = (now: number): string => fixedClock(Math.floor(now / DAY_MS) * DAY_MS - CHANGES_DAYS_BACK * DAY_MS).iso();

  const read = (target: (typeof targets)[number], from: string, identity: string): Held => {
    reads += 1;
    const { instance, repository } = target;
    const saved = readRecentMergedRows(target.root, target.owner, target.short, from);
    if (!saved.ok) return { identity, entry: { instance, repository, state: "unavailable", reason: saved.reason }, days: [] };
    const changes = saved.rows.map((row) => changeRow(row, repository)).sort((a, b) => (a.mergedAt < b.mergedAt ? 1 : a.mergedAt > b.mergedAt ? -1 : b.number - a.number));
    const byDay = new Map<string, ChangeRow[]>();
    for (const change of changes) byDay.set(change.mergedAt.slice(0, 10), [...(byDay.get(change.mergedAt.slice(0, 10)) ?? []), change]);
    return {
      identity, content: saved.content, savedAt: saved.savedAt,
      entry: { instance, repository, state: "ok", hours: hoursOf(changes),
        plain: plainOf(changes),
        repairs: changes.filter((change) => change.repairs).slice(0, CHANGES_OVERVIEW_ROWS),
        unchecked: changes.filter((change) => change.unchecked).slice(0, CHANGES_OVERVIEW_ROWS) },
      days: [...byDay].map(([day, rows]) => ({ instance, repository, day, changes: rows })),
    };
  };

  const finishedDays = (now: number): string[] => Array.from({ length: CHANGES_DAYS_BACK }, (_, at) => fixedClock(now - (at + 1) * DAY_MS).iso().slice(0, 10));
  const textsIdentity = (stateDir: string | undefined, now: number): string => (stateDir ? finishedDays(now).map((day) => `${day}=${writtenIdentity(stateDir, day)}`).join(" ") : "");

  /** The slot's bodies with the stored text of each finished day that has a merge. */
  const withTexts = ({ entry, days }: Held, stateDir: string | undefined, now: number, identity: string): NonNullable<Held["texts"]> => {
    if (!stateDir || entry.state !== "ok") return { identity, entry, days };
    const finished = new Set(finishedDays(now));
    const made = days.map((day) => (finished.has(day.day) ? { ...day, written: writtenDay(stateDir, day.day) } : day));
    const written = made.flatMap(({ day, written: text }): WrittenHeadline[] => !text ? []
      : [text.state === "written" ? { day, state: text.state, headline: text.headline, cited: text.cited, changes: text.changes } : { day, ...text }]);
    return { identity, entry: { ...entry, written }, days: made };
  };

  return {
    name: CHANGES_VIEW_NAME,
    version: CHANGES_VIEW_VERSION,
    reads: () => reads,
    inputsFingerprint: ({ now }) => JSON.stringify([fromOf(now), targets.map((t) => [recentMergedRowsIdentity(t.root, t.owner, t.short), textsIdentity(t.stateDir, now)])]),
    materialize: ({ now }) => {
      const from = fromOf(now);
      let moved = overview?.from !== from;
      const slots = targets.map((target) => {
        const identity = `${from} ${recentMergedRowsIdentity(target.root, target.owner, target.short).rows}`;
        let slot = held.get(target.instance);
        if (slot?.identity !== identity) {
          held.set(target.instance, (slot = read(target, from, identity)));
          moved = true;
        }
        const written = textsIdentity(target.stateDir, now);
        if (slot.texts?.identity !== written) {
          slot.texts = withTexts(slot, target.stateDir, now, written);
          moved = true;
        }
        const asOf = slot.content ? recentMergedRowsObservedAt(target.root, target.owner, target.short, slot.content) ?? slot.savedAt ?? null : null;
        const source: ChangesSource = { name: `github:${target.instance}`, asOf,
          ...(slot.entry.state === "ok" ? { state: "fresh" as const } : { state: "unavailable" as const, reason: slot.entry.reason }) };
        return { shown: slot.texts, source };
      });
      if (moved || !overview) overview = { from, repositories: slots.map(({ shown }) => shown.entry) };
      return [
        { key: "", data: overview, sources: slots.map(({ source }) => source) },
        ...slots.flatMap(({ shown, source }) => shown.days.map((day) => ({ key: changesDayKey(day.instance, day.day), data: day, sources: [source] }))),
      ];
    },
  };
}

/** Serve's request check for `GET /v1/views/changes`: no parameter for the overview, or `day` with `instance`. A day without a merge has no body. */
export function validateChangesRequest(params: URLSearchParams, source?: { body(view: string, key?: string): unknown }): { status: number; error: string; detail: string } | undefined {
  const names = [...params.keys()].sort().join(",");
  if (names === "") return undefined;
  if (names !== "day,instance" || !/^\d{4}-\d{2}-\d{2}$/.test(params.get("day")!)) {
    return { status: 400, error: "invalid_request", detail: "the changes view takes no parameter, or ?day=YYYY-MM-DD&instance=<name>" };
  }
  if (source?.body(CHANGES_VIEW_NAME, "") && !source.body(CHANGES_VIEW_NAME, changesDayKey(params.get("instance")!, params.get("day")!))) {
    return { status: 404, error: "no_changes", detail: "no merge is kept for that repository and day" };
  }
  return undefined;
}
