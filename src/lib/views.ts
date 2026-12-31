/**
 * `GET /v1/views/<name>` — ONE READ PER CONSOLE SURFACE, computed in core (arch plan 2026-09-30, Phase
 * 0 item 0.4; Phase 1 moves each view onto the projector's node:sqlite read model).
 *
 * The console assembled its sidebar badge from about twelve upstream reads (~370 KB) on every page
 * view and re-derived operator-agent proposals itself. A view is the answer, not its inputs: a few
 * hundred bytes, computed from caches this process already keeps, in the body shape below.
 *
 *   { view, version, generatedAt, asOf, stale, sources: [{ name, asOf, state }], data }
 *
 * - `version` is `data`'s schema version. Adding an optional field keeps it; anything a consumer
 *   could misread bumps it, and the consumer checks it before trusting `data`.
 * - `asOf` is the OLDEST input's as-of time: how old the facts are, not when this body was built.
 * - `stale` is true when any source is stale or unavailable; `sources` says which one and why.
 * - `ETag` hashes `{version, stale, data}` and ignores the times, so an unchanged view answers a
 *   matching `If-None-Match` with 304 and no body even after a recompute.
 *
 * A view's `compute` must be cheap and synchronous over in-memory or single-file state: it runs on
 * the request, and the request path must not block (W1-T4568's cold-read trigger).
 */
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { systemClock, type Clock } from "./clock.js";
import { ifNoneMatchHits } from "./console-snapshot-cache.js";
import type { Route } from "./service.js";
import { awaitViewDemand, DEMAND_VIEWS, TASK_VIEW_NAME, touchViewDemand } from "./view-demand.js";
import type { ViewAnswerSource, ViewProbeReader } from "./serve-swap-probe.js";

/** What a view source is (the `<kind>:<instance>` prefix of its name); its budget is in view-freshness.ts. */
export type SourceKind =
  | "ledger" | "read-model" | "github" | "plan" | "host-probe" | "analytics" | "inbox-store" | "feedback-store"
  | "question-store" | "incidents-store" | "git" | "account" | "registry" | "repositories";

/** Why a view source is not fresh. */
export type SourcePhase = "warming" | "catching_up" | "refreshing" | "behind" | "failed" | "elsewhere";

/** One input a view was computed from. `reason` is display prose only; the structured fields say why (view-freshness.ts). */
export interface ViewSource {
  name: string;
  asOf: string | null;
  state: "fresh" | "stale" | "unavailable";
  reason?: string;
  kind?: SourceKind;
  instance?: string;
  /** Why the source is not fresh. */
  phase?: SourcePhase;
  /** How far behind it is, measured when it was judged. */
  lagMs?: number;
  /** How long until it is caught up, when that is known. */
  etaMs?: number;
  /** The bound it is judged against, so a client can age it between events. */
  budgetMs?: number;
}

/**
 * A reading both sides copy from one input that moves between their reads: a file a writer rewrites in place, or
 * the newest ledger row of a step. `at` is the path, inside the part, of the reading's own observation time;
 * `verdicts` maps a path judged at read time to the deadline path it is judged against; `viewReadAt` names the
 * body source whose as-of is the instant the view read the input. `fields` narrows the reading to those paths of
 * the part (each with its children), for a part that carries several readings; absent, it covers the whole part.
 */
export interface ShadowReadingSpec {
  at: string;
  verdicts?: Readonly<Record<string, string>>;
  viewReadAt: string;
  fields?: readonly string[];
}

export interface ViewRequestFailure {
  error: string;
  status?: number;
  detail?: string;
  restartRequired?: true;
  snapshotKey?: string;
}

