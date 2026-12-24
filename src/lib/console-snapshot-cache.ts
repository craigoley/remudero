/**
 * The console's read snapshots: every cached `GET` answers from an in-memory buffer, and compute runs
 * off the request path (stale-while-revalidate). A request only waits on compute when no usable buffer
 * exists (cold, invalidated by a write, or outlived both its viewer and its freshness bound), and then only
 * under the route budget. `stale` means older than {@link CONSOLE_SNAPSHOT_FRESH_FOR_MS} or a failed refresh;
 * `refreshing` separately says a newer answer is being computed.
 *
 * - One entry per (reader, url): `/v1/status` carries a per-token recap and `/v1/feedback` a `?status`
 *   filter, so a key without either would hand one reader another's answer.
 * - A buffer younger than its refresh period is served with no compute at all. An older one is served
 *   at once and its refresh starts via `defer` AFTER the response is written.
 * - While a reader keeps reading (within {@link CONSOLE_SNAPSHOT_VIEWER_IDLE_MS}), each entry refreshes
 *   itself every period, so a polled snapshot stays fresh without any request paying for it. The period
 *   is `max(minRefreshMs, COMPUTE_DUTY_DIVISOR x last compute)`: a slow projection refreshes less often
 *   instead of holding the event loop for a fixed share of every interval.
 * - A completed write through serve bumps {@link ConsoleWriteGeneration}, so the next read of every
 *   cached route recomputes instead of showing the operator a snapshot from before their own action.
 * - Every body carries a weak `ETag`; a matching `If-None-Match` answers 304 with no body.
 */
import { createHash } from "node:crypto";
import { gzip } from "node:zlib";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { RECAP_ACK_HEADER, STALE_SOURCE_HEADER } from "./board.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { startConsoleProjectionWorker, type ConsoleProjectionWorker } from "./console-projection-worker.js";
import type { ConsoleSnapshotStore } from "./console-snapshot-store.js";
import { bearerTokenId } from "./panel-actions.js";
import type { Route } from "./service.js";

export interface ConsoleResponseStaleness {
  /** The response's own data-status, distinct from the transport/cache headers. */
  status: "fresh" | "stale" | "unavailable";
  stale: boolean;
  ageMs: number | null;
  generatedAt: string | null;
  refreshing: boolean;
  budgetMs: number;
  reason?: string;
}

/** Per-path minimum refresh interval. Anything unlisted refreshes at most every 2 s. */
export const CONSOLE_SNAPSHOT_MIN_REFRESH_MS: Readonly<Record<string, number>> = {
  "/v1/status": 2_000,
  "/v1/recent": 2_000,
  "/v1/daemon-health": 5_000,
  "/v1/inbox": 10_000,
  "/v1/repos": 10_000,
  "/v1/repos/summary": 10_000,
  "/v1/feedback": 10_000,
  "/v1/operator-activity": 15_000,
};
const DEFAULT_MIN_REFRESH_MS = 2_000;
/** Per-path freshness bound, for a read whose data moves slower than it refreshes: a seven-day repository
 *  projection a minute old is not stale. Unlisted paths are fresh for one refresh period plus the budget. */
export const CONSOLE_SNAPSHOT_FRESH_FOR_MS: Readonly<Record<string, number>> = {
  "/v1/repos": 300_000,
  "/v1/repos/summary": 300_000,
};
export const CONSOLE_SNAPSHOT_VIEWER_IDLE_MS = 60_000;
export const COMPUTE_DUTY_DIVISOR = 10;
const MAX_ENTRIES_PER_ROUTE = 16;
/** A changed snapshot is written to the store at most this often per entry. */
export const CONSOLE_SNAPSHOT_PERSIST_MIN_MS = 30_000;

export interface BufferedRouteResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  generatedAtMs: number;
  etag?: string;
  /** The body parsed as a JSON object once, at refresh; a request then splices `staleness` in as text. */
  jsonObject?: boolean;
}

export class RouteResponseBuffer {
  statusCode = 200;
  headersSent = false;
  private headers: Record<string, string> = {};
  private chunks: string[] = [];

