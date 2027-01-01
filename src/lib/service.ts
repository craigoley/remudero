/**
 * lib/service.ts — the daemon's service surface v0 (W3-T1a, MASTER-PLAN §7A).
 *
 * INVARIANT: one HTTP server, one port, serves every REST route and SSE stream, bearer-scoped read
 * vs. write — no client gets a private backdoor (§7A). Generic mechanism only, pure and testable,
 * every side effect injected (mirrors lib/daemon.ts); concrete routes are `rmd serve`'s to wire.
 *
 * `write` implies `read`, compared constant-time (`timingSafeEqual`, never `===`, to avoid a
 * timing leak). 401 is "who are you", 403 is "I know you, you may not"; an unknown path is 404
 * regardless of auth. SSE is a subscribe/unsubscribe contract, not an event source — a caller's
 * `subscribe(send)` owns what streams. v0 routing is exact-match only (no params/wildcards).
 *
 * FALSIFIER: test/route-scope-matrix.test.ts, test/serve.test.ts.
 * Why: docs/forensics/service.md#module-header (W3-T1a, W3-T1b, W3-T1c).
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createPublicKey, randomBytes, timingSafeEqual, verify as verifySignature } from "node:crypto";
import { systemClock, type Clock } from "./clock.js";

/** Bearer scope a route (or SSE stream) requires. `write` implies `read`. */
export type Scope = "read" | "write";

/**
 * A write route's CONSEQUENCE class (W1-T404): `low` is reversible bookkeeping, `middle` reversible
 * but disruptive, `high` spends money or moves code. Declarative on {@link Route}.
 * Why: docs/forensics/service.md#writetier (W1-T404).
 */
export type WriteTier = "low" | "middle" | "high";

const WRITE_TIER_RANK: Record<WriteTier, number> = { low: 1, middle: 2, high: 3 };

/** True iff a `granted` write tier meets a `required` one — higher tiers imply lower ones,
 *  mirroring `write`→`read` in {@link Scope}. `undefined` is never read as the lowest tier. */
export function writeTierSatisfies(granted: WriteTier | undefined, required: WriteTier): boolean {
  if (!granted) return false;
  return WRITE_TIER_RANK[granted] >= WRITE_TIER_RANK[required];
}

/** Every write-scoped route in `routes` with no declared {@link Route.tier} (design iii) — the
 *  completeness check against the REAL assembled table. Empty ⇒ every write route is classified. */
function writeRoutesMissingTier(routes: readonly Route[]): string[] {
  return routes.filter((r) => r.scope === "write" && !r.tier).map((r) => `${r.method} ${r.path}`);
}

/** Runs {@link writeRoutesMissingTier} and THROWS on a non-empty result rather than merely
 *  reporting — the stronger, "runs inside the product function" form design (iii-a) calls for. */
export function assertWriteTiersComplete(routes: readonly Route[]): void {
  const missing = writeRoutesMissingTier(routes);
  if (missing.length > 0) {
    throw new Error(`write-scoped route(s) with no declared WriteTier: ${missing.join(", ")}`);
  }
}

/**
 * A read route's sensitivity label (W1-T495), the read-side twin of {@link WriteTier}. Absence means
 * "ordinary read", enforced once {@link ServiceOptions.enforceReadSensitivity} is on.
 * Why: docs/forensics/service.md#readsensitivity (W1-T495).
 */
export type ReadSensitivity = "sensitive";

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Reserved for future path params (v0 routing is exact-match only, so always `{}` today). */
export interface RouteContext {
  params: Record<string, string>;
}

export type RouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RouteContext,
) => void | Promise<void>;

/** One plain REST route: an exact `method` + `path` match gated by `scope`. */
export interface Route {
  method: Method;
  path: string;
  scope: Scope;
  handler: RouteHandler;
  /** Qualifies a cached read before any buffer/304 answers. No compute. */
  cacheQualification?: (req: IncomingMessage) => { key: string } | { status: number; body: unknown } | undefined;
  /** Awaited before `cacheQualification`, when a held source is too old to answer and its renewal is already running. */
  settle?: () => Promise<void> | undefined;
  /** Also accepts the bearer via `?token=`. ONLY on the HTML shell (`GET /`): a browser navigation
   *  can't send `Authorization` (W1-T139). NEVER on an API route — a URL token leaks via `Referer`/logs. */
  allowQueryToken?: boolean;
  /** This route's {@link WriteTier} (W1-T404), declared never derived. Write routes only; every one
   *  must carry one ({@link writeRoutesMissingTier}). Enforced once {@link ServiceOptions.enforceWriteTiers} is on. */
  tier?: WriteTier;
  /** Bound raw request bytes before the HIGH-tier confirmation check consumes a nonce. */
  maxBodyBytes?: number;
  /** This read route's {@link ReadSensitivity} (W1-T495), declared never derived. Read routes only;
   *  enforced once {@link ServiceOptions.enforceReadSensitivity} is on. */
  sensitivity?: ReadSensitivity;
  /** SELF-AUTHENTICATED (W1-T2568): the handler verifies the caller itself (e.g. HMAC over the raw
   *  body). Bypasses scope/tier/sensitivity dispatch entirely — the handler must verify first, fail
   *  closed, and use {@link readBoundedRawBody}. */
  selfAuthenticated?: boolean;
}

/** Push one SSE event or comment. The optional id is a transport field, never JSON data. */
export type SseSend = ((event: string, data: unknown, id?: string) => void) & {
  comment?: (text: string) => void;
  /** Send one last event and end the stream (serve's drain hands a stream over this way). */
  end?: (event: string, data: unknown) => void;
};

/** One SSE stream: an exact GET `path` match gated by `scope`. */
export interface SseRoute {
  path: string;
  scope: Scope;
  /** Called once per connection after the scope check. Returns a cleanup invoked on disconnect. */
  subscribe: (send: SseSend, req?: IncomingMessage) => () => void;
}

/** The bearer tokens this surface accepts. `write` also satisfies `read`-scoped routes. */
export interface ServiceTokens {
  read: string;
  write: string;
  ingest?: string;
}

/**
 * Tailnet-identity auth, ADDITIVE to the bearer tokens (W1-T371): consulted first but only ever ADDS
 * a grant, so a Tailscale failure falls through to the token.
 *
 * Two gates, both required: INTERFACE (`trustedLocalAddress`, the only address Serve's identity
 * headers are trusted on) and ALLOWLIST (`capability`, a Tailscale ACL app-capability per NODE).
 * Funnel traffic carries neither header, so it fails closed.
 *
 * FALSIFIER: test/tailnet-identity-scope.test.ts.
 * Why: docs/forensics/service.md#identityauth (W1-T371, Tailscale Serve identity-headers guidance).
 */
export interface IdentityAuth {
  /** Local address (`req.socket.localAddress`) identity headers are honored on; a request elsewhere
   *  never consults `capability`, forged header or not. */
  trustedLocalAddress: string;
  /** The Tailscale ACL app-capability name an allowlisted node must be granted. */
  capability: string;
}

/** The auth/identity extension seam (W1-T430). {@link createService} wires identity first (additive),
 *  then the token fallback, then `ServiceOptions.providers`. */