export interface ViewDefinition<T = unknown> {
  name: string;
  version: number;
  /** Per data path, the reading (or each reading) it is copied from ({@link ShadowReadingSpec}): the shadow pairs the two reads by it. */
  shadowReadings?: Readonly<Record<string, ShadowReadingSpec | readonly ShadowReadingSpec[]>>;
  /**
   * W1-T18618: for a view whose parts both sides read from files that carry no time of their own, the body source whose
   * as-of is the instant the view read them. The shadow then also shows legacy's previous read of the same key: a value
   * the view holds and legacy itself read the last time changed between the two reads (view-shadow.ts).
   */
  shadowPrevious?: string;
  /** A view's query parameters narrow it; an unusable one is `{ error }`, answered 400 `invalid_request`. */
  compute: (params: URLSearchParams) => { data: T; sources: ViewSource[] } | ViewRequestFailure;
  /** A maintained page may reject a cursor before a held body or its ETag can answer. Memory only. */
  validateRequest?: (params: URLSearchParams, source?: ViewBodySource) => ViewRequestFailure | undefined;
  /** Awaited before `compute` answers a read, when the held source is too old and its renewal is already running. */
  settle?: () => Promise<void> | undefined;
  /** Per data path, the source (or every source) its value is computed from wholly: the shadow pairs the two sides' reads of each (view-shadow.ts). */
  shadowSources?: Readonly<Record<string, string | readonly string[]>>;
}

export interface ViewBody<T = unknown> {
  view: string;
  version: number;
  generatedAt: string;
  asOf: string | null;
  stale: boolean;
  sources: ViewSource[];
  data: T;
}

/** One view's body with no entity tag: what a caller that never reads the tag computes (W1-T11328). */
export function computeViewBody<T>(
  view: ViewDefinition<T>,
  clock: Clock = systemClock,
  params: URLSearchParams = new URLSearchParams(),
): { body: ViewBody<T> } | ViewRequestFailure {
  const computed = view.compute(params);
  if ("error" in computed) return computed;
  const { data, sources } = computed;
  const stale = sources.some((source) => source.state !== "fresh");
  return { body: { view: view.name, version: view.version, generatedAt: clock.iso(), asOf: oldestAsOf(sources), stale, sources, data } };
}

/** The body and entity tag {@link buildViewRoutes} serves for one view. */
export function renderView<T>(
  view: ViewDefinition<T>,
  clock: Clock = systemClock,
  params: URLSearchParams = new URLSearchParams(),
): { body: ViewBody<T>; etag: string } | ViewRequestFailure {
  const computed = computeViewBody(view, clock, params);
  if ("error" in computed) return computed;
  const { body } = computed;
  return { body, etag: viewEtag(view.name, view.version, body.stale, body.data) };
}

/** The weak entity tag over `{version, stale, data}`: the times never change it. */
export function viewEtag(name: string, version: number, stale: boolean, data: unknown): string {
  const hash = createHash("sha1").update(JSON.stringify({ version, stale, data })).digest("base64url");
  return `W/"${name}.${version}.${hash}"`;
}

/** The oldest input's as-of time, which is how old the view's facts are. */
export function oldestAsOf(sources: readonly ViewSource[]): string | null {
  return sources.flatMap((source) => (source.asOf === null ? [] : [source.asOf])).sort()[0] ?? null;
}

/** The 404 a view answers when neither its body nor a legacy computation may answer, by switch mode. */
const NOT_SERVED = { serve: "view_not_ready", shadow: "view_shadow", off: "view_disabled" } as const;

/** One read-scoped route per view, at `/v1/views/<name>`. */
export function buildViewRoutes(views: readonly ViewDefinition[], clock: Clock = systemClock): Route[] {
  return buildReadModelViewRoutes({ legacy: views, clock });
}

/** A paged view's items stay under this many JSON bytes per body, so the envelope, counts and sources keep it under 64 KiB (design D9). */
export const VIEW_PAGE_ITEM_BYTES = 56 * 1024;

/** `items` split into pages of at most `maxBytes` of JSON each, in order; an item larger than that is a page by itself. Always one page at least. */
export function pagesWithin<T>(items: readonly T[], maxBytes: number = VIEW_PAGE_ITEM_BYTES): T[][] {
  const pages: T[][] = [[]];
  let bytes = 0;
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes + size > maxBytes && pages.at(-1)!.length > 0) {
      pages.push([]);
      bytes = 0;
    }
    pages.at(-1)!.push(item);
    bytes += size;
  }
  return pages;
}

