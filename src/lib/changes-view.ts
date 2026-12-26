/**
 * W1-T19199 — the `changes` view: what merged in each repository over the last days, for a person who wants to know in a
 * minute what changed and then drill into one repository, one day and one change.
 *
 * TWO KINDS OF KEY. `""` is the overview: per repository, merges per hour by kind and area, the newest changes, and those
 * whose author wrote that something was not checked. `day=<YYYY-MM-DD>&instance=<i>` is every merge of one repository in
 * one UTC day. A finished day's body no longer moves, so a merge re-posts today's body and the overview, not the week.
 *
 * SORTED BY RULE, from the pull request's own title and text ({@link changeKind}): no model, no GitHub read, no ledger
 * read. `summary` quotes the author's first sentences, or else the first promise the pull request made; `from` says which.
 * MERGED ONLY: the view does not know whether a change is live or works, and says neither.
 *
 * SMALL AT ITS PEAK. The saved board file is passed over in chunks and only the rows of the kept days are parsed
 * ({@link readRecentMergedRows}); of those the view keeps the fields below, never a whole text.
 *
 * INVARIANT inputs-not-clock: a body is rebuilt when a repository's saved rows change or the UTC day turns. The time the
 * rows were last seen is each source's `asOf`, judged by serve per request, so an old or missing file shows as such.
 */
import { readRecentMergedRows, recentMergedRowsIdentity, recentMergedRowsObservedAt, type RecentMergedRows } from "./board-snapshot-cache.js";
import { fixedClock } from "./clock.js";
import { describeSource } from "./view-freshness.js";
import { viewKey, type ViewBodySource, type ViewRequestFailure, type ViewSource } from "./views.js";

export const CHANGES_VIEW_NAME = "changes";
export const CHANGES_VIEW_VERSION = 1;
/** Whole UTC days kept before today: a rolling seven days in any time zone reads complete days. */
export const CHANGES_DAYS_BACK = 7;
/** PRIMARY CONTROL: rows of each short list in the overview; every row is in its day's body. */
export const CHANGES_OVERVIEW_ROWS = 12;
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

export type RepositoryChanges = { instance: string; repository: string } & (
  | { state: "ok"; hours: ChangeHour[]; newest: ChangeRow[]; unchecked: ChangeRow[] }
  | { state: "unavailable"; reason: string });

export interface ChangesOverview { from: string; repositories: RepositoryChanges[] }
export interface ChangesDay { instance: string; repository: string; day: string; changes: ChangeRow[] }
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

/** What a pull request's own text says: a short summary, and what its author wrote was not checked. */
export function changeText(body: string): Pick<ChangeRow, "summary" | "unchecked" | "taskId"> {
  const text = body.replace(/\r/g, "").replace(/<!--[\s\S]*?-->/g, "");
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

type SavedRow = Extract<RecentMergedRows, { ok: true }>["rows"][number];

export function changeRow(row: Pick<SavedRow, "number" | "title" | "body" | "mergedAt" | "authorLogin">): ChangeRow {
  const kind = changeKind(row.title, row.authorLogin);
  const area = TITLE_HEAD.exec(row.title)?.[2];
  const made: ChangeRow = { number: row.number, title: row.title, kind, ...(area ? { area } : {}), mergedAt: row.mergedAt!,
    ...(row.authorLogin ? { author: row.authorLogin } : {}), ...changeText(row.body) };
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

export interface ChangesInstance { name: string; boardRoot?: string; repo?: string }
type Bodies = Array<{ key: string; data: ChangesViewData; sources: ViewSource[] }>;
interface Held { identity: string; content?: Extract<RecentMergedRows, { ok: true }>["content"]; savedAt?: string; entry: RepositoryChanges; days: ChangesDay[] }

export const changesDayKey = (instance: string, day: string): string => viewKey(new URLSearchParams({ day, instance }));

export function createChangesView(opts: { instances: readonly ChangesInstance[] }): {
  name: string;
  version: number;
  inputsFingerprint(ctx: { now: number }): string;
  materialize(ctx: { now: number }): Bodies;
  /** Test seam: how many saved files were passed over. */
  reads(): number;
} {
  const targets = opts.instances.flatMap(({ name, boardRoot, repo }) => {
    const [owner, short] = repo?.split("/") ?? [];
    return boardRoot && owner && short ? [{ instance: name, root: boardRoot, owner, short, repository: repo! }] : [];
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
    const changes = saved.rows.map(changeRow).sort((a, b) => (a.mergedAt < b.mergedAt ? 1 : a.mergedAt > b.mergedAt ? -1 : b.number - a.number));
    const byDay = new Map<string, ChangeRow[]>();
    for (const change of changes) byDay.set(change.mergedAt.slice(0, 10), [...(byDay.get(change.mergedAt.slice(0, 10)) ?? []), change]);
    return {
      identity, content: saved.content, savedAt: saved.savedAt,
      entry: { instance, repository, state: "ok", hours: hoursOf(changes),
        newest: changes.filter((change) => change.kind === "change").slice(0, CHANGES_OVERVIEW_ROWS),
        unchecked: changes.filter((change) => change.unchecked).slice(0, CHANGES_OVERVIEW_ROWS) },
      days: [...byDay].map(([day, rows]) => ({ instance, repository, day, changes: rows })),
    };
  };

  return {
    name: CHANGES_VIEW_NAME,
    version: CHANGES_VIEW_VERSION,
    reads: () => reads,
    inputsFingerprint: ({ now }) => JSON.stringify([fromOf(now), targets.map((t) => recentMergedRowsIdentity(t.root, t.owner, t.short))]),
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
        const asOf = slot.content ? recentMergedRowsObservedAt(target.root, target.owner, target.short, slot.content) ?? slot.savedAt ?? null : null;
        const source = describeSource({ name: `github:${target.instance}`, asOf,
          ...(slot.entry.state === "ok" ? { state: "fresh" as const } : { state: "unavailable" as const, reason: slot.entry.reason }) });
        return { slot, source };
      });
      if (moved || !overview) overview = { from, repositories: slots.map(({ slot }) => slot.entry) };
      return [
        { key: "", data: overview, sources: slots.map(({ source }) => source) },
        ...slots.flatMap(({ slot, source }) => slot.days.map((day) => ({ key: changesDayKey(day.instance, day.day), data: day, sources: [source] }))),
      ];
    },
  };
}

/** Serve's request check for `GET /v1/views/changes`: no parameter for the overview, or `day` with `instance`. A day without a merge has no body. */
export function validateChangesRequest(params: URLSearchParams, source?: Pick<ViewBodySource, "body">): ViewRequestFailure | undefined {
  const names = [...params.keys()].sort().join(",");
  if (names === "") return undefined;
  if (names !== "day,instance" || !/^\d{4}-\d{2}-\d{2}$/.test(params.get("day")!)) {
    return { status: 400, error: "invalid_request", detail: "the changes view takes no parameter, or ?day=YYYY-MM-DD&instance=<name>" };
  }
  if (source?.body(CHANGES_VIEW_NAME, "") && !source.body(CHANGES_VIEW_NAME, viewKey(params))) {
    return { status: 404, error: "no_changes", detail: "no merge is kept for that repository and day" };
  }
  return undefined;
}