export interface IdentityProvider {
  /** Provenance label carried to {@link IdentityGrant.provider}: separates 401 (nobody vouched) from 403 (underscoped). */
  readonly name: string;
  /** Granted scopes, or `undefined` = "try the next provider" (not a denial); only when every provider
   *  answers `undefined` does the request fail closed (401). `allowQueryToken` is true only for the HTML shell. */
  grant(req: IncomingMessage, allowQueryToken: boolean): ReadonlySet<Scope> | undefined;
  /** The {@link WriteTier} this provider's `write` grant reaches (W1-T404), a provider property.
   *  `undefined` satisfies no tier once {@link ServiceOptions.enforceWriteTiers} is on. */
  readonly writeTier?: WriteTier;
  /** Whether this provider's `read` grant reaches a `"sensitive"` {@link Route} (W1-T495); `undefined`
   *  reaches none once {@link ServiceOptions.enforceReadSensitivity} is on. */
  readonly readSensitivity?: ReadSensitivity;
  /** W1-T4244 — a PER-REQUEST grant, used instead of `grant` when present: its own `tier`/`actor`
   *  replace {@link writeTier}. `undefined` means "not mine"; answer it synchronously (see {@link grantedScopes}). */
  authorize?(req: IncomingMessage, allowQueryToken: boolean): IdentityResolution | undefined | Promise<IdentityResolution | undefined>;
  /** W1-T13181 — why this provider granted nothing to `req`, read only once every provider has
   *  refused it (401). A fixed word, never a credential value; absent reads as `not_granted`. */
  refusalReason?(req: IncomingMessage, allowQueryToken: boolean): ProviderRefusalReason;
}

/** W1-T13181 — the kinds of credential a request carried. Names a kind only, never a value. */
export type PresentedCredential = "bearer" | "operator_session" | "access" | "tailnet_identity" | "none";

/** W1-T13181 — the fixed words a provider uses to say why it granted nothing. */
export type ProviderRefusalReason =
  | "no_credential"
  | "unknown_token"
  | "malformed_header"
  | "expired_session"
  | "unknown_session"
  | "unverified_access"
  | "untrusted_identity"
  | "other_route"
  | "not_granted";

/** W1-T13181 — one provider's answer on a `service.unauthorized` row. */
export interface ProviderRefusal {
  provider: string;
  reason: ProviderRefusalReason;
}

/** What an {@link IdentityProvider.authorize} hands back for a request it verified (W1-T4244). */
export interface IdentityResolution {
  scopes: ReadonlySet<Scope>;
  tier?: WriteTier;
  /** WHO acted, carried to every route through {@link verifiedActor}; absent for a shared credential. */
  actor?: string;
}

/** What dispatch hands back once a provider recognizes a request: the scopes plus the granting provider. */
export interface IdentityGrant {
  scopes: ReadonlySet<Scope>;
  provider: string;
  /** The granting provider's {@link IdentityProvider.writeTier} (W1-T404). */
  tier?: WriteTier;
  /** The granting provider's {@link IdentityProvider.readSensitivity} (W1-T495). */
  readSensitivity?: ReadSensitivity;
  actor?: string;
}

/** The verified actor's slot on the request — a symbol key, so no header can ever set it. */
const VERIFIED_ACTOR = Symbol.for("remudero.service.verifiedActor");
const VERIFIED_STEP_UP_ACTOR = Symbol.for("remudero.service.verifiedStepUpActor");
const VERIFIED_CONFIRM_ACTION = Symbol.for("remudero.service.verifiedConfirmAction");

/** W1-T4244 — who the dispatch verified, or `undefined` for the shared bearer token. panel-actions.ts's
 *  `bearerTokenId` reads this first, so every route's existing ledger `origin` names the operator. */
export function verifiedActor(req: IncomingMessage): string | undefined {
  const actor = (req as unknown as Record<symbol, unknown>)[VERIFIED_ACTOR];
  return typeof actor === "string" ? actor : undefined;
}

/** The actor whose signed operator session proves a fresh second factor on this request. */
export function verifiedStepUpActor(req: IncomingMessage): string | undefined {
  const actor = (req as unknown as Record<symbol, unknown>)[VERIFIED_STEP_UP_ACTOR];
  return typeof actor === "string" ? actor : undefined;
}

export interface ServiceOptions {
  tokens: ServiceTokens;
  /** Additive tailnet-identity auth — see {@link IdentityAuth}. Omitted: identity is never consulted, byte-for-byte the pre-W1-T371 behavior. */
  identity?: IdentityAuth;
  /** Extra {@link IdentityProvider}s consulted after the two built-in grantors (W1-T430). */
  providers?: IdentityProvider[];
  /** W1-T4244 — {@link operatorSessionIdentityProvider}, consulted BEFORE the bearer token: the console
   *  sends both, and the bearer answering first would pin the operator at `low`. */
  operatorSession?: IdentityProvider;
  routes?: Route[];
  sse?: SseRoute[];
  /** One ledger line per auth decision / SSE lifecycle event / handler error. */
  log?: (step: string, extra?: Record<string, unknown>) => void;
  /** Turns ON tier + second-factor enforcement (W1-T404); OFF by default. `rmd serve` sets `true`
   *  (W1-T500) with {@link makeConfirmNonceRoute} mounted.
   *  Why: docs/forensics/service.md#enforcewritetiers (W1-T404, W1-T500). */
  enforceWriteTiers?: boolean;
  /** Turns ON sensitivity enforcement (W1-T495); OFF by default, ships dark.
   *  Why: docs/forensics/service.md#enforcereadsensitivity (W1-T495). */
  enforceReadSensitivity?: boolean;
  /** The nonce store HIGH-tier routes consult (W1-T404). Defaults to a fresh {@link createConfirmNonceStore}. */
  confirmNonces?: ConfirmNonceStore;
}

/** The exact route and payload a nonce authorizes (W1-T404) — bound to the action, not a time window. */
export interface ConfirmNonceAction {
  method: Method;
  path: string;
  /** The raw body text, byte for byte — never a re-serialized object. */
  payload: string;
}

/** A successful dispatcher nonce spend, unavailable to handlers invoked outside createService. */
export function verifiedConfirmAction(req: IncomingMessage): ConfirmNonceAction | undefined {
  const action = (req as unknown as Record<symbol, unknown>)[VERIFIED_CONFIRM_ACTION];
  if (typeof action !== "object" || action === null) return undefined;
  const value = action as Partial<ConfirmNonceAction>;
  return typeof value.method === "string" && typeof value.path === "string" && typeof value.payload === "string"
    ? value as ConfirmNonceAction : undefined;
}

/** Single-use, action-and-payload-bound second factor. `consume` verifies AND SPENDS in one step. */
export interface ConfirmNonceStore {
  issue(action: ConfirmNonceAction): string;
  consume(nonce: string, action: ConfirmNonceAction): boolean;
  /** Entries not yet consumed or swept (W1-T451) — test-only, dispatch never reads it. */
  size(): number;
}

/** The nonce's TTL (W1-T451): one round trip — issue, read, spend. Five minutes is ~two orders past
 *  a careful read, yet bounded.
 *  Why: docs/forensics/service.md#confirm_nonce_ttl_ms (W1-T451). */
export const CONFIRM_NONCE_TTL_MS = 5 * 60 * 1000;

interface StoredConfirmNonce {
  action: ConfirmNonceAction;
  issuedAt: number;
}