  writeHead(status: number, headers?: OutgoingHttpHeaders): this {
    this.statusCode = status;
    this.headersSent = true;
    for (const [key, value] of Object.entries(headers ?? {})) {
      if (value === undefined) continue;
      this.headers[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    }
    return this;
  }

  setHeader(name: string, value: number | string | readonly string[]): this {
    this.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    return this;
  }

  end(chunk?: unknown): this {
    if (chunk !== undefined) this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
    this.headersSent = true;
    return this;
  }

  write(chunk: unknown): boolean {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
    return true;
  }

  buffered(generatedAtMs: number): BufferedRouteResponse {
    return { status: this.statusCode, headers: { ...this.headers }, body: this.chunks.join(""), generatedAtMs };
  }
}

export function responseStaleness(
  nowMs: number,
  generatedAtMs: number | undefined,
  refreshing: boolean,
  budgetMs: number,
  freshForMs: number,
  reason?: string,
): ConsoleResponseStaleness {
  const stale = generatedAtMs === undefined || nowMs - generatedAtMs > freshForMs;
  return {
    status: generatedAtMs === undefined ? "unavailable" : stale ? "stale" : "fresh",
    stale,
    ageMs: generatedAtMs === undefined ? null : Math.max(0, nowMs - generatedAtMs),
    generatedAt: generatedAtMs === undefined ? null : fixedClock(generatedAtMs).iso(),
    refreshing,
    budgetMs,
    ...(reason ? { reason } : {}),
  };
}

function withJsonStaleness(body: unknown, staleness: ConsoleResponseStaleness): string {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    return JSON.stringify({ ...(body as Record<string, unknown>), staleness });
  }
  return JSON.stringify({ value: body, staleness });
}

function stalenessHeaders(staleness: ConsoleResponseStaleness): Record<string, string> {
  return {
    "x-rmd-cache-state": staleness.stale ? "stale" : "fresh",
    "x-rmd-cache-age-ms": staleness.ageMs === null ? "unknown" : String(staleness.ageMs),
    ...(staleness.generatedAt ? { "x-rmd-generated-at": staleness.generatedAt } : {}),
  };
}

export function sendStaleJson(res: ServerResponse, status: number, body: unknown, staleness: ConsoleResponseStaleness): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...stalenessHeaders(staleness) });
  res.end(withJsonStaleness(body, staleness));
}

/** A weak validator: two bodies with the same bytes share it, whatever their staleness envelope says. */
export function snapshotEtag(body: string): string {
  return `W/"${createHash("sha1").update(body).digest("base64url")}"`;
}