/** A read-model body's key: the request's query sorted by name, so parameter order never splits a row. */
export function viewKey(params: URLSearchParams): string {
  return [...params]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join("&");
}

/** A run id the task activity feed accepts: the shape a run's tail file is named by, never a path. */
export const TASK_ACTIVITY_RUN_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/;
/** PRIMARY CONTROL: the longest `activityCursor` a request may carry; a longer one is refused before it can become a demand key. */
export const TASK_ACTIVITY_CURSOR_MAX_BYTES = 256;

/**
 * One position in a task run's activity feed, as it travels in `activityCursor`: the scope it was issued for
 * (instance, task, exact run), the projector generation it was issued at, and the identity of the activity
 * ring row it stands after (`s` the ring's apply sequence, `m` the row's ms timestamp, `h` its line hash as a
 * decimal string). Timestamps alone never identify a row: equal-millisecond rows differ in `s` and `h`.
 */
export interface TaskActivityCursor { i: string; t: string; r: string; g: number; s: number; m: number; h: string }

/** The cursor as a request carries it: base64url of its compact JSON. */
export function encodeTaskActivityCursor(cursor: TaskActivityCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, ...cursor })).toString("base64url");
}

/** The cursor a request carries for exactly this scope, or why it is refused (malformed, oversized, foreign or another run's). */
export function readTaskActivityCursor(raw: string, scope: { instance: string; id: string; run: string }): { cursor: TaskActivityCursor } | { error: string } {
  if (Buffer.byteLength(raw) > TASK_ACTIVITY_CURSOR_MAX_BYTES) return { error: `activityCursor is longer than ${TASK_ACTIVITY_CURSOR_MAX_BYTES} bytes` };
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return { error: "activityCursor is not an activity cursor" };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch (error) {
    // Carried, not erased: the refusal names the cause.
    return { error: `activityCursor is not an activity cursor: ${(error as Error).message}` };
  }
  const int = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (parsed === null || typeof parsed !== "object" || parsed.v !== 1 || typeof parsed.i !== "string" || typeof parsed.t !== "string" || typeof parsed.r !== "string"
    || !int(parsed.g) || !int(parsed.s) || !int(parsed.m) || typeof parsed.h !== "string" || !/^-?\d{1,20}$/.test(parsed.h)) {
    return { error: "activityCursor is not an activity cursor of this version" };
  }
  if (parsed.i !== scope.instance || parsed.t !== scope.id) return { error: "activityCursor was issued for another instance or task" };
  if (parsed.r !== scope.run) return { error: "activityCursor was issued for another run" };
  return { cursor: { i: parsed.i, t: parsed.t, r: parsed.r, g: parsed.g, s: parsed.s, m: parsed.m, h: parsed.h } };
}

/**
 * Memory-only validation of the task view's optional activity parameters, before any held body, ETag or demand
 * want: `activityRun` names one exact run, `activityCursor` (which needs it) is a cursor issued for that very
 * instance, task and run. A refused request never becomes a demand key.
 */
export function validateTaskActivityRequest(params: URLSearchParams): ViewRequestFailure | undefined {
  const refuse = (detail: string): ViewRequestFailure => ({ error: "invalid_request", detail });
  if (params.getAll("activityRun").length > 1 || params.getAll("activityCursor").length > 1) return refuse("activityRun and activityCursor may each be given once");
  const run = params.get("activityRun");
  const cursor = params.get("activityCursor");
  if (run === null) return cursor === null ? undefined : refuse("activityCursor needs ?activityRun=");
  if (!TASK_ACTIVITY_RUN_SHAPE.test(run)) return refuse("activityRun is not a run id");
  if (cursor === null) return undefined;
  const read = readTaskActivityCursor(cursor, { instance: params.get("instance") ?? "", id: params.get("id") ?? "", run });
  return "error" in read ? refuse(read.error) : undefined;
}

