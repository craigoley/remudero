/**
 * W1-T14881: serve ledgers each GitHub webhook delivery's status and duration from GitHub's own delivery log.
 *
 * Serve's main thread cannot time a request it was too blocked to see arrive (W1-T14808), but GitHub records every
 * delivery it sent: its status code and how long serve took to answer. An unref'd pass, off the request path, pages
 * that log and ledgers each delivery once ({@link deliveryRows}). The newest delivery id ledgered
 * is the cursor, kept in the state dir.
 *
 * W1-T14967: the log read is the GitHub App's OWN webhook (`GET /app/hook/deliveries`), authenticated by an App JWT.
 * An org hook a user created is invisible to the App's installation token (observed 2026-11-26: the hook list answers
 * 200 [] and the hook itself 404), so the App reads the one hook it owns, with the one credential that can see it.
 *
 * Verified against GitHub REST API 2022-11-28: `GET /app/hook/deliveries` takes a JWT (`Authorization: Bearer`), lists
 * deliveries newest first, `per_page` up to 100, with the next page named by a `cursor` in the `Link` header. A
 * delivery's `duration` is in seconds and its `id` is an integer too large for a double, so ids are read from the
 * response text and compared as BigInt. `GET /app/hook/config` (same version, same JWT) names the webhook's url; it answers
 * 404 while the App has no active webhook (observed 2026-11-26 before the webhook was saved Active).
 *
 * W1-T14979: GitHub never retries a delivery serve failed (observed 2026-11-26: 29 of 4,000 timed out at GitHub's
 * 10 s limit, 22 of them minutes after a serve handoff). `POST /app/hook/deliveries/{id}/attempts` (same version, same
 * JWT, answers 202) redelivers one, and the attempt appears in the log later as a new delivery with `redelivery: true`
 * and the same guid. Each failed delivery is redelivered once, after a newer one in the log answered 2xx.
 */
import fs from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import { readLedgerUnionRawLinesAsync } from "./ledger-union.js";
import { realWriteAtomicIo, writeAtomic, type WriteAtomicIo } from "./fs-race-safe.js";
import { GH_APP_ID_ENV, GH_APP_PRIVATE_KEY_PATH_ENV, signAppJwt } from "./github-app.js";

export const GITHUB_DELIVERY_STEP = "github.delivery";
export const GITHUB_DELIVERY_READ_FAILED_STEP = "github.delivery.read_failed";
export const GITHUB_DELIVERY_REDELIVERED_STEP = "github.delivery.redelivered";
export const GITHUB_DELIVERY_LOG_INTERVAL_MS = 5 * 60_000;
/** The hook a row names: the App's own webhook, which has no numeric id of its own in this log. */
export const APP_HOOK_ID = "app";
const APP_HOOK_DELIVERIES_PATH = "app/hook/deliveries?per_page=100";
const APP_HOOK_CONFIG_PATH = "app/hook/config";
/** The route GitHub's webhook posts to; a webhook whose url ends with it is serve's. */
const WEBHOOK_ROUTE_SUFFIX = "/v1/hooks/github";
const GITHUB_API_ROOT = "https://api.github.com/";
const APP_LOG_TIMEOUT_MS = 30_000;
/** W1-T18734: the waits before each retry of a request that failed below HTTP. */
const TRANSPORT_RETRY_DELAYS_MS = [1_000, 4_000];
/** Failure codes that mean no connection was made, so GitHub never saw the request and even a POST is safe to resend. */
const NEVER_SENT_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);
/** GitHub redelivers only deliveries from its last three days, so older ledger rows are never candidates. */
const REDELIVERY_WINDOW_MS = 3 * 24 * 60 * 60_000;
/** GitHub's own webhook timeout: a delivery that took this long was cut off, whatever code the log gives it. */
const GITHUB_TIMEOUT_MS = 10_000;

/** One GitHub GET: the parsed body (ids kept as strings) and the next page's path, when the `Link` header names one. */
export interface DeliveryLogPage { body: unknown; next?: string }
/** A GET by default; W1-T14979's redelivery is the one POST, whose answer carries no body the pass reads. */
export type DeliveryLogApi = (path: string, method?: "GET" | "POST") => Promise<DeliveryLogPage>;