/** In-memory default; `randomToken`/`now` are injectable for tests. */
export function createConfirmNonceStore(
  randomToken: () => string = () => randomBytes(24).toString("hex"),
  now: () => number = () => Date.now(),
): ConfirmNonceStore {
  const pending = new Map<string, StoredConfirmNonce>();
  return {
    issue(action) {
      // Eviction is separate from expiry, swept here amortised over calls (W1-T451, design ii).
      // Why: docs/forensics/service.md#createconfirmnoncestore-issue.
      const nowMs = now();
      // Same `>=` age comparison as `consume`: a nonce at the TTL boundary is swept as it is refused.
      for (const [staleNonce, entry] of pending) {
        if (nowMs - entry.issuedAt >= CONFIRM_NONCE_TTL_MS) pending.delete(staleNonce);
      }
      const nonce = randomToken();
      pending.set(nonce, { action, issuedAt: nowMs });
      return nonce;
    },
    consume(nonce, action) {
      const recorded = pending.get(nonce);
      pending.delete(nonce); // single-use regardless of outcome — a wrong guess spends it too.
      if (!recorded) return false;
      // A TTL check here also bounds a burned confirmation's usefulness to an attacker.
      // Why: docs/forensics/service.md#createconfirmnoncestore-consume (W1-T451, design iii).
      if (now() - recorded.issuedAt >= CONFIRM_NONCE_TTL_MS) return false;
      return recorded.action.method === action.method && recorded.action.path === action.path && safeEqual(recorded.action.payload, action.payload);
    },
    size() {
      return pending.size;
    },
  };
}

interface ConfirmNonceRequestBody {
  method: Method;
  path: string;
  payload: string;
}

function validateConfirmNonceRequest(body: unknown): { error: string } | ConfirmNonceRequestBody {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { error: "body must be a JSON object" };
  const b = body as Record<string, unknown>;
  const methods: Method[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
  if (typeof b.method !== "string" || !(methods as string[]).includes(b.method)) return { error: `method must be one of ${methods.join(", ")}` };
  if (typeof b.path !== "string" || !b.path.startsWith("/")) return { error: "path must be a string starting with /" };
  if (typeof b.payload !== "string") return { error: "payload must be a string" };
  return { method: b.method as Method, path: b.path, payload: b.payload };
}

/**
 * `POST /v1/confirm` (design iv): names the exact `{method, path, payload}` a HIGH-tier call
 * will make and returns a nonce that call must present (`X-Confirm-Nonce`). Plain write scope —
 * requesting a nonce grants nothing; the target route's own tier + nonce check is the real gate.
 */
export function makeConfirmNonceRoute(store: ConfirmNonceStore): Route {
  return {
    method: "POST",
    path: "/v1/confirm",
    scope: "write",
    // A socket error reading the body is deliberately NOT caught: it propagates to createService's
    // dispatch catch (500, `service.error`), never pretending to be a client-input 400.
    handler: async (req, res) => {
      const raw = await readRawBody(req);
      let parsed: unknown;
      try {
        parsed = raw.trim() ? JSON.parse(raw) : {};
      } catch {
        sendJson(res, 400, { error: "invalid_request", detail: "body is not valid JSON" });
        return;
      }
      const validated = validateConfirmNonceRequest(parsed);
      if ("error" in validated) {
        sendJson(res, 400, { error: "invalid_request", detail: validated.error });
        return;
      }
      const nonce = store.issue(validated);
      sendJson(res, 200, { nonce });
    },
  };
}

/**
 * The raw body, MEMOISED ON THE REQUEST (W1-T500): a stream reads once and the HIGH-tier nonce check
 * reads first, so downstream handlers need the cached bytes. `Symbol.for` keyed so panel-actions.ts's
 * `readJsonBody` resolves the same cache.
 * Why: docs/forensics/service.md#raw_body_cache (W1-T500).
 */
export const RAW_BODY_CACHE = Symbol.for("remudero.service.rawBody");

/** Read + buffer a body verbatim, never JSON-parsed — what a nonce's `payload` binds against.
 *  Rejects (never throws synchronously) on a socket error. */
function readRawBody(req: IncomingMessage): Promise<string> {
  const cached = (req as unknown as Record<symbol, unknown>)[RAW_BODY_CACHE];
  if (typeof cached === "string") return Promise.resolve(cached);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      (req as unknown as Record<symbol, unknown>)[RAW_BODY_CACHE] = raw;
      resolve(raw);
    });
    req.on("error", reject);
  });
}

/** Thrown by {@link readBoundedRawBody} on an over-bound body (W1-T2568); later bytes are drained
 *  unbuffered so the caller gets a 413, not a reset. */
export class RawBodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`request body exceeds the ${maxBytes}-byte bound`);
    this.name = "RawBodyTooLargeError";
  }
}

/**
 * Like {@link readRawBody} (same {@link RAW_BODY_CACHE}) but BOUNDED (W1-T2568): over `maxBytes`
 * rejects with {@link RawBodyTooLargeError}. For `selfAuthenticated` handlers (github-event-wake.ts).
 */
export function readBoundedRawBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const cached = (req as unknown as Record<symbol, unknown>)[RAW_BODY_CACHE];
  if (typeof cached === "string") {
    if (Buffer.byteLength(cached, "utf8") > maxBytes) return Promise.reject(new RawBodyTooLargeError(maxBytes));
    return Promise.resolve(cached);
  }
  return new Promise((resolve, reject) => {
    let receivedBytes = 0;
    let settled = false;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      receivedBytes += chunk.length;
      if (receivedBytes > maxBytes) {
        settled = true;
        reject(new RawBodyTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8");
      (req as unknown as Record<symbol, unknown>)[RAW_BODY_CACHE] = raw;
      resolve(raw);
    });
    req.on("error", (e) => {
      if (settled) return;
      settled = true;
      reject(e);
    });
  });
}

const READ_ONLY: ReadonlySet<Scope> = new Set<Scope>(["read"]);
const READ_WRITE: ReadonlySet<Scope> = new Set<Scope>(["read", "write"]);

/** Constant-time string compare — a naive `===` leaks a valid token's length/prefix via timing. */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  // timingSafeEqual throws on a length mismatch, so length is checked (cheaply) first.
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (!header) return undefined;
  const match = /^Bearer (.+)$/.exec(header);
  return match?.[1];
}

/** The `?token=` credential, read ONLY for an `allowQueryToken` route (the HTML shell). */
function queryToken(req: IncomingMessage): string | undefined {
  const raw = new URL(req.url ?? "/", "http://localhost").searchParams.get("token");
  return raw && raw.length > 0 ? raw : undefined;
}

/** Scopes from tailnet identity ({@link IdentityAuth}'s two gates); `undefined` falls through to the bearer. */
function identityGrantedScopes(identity: IdentityAuth | undefined, req: IncomingMessage): ReadonlySet<Scope> | undefined {
  if (!identity) return undefined;
  // Gate 1 INTERFACE: a header on any other bound address is untrusted, forged or not.
  if (req.socket.localAddress !== identity.trustedLocalAddress) return undefined;
  // Gate 2 ALLOWLIST: an unlisted node has no entry for `identity.capability` in this header.
  const raw = req.headers["tailscale-app-capabilities"];
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (!header) return undefined;
  let capabilities: unknown;
  try {
    capabilities = JSON.parse(header);
  } catch {
    return undefined; // malformed header -- never a grant, never a crash.
  }
  if (typeof capabilities !== "object" || capabilities === null) return undefined;
  if (!Object.prototype.hasOwnProperty.call(capabilities, identity.capability)) return undefined;
  return READ_WRITE;
}