/** The newest row a body reflects: the latest `asOf` among its `ledger:<instance>` sources, and `rowTs` when given. */
export function newestLedgerRow(sources: readonly ViewSource[], rowTs?: string): string | undefined {
  const rows = sources.filter((source) => source.name.startsWith("ledger:") && source.asOf !== null).map((source) => source.asOf!);
  return (rowTs === undefined ? rows : [...rows, rowTs]).sort().pop();
}

/** One materialized body as the read-model worker stores and posts it. */
export interface ViewBodyEntry {
  view: string;
  key: string;
  version: number;
  generation: number;
  /** Trusted producer contract identity, persisted separately from the public body and projector counter. */
  qualificationGeneration?: string;
  /** A stored body remains readable, but malformed/mismatched qualification metadata is explicitly unknown. */
  qualificationReason?: string;
  etag: string;
  body: ViewBody;
  /** When the build that produced it began (its first bounded step); absent on a stored or slow-lane body. Not persisted. */
  buildStartedMs?: number;
  /** The newest ledger row it reflects when its own sources do not carry it: a body decorated from other views'
   *  bodies (serve's nav-badge carries the now bodies' decisions). Not persisted. */
  rowTs?: string;
}

/** What the routes need from the read-model worker's handle (src/lib/read-model-worker.ts). */
export interface ViewBodySource {
  body(view: string, key?: string): ViewBodyEntry | undefined;
  /** Judges `sources` at `now`; given the `body` they came from, by that body's own last build rather than any newer reading of the same source. */
  judge(sources: readonly ViewSource[], now: number, body?: { view: string; key: string }): ViewSource[];
  switches(): { views: Record<string, ViewSwitchMode> };
  /** Posts `want{view, key}` to the worker (view-demand.ts); false when there is no worker to ask. */
  want?(view: string, key: string): boolean;
  /** Calls `listener` with each body the worker posts, after it is stored; returns the unsubscribe. */
  onBody?(listener: (entry: ViewBodyEntry) => void): () => void;
  /** Each `auto` view's effective mode as the main thread last resolved it; unknown readiness holds it. */
  autoMode?(view: string): EffectiveViewMode | undefined;
  /** The current producer's required shadow qualification, independent of any warm body's provenance. */
  qualificationGeneration?(view: string): string | undefined;
  /** Posts a read of `path` to the worker, so the views it reads keep their cadence (read-model-worker.ts viewsReadBy). */
  noteViewRead?(path: string, instance?: string): void;
}

/** `auto` serves exactly while the view's shadow readiness reads ready, and is `shadow` otherwise. */
export type ViewSwitchMode = "serve" | "shadow" | "off" | "auto";
export type EffectiveViewMode = Exclude<ViewSwitchMode, "auto">;
/** The read model's own status view, whose body carries every shadowed view's persisted readiness. */
export const READ_MODEL_STATUS_VIEW = "read-model";
export const VIEWS_SERVED_BY_DEFAULT: readonly string[] = [
  READ_MODEL_STATUS_VIEW, "agent", "inbox-thread", "inbox-threads", "changes",
];
/** The fields of view-shadow.ts's `ShadowReadiness` an `auto` switch reads (a type import of it would be a cycle). */
export type ShownReadiness = { ready: boolean; reason: string; samples: number | null; lastRealMs: number | null; qualificationGeneration?: string };

/** `view`'s readiness as the status body last showed it; `undefined` when it shows none, which is UNKNOWN, not not-ready. */
export function shownReadiness(readModel: Pick<ViewBodySource, "body" | "qualificationGeneration"> | undefined, view: string): ShownReadiness | undefined {
  const shown = (readModel?.body(READ_MODEL_STATUS_VIEW)?.body.data as { shadow?: Array<ShownReadiness & { view: string }> } | undefined)?.shadow?.find((r) => r.view === view);
  const required = readModel?.qualificationGeneration?.(view);
  if (required !== undefined && shown?.qualificationGeneration !== required) {
    return { ready: false, reason: `no shadow qualification for current generation ${required}`, samples: 0, lastRealMs: null, qualificationGeneration: required };
  }
  return shown;
}