/** A request that failed: its status class, the status when GitHub answered, the network error's code when none did. */
export class DeliveryLogReadError extends RmdError {
  constructor(readonly statusClass: "auth" | "4xx" | "5xx" | "transport", readonly status?: number, readonly code?: string) {
    super("github", GENERIC_EXIT_CODE, `github delivery log read failed (${statusClass})`, { status_class: statusClass });
  }
}

/** JSON whose `id` fields keep their exact digits: a delivery id is larger than Number.MAX_SAFE_INTEGER. */
export function parseKeepingIds(text: string): unknown {
  return JSON.parse(text, (key, value: unknown, context?: { source?: string }) =>
    key === "id" && typeof value === "number" && context?.source !== undefined ? context.source : value);
}

/** The path of the page a `Link` header value names as rel="next", relative to the api root, or undefined. */
export function nextPagePath(link: string | null | undefined): string | undefined {
  const next = link?.split(",").map((part) => /<([^>]+)>;\s*rel="next"/.exec(part)?.[1]).find((url) => url !== undefined);
  if (!next) return undefined;
  const url = new URL(next);
  return `${url.pathname.replace(/^\//, "")}${url.search}`;
}

function statusClassOfCode(status: number): DeliveryLogReadError["statusClass"] {
  if (status === 401 || status === 403) return "auth";
  if (status >= 400 && status < 500) return "4xx";
  return "5xx";
}