/** {@link IdentityAuth}'s grantor as an {@link IdentityProvider} (W1-T430); ignores `allowQueryToken`. */
function tailscaleIdentityProvider(identity: IdentityAuth): IdentityProvider {
  return {
    name: "tailscale-identity",
    grant: (req) => identityGrantedScopes(identity, req),
    // An identity header on an untrusted address, unparsed, or without the capability: all untrusted.
    refusalReason: (req) => (headerValue(req, "tailscale-app-capabilities") ? "untrusted_identity" : "no_credential"),
    // W1-T404: the interface+allowlist gates are stronger than a pasted secret, so this grantor keeps
    // reaching every tier.
    writeTier: "high",
  };
}

/** The bearer-token grantor (constant-time compare) as an {@link IdentityProvider} (W1-T430).
 * `?token=` is honored only when `allowQueryToken` (the HTML shell). */
function bearerTokenProvider(tokens: ServiceTokens): IdentityProvider {
  return {
    name: "bearer-token",
    grant: (req, allowQueryToken) => {
      const token = bearerToken(req) ?? (allowQueryToken ? queryToken(req) : undefined);
      if (!token) return undefined;
      if (safeEqual(token, tokens.write)) return READ_WRITE;
      if (safeEqual(token, tokens.read)) return READ_ONLY;
      return undefined;
    },
    // Read only on a 401, when no provider granted: a token present here matched no configured token.
    refusalReason: (req, allowQueryToken) => {
      if (bearerToken(req) ?? (allowQueryToken ? queryToken(req) : undefined)) return "unknown_token";
      return req.headers.authorization !== undefined ? "malformed_header" : "no_credential";
    },
    // W1-T404 design (v), THE SHARPEST RULING: an EXISTING write credential resolves to `"low"`, never
    // higher — a deliberate break from one token reaching every write route. Defaulting to `"high"`
    // would silently re-grant everything.
    writeTier: "low",
  };
}

/** W1-T4383: `tokens.ingest` grants write on ONE method+path and falls through everywhere else. */
export function ingestTokenProvider(opts: { token: string; method: Method; path: string }): IdentityProvider {
  return {
    name: "ingest-token",
    grant: (req) => {
      const token = bearerToken(req);
      if (!token || !safeEqual(token, opts.token)) return undefined;
      const method = (req.method ?? "GET").toUpperCase();
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (method !== opts.method || path !== opts.path) return undefined;
      return READ_WRITE;
    },
    refusalReason: (req) => {
      const token = bearerToken(req);
      if (!token) return "no_credential";
      return safeEqual(token, opts.token) ? "other_route" : "unknown_token";
    },
    writeTier: "low",
  };
}

/** The third {@link IdentityProvider} (W1-T531, MASTER-PLAN §6A). Cloudflare Access puts a
 *  verified identity in front of a request (`Cf-Access-Jwt-Assertion`) — its mere presence
 *  doesn't prove it; signature, audience, issuer and expiry are all verified against Cloudflare's keys. */

/** One JSON Web Key as Cloudflare's certs endpoint returns it — the shape
 *  `crypto.createPublicKey({ format: "jwk", key })` accepts, so no JWT library is needed. */
export interface CloudflareAccessJwk {
  kid: string;
  kty: string;
  [field: string]: unknown;
}

/**
 * The cached key set `grant` reads SYNCHRONOUSLY (design iii) — it can't `await` a fetch, so this
 * cache is populated out of band (see {@link createCloudflareAccessKeyCache}). An empty cache or
 * no matching `kid` is a DENIAL, never an inline fetch or a pinned cert.
 */
export interface CloudflareAccessKeyCache {
  /** Current JWKS keys, or `undefined` before the first successful fetch. */
  keys(): readonly CloudflareAccessJwk[] | undefined;
  /**
   * Fire-and-forget: called on a cache miss so an implementation MAY schedule a refresh for the
   * NEXT request. Never awaited by `grant` — a slow refresh must never affect the current denial.
   */
  scheduleRefresh?(): void;
}

/** Configuration for {@link cloudflareAccessIdentityProvider}. */
export interface CloudflareAccessOptions {
  /** The operator's Cloudflare Access team domain — checked against the JWT's `iss` claim, and
   *  used by {@link createCloudflareAccessKeyCache} to build the certs endpoint URL. */
  teamDomain: string;
  /** The Access application's AUD tag — checked against the JWT's `aud` claim (Cloudflare emits
   *  this as an array of one, so a bare string `aud` is also accepted). */
  audience: string;
  /** Out-of-band-refreshed key cache — see {@link CloudflareAccessKeyCache}. */
  keys: CloudflareAccessKeyCache;
  /** Injectable clock, defaults to `Date.now` — lets a test assert on expiry without sleeping. */
  now?: () => number;
  log?: (step: string, extra?: Record<string, unknown>) => void;
}

/** Cloudflare Access signs with RS256 today; RS384/RS512 are accepted defensively since nothing
 *  about the verification changes for them. Any other `alg` (including `none`) is refused. */
const CLOUDFLARE_ACCESS_JWT_ALG_TO_NODE: Record<string, string> = {
  RS256: "RSA-SHA256",
  RS384: "RSA-SHA384",
  RS512: "RSA-SHA512",
};

interface CloudflareAccessClaims {
  aud?: string | string[];
  iss?: string;
  exp?: number;
  [field: string]: unknown;
}

function decodeJwtSegment<T>(segment: string): T {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as T;
}

/**
 * Every claim checked (design iv) — signature against the cached keys, `aud`, `iss`, and expiry.
 * Header PRESENCE is deliberately not one of them; this only runs once the header is known
 * present. Returns the verified claims or `undefined` for any failure. Does not itself catch a
 * throw — {@link cloudflareAccessIdentityProvider}'s try/catch is the one true backstop.
 */
function verifyCloudflareAccessAssertion(
  assertion: string,
  opts: CloudflareAccessOptions,
  now: () => number,
): CloudflareAccessClaims | undefined {
  const parts = assertion.split(".");
  if (parts.length !== 3) return undefined;
  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodeJwtSegment<{ kid?: string; alg?: string }>(headerB64);
  const nodeAlg = header.alg ? CLOUDFLARE_ACCESS_JWT_ALG_TO_NODE[header.alg] : undefined;
  if (!header.kid || !nodeAlg) return undefined;

  const keys = opts.keys.keys();
  const jwk = keys?.find((k) => k.kid === header.kid);
  if (!jwk) {
    // A cache miss denies THIS request and schedules a refresh for the next one (design iii).
    opts.keys.scheduleRefresh?.();
    return undefined;
  }

  const publicKey = createPublicKey({ key: jwk, format: "jwk" });
  const signedInput = Buffer.from(`${headerB64}.${payloadB64}`, "utf8");
  const signature = Buffer.from(signatureB64, "base64url");
  // THE load-bearing check: a forged assertion can carry any header/payload but cannot produce a
  // signature verifying against the key's PUBLIC half without Cloudflare's private key.
  if (!verifySignature(nodeAlg, signedInput, publicKey, signature)) return undefined;

  const claims = decodeJwtSegment<CloudflareAccessClaims>(payloadB64);
  const audiences = Array.isArray(claims.aud) ? claims.aud : claims.aud ? [claims.aud] : [];
  if (!audiences.includes(opts.audience)) return undefined;
  if (claims.iss !== opts.teamDomain) return undefined;
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= now()) return undefined;

  return claims;
}