/**
 * The mode a switch acts as now. Every switch reader resolves through this, so `auto` means one thing everywhere.
 * `auto` with unknown readiness keeps `was`, its last effective mode (`shadow` with none): only an explicit not-ready demotes.
 */
export function effectiveViewMode(mode: ViewSwitchMode | undefined, readiness: Pick<ShownReadiness, "ready"> | undefined, was?: EffectiveViewMode): EffectiveViewMode | undefined {
  if (mode !== "auto") return mode;
  return readiness === undefined ? (was ?? "shadow") : readiness.ready ? "serve" : "shadow";
}

/** A view's effective mode as serve's main thread sees it: its switch, and for `auto` the readiness its status body shows. */
export function viewMode(readModel: Pick<ViewBodySource, "body" | "switches" | "autoMode" | "qualificationGeneration"> | undefined, view: string): EffectiveViewMode | undefined {
  const mode = readModel?.switches().views[view];
  return mode === "auto" ? effectiveViewMode(mode, shownReadiness(readModel, view), readModel?.autoMode?.(view)) : mode;
}

/** `auto` keeps the comparator sampling while it serves: a served view is demoted only by a diff it is still looked for. */
export function shadowSampled(mode: ViewSwitchMode | undefined): boolean {
  return mode === "shadow" || mode === "auto";
}

export interface ReadModelViewRoutesOptions {
  /** The Phase 0 in-process computations; a view switched off, or with no body yet, answers from these. */
  legacy: readonly ViewDefinition[];
  /** Every view the read-model worker materializes; each is routed even while the worker is absent. */
  readModelViews?: readonly string[];
  readModel?: ViewBodySource;
  /** Query parameters a read-model view's key cannot omit, by view: a request without one answers 400. */
  requiredParams?: Record<string, readonly string[]>;
  /** Memory-only validation for views with no legacy computation, before cached ETags answer. */
  requestValidators?: Record<string, NonNullable<ViewDefinition["validateRequest"]>>;
  /** Views whose keys are built on demand (view-demand.ts); defaults to {@link DEMAND_VIEWS}. */
  demandViews?: readonly string[];
  clock?: Clock;
  /** Told of each request to a view switched `shadow`, once its response has finished (view-shadow.ts). */
  shadow?: (view: string, key: string, params: URLSearchParams) => void;
  /** Views that serve their body with no switch entry; every other view defaults to `off`. */
  servedByDefault?: readonly string[];
  /** Told of each view response answered with a body (200 or 304), so stale answers are counted by source. */
  onServed?: (view: string, body: ViewBody) => void;
  /** W1-T13602: told of every view read's final answer (GET or one batch entry): status, error code (`ok` below 400) and judged staleness. */
  onAnswer?: (view: string, status: number, code: string, stale: boolean, source?: ViewAnswerSource) => void;
  /** W1-T13832: handed, once, the reader a serve generation's swap probe reads each view through. */
  onProbeReader?: (reader: ViewProbeReader) => void;
}

export type { ViewAnswerSource, ViewProbeReader };

/**
 * `/v1/views/<name>` served from the read-model worker's in-memory bodies (Phase 1 P1-06).
 *
 * With no switch entry, views listed in {@link ReadModelViewRoutesOptions.servedByDefault} answer
 * as `serve`; the rest answer as `off`.
 * - `serve` answers with the worker's body. Its sources are re-judged at request time, so a stalled
 *   projector or a body loaded at boot reads stale and says which source and why. A view with no body
 *   yet answers from its legacy computation, else 404 `view_not_ready`.
 * - `shadow` keeps LEGACY PRIMARY: the legacy computation answers, else 404 `view_shadow` so the console
 *   reads its own legacy routes; every request is offered to the shadow comparator after it finished.
 * - `off` answers from the legacy computation, else 404 `view_disabled`: the console's fallback path.
 * - `auto` answers as `serve` while {@link effectiveViewMode} says so, else as `shadow`; it is sampled in both.
 *
 * A request reads memory only. The bodies, the instance states and the switches all arrive off the
 * request path (design D5).
 */