/** What `fetch` threw, named: the socket or resolver code under its "fetch failed", else the error's own name. */
function transportCode(error: unknown): string | undefined {
  const { cause, name } = record(error instanceof Error ? { cause: error.cause, name: error.name } : {});
  const code = (cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : typeof name === "string" ? name : undefined;
}

/** The production GET's seams: the env naming the App, the key reader, `fetch` and the wait between retries. */
export interface AppLogApiOptions {
  env?: NodeJS.ProcessEnv;
  readKey?: (path: string) => string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<unknown>;
}

/**
 * The production GET: GitHub's REST API with a Bearer App JWT signed for this call from the App's key. Never an
 * installation token: the App's own hook log answers only to the App. An App not configured here reads as auth.
 *
 * W1-T18734: a request that fails below HTTP is retried before it counts as a failure, because serve's host loses its
 * connection to api.github.com for moments at a time. A POST is resent only when no connection was made
 * ({@link NEVER_SENT_CODES}), so one redelivery is never asked for twice.
 */
export function defaultDeliveryLogApi(opts: AppLogApiOptions = {}): DeliveryLogApi {
  return async (path, method = "GET") => {
    const env = opts.env ?? process.env;
    const appId = env[GH_APP_ID_ENV];
    const keyPath = env[GH_APP_PRIVATE_KEY_PATH_ENV];
    if (!appId || !keyPath) throw new DeliveryLogReadError("auth");
    let jwt: string;
    try {
      jwt = signAppJwt(appId, (opts.readKey ?? ((p: string) => fs.readFileSync(p, "utf8")))(keyPath));
    } catch {
      throw new DeliveryLogReadError("auth");
    }
    const send = async (): Promise<DeliveryLogPage> => {
      const res = await (opts.fetchImpl ?? fetch)(`${GITHUB_API_ROOT}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          Connection: "close",
        },
        signal: AbortSignal.timeout(APP_LOG_TIMEOUT_MS),
      });
      if (!res.ok) throw new DeliveryLogReadError(statusClassOfCode(res.status), res.status);
      // A redelivery answers 202 with nothing the pass needs; its body is drained so the socket closes, never parsed.
      if (method === "POST") return { body: await res.text() };
      return { body: parseKeepingIds(await res.text()), next: nextPagePath(res.headers.get("link")) };
    };
    for (let attempt = 0; ; attempt++) {
      try {
        return await send();
      } catch (error) {
        // GitHub answered: an HTTP refusal, or a body that is not JSON. Neither is the connection's fault.
        if (error instanceof DeliveryLogReadError || error instanceof SyntaxError) throw error;
        const code = transportCode(error);
        const resendable = method === "GET" || (code !== undefined && NEVER_SENT_CODES.has(code));
        const wait = TRANSPORT_RETRY_DELAYS_MS[attempt];
        if (!resendable || wait === undefined) throw new DeliveryLogReadError("transport", undefined, code);
        await (opts.sleep ?? delay)(wait);
      }
    }
  };
}

/** What one delivery-log pass reads and where it writes; `api` is the GitHub read, the default the App-JWT GET. */
export interface DeliveryLogPassOptions {
  stateDir: string;
  log: (step: string, fields: Record<string, unknown>) => void;
  api?: DeliveryLogApi;
  /** The cursor file's writes; the default the real filesystem. */
  cursorIo?: WriteAtomicIo;
  /**
   * W1-T14979: what earlier passes of this process learned about failed and redelivered deliveries; a new one starts
   * from the ledger alone, as a restarted serve does. {@link startGithubDeliveryLogPass} keeps one across its passes.
   * Absent, the pass only ledgers (a one-off read) and redelivers nothing.
   */
  redelivery?: RedeliveryMemory;
}

/**
 * W1-T14979: the deliveries still owed a redelivery and what proves serve answers again. Loaded from the ledger once,
 * then kept current from each pass's own rows, so a long-lived serve does not reread three days of ledger every pass.
 */
export interface RedeliveryMemory {
  loaded: boolean;
  /** Failed, never-redelivered deliveries by id, with their guid. */
  failed: Map<string, string | undefined>;
  /** Delivery ids that have a github.delivery.redelivered row. */
  redelivered: Set<string>;
  /** Guids GitHub already redelivered (a `redelivery: true` delivery), by this pass or by hand. */
  redeliveredGuids: Set<string>;
  /** The newest delivery serve answered 2xx. */
  newestAnswered?: bigint;
}

export function createRedeliveryMemory(): RedeliveryMemory {
  return { loaded: false, failed: new Map(), redelivered: new Set(), redeliveredGuids: new Set() };
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

function cursorPath(stateDir: string): string {
  return join(stateDir, "cache", "github-delivery-log", `${APP_HOOK_ID}.json`);
}

/** The newest delivery id ledgered per hook id. An unreadable file reads as no cursor. */
function readCursors(path: string): Record<string, string> {
  try {
    const parsed = record(JSON.parse(fs.readFileSync(path, "utf8")));
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string" && /^\d+$/.test(entry[1])));
  } catch {
    // Missing and unreadable coincide for the one consumer: either way the next pass reads the newest page only.
    return {};
  }
}

function writeCursors(path: string, cursors: Record<string, string>, io: WriteAtomicIo): void {
  fs.mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  writeAtomic(path, `${JSON.stringify(cursors)}\n`, { io, mode: 0o600 });
}

/**
 * Whether the App has a webhook pointing at serve's route. A 404 is the App with no active webhook; any other refusal
 * is the read's own failure and propagates with its class.
 */
async function appHookPointsAtServe(api: DeliveryLogApi): Promise<boolean> {
  try {
    const url = record((await api(APP_HOOK_CONFIG_PATH)).body).url;
    return typeof url === "string" && url.endsWith(WEBHOOK_ROUTE_SUFFIX);
  } catch (error) {
    if (error instanceof DeliveryLogReadError && error.status === 404) return false;
    throw error;
  }
}

/** The row a delivery is ledgered as: its identity, status and timing. Never its payload or headers. */
function deliveryRow(hookId: string, delivery: Record<string, unknown>): Record<string, unknown> {
  const duration = typeof delivery.duration === "number" ? Math.round(delivery.duration * 1000) : undefined;
  return {
    hook_id: hookId,
    delivery_id: String(delivery.id),
    guid: typeof delivery.guid === "string" ? delivery.guid : undefined,
    event: typeof delivery.event === "string" ? delivery.event : undefined,
    action: typeof delivery.action === "string" ? delivery.action : undefined,
    repository_id: typeof delivery.repository_id === "number" ? delivery.repository_id : undefined,
    status_code: typeof delivery.status_code === "number" ? delivery.status_code : undefined,
    duration_ms: duration,
    delivered_at: typeof delivery.delivered_at === "string" ? delivery.delivered_at : undefined,
    redelivery: delivery.redelivery === true,
  };
}

/** A timeout or a 5xx: GitHub's own timeout is logged as a 500 near 10 s (observed 2026-11-26). */
function deliveryFailed(row: Record<string, unknown>): boolean {
  return (typeof row.status_code === "number" && row.status_code >= 500)
    || (typeof row.duration_ms === "number" && row.duration_ms >= GITHUB_TIMEOUT_MS);
}

/** A delivery that serve answered 2xx in time, on GitHub's first try: nothing is owed for it and nothing is unusual in it. */
function ordinarilyAnswered(row: Record<string, unknown>): boolean {
  return typeof row.status_code === "number" && row.status_code >= 200 && row.status_code < 300 && !deliveryFailed(row) && row.redelivery !== true;
}

/** Answered deliveries of one kind in a summary row; a duration GitHub did not give is null. */
type AnsweredGroup = [event: string | null, action: string | null, repositoryId: number | null, statusCode: number, durationsMs: (number | null)[]];

/**
 * W1-T19728 — the rows of one pass. INVARIANT an-open-delivery-keeps-its-own-row: a delivery that failed, timed out, was refused,
 * has no status or is a redelivery is a row of its own, and comes first, so a serve that stops between two rows has written what
 * is still owed. The answered ones follow as one row with the count and every duration. That row names the newest of them as its
 * `delivery_id`, as the row of that one delivery did, so a reader that asks when serve last answered reads old and new rows alike.
 */
function deliveryRows(hookId: string, fresh: ReadonlyArray<Record<string, unknown>>): Record<string, unknown>[] {
  const rows = fresh.map((delivery) => deliveryRow(hookId, delivery));
  const answered = rows.filter(ordinarilyAnswered);
  const open = rows.filter((row) => !ordinarilyAnswered(row));
  const newest = answered.at(-1);
  if (newest === undefined) return open;
  const by = new Map<string, AnsweredGroup>();
  for (const row of answered) {
    const kind = [row.event ?? null, row.action ?? null, row.repository_id ?? null, row.status_code];
    const key = JSON.stringify(kind);
    const group = by.get(key) ?? [...kind, []] as unknown as AnsweredGroup;
    group[4].push(typeof row.duration_ms === "number" ? row.duration_ms : null);
    by.set(key, group);
  }
  return [...open, { hook_id: hookId, delivery_id: newest.delivery_id, status_code: newest.status_code, redelivery: false, deliveries: answered.length,
    first_delivery_id: answered[0]!.delivery_id, first_delivered_at: answered[0]!.delivered_at, delivered_at: newest.delivered_at, by: [...by.values()] }];
}

/** The deliveries that a `github.delivery` row stands for, each in the form of a row of its own without its id. Any other row
 *  stands for itself. */
export function loggedDeliveries(row: Record<string, unknown>): Record<string, unknown>[] {
  if (row.step !== GITHUB_DELIVERY_STEP || !Array.isArray(row.by)) return [row];
  const { by, deliveries: _deliveries, delivery_id: _id, delivered_at: _at, first_delivery_id: _firstId, first_delivered_at: _first, ...shared } = row;
  return (by as AnsweredGroup[]).flatMap(([event, action, repositoryId, statusCode, durations]) => durations.map((ms) => ({ ...shared,
    ...(event === null ? {} : { event }), ...(action === null ? {} : { action }), ...(repositoryId === null ? {} : { repository_id: repositoryId }),
    status_code: statusCode, ...(ms === null ? {} : { duration_ms: ms }) })));
}

/** Folds one github.delivery or github.delivery.redelivered row of the App hook into the memory. */
function absorb(memory: RedeliveryMemory, step: unknown, row: Record<string, unknown>): void {
  const deliveryId = typeof row.delivery_id === "string" && /^\d+$/.test(row.delivery_id) ? row.delivery_id : undefined;
  if (row.hook_id !== APP_HOOK_ID || deliveryId === undefined) return;
  const guid = typeof row.guid === "string" ? row.guid : undefined;
  if (step === GITHUB_DELIVERY_REDELIVERED_STEP) {
    memory.redelivered.add(deliveryId);
    memory.failed.delete(deliveryId);
    return;
  }
  if (row.redelivery === true) {
    if (guid !== undefined) memory.redeliveredGuids.add(guid);
  } else if (deliveryFailed(row)) {
    if (!memory.redelivered.has(deliveryId)) memory.failed.set(deliveryId, guid);
    return;
  }
  const answered = typeof row.status_code === "number" && row.status_code >= 200 && row.status_code < 300 && !deliveryFailed(row);
  if (answered && (memory.newestAnswered === undefined || BigInt(deliveryId) > memory.newestAnswered)) memory.newestAnswered = BigInt(deliveryId);
}

/**
 * W1-T14979 (invariant:redelivered-at-most-once): redelivers each failed delivery older than the newest one serve
 * answered 2xx, oldest first. The github.delivery.redelivered row is written BEFORE the POST, and the ledger is what a
 * restarted pass reads, so a crash between the two loses that one redelivery and never repeats it. A ledger that cannot
 * be read whole writes one `ledger` read_failed row and redelivers nothing: an unread archive could hold the row that
 * says a delivery was already redelivered. A refused POST writes its read_failed row and ends the pass's redeliveries;
 * the delivery it refused keeps its row, so it is never retried.
 */
async function redeliverFailed(deps: DeliveryLogPassOptions, api: DeliveryLogApi, memory: RedeliveryMemory,
  fresh: ReadonlyArray<Record<string, unknown>>): Promise<boolean> {
  if (!memory.loaded) {
    const read = await readLedgerUnionRawLinesAsync(deps.stateDir, {
      step: [GITHUB_DELIVERY_STEP, GITHUB_DELIVERY_REDELIVERED_STEP],
      rotationWindowMs: REDELIVERY_WINDOW_MS,
      minRotations: 1,
      refuseIncomplete: true,
    });
    if (!read.ok) {
      deps.log(GITHUB_DELIVERY_READ_FAILED_STEP, { hook_id: APP_HOOK_ID, status_class: "ledger", unread: read.unread.length });
      return false;
    }
    // The step filter kept only lines it parsed, so each one parses.
    for (const line of read.rawLines) {
      const row = record(JSON.parse(line));
      absorb(memory, row.step, row);
    }
    memory.loaded = true;
  }
  for (const delivery of fresh) absorb(memory, GITHUB_DELIVERY_STEP, deliveryRow(APP_HOOK_ID, delivery));
  const answered = memory.newestAnswered;
  if (answered === undefined) return true;
  const owedNow = (): Array<[string, string | undefined]> => [...memory.failed]
    .filter(([deliveryId, guid]) => BigInt(deliveryId) < answered && !(guid !== undefined && memory.redeliveredGuids.has(guid)))
    .sort(([a], [b]) => (BigInt(a) < BigInt(b) ? -1 : 1));
  if (owedNow().length === 0) return true;
  // Another serve process (a handoff's other generation) may have redelivered one of these since this memory loaded:
  // its github.delivery.redelivered row, re-read here before any POST, stops this one.
  const reread = await readLedgerUnionRawLinesAsync(deps.stateDir, {
    step: [GITHUB_DELIVERY_REDELIVERED_STEP],
    rotationWindowMs: REDELIVERY_WINDOW_MS,
    minRotations: 1,
    refuseIncomplete: true,
  });
  if (!reread.ok) {
    deps.log(GITHUB_DELIVERY_READ_FAILED_STEP, { hook_id: APP_HOOK_ID, status_class: "ledger", unread: reread.unread.length });
    return false;
  }
  for (const line of reread.rawLines) {
    const row = record(JSON.parse(line));
    absorb(memory, row.step, row);
  }
  for (const [deliveryId, guid] of owedNow()) {
    const row = { hook_id: APP_HOOK_ID, delivery_id: deliveryId, guid };
    deps.log(GITHUB_DELIVERY_REDELIVERED_STEP, row);
    absorb(memory, GITHUB_DELIVERY_REDELIVERED_STEP, row);
    try {
      await api(`app/hook/deliveries/${deliveryId}/attempts`, "POST");
    } catch (error) {
      // Recorded, not erased: the class names why GitHub refused, and the row above keeps the delivery from a retry.
      const statusClass = error instanceof DeliveryLogReadError ? error.statusClass : "transport";
      const status = error instanceof DeliveryLogReadError ? error.status : undefined;
      const code = error instanceof DeliveryLogReadError ? error.code : undefined;
      deps.log(GITHUB_DELIVERY_READ_FAILED_STEP, { hook_id: APP_HOOK_ID, status_class: statusClass, delivery_id: deliveryId,
        ...(status === undefined ? {} : { status }), ...(code === undefined ? {} : { code }) });
      return false;
    }
  }
  return true;
}

/**
 * One pass: every App-hook delivery newer than the cursor, oldest first. A first pass starts at the newest page: GitHub
 * keeps days of deliveries, and the measure starts when serve does. A failed GET writes one read_failed row and leaves
 * the cursor. A page that is not an array writes one read_failed row too (W1-T14923): a pass never ends unsaid. An App
 * whose webhook is missing or points elsewhere writes one no_hook row, the class main wrote for an org with no hook.
 *
 * The cursor is saved BEFORE its rows are appended, so a cursor that cannot be saved (a refused rename) appends nothing
 * and writes one `cursor` read_failed row: the next pass reads the same deliveries and ledgers each one once. Saving
 * after appending would replay every row of that pass on the next one. What remains is a process killed between the
 * save and the synchronous append loop, which would skip that pass's rows; no await separates the two.
 *
 * W1-T14979: then, given a {@link RedeliveryMemory}, each failed delivery is redelivered once ({@link redeliverFailed}); a pass whose ledger read or
 * redelivery POST was refused reports `failed`, with the rows it ledgered still counted.
 */
export async function runGithubDeliveryLogPass(deps: DeliveryLogPassOptions): Promise<{ ledgered: number; failed: boolean }> {
  const api = deps.api ?? defaultDeliveryLogApi();
  const path = cursorPath(deps.stateDir);
  const cursors = readCursors(path);
  const hookId = APP_HOOK_ID;
  try {
    if (!(await appHookPointsAtServe(api))) {
      deps.log(GITHUB_DELIVERY_READ_FAILED_STEP, { hook_id: hookId, status_class: "no_hook" });
      return { ledgered: 0, failed: true };
    }
    const cursor = cursors[hookId] === undefined ? undefined : BigInt(cursors[hookId]!);
    const fresh: Array<Record<string, unknown>> = [];
    let page: string | undefined = APP_HOOK_DELIVERIES_PATH;
    while (page !== undefined) {
      const { body, next }: DeliveryLogPage = await api(page);
      if (!Array.isArray(body)) {
        // A 2xx whose body is not the delivery list: GitHub's own `message`, when it sent one, names why.
        const message = record(body).message;
        deps.log(GITHUB_DELIVERY_READ_FAILED_STEP, { hook_id: hookId, status_class: "shape", ...(typeof message === "string" ? { message } : {}) });
        return { ledgered: 0, failed: true };
      }
      const deliveries = body.map(record).filter((d) => typeof d.id === "string" && /^\d+$/.test(d.id));
      const newer = cursor === undefined ? deliveries : deliveries.filter((d) => BigInt(d.id as string) > cursor);
      fresh.push(...newer);
      // Newest first: a page that reaches the cursor, or a log read for the first time, ends the walk.
      page = cursor === undefined || newer.length < deliveries.length ? undefined : next;
    }
    if (fresh.length > 0) {
      fresh.sort((a, b) => (BigInt(a.id as string) < BigInt(b.id as string) ? -1 : 1));
      try {
        writeCursors(path, { ...cursors, [hookId]: String(fresh.at(-1)!.id) }, deps.cursorIo ?? realWriteAtomicIo);
      } catch (error) {
        // Not a read failure: the deliveries were read, but a cursor that cannot be saved must not be passed, or the next
        // pass ledgers them again. The errno names why the state dir refused.
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        deps.log(GITHUB_DELIVERY_READ_FAILED_STEP, { hook_id: hookId, status_class: "cursor", ...(typeof code === "string" ? { code } : {}) });
        return { ledgered: 0, failed: true };
      }
      for (const row of deliveryRows(hookId, fresh)) deps.log(GITHUB_DELIVERY_STEP, row);
    }
    if (deps.redelivery === undefined) return { ledgered: fresh.length, failed: false };
    const redelivered = await redeliverFailed(deps, api, deps.redelivery, fresh);
    return { ledgered: fresh.length, failed: !redelivered };
  } catch (error) {
    const statusClass = error instanceof DeliveryLogReadError ? error.statusClass : "transport";
    const code = error instanceof DeliveryLogReadError ? error.code : undefined;
    deps.log(GITHUB_DELIVERY_READ_FAILED_STEP, { hook_id: hookId, status_class: statusClass, ...(code === undefined ? {} : { code }) });
    return { ledgered: 0, failed: true };
  }
}

/** W1-T14881: runs {@link runGithubDeliveryLogPass} every interval, unref'd and never two at once. Returns the stop. */
export function startGithubDeliveryLogPass(deps: DeliveryLogPassOptions & { intervalMs?: number }): () => void {
  let running = false;
  const passDeps = { ...deps, redelivery: deps.redelivery ?? createRedeliveryMemory() };
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void runGithubDeliveryLogPass(passDeps).finally(() => { running = false; });
  }, deps.intervalMs ?? GITHUB_DELIVERY_LOG_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