/**
 * The Cloudflare Access grantor (W1-T430's seam, third adopter). The whole grant body is wrapped
 * (design ii): any failure returns `undefined` rather than propagating, since `grant` runs inside
 * `createService`'s unawaited, uncaught IIFE. A verified assertion maps to a scope + write tier
 * and nothing else (design vi) — no role/admin layer.
 */
export function cloudflareAccessIdentityProvider(opts: CloudflareAccessOptions): IdentityProvider {
  const now = opts.now ?? (() => Date.now());
  const log = opts.log ?? (() => {});
  return {
    name: "cloudflare-access",
    grant: (req) => {
      try {
        const header = req.headers["cf-access-jwt-assertion"];
        const assertion = Array.isArray(header) ? header[0] : header;
        if (!assertion) return undefined; // not my credential -- try the next provider.
        const claims = verifyCloudflareAccessAssertion(assertion, opts, now);
        return claims ? READ_WRITE : undefined;
      } catch (e) {
        // NEVER throw (design ii) — deny, log, and fall through to the next provider instead.
        log("service.access_jwt_error", { error: String((e as Error)?.message ?? e) });
        return undefined;
      }
    },
    refusalReason: (req) => (headerValue(req, "cf-access-jwt-assertion") ? "unverified_access" : "no_credential"),
    // design (v), PROPOSED and argued on merits, not copied from either built-in grantor: the
    // identity here is strongly verified (a signed assertion, not a bearer secret a header could
    // forge) but reachable from ANY network, unlike `tailscaleIdentityProvider` (`high`, gated on
    // a private-network interface) -- and it is a real per-caller credential, unlike
    // `bearerTokenProvider` (`low`, one shared secret). `middle` reaches `/v1/control/stop` but
    // not the five HIGH-tier routes, which keep requiring the tailnet.
    writeTier: "middle",
  };
}

/**
 * Populates/refreshes a {@link CloudflareAccessKeyCache} off the request path (design iii). A
 * failed refresh keeps the PREVIOUS keys, so a transient outage denies nothing a moment-old cache
 * still recognizes; `scheduleRefresh` reentrancy-guards to one fetch at a time.
 */
export function createCloudflareAccessKeyCache(
  teamDomain: string,
  fetchImpl: typeof fetch = fetch,
  log: (step: string, extra?: Record<string, unknown>) => void = () => {},
): CloudflareAccessKeyCache & { refresh(): Promise<void> } {
  let cached: readonly CloudflareAccessJwk[] | undefined;
  let refreshing: Promise<void> | undefined;
  const refresh = async (): Promise<void> => {
    try {
      const res = await fetchImpl(`${teamDomain}/cdn-cgi/access/certs`);
      if (!res.ok) throw new Error(`certs endpoint returned ${res.status}`);
      const body = (await res.json()) as { keys?: CloudflareAccessJwk[] };
      if (!Array.isArray(body.keys)) throw new Error("certs response missing a keys array");
      cached = body.keys;
    } catch (e) {
      log("service.access_key_refresh_failed", { error: String((e as Error)?.message ?? e) });
      // deliberately no rethrow and no clearing of `cached` -- see this function's own doc.
    }
  };
  return {
    keys: () => cached,
    scheduleRefresh: () => {
      if (refreshing) return; // one in-flight fetch at a time -- never a fetch storm.
      refreshing = refresh().finally(() => {
        refreshing = undefined;
      });
    },
    refresh,
  };
}

// ── W1-T4244 — THE OPERATOR REACHES CORE AS THEMSELVES ─────────────────────────────────────────
// The console's bearer token is pinned at `low` (W1-T404), so it forwards the signed-in operator's
// Clerk session token (RS256 JWT) too; this verifies it against the issuer's PUBLIC keys and an
// allowlist — no Clerk secret in core. Claims: https://clerk.com/docs/guides/sessions/session-tokens

/** The header carrying the operator's session token, beside the console's bearer token. */
export const OPERATOR_SESSION_HEADER = "x-rmd-operator-session";

/** PRIMARY CONTROL — `high` needs a factor verified at most this many minutes ago (Clerk's own default). */
export const DEFAULT_OPERATOR_STEP_UP_WINDOW_MINUTES = 10;

/** PRIMARY CONTROL — clock disagreement tolerated on `exp`/`nbf`; small beside a 60s session token. */
export const OPERATOR_SESSION_CLOCK_SKEW_MS = 5_000;

/** PRIMARY CONTROL — how long a fetched key set is trusted before it is fetched again. */
export const OPERATOR_JWKS_TTL_MS = 10 * 60 * 1000;

/** BACKSTOP — least time between key-set fetches, so tokens naming unknown `kid`s cannot drive a fetch loop. */
export const OPERATOR_JWKS_REFETCH_MIN_INTERVAL_MS = 30_000;

/** BACKSTOP — a key-set fetch runs on the request path, so a hung issuer ends in a refusal. */
export const OPERATOR_JWKS_FETCH_TIMEOUT_MS = 5_000;

export interface OperatorJwk {
  kid: string;
  kty: string;
  [field: string]: unknown;
}

/** The key lookup the provider awaits. `undefined` is a DENIAL. */
export interface OperatorJwksCache {
  key(kid: string): Promise<OperatorJwk | undefined>;
}

/** The `serve.operatorIdentity` config block. `iss` must equal `issuer`; `azp` must be an allowed
 *  origin; `sub` must be an operator user id. */
export interface OperatorIdentityConfig {
  issuer: string;
  /** Defaults to `<issuer>/.well-known/jwks.json`. */
  jwksUrl?: string;
  allowedOrigins: string[];
  operatorUserIds: string[];
  stepUpWindowMinutes?: number;
  /** W1-T13552: LOGIN IS THE ONLY GATE unless this is `true`. Craig, 2026-11-18 00:37Z: "Login
   *  should be the only gate" / "If we want to add more security later, we can". Off (the default),
   *  a verified allowlisted session earns `high`; on, `high` needs a factor verified within
   *  `stepUpWindowMinutes`. */
  requireStepUp?: boolean;
}

export function operatorJwksUrl(config: Pick<OperatorIdentityConfig, "issuer" | "jwksUrl">): string {
  return config.jwksUrl ?? `${config.issuer.replace(/\/+$/, "")}/.well-known/jwks.json`;
}

type ServiceLog = (step: string, extra?: Record<string, unknown>) => void;

/** The key set, fetched on demand and cached. FAIL CLOSED: a failed fetch forgets every key. An
 *  unknown `kid` refetches (rotation), throttled; concurrent misses share one fetch. */