export function buildReadModelViewRoutes(opts: ReadModelViewRoutesOptions): Route[] {
  const clock = opts.clock ?? systemClock;
  const legacy = new Map(opts.legacy.map((view) => [view.name, view]));
  const demandViews = new Set(opts.demandViews ?? DEMAND_VIEWS);
  const names = [...new Set([...legacy.keys(), ...(opts.readModelViews ?? [])])];
  const requiredParams: Record<string, readonly string[]> = { [TASK_VIEW_NAME]: ["instance", "id"], ...opts.requiredParams };
  const flippedEtags = new WeakMap<ViewBodyEntry, string>();
  const judged = (readModel: ViewBodySource, entry: ViewBodyEntry): { body: ViewBody; etag: string } => {
    const sources = readModel.judge(entry.body.sources, clock.now(), entry);
    const stale = sources.some((source) => source.state !== "fresh");
    let etag = entry.etag;
    if (stale !== entry.body.stale) {
      etag = flippedEtags.get(entry) ?? viewEtag(entry.view, entry.version, stale, entry.body.data);
      flippedEtags.set(entry, etag);
    }
    return { body: { ...entry.body, stale, asOf: oldestAsOf(sources), sources }, etag };
  };
  const json = (status: number, body: unknown, extra: Record<string, string> = {}): ViewReadAnswer =>
    ({ status, headers: { "content-type": "application/json; charset=utf-8", ...extra }, json: body });
  /** W1-T13602: the judged staleness of each 200/304 answer, read back when the answer is reported. */
  const staleOf = new WeakMap<ViewReadAnswer, boolean>();
  const answerCode = (read: ViewReadAnswer): string => read.status < 400 ? "ok" : String((read.json as { error?: unknown } | undefined)?.error ?? "error");
  const report = (name: string, read: ViewReadAnswer, source: ViewAnswerSource): ViewReadAnswer => {
    opts.onAnswer?.(name, read.status, answerCode(read), staleOf.get(read) ?? false, source);
    return read;
  };
  const modeOf = (name: string): EffectiveViewMode => viewMode(opts.readModel, name) ?? (opts.servedByDefault?.includes(name) ? "serve" : "off");
  /** W1-T13294: one view read, answered exactly as GET /v1/views/<name> answers it; the GET and the batch both call it. */
  const answerRead = (name: string, params: URLSearchParams, ifNoneMatch: string | string[] | undefined, source: ViewAnswerSource = "client"): { shadowSampled: boolean; answer: ViewReadAnswer | Promise<ViewReadAnswer> } => {
    const read = unreportedRead(name, params, ifNoneMatch, source === "swap-probe");
    if (!opts.onAnswer) return read;
    const { answer } = read;
    return { shadowSampled: read.shadowSampled, answer: answer instanceof Promise ? answer.then((got) => report(name, got, source)) : report(name, answer, source) };
  };
  // W1-T13832: a probe read answers from what is held now; it never touches or asks the demand book.
  const unreportedRead = (name: string, params: URLSearchParams, ifNoneMatch: string | string[] | undefined, probe = false): { shadowSampled: boolean; answer: ViewReadAnswer | Promise<ViewReadAnswer> } => {
    const missing = (requiredParams[name] ?? []).find((param) => !params.get(param));
    if (missing !== undefined) return { shadowSampled: false, answer: json(400, { error: "invalid_request", detail: `the ${name} view needs ?${missing}=` }) };
    let mode = modeOf(name);
    const sampled = shadowSampled(opts.readModel?.switches().views[name]) && opts.shadow !== undefined;
    const fallback = legacy.get(name);
    const source = mode !== "serve" || !opts.readModel ? undefined : probe ? withoutDemand(opts.readModel) : opts.readModel;
    const refused = (opts.requestValidators?.[name] ?? fallback?.validateRequest ?? (name === TASK_VIEW_NAME ? validateTaskActivityRequest : undefined))?.(params, source);
    if (refused) {
      const { status = 400, ...body } = refused;
      return { shadowSampled: sampled, answer: json(status, body) };
    }
    const key = viewKey(params);
    let entry = mode === "serve" ? opts.readModel?.body(name, key) : undefined;
    const required = opts.readModel?.qualificationGeneration?.(name);
    const qualificationRefused = mode === "serve" && opts.readModel?.switches().views[name] === "auto" && required !== undefined && entry?.qualificationGeneration !== required
      ? `no matched body for current generation ${required}` : undefined;
    if (qualificationRefused !== undefined) { mode = "shadow"; entry = undefined; }
    const answer = (served: ViewBodyEntry | undefined): ViewReadAnswer => {
      const rendered = served && opts.readModel ? judged(opts.readModel, served) : fallback ? renderView(fallback, clock, params) : undefined;
      if (rendered === undefined) return json(404, { error: NOT_SERVED[mode], view: name, ...(qualificationRefused === undefined ? {} : { reason: qualificationRefused }) });
      if ("error" in rendered) {
        const { status: _status, ...failure } = rendered;
        return json(rendered.status ?? 400, rendered.status === undefined ? { error: "invalid_request", detail: rendered.error } : failure);
      }
      const { body, etag } = rendered;
      opts.onServed?.(name, body);
      const read: ViewReadAnswer = ifNoneMatchHits(ifNoneMatch, etag) ? { status: 304, headers: { etag, "cache-control": "no-cache" } }
        : { status: 200, headers: { "content-type": "application/json; charset=utf-8", etag, "cache-control": "no-cache" }, json: body };
      staleOf.set(read, body.stale === true);
      return read;
    };
    if (mode !== "serve" || !opts.readModel || !demandViews.has(name) || probe) {
      const settling = entry || probe ? undefined : fallback?.settle?.();
      return { shadowSampled: sampled, answer: settling ? settling.then(() => answer(entry)) : answer(entry) };
    }
    // An on-demand view: a key it holds is re-wanted now and then so it stays; a key it lacks is asked for and awaited, off the loop.
    if (entry) {
      touchViewDemand(opts.readModel, name, key, clock.now());
      return { shadowSampled: sampled, answer: answer(entry) };
    }
    const readModel = opts.readModel;
    return {
      shadowSampled: sampled,
      answer: awaitViewDemand(readModel, name, key, { clock }).then(
        (demanded) => demanded.ok ? answer(demanded.entry)
          : json(404, { error: "view_not_ready", view: name, reason: demanded.reason, retryMs: demanded.retryMs }, { "retry-after": String(Math.max(1, Math.ceil(demanded.retryMs / 1000))) }))
        .catch((error: unknown) => json(500, { error: "internal_error", detail: String((error as Error)?.message ?? error) })),
    };
  };
  const routes: Route[] = names.map((name) => ({
    method: "GET",
    path: `/v1/views/${name}`,
    scope: "read",
    handler: (req, res) => {
      const params = new URL(req.url ?? "/", "http://localhost").searchParams;
      const { shadowSampled: sampled, answer } = answerRead(name, params, req.headers?.["if-none-match"]);
      const shadow = opts.shadow;
      if (sampled && shadow) res.once("finish", () => shadow(name, viewKey(params), params));
      const write = (read: ViewReadAnswer): void => {
        if (res.headersSent) return void res.end();
        res.writeHead(read.status, read.headers);
        res.end(read.json === undefined ? undefined : JSON.stringify(read.json));
      };
      // A memory answer is written at once, as before; only an on-demand key waits.
      if (answer instanceof Promise) void answer.then(write);
      else write(answer);
    },
  }));
  const known = new Set(names);
  routes.push({
    method: "POST",
    path: VIEW_BATCH_PATH,
    scope: "read",
    handler: async (req, res) => {
      const refuse = (detail: string): void => {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "invalid_request", detail }));
      };
      const text = await readBoundedBody(req, VIEW_BATCH_MAX_BODY_BYTES);
      if (text === undefined) return refuse(`the batch body must be at most ${VIEW_BATCH_MAX_BODY_BYTES} bytes`);
      const reads = parseViewBatch(text, known);
      if (typeof reads === "string") return refuse(reads);
      const answers = await Promise.all(reads.map(async (read) => {
        const params = new URLSearchParams(read.params);
        // W1-T12270: serve notes the batch's own path, which names no view; each read in it is a read of its view.
        opts.readModel?.noteViewRead?.(`/v1/views/${read.view}`, params.get("instance") ?? undefined);
        const { shadowSampled: sampled, answer } = answerRead(read.view, params, read.ifNoneMatch);
        const got = await answer;
        if (sampled && opts.shadow) opts.shadow(read.view, viewKey(params), params);
        const etag = got.headers.etag;
        if (got.status === 200 || got.status === 304) return { status: got.status, ...(etag === undefined ? {} : { etag }), ...(got.status === 200 ? { body: got.json } : {}) };
        return { status: got.status, ...(got.json as Record<string, unknown>) };
      }));
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-cache" });
      res.end(JSON.stringify({ answers }));
    },
  });
  opts.onProbeReader?.({
    names,
    mode: modeOf,
    requiredParams: (name) => requiredParams[name] ?? [],
    read: async (name, params) => {
      const got = await answerRead(name, params, undefined, "swap-probe").answer;
      return { status: got.status, code: answerCode(got), stale: staleOf.get(got) ?? false };
    },
  });
  return routes;
}