/** RFC 9110 weak comparison of an `If-None-Match` list against one entity tag. */
export function ifNoneMatchHits(header: string | string[] | undefined, etag: string | undefined): boolean {
  if (!header || !etag) return false;
  const opaque = etag.replace(/^W\//, "");
  return (Array.isArray(header) ? header.join(",") : header)
    .split(",")
    .map((tag) => tag.trim())
    .some((tag) => tag === "*" || tag.replace(/^W\//, "") === opaque);
}

/**
 * W1-T13290: a cached 200 body this large is gzipped for a client that accepts it. MEASURED 2026-11-17: /v1/inbox was
 * 9,185,361 bytes of JSON (1,039,748 gzipped) sent uncompressed through the tunnel to the Console.
 */
export const CONSOLE_GZIP_MIN_BYTES = 64 * 1024;

export function writeBufferedResponse(req: IncomingMessage, res: ServerResponse, cached: BufferedRouteResponse, staleness: ConsoleResponseStaleness): void {
  const headers: Record<string, string> = { ...cached.headers, ...stalenessHeaders(staleness), ...(cached.etag ? { etag: cached.etag } : {}) };
  if (cached.status === 200 && ifNoneMatchHits(req.headers?.["if-none-match"], cached.etag)) {
    delete headers["content-type"];
    delete headers["content-length"];
    res.writeHead(304, headers);
    res.end();
    return;
  }
  let body = cached.body;
  if (cached.jsonObject) {
    body = `${body.slice(0, body.lastIndexOf("}"))}${/^\s*\{\s*\}\s*$/.test(body) ? "" : ","}"staleness":${JSON.stringify(staleness)}}`;
  } else if (/application\/json/i.test(headers["content-type"] ?? "")) {
    try {
      body = withJsonStaleness(JSON.parse(cached.body), staleness);
    } catch {
      // Malformed cached JSON keeps its original body; the cache headers still carry staleness.
      body = cached.body;
    }
  }
  if (cached.status === 200 && Buffer.byteLength(body) >= CONSOLE_GZIP_MIN_BYTES && /\bgzip\b/i.test(String(req.headers?.["accept-encoding"] ?? ""))) {
    // W1-T13290: compressed in the libuv thread pool, never on the request thread; any failure sends the plain body.
    gzip(body, { level: 4 }, (error, zipped) => {
      if (error) {
        res.writeHead(cached.status, headers);
        res.end(body);
        return;
      }
      const { "content-length": _plainLength, ...rest } = headers;
      res.writeHead(cached.status, { ...rest, "content-encoding": "gzip", vary: "accept-encoding", "content-length": String(zipped.length) });
      res.end(zipped);
    });
    return;
  }
  res.writeHead(cached.status, headers);
  res.end(body);
}

function isJsonObjectText(buffered: BufferedRouteResponse): boolean {
  if (!/application\/json/i.test(buffered.headers["content-type"] ?? "")) return false;
  try {
    const parsed: unknown = JSON.parse(buffered.body);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    // Malformed JSON is not spliced: writeBufferedResponse's parse path serves it verbatim.
    return false;
  }
}

/** Bumped by every completed write through serve; a snapshot taken before the bump is not served as current. */
export interface ConsoleWriteGeneration {
  current(): number;
  bump(): void;
}

export function createConsoleWriteGeneration(): ConsoleWriteGeneration {
  let generation = 0;
  return { current: () => generation, bump: () => void (generation += 1) };
}

/** Wraps a non-GET route so its completion (success or failure) invalidates every console snapshot. */
export function invalidateSnapshotsOnWrite(route: Route, generation: ConsoleWriteGeneration): Route {
  if (route.method === "GET") return route;
  return {
    ...route,
    handler: async (req, res, ctx) => {
      try {
        await route.handler(req, res, ctx);
      } finally {
        generation.bump();
      }
    },
  };
}

export interface ConsoleSnapshotCacheOptions {
  budgetMs: number;
  /** The route-shaped body served when there is no buffer at all and the live read missed its budget. */
  fallbackBody: (staleness: ConsoleResponseStaleness) => unknown;
  minRefreshMs?: number;
  clock?: Clock;
  generation?: ConsoleWriteGeneration;
  /** Runs a refresh after the current response is written. Default `setImmediate`. */
  defer?: (run: () => void) => void;
  /** Arms the keep-warm refresh. Default an unref'd `setTimeout`. */
  setTimer?: (run: () => void, ms: number) => void;
  /** Restores this route's snapshots at creation and persists each changed one, so a restart answers warm. */
  store?: ConsoleSnapshotStore;
  /** Overrides {@link CONSOLE_SNAPSHOT_FRESH_FOR_MS} for this route. */
  freshForMs?: number;
  /** W1-T14682: receives one `serve.console_snapshot_refresh` row per refresh settle and per missed read budget. */
  log?: (step: string, extra: Record<string, unknown>) => void;
  /** The instance this route serves, named in each refresh row. Default `core`. */
  instance?: string;
  /**
   * W1-T14683: strips every per-reader field from a good body so it can be shared across readers of one url;
   * undefined means that body is not shareable. A route without it never shares a body between readers.
   */
  sharedBody?: (body: string) => string | undefined;
}

/** W1-T14683: the reason a cold reader is answered with another reader's last good body. */
export const SHARED_LAST_GOOD_REASON = "the last good read of this url, shown while this reader's own read computes";

/** The reader-free part of an entry key: the url, plus the route's qualification key when it has one. */
export function sharedKeyOfEntryKey(key: string): string {
  const unqualified = (readerKey: string): string => readerKey.slice(readerKey.lastIndexOf(" ") + 1);
  if (!key.startsWith("[")) return unqualified(key);
  const [readerKey, sourceKey] = JSON.parse(key) as [string, string];
  return JSON.stringify([unqualified(readerKey), sourceKey]);
}

/** W1-T14682: the ledger step naming each refresh of a cached console read. */
export const CONSOLE_SNAPSHOT_REFRESH_STEP = "serve.console_snapshot_refresh";

interface SnapshotEntry {
  key: string;
  cached?: BufferedRouteResponse;
  generation: number;
  refreshPromise?: Promise<void>;
  lastError?: string;
  lastReadAtMs: number;
  lastReq?: IncomingMessage;
  computeMs: number;
  warmArmed: boolean;
  /** Set on an entry restored from the store: the code revision that computed it, until a refresh replaces it. */
  restoredFrom?: string;
  persistedBody?: string;
  persistedAtMs?: number;
}

function defaultSetTimer(run: () => void, ms: number): void {
  setTimeout(run, ms).unref();
}

/** One entry per distinct query, whatever order its parameters arrive in: `?section=fleet&limit=2`
 *  and `?limit=2&section=fleet` are one read, and no two different queries ever share a body. */
export function normalizedReadUrl(rawUrl: string): string {
  const url = new URL(rawUrl, "http://localhost");
  url.searchParams.sort();
  const query = url.searchParams.toString();
  return query ? `${url.pathname}?${query}` : url.pathname;
}

export function createConsoleSnapshotCache(route: Route, options: ConsoleSnapshotCacheOptions): { handler: Route["handler"]; restored: Promise<void> } {
  const clock = options.clock ?? systemClock;
  const generation = options.generation ?? createConsoleWriteGeneration();
  const minRefreshMs = options.minRefreshMs ?? CONSOLE_SNAPSHOT_MIN_REFRESH_MS[route.path] ?? DEFAULT_MIN_REFRESH_MS;
  const defer = options.defer ?? ((run: () => void) => void setImmediate(run));
  const setTimer = options.setTimer ?? defaultSetTimer;
  const { budgetMs } = options;
  const entries = new Map<string, SnapshotEntry>();
  const instance = options.instance ?? "core";
  const logRefresh = (outcome: "ready" | "budget" | "threw", ms: number, reason?: string): void => {
    options.log?.(CONSOLE_SNAPSHOT_REFRESH_STEP, { path: route.path, instance, ms: Math.round(ms), outcome, ...(reason === undefined ? {} : { reason }) });
  };
  // W1-T14683: one reader-free last good body per url, so a one-off reader never starts from the cold fallback.
  const lastGood = new Map<string, BufferedRouteResponse>();
  const share = (key: string, cached: BufferedRouteResponse): void => {
    if (!options.sharedBody || cached.status !== 200) return;
    const body = options.sharedBody(cached.body);
    if (body === undefined) return;
    const sharedKey = sharedKeyOfEntryKey(key);
    const known = lastGood.get(sharedKey);
    if (known && known.generatedAtMs > cached.generatedAtMs) return;
    lastGood.set(sharedKey, { ...cached, body, etag: snapshotEtag(body), jsonObject: isJsonObjectText({ ...cached, body }) });
  };

  const periodOf = (entry: SnapshotEntry): number => Math.max(minRefreshMs, entry.computeMs * COMPUTE_DUTY_DIVISOR);
  const freshForOf = (entry: SnapshotEntry): number =>
    Math.max(periodOf(entry) + budgetMs, options.freshForMs ?? CONSOLE_SNAPSHOT_FRESH_FOR_MS[route.path] ?? 0);
  const viewed = (entry: SnapshotEntry): boolean => clock.now() - entry.lastReadAtMs <= CONSOLE_SNAPSHOT_VIEWER_IDLE_MS;

  const entryFor = (req: IncomingMessage, sourceKey?: string): SnapshotEntry => {
    const readerKey = `${req.headers ? bearerTokenId(req) : "unknown"} ${normalizedReadUrl(req.url ?? route.path)}`;
    const key = sourceKey === undefined ? readerKey : JSON.stringify([readerKey, sourceKey]);
    let entry = entries.get(key);
    if (!entry) {
      entry = { key, generation: -1, lastReadAtMs: clock.now(), lastReq: req, computeMs: 0, warmArmed: false };
      entries.set(key, entry);
      if (entries.size > MAX_ENTRIES_PER_ROUTE) {
        const oldest = [...entries.entries()].sort((a, b) => a[1].lastReadAtMs - b[1].lastReadAtMs)[0];
        entries.delete(oldest[0]);
      }
    }
    return entry;
  };

  const persist = (entry: SnapshotEntry): void => {
    const cached = entry.cached;
    // A recent error is a response receipt, not a measured snapshot to replay after recovery.
    if (!options.store || !cached || cached.status !== 200 || cached.body === entry.persistedBody) return;
    if (entry.persistedAtMs !== undefined && clock.now() - entry.persistedAtMs < CONSOLE_SNAPSHOT_PERSIST_MIN_MS) return;
    entry.persistedBody = cached.body;
    entry.persistedAtMs = clock.now();
    void options.store.save(route.path, entry.key, cached);
  };

  const restored = options.store?.restore(route.path).then((snapshots) => {
    for (const { key, cached, codeRev } of snapshots) {
      // Older versions persisted cold/outage responses. Verify the live route within its normal
      // budget instead of letting yesterday's 503 fail a recovered generation's first smoke read.
      if (cached.status !== 200) continue;
      share(key, cached);
      if (entries.has(key)) continue;
      entries.set(key, { key, cached, generation: generation.current(), lastReadAtMs: 0, computeMs: 0, warmArmed: false, restoredFrom: codeRev, persistedBody: cached.body });
    }
  });

  const keepWarm = (entry: SnapshotEntry): void => {
    if (minRefreshMs <= 0 || entry.warmArmed || !viewed(entry)) return;
    entry.warmArmed = true;
    setTimer(() => {
      entry.warmArmed = false;
      if (viewed(entry) && entry.lastReq) void refresh(entry, entry.lastReq);
    }, periodOf(entry));
  };

  const refresh = (entry: SnapshotEntry, req: IncomingMessage): Promise<void> => {
    if (entry.refreshPromise) return entry.refreshPromise;
    const startedAt = clock.now();
    const startedGeneration = generation.current();
    const buffer = new RouteResponseBuffer();
    entry.refreshPromise = (async () => {
      try {
        await route.handler(req, buffer as unknown as ServerResponse, { params: {} });
        const next = buffer.buffered(startedAt);
        entry.cached = { ...next, etag: snapshotEtag(next.body), jsonObject: isJsonObjectText(next) };
        entry.generation = startedGeneration;
        entry.lastError = undefined;
        entry.restoredFrom = undefined;
        share(entry.key, entry.cached);
        persist(entry);
        logRefresh("ready", clock.now() - startedAt);
      } catch (error) {
        const reason = String((error as Error)?.message ?? error);
        entry.lastError = reason;
        logRefresh("threw", clock.now() - startedAt, reason);
      } finally {
        entry.computeMs = Math.max(0, clock.now() - startedAt);
        entry.refreshPromise = undefined;
        keepWarm(entry);
      }
    })();
    return entry.refreshPromise;
  };

  /** Fresh means within the period this entry refreshes on; a failed last refresh is never fresh. */
  const stalenessOf = (entry: SnapshotEntry, cached: BufferedRouteResponse | undefined): ConsoleResponseStaleness => {
    const staleness = responseStaleness(clock.now(), cached?.generatedAtMs, entry.refreshPromise !== undefined, budgetMs, freshForOf(entry), entry.lastError);
    if (cached && cached.status !== 200) return { ...staleness, status: "unavailable", stale: true };
    if (entry.lastError !== undefined && cached) return { ...staleness, status: "stale", stale: true };
    if (entry.restoredFrom !== undefined) return { ...staleness, status: "stale", stale: true, reason: `restored from before a serve restart (code ${entry.restoredFrom})` };
    const staleSource = cached?.headers[STALE_SOURCE_HEADER];
    if (staleSource) return { ...staleness, status: "stale", stale: true, reason: staleSource };
    return staleness;
  };

  /** No usable buffer: race the live read against the budget, armed BEFORE the read starts (W1-T3925). */
  const raceRefresh = async (entry: SnapshotEntry, req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"budget">((resolve) => {
      deadlineTimer = setTimeout(() => resolve("budget"), budgetMs);
    });
    const refreshDone = refresh(entry, req);
    const outcome = await Promise.race([refreshDone.then(() => "ready" as const), deadline]);
    clearTimeout(deadlineTimer);
    if (outcome === "budget") logRefresh("budget", budgetMs);
    const cached = entry.cached;
    if (outcome === "ready" && cached && entry.generation === generation.current()) {
      writeBufferedResponse(req, res, cached, stalenessOf(entry, cached));
      return;
    }
    const staleness = { ...stalenessOf(entry, cached), status: cached ? ("stale" as const) : ("unavailable" as const), stale: true };
    if (cached) {
      writeBufferedResponse(req, res, cached, staleness);
      return;
    }
    const shared = lastGood.get(sharedKeyOfEntryKey(entry.key));
    if (shared) {
      writeBufferedResponse(req, res, shared, { ...responseStaleness(clock.now(), shared.generatedAtMs, true, budgetMs, freshForOf(entry), entry.lastError),
        status: "stale", stale: true, reason: entry.lastError === undefined ? SHARED_LAST_GOOD_REASON : `${SHARED_LAST_GOOD_REASON}; this reader's read failed: ${entry.lastError}` });
      return;
    }
    sendStaleJson(res, 200, options.fallbackBody(staleness), staleness);
  };

  const handler: Route["handler"] = async (req, res) => {
    if (restored) await restored;
    const settling = route.settle?.();
    if (settling) await settling;
    const qualified = route.cacheQualification?.(req);
    if (qualified && "status" in qualified) {
      res.writeHead(qualified.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(qualified.body));
      return;
    }
    const entry = entryFor(req, qualified?.key);
    const wasViewed = viewed(entry) || entry.restoredFrom !== undefined;
    entry.lastReadAtMs = clock.now();
    entry.lastReq = req;
    const cached = entry.cached;
    const acknowledges = req.headers?.[RECAP_ACK_HEADER] !== undefined;
    const withinBound = cached !== undefined && clock.now() - cached.generatedAtMs <= freshForOf(entry);
    if (!cached || acknowledges || !(wasViewed || withinBound) || entry.generation !== generation.current()) {
      await raceRefresh(entry, req, res);
      return;
    }
    const due = clock.now() - cached.generatedAtMs >= periodOf(entry);
    writeBufferedResponse(req, res, cached, { ...stalenessOf(entry, cached), refreshing: due || entry.refreshPromise !== undefined });
    if (due) defer(() => void refresh(entry, req));
    else keepWarm(entry);
  };

  return { handler, restored: restored ?? Promise.resolve() };
}

/** Runs each named GET route once, in order, off the request path, so its memos are warm before the first reader. */
export function prewarmReadRoutes(routes: readonly Route[], paths: readonly string[], log?: (step: string, extra: Record<string, unknown>) => void): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(async () => {
      for (const path of paths) {
        const route = routes.find((r) => r.method === "GET" && r.path === path);
        if (!route) continue;
        const startedAt = performance.now();
        try {
          await route.handler({ method: "GET", url: path, headers: {} } as IncomingMessage, new RouteResponseBuffer() as unknown as ServerResponse, { params: {} });
          log?.("serve.boot_prewarm", { path, ms: Math.round(performance.now() - startedAt) });
        } catch (error) {
          log?.("serve.boot_prewarm_failed", { path, reason: String((error as Error)?.message ?? error) });
        }
      }
      resolve();
    });
  });
}

let sharedProjectionWorker: ConsoleProjectionWorker | undefined;
/** The process's one projection worker (W1-T4454): the snapshot cache's heavy refreshes compute there, off serve's loop. */
export function consoleProjectionWorker(): ConsoleProjectionWorker {
  sharedProjectionWorker ??= startConsoleProjectionWorker();
  return sharedProjectionWorker;
}