export function createOperatorJwksCache(opts: {
  jwksUrl: string;
  fetchImpl?: typeof fetch;
  clock?: Clock;
  log?: ServiceLog;
}): OperatorJwksCache {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const clock = opts.clock ?? systemClock;
  const log = opts.log ?? (() => {});
  let keys: Map<string, OperatorJwk> | undefined;
  let fetchedAt = 0;
  let lastAttemptAt: number | undefined;
  let inflight: Promise<void> | undefined;

  const refresh = async (): Promise<void> => {
    lastAttemptAt = clock.now();
    try {
      const res = await fetchImpl(opts.jwksUrl, { signal: AbortSignal.timeout(OPERATOR_JWKS_FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`jwks endpoint returned ${res.status}`);
      const body = (await res.json()) as { keys?: unknown };
      if (!Array.isArray(body.keys)) throw new Error("jwks response missing a keys array");
      const next = new Map<string, OperatorJwk>();
      for (const k of body.keys as OperatorJwk[]) {
        if (k && typeof k.kid === "string" && k.kty === "RSA") next.set(k.kid, k);
      }
      keys = next;
      fetchedAt = clock.now();
    } catch (e) {
      // FAIL CLOSED, recorded: a key set we cannot re-read is not one we trust.
      keys = undefined;
      log("service.operator_jwks_fetch_failed", { url: opts.jwksUrl, error: String((e as Error)?.message ?? e) });
    }
  };

  return {
    key: async (kid) => {
      if (inflight) await inflight;
      const now = clock.now();
      const fresh = keys !== undefined && now - fetchedAt < OPERATOR_JWKS_TTL_MS;
      if (fresh && keys!.has(kid)) return keys!.get(kid);
      if (lastAttemptAt !== undefined && now - lastAttemptAt < OPERATOR_JWKS_REFETCH_MIN_INTERVAL_MS) {
        return fresh ? keys!.get(kid) : undefined; // throttled: no second fetch this soon.
      }
      inflight ??= refresh().finally(() => {
        inflight = undefined;
      });
      await inflight;
      return keys?.get(kid);
    },
  };
}

export interface OperatorSessionOptions extends OperatorIdentityConfig {
  keys: OperatorJwksCache;
  clock?: Clock;
  log?: ServiceLog;
}

interface OperatorSessionClaims {
  iss?: unknown;
  sub?: unknown;
  azp?: unknown;
  exp?: unknown;
  nbf?: unknown;
  iat?: unknown;
  fva?: unknown;
}

/** Why a presented session token earned nothing — ledgered, never returned to the caller. */
export type OperatorSessionRefusal =
  | "malformed"
  | "algorithm"
  | "unknown_key"
  | "signature"
  | "issuer"
  | "expired"
  | "not_yet_valid"
  | "origin"
  | "unknown_user";

/** `fva` is `[firstFactorMinutes, secondFactorMinutes]` as of issue (`-1` = never). The most recent
 *  non-negative entry counts, aged by the minutes since `iat`. */
export function operatorStepUpIsFresh(fva: unknown, iatSeconds: unknown, nowMs: number, windowMinutes: number): boolean {
  if (!Array.isArray(fva)) return false;
  const verified = fva.filter((m): m is number => typeof m === "number" && Number.isFinite(m) && m >= 0);
  if (verified.length === 0) return false;
  const sinceIssueMinutes = typeof iatSeconds === "number" ? Math.max(0, (nowMs - iatSeconds * 1000) / 60_000) : 0;
  return Math.min(...verified) + sinceIssueMinutes <= windowMinutes;
}

/** Verify one session token: shape, `alg` (RS256 only), key by `kid`, signature, `iss`, `exp`/`nbf`,
 *  `azp`, then the `sub` allowlist. A decode that throws is the provider's catch to handle. */
export async function verifyOperatorSession(
  token: string,
  opts: OperatorSessionOptions,
  nowMs: number,
): Promise<{ ok: true; sub: string; tier: WriteTier; stepUpFresh: boolean } | { ok: false; reason: OperatorSessionRefusal }> {
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed" };
  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodeJwtSegment<{ kid?: unknown; alg?: unknown }>(headerB64);
  if (header.alg !== "RS256") return { ok: false, reason: "algorithm" };
  if (typeof header.kid !== "string") return { ok: false, reason: "unknown_key" };
  const jwk = await opts.keys.key(header.kid);
  if (!jwk) return { ok: false, reason: "unknown_key" };
  const publicKey = createPublicKey({ key: jwk, format: "jwk" });
  const signed = Buffer.from(`${headerB64}.${payloadB64}`, "utf8");
  if (!verifySignature("RSA-SHA256", signed, publicKey, Buffer.from(signatureB64, "base64url"))) {
    return { ok: false, reason: "signature" };
  }
  const claims = decodeJwtSegment<OperatorSessionClaims>(payloadB64);
  if (claims.iss !== opts.issuer) return { ok: false, reason: "issuer" };
  if (typeof claims.exp !== "number" || claims.exp * 1000 + OPERATOR_SESSION_CLOCK_SKEW_MS <= nowMs) {
    return { ok: false, reason: "expired" };
  }
  if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf * 1000 - OPERATOR_SESSION_CLOCK_SKEW_MS > nowMs)) {
    return { ok: false, reason: "not_yet_valid" };
  }
  if (typeof claims.azp !== "string" || !opts.allowedOrigins.includes(claims.azp)) return { ok: false, reason: "origin" };
  if (typeof claims.sub !== "string" || !opts.operatorUserIds.includes(claims.sub)) return { ok: false, reason: "unknown_user" };
  const window = opts.stepUpWindowMinutes ?? DEFAULT_OPERATOR_STEP_UP_WINDOW_MINUTES;
  const stepUpFresh = operatorStepUpIsFresh(claims.fva, claims.iat, nowMs, window);
  if (opts.requireStepUp !== true) return { ok: true, sub: claims.sub, tier: "high", stepUpFresh };
  return { ok: true, sub: claims.sub, tier: stepUpFresh ? "high" : "middle", stepUpFresh };
}

/** The operator-session grantor (W1-T4244), via `authorize` only. A failed check is "not mine" (the
 *  bearer, still `low`, answers next) and is ledgered. Grants `high` (W1-T13552), or with
 *  `requireStepUp` on, `middle` until a step-up. */
export function operatorSessionIdentityProvider(opts: OperatorSessionOptions): IdentityProvider {
  const clock = opts.clock ?? systemClock;
  const log = opts.log ?? (() => {});
  // W1-T13181: each refused request's reason, kept until the 401 row reads it; weak, so it dies with the request.
  const refused = new WeakMap<IncomingMessage, ProviderRefusalReason>();
  return {
    name: "operator-session",
    // Verified operator sessions can satisfy sensitive read routes when the service enables
    // read-sensitivity enforcement. This is a provider capability; enforcement stays opt-in.
    readSensitivity: "sensitive",
    grant: () => undefined,
    authorize: (req) => {
      const token = headerValue(req, OPERATOR_SESSION_HEADER);
      if (!token) return undefined; // not my credential -- answered synchronously, see grantedScopes.
      return verifyAndResolve(req, token);
    },
    refusalReason: (req) => {
      if (!headerValue(req, OPERATOR_SESSION_HEADER)) return "no_credential";
      return refused.get(req) ?? "unknown_session";
    },
  };

  async function verifyAndResolve(req: IncomingMessage, token: string): Promise<IdentityResolution | undefined> {
    try {
      const verdict = await verifyOperatorSession(token, opts, clock.now());
      if (!verdict.ok) {
        refused.set(req, operatorSessionRefusalReason(verdict.reason));
        log("service.operator_session_refused", { reason: verdict.reason });
        return undefined;
      }
      if (verdict.stepUpFresh) (req as unknown as Record<symbol, unknown>)[VERIFIED_STEP_UP_ACTOR] = `operator:${verdict.sub}`;
      return { scopes: READ_WRITE, tier: verdict.tier, actor: `operator:${verdict.sub}` };
    } catch (e) {
      // A token that cannot even be decoded is refused and recorded, never thrown into dispatch.
      refused.set(req, "malformed_header");
      log("service.operator_session_refused", { reason: "malformed", error: String((e as Error)?.message ?? e) });
      return undefined;
    }
  }
}