/** W1-T13832: the read model as a swap probe's validators see it: it reads bodies but can never ask for a key. */
function withoutDemand(readModel: ViewBodySource): ViewBodySource {
  return {
    body: (view, key) => readModel.body(view, key),
    judge: (sources, now, body) => readModel.judge(sources, now, body),
    switches: () => readModel.switches(),
  };
}

/** W1-T13294: one view read's answer, as the GET writes it: status, headers and the JSON body (none for a 304). */
interface ViewReadAnswer {
  status: number;
  headers: Record<string, string>;
  json?: unknown;
}

/** W1-T13294: several view reads in one request. */
export const VIEW_BATCH_PATH = "/v1/views/batch";
/** PRIMARY CONTROL: the most reads one batch may carry (the Console's agent page reads about ten). */
export const VIEW_BATCH_MAX_READS = 32;
/** BACKSTOP: the largest batch body; 32 reads of short params fit in a few KiB. */
export const VIEW_BATCH_MAX_BODY_BYTES = 64 * 1024;

interface ViewBatchRead { view: string; params: Record<string, string>; ifNoneMatch?: string }

/** The request body as text, or undefined once it passes `max` bytes. */
function readBoundedBody(req: IncomingMessage, max: number): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) over = true;
      else if (!over) chunks.push(chunk);
    });
    req.on("end", () => resolve(over ? undefined : Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** The batch's reads, or the reason it is refused; nothing is read before every read is valid. */
export function parseViewBatch(text: string, known: ReadonlySet<string>): ViewBatchRead[] | string {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (_err) {
    // Carried, not erased: the refusal names the cause.
    return "the batch body is not JSON";
  }
  const reads = (body as { reads?: unknown } | null)?.reads;
  if (!Array.isArray(reads)) return "reads must be an array";
  if (reads.length === 0 || reads.length > VIEW_BATCH_MAX_READS) return `reads must hold 1 to ${VIEW_BATCH_MAX_READS} reads`;
  const out: ViewBatchRead[] = [];
  for (const [i, read] of reads.entries()) {
    const r = (read ?? {}) as { view?: unknown; params?: unknown; ifNoneMatch?: unknown };
    if (typeof r.view !== "string" || !known.has(r.view)) return `reads[${i}].view is not a view this server answers`;
    const params = r.params ?? {};
    if (typeof params !== "object" || Array.isArray(params) || Object.values(params).some((v) => typeof v !== "string")) return `reads[${i}].params must map names to strings`;
    if (r.ifNoneMatch !== undefined && typeof r.ifNoneMatch !== "string") return `reads[${i}].ifNoneMatch must be a string`;
    out.push({ view: r.view, params: params as Record<string, string>, ...(r.ifNoneMatch === undefined ? {} : { ifNoneMatch: r.ifNoneMatch }) });
  }
  return out;
}