/** W1-T13181 — the `service.unauthorized` word for an {@link OperatorSessionRefusal}: a session past
 *  its time window is `expired_session`, one that cannot be parsed is `malformed_header`, and one no
 *  key, issuer, origin or operator list vouches for is `unknown_session`. */
function operatorSessionRefusalReason(reason: OperatorSessionRefusal): ProviderRefusalReason {
  if (reason === "expired" || reason === "not_yet_valid") return "expired_session";
  if (reason === "malformed") return "malformed_header";
  return "unknown_session";
}

/**
 * Dispatch across `providers` IN ORDER, returning the first grant (plus provenance) or
 * `undefined` if none recognize the credentials (401) — tailnet identity first but additive, the
 * bearer token the fallback, then any appended `providers`. This loop is the ENTIRE gate (W1-T430).
 */
function grantedScopes(
  providers: readonly IdentityProvider[],
  req: IncomingMessage,
  allowQuery: boolean,
  from = 0,
): IdentityGrant | undefined | Promise<IdentityGrant | undefined> {
  for (let i = from; i < providers.length; i++) {
    const provider = providers[i];
    if (provider.authorize) {
      const resolved = provider.authorize(req, allowQuery);
      // W1-T4244: stay SYNCHRONOUS unless a provider really awaits — an extra tick lets a stream
      // `error` fire before the body read listens, hanging the request (serve-survives-malformed-url).
      if (resolved instanceof Promise) {
        return resolved.then((r) => (r ? toGrant(provider, r) : grantedScopes(providers, req, allowQuery, i + 1)));
      }
      if (resolved) return toGrant(provider, resolved);
      continue;
    }
    const scopes = provider.grant(req, allowQuery);
    if (scopes) return { scopes, provider: provider.name, tier: provider.writeTier, readSensitivity: provider.readSensitivity };
  }
  return undefined;
}

/** One header's first value, or `undefined` when absent or empty. */
function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value ? value : undefined;
}

/** W1-T13181 — the credential KINDS `req` carried, by header presence alone: no value is read out. */
function presentedCredentials(req: IncomingMessage, allowQuery: boolean): PresentedCredential[] {
  const kinds: PresentedCredential[] = [];
  if (req.headers.authorization !== undefined || (allowQuery && queryToken(req))) kinds.push("bearer");
  if (headerValue(req, OPERATOR_SESSION_HEADER)) kinds.push("operator_session");
  if (headerValue(req, "cf-access-jwt-assertion")) kinds.push("access");
  if (headerValue(req, "tailscale-app-capabilities")) kinds.push("tailnet_identity");
  return kinds.length > 0 ? kinds : ["none"];
}

/** W1-T13181 — every provider's fixed refusal word for a request none of them granted. */
function providerRefusals(providers: readonly IdentityProvider[], req: IncomingMessage, allowQuery: boolean): ProviderRefusal[] {
  return providers.map((p) => ({ provider: p.name, reason: p.refusalReason?.(req, allowQuery) ?? "not_granted" }));
}

function toGrant(provider: IdentityProvider, resolved: IdentityResolution): IdentityGrant {
  return { scopes: resolved.scopes, provider: provider.name, tier: resolved.tier, readSensitivity: provider.readSensitivity, actor: resolved.actor };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/**
 * Error `code`s meaning the CLIENT's request was malformed, not that this process is broken —
 * {@link respondToRequestFailure}'s 400-vs-500 discriminator. Deliberately NARROW: unrecognised
 * codes are a 500. `ERR_INVALID_URL` is the reproduced member — `new URL(req.url, ...)` throws it
 * for a request line as short as `GET http://[ HTTP/1.1`, which Node's parser lets through.
 */
const REQUEST_SHAPE_ERROR_CODES: ReadonlySet<string> = new Set(["ERR_INVALID_URL"]);

/**
 * The LAST RESORT for anything thrown out of dispatch — makes the unawaited IIFE below
 * survivable. TRAP: before this, a throw outside the inner `try` blocks became an unhandled
 * rejection and KILLED THE PROCESS — one malformed request line took down `rmd serve` entirely.
 * NEVER THROWS ITSELF, by construction.
 * FALSIFIER: test/serve-survives-malformed-url.test.ts.
 * Why: docs/forensics/service.md#respondtorequestfailure (R-2).
 */
function respondToRequestFailure(
  res: ServerResponse,
  log: NonNullable<ServiceOptions["log"]>,
  req: IncomingMessage,
  e: unknown,
): void {
  try {
    const method = (req.method ?? "GET").toUpperCase();
    const url = req.url ?? "/";
    const code = (e as { code?: unknown } | null | undefined)?.code;
    const clientFault = typeof code === "string" && REQUEST_SHAPE_ERROR_CODES.has(code);
    const error = String((e as Error)?.message ?? e);
    log(clientFault ? "service.bad_request" : "service.error", { method, url, error });
    if (!res.headersSent) {
      sendJson(res, clientFault ? 400 : 500, { error: clientFault ? "bad_request" : "internal_error" });
    }
    // Headers already out: the status is no longer ours to choose, but the client must not be
    // left hanging on a request this process has given up on.
    if (!res.writableEnded) res.end();
  } catch {
    // Last resort: absorb rather than re-raise into the rejection this exists to catch.
  }
}

function openSse(req: IncomingMessage, res: ServerResponse, route: SseRoute, path: string, log: NonNullable<ServiceOptions["log"]>): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    "x-accel-buffering": "no",
    connection: "keep-alive",
  });
  // Prime the stream immediately so the client sees an open 200 before subscribe()'s first event.
  res.write(":ok\n\n");
  const send: SseSend = (event, data, id) => {
    const safeId = id !== undefined && !/[\r\n]/.test(id) ? `id: ${id}\n` : "";
    res.write(`${safeId}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  send.comment = (text) => res.write(`: ${text.replace(/[\r\n]/g, " ")}\n\n`);
  send.end = (event, data) => {
    if (!res.writableEnded) res.end(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const unsubscribe = route.subscribe(send, req);
  log("service.sse.open", { path });
  req.on("close", () => {
    unsubscribe();
    log("service.sse.close", { path });
  });
}

/** cloudflared's default `originRequest.keepAliveTimeout`: it reuses an idle origin socket this long. */
export const CLOUDFLARED_ORIGIN_KEEP_ALIVE_MS = 90_000;
/**
 * How long the server keeps an idle keep-alive socket (W1-T10872). It must outlive
 * {@link CLOUDFLARED_ORIGIN_KEEP_ALIVE_MS}. Node's 5 s default reset every POST that cloudflared
 * sent on a socket idle past 5 s, and cloudflared does not retry a POST. Measured on 2026-10-27:
 * 361 GitHub webhook deliveries failed in 4 h. A drain still sweeps idle sockets after its own
 * grace (serve-drain.ts), so this does not lengthen a swap. BACKSTOP: cloudflared normally retires
 * its own idle socket first, so the healthy path never reaches this.
 */
export const SERVICE_KEEP_ALIVE_TIMEOUT_MS = 120_000;
/** BACKSTOP just above {@link SERVICE_KEEP_ALIVE_TIMEOUT_MS}, so the headers clock cannot cut a reused
 *  socket's next request. It stays within Node's 300 s `requestTimeout`. */
export const SERVICE_HEADERS_TIMEOUT_MS = SERVICE_KEEP_ALIVE_TIMEOUT_MS + 1_000;

/** Build (but do not start) the daemon's single-port service surface — the caller owns
 *  `.listen(port)`/`.close()`. No side effect this module didn't get injected (mirrors
 *  lib/daemon.ts). */
export function createService(opts: ServiceOptions): Server {
  const server = createRoutedServer(opts);
  server.keepAliveTimeout = SERVICE_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = SERVICE_HEADERS_TIMEOUT_MS;
  return server;
}

function createRoutedServer(opts: ServiceOptions): Server {
  const routes = opts.routes ?? [];
  const sseRoutes = opts.sse ?? [];
  const log = opts.log ?? (() => {});
  // Identity first (additive), then the bearer token — the pre-seam order, then extra providers.
  const providers: IdentityProvider[] = [
    ...(opts.identity ? [tailscaleIdentityProvider(opts.identity)] : []),
    ...(opts.operatorSession ? [opts.operatorSession] : []),
    bearerTokenProvider(opts.tokens),
    ...(opts.providers ?? []),
  ];
  // OFF by default (W1-T404) — labeling a tier alone must not change what a route accepts.
  const enforceWriteTiers = opts.enforceWriteTiers ?? false;
  // OFF by default (W1-T495) — labeling sensitivity alone must not change what a route accepts.
  const enforceReadSensitivity = opts.enforceReadSensitivity ?? false;
  const confirmNonces = opts.confirmNonces ?? createConfirmNonceStore();

  return createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? "GET").toUpperCase() as Method;
      const path = new URL(req.url ?? "/", "http://localhost").pathname;

      const sseRoute = method === "GET" ? sseRoutes.find((r) => r.path === path) : undefined;
      const route = sseRoute ? undefined : routes.find((r) => r.method === method && r.path === path);

      if (!sseRoute && !route) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      // Sensitive responses are private even when authentication fails before the handler runs.
      if (route?.sensitivity === "sensitive") res.setHeader("Cache-Control", "private, no-store");
      // A SELF-AUTHENTICATED route (Route.selfAuthenticated) skips scope/tier/sensitivity
      // dispatch ENTIRELY; checked first, so it's never logged `service.unauthorized` for
      // lacking a bearer token it was never meant to carry.
      if (route?.selfAuthenticated) {
        try {
          await route.handler(req, res, { params: {} });
        } catch (e) {
          log("service.error", { method, path, error: String((e as Error)?.message ?? e) });
          if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
        }
        return;
      }

      const requiredScope: Scope = (sseRoute ?? route)!.scope;

      // Query-param auth is honored ONLY for a plain route that opted in (the HTML shell) — never
      // for an SSE stream or an API route, where a `?token=` would leak via Referer/logs.
      const allowQuery = !sseRoute && (route?.allowQueryToken ?? false);
      const pending = grantedScopes(providers, req, allowQuery);
      const granted = pending instanceof Promise ? await pending : pending;
      if (!granted) {
        // W1-T13181: name the credential kinds and each provider's reason -- never a value or digest.
        log("service.unauthorized", {
          method,
          path,
          presented: presentedCredentials(req, allowQuery),
          refusals: providerRefusals(providers, req, allowQuery),
        });
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (granted.actor) (req as unknown as Record<symbol, unknown>)[VERIFIED_ACTOR] = granted.actor;
      if (!granted.scopes.has(requiredScope)) {
        log("service.forbidden", { method, path, required_scope: requiredScope, granted_by: granted.provider });
        sendJson(res, 403, { error: "forbidden", required_scope: requiredScope });
        return;
      }

      // The read-sensitivity gate (W1-T495), additive to the scope check above, a no-op unless
      // BOTH `enforceReadSensitivity` is on AND the route declared `sensitivity` — an ordinary
      // read grant is refused there and untouched on every unlabelled route.
      if (enforceReadSensitivity && route?.sensitivity && granted.readSensitivity !== route.sensitivity) {
        log("service.forbidden_sensitivity", { method, path, required_sensitivity: route.sensitivity, granted_by: granted.provider });
        sendJson(res, 403, { error: "forbidden", required_scope: requiredScope, required_sensitivity: route.sensitivity });
        return;
      }

      // The tier + second-factor gate (W1-T404), additive to the scope check above, a no-op
      // unless BOTH `enforceWriteTiers` is on AND the route declared a tier — OFF by default
      // here, ON in `rmd serve`'s own wiring.
      if (enforceWriteTiers && route?.tier) {
        if (!writeTierSatisfies(granted.tier, route.tier)) {
          log("service.forbidden_tier", { method, path, required_tier: route.tier, granted_by: granted.provider, granted_tier: granted.tier });
          sendJson(res, 403, { error: "forbidden", required_scope: requiredScope, required_tier: route.tier });
          return;
        }
        if (route.tier === "high") {
          const nonceHeader = req.headers["x-confirm-nonce"];
          const nonce = Array.isArray(nonceHeader) ? nonceHeader[0] : nonceHeader;
          // CAVEAT: presenting a nonce drains the request body HERE to bind it to the exact
          // bytes makeConfirmNonceRoute expects, so a handler reached past this point must read
          // the already-parsed input instead of `req` as a stream.
          let payload: string | undefined;
          try {
            payload = route.maxBodyBytes === undefined
              ? await readRawBody(req)
              : await readBoundedRawBody(req, route.maxBodyBytes);
          } catch (error) {
            if (error instanceof RawBodyTooLargeError) {
              sendJson(res, 413, { error: "request_body_too_large", max_bytes: route.maxBodyBytes });
              return;
            }
            throw error;
          }
          const action = { method, path, payload: payload ?? "" };
          const ok = nonce ? confirmNonces.consume(nonce, action) : false;
          if (!ok) {
            log("service.confirm_nonce_refused", { method, path });
            sendJson(res, 403, { error: "confirm_nonce_required" });
            return;
          }
          (req as unknown as Record<symbol, unknown>)[VERIFIED_CONFIRM_ACTION] = Object.freeze(action);
        }
      }

      if (sseRoute) {
        openSse(req, res, sseRoute, path, log);
        return;
      }

      try {
        await route!.handler(req, res, { params: {} });
      } catch (e) {
        log("service.error", { method, path, error: String((e as Error)?.message ?? e) });
        if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
      }
      // `.catch`, not a wrapping `try`: the body is an ASYNC function, so a synchronous throw in
      // it rejects this promise exactly as an awaited failure would.
    })().catch((e: unknown) => {
      // NOT an erasure — every failure here is logged and answered by
      // {@link respondToRequestFailure}, which absorbs nothing silently.
      respondToRequestFailure(res, log, req, e);
    });
  });
}
