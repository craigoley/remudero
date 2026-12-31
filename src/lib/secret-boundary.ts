/**
 * W1-T2699: A SECRET A WORKER CAN READ IS A SECRET A PROMPT CAN LEAK.
 *
 * `buildWorkerEnv` (env.ts) copies the real subscription OAuth token and the real GitHub App
 * token BY VALUE into every worker's child env — a prompt injection that gets a worker to `env`
 * or `cat` its own process reads both outright. THE SHAPE: a worker's process tree holds only
 * SENTINELS (a fake model bearer, a loopback base URL, nothing at all for git); the REAL values
 * live only in the daemon's own process, substituted at the network boundary for declared
 * destinations alone. Every decision ledgers as value-free `boundary.request` (see
 * {@link boundaryLedgerRow}) — host, decision, status, reason, never a value.
 *
 * TWO CREDENTIALS, TWO MECHANISMS, because they arrive over different protocols. THE MODEL: the
 * CLI subprocess honours `ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_BASE_URL` above the on-disk login
 * (Claude Code docs); {@link startBoundaryProxy} swaps the sentinel for the real token and
 * forwards, entirely inside the daemon. Deliberately unrelated to `settings/worker.json`'s
 * `sandbox.network.allowedDomains`, which governs a worker's own SANDBOXED egress and refuses
 * `api.anthropic.com` there BY NAME (settings.ts) — a loopback connection never leaves the host.
 * THE REPOSITORY: git's own credential-helper protocol, moved to {@link startCredentialHelperSocket}'s
 * unix socket so a scoped, per-request token (github-app.ts's `mintScopedToken`) answers over the
 * wire and is never written to the worktree or held in the worker's own env.
 *
 * FALSIFIER: test/secret-boundary.test.ts.
 */

import { threadName } from "./thread-names.js";
import { createHash, randomBytes } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type Socket } from "node:net";
import { chmodSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import { access as fsAccess, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isMainThread, parentPort, Worker, workerData, type MessagePort } from "node:worker_threads";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { GH_APP_ID_ENV, GH_APP_INSTALLATION_ID_ENV, GH_APP_PRIVATE_KEY_PATH_ENV, mintScopedToken } from "./github-app.js";
import { DEFAULT_HOST_INSTANCE_REGISTRY_PATH, parseInstanceRegistry } from "./instance-registry.js";
import { MAX_UNIX_SOCKET_PATH_BYTES, shortPathWhenTooLong } from "./short-path-root.js";
import { setHarnessCredentialSocket } from "./worktree-git.js";
import { bundledWorkerUrl } from "./child-entry-argv.js";

/** A fresh, unguessable stand-in for a real credential — never derived from the real value, so a
 *  worker holding one learns nothing about what it substitutes for. `label` is cosmetic (it
 *  appears only in the sentinel's own text, never logged as a secret) and helps a transcript or a
 *  stack trace name which boundary a stray sentinel belongs to. */
export function mintSentinel(label: string): string {
  return `${SENTINEL_PREFIX}${label}-${randomBytes(24).toString("hex")}`;
}

/** The text every {@link mintSentinel} value starts with. */
const SENTINEL_PREFIX = "rmd-sentinel-";

/**
 * W1-T12418: true when `env` is a worker's boundary env, the env {@link secretBoundaryEnv} builds.
 * Such an env carries a sentinel model bearer in place of a real credential. A paid lane that must
 * read a real key from the daemon's own env refuses to run in such an env, so a key is never read
 * from, or sent by, a worker.
 */
export function isWorkerBoundaryEnv(env: NodeJS.ProcessEnv): boolean {
  return [env.ANTHROPIC_AUTH_TOKEN, env.ANTHROPIC_API_KEY].some((value) => typeof value === "string" && value.startsWith(SENTINEL_PREFIX));
}

/** The model host the sandbox's own egress allowlist deliberately excludes (settings.ts's
 *  `ALLOWED_NETWORK_DOMAINS` comment) — named here ONCE so this module and that one can never
 *  silently disagree about which host this boundary exists to protect. */
export const MODEL_HOST_DEFAULT = "api.anthropic.com";

/**
 * One row of the boundary proxy's destination table: a host declared reachable with a credential
 * substitution, the sentinel a worker presents in its place, and where the real value comes from.
 * `realValue` is a THUNK, never a captured string — read fresh per request so a rotated credential
 * (an App token refresh, W1-T2311) is honoured without restarting the proxy.
 */
export interface BoundaryDestination {
  readonly host: string;
  readonly sentinel: string;
  readonly upstreamBaseUrl: string;
  readonly realValue: () => string | undefined;
  /** The header the real value goes in. Default `authorization` (as `Bearer <value>`). W1-T12418:
   *  `x-api-key` for an Anthropic API key, which the API reads from that header; the routing key is
   *  still the presented sentinel bearer, and a worker's own `x-api-key` is never forwarded. */
  readonly credentialHeader?: "authorization" | "x-api-key";
}

/** Read `sandbox.network.allowedDomains` off an already-parsed worker settings object — the SAME
 *  shape `allowedHostFromSettings` (containment.ts) reads. Used only to PROVE this boundary's
 *  model destination is deliberately NOT a member (see the module header); the model destination
 *  itself is never built from this list. */
export function declaredHostsFromWorkerSettings(settings: unknown): string[] {
  const domains = (settings as { sandbox?: { network?: { allowedDomains?: unknown } } })?.sandbox?.network
    ?.allowedDomains;
  return Array.isArray(domains) ? domains.filter((d): d is string => typeof d === "string" && d.length > 0) : [];
}

/** The one ledger step this module writes, so a reader has exactly one string to grep for. */
export const LEDGER_REQUEST_STEP = "boundary.request";

/**
 * The value-free row every boundary decision ledgers: which host, whether it was allowed or
 * refused, the outcome status, and a human reason — NEVER a token, a header, or a body. This is
 * the whole of what {@link startBoundaryProxy} and {@link startCredentialHelperSocket} log; neither
 * holds any other write path.
 */
export interface BoundaryLedgerRow {
  readonly step: typeof LEDGER_REQUEST_STEP;
  readonly host: string;
  readonly decision: "allow" | "refuse";
  readonly status: string;
  readonly reason: string;
  readonly credential?: CredentialUseFields;
}

export interface CredentialUseFields { consumer: string; scoped_repo: string; minted_at: string; expires_at?: string }

export function boundaryLedgerRow(
  host: string,
  decision: "allow" | "refuse",
  status: string,
  reason: string,
): BoundaryLedgerRow {
  return { step: LEDGER_REQUEST_STEP, host, decision, status, reason };
}

export interface BoundaryProxyHandle {
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

export interface StartBoundaryProxyOpts {
  /** The declared destinations — in production, one entry: the model host. A worker's own
   *  Authorization bearer is the routing key: an unrecognised value names no destination and is
   *  refused before anything is forwarded (see {@link BoundaryDestination}). */
  destinations: readonly BoundaryDestination[];
  /** Value-free sink for every decision. Defaults to a no-op — a caller wires the real ledger. */
  log?: (row: BoundaryLedgerRow) => void;
  /** Injectable outbound fetch — a test substitutes a fake upstream so no real network call is
   *  ever made to prove the substitution logic. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
}

/**
 * The URL a request is actually forwarded to: protocol, host and port ALWAYS copied from the
 * DECLARED destination, only path and query carried over from the request.
 *
 * THE SECOND OF TWO INDEPENDENT DEFENCES, and it is separate from the origin CHECK in
 * {@link startBoundaryProxy} on purpose. The check REFUSES an off-origin target and ledgers it —
 * a worker aiming off-host is a finding to record, not something to quietly correct. This pins the
 * origin structurally, so no URL-parsing corner case, and no future edit that weakens that check,
 * can put the real credential on a host the operator never declared.
 *
 * EXPORTED AND PURE BECAUSE IT IS OTHERWISE UNPROVABLE. While the check stands, the two defences
 * are observationally identical — every target that reaches this point has already been proven
 * on-origin, so a test driving the pin THROUGH the proxy passes whether the pin exists or not
 * (measured: rebuilding `target` straight from the request left all 25 tests green). Calling this
 * directly with an off-origin target is the only way to falsify it.
 */
export function forwardedTarget(requestUrl: string | undefined, declaredBaseUrl: string): URL {
  const declared = new URL(declaredBaseUrl);
  const requested = new URL(requestUrl ?? "/", declared);
  const target = new URL(declared);
  target.pathname = requested.pathname;
  target.search = requested.search;
  return target;
}

/**
 * Start the loopback reverse proxy. Binds `127.0.0.1:0` (an ephemeral port — never a fixed one,
 * so two daemons on one host cannot collide) and, per request, reads ONLY the Authorization
 * header to decide the destination: an unrecognised bearer is refused immediately — no other
 * header is read, no body is buffered, no upstream connection is opened — before a real
 * destination's real credential is substituted and the request is forwarded.
 */
export async function startBoundaryProxy(opts: StartBoundaryProxyOpts): Promise<BoundaryProxyHandle> {
  const log = opts.log ?? (() => {});
  const fetchFn = opts.fetchImpl ?? fetch;
  const bySentinel = new Map(opts.destinations.map((d) => [d.sentinel, d] as const));

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const auth = req.headers.authorization;
    const presented = typeof auth === "string" ? auth.replace(/^Bearer\s+/i, "") : undefined;
    const destination = presented ? bySentinel.get(presented) : undefined;
    if (!destination) {
      log(boundaryLedgerRow("undeclared", "refuse", "refused", "no destination is declared for the presented credential"));
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("boundary: destination not declared");
      return;
    }
    const real = destination.realValue();
    if (!real) {
      log(boundaryLedgerRow(destination.host, "refuse", "refused", "no real credential is available to substitute"));
      res.writeHead(502, { "content-type": "text/plain" });
      res.end("boundary: no credential available");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    // THE REQUEST TARGET IS WORKER-CONTROLLED AND `new URL(target, base)` IS NOT A JOIN: an
    // absolute-form target ("http://evil/x"), a protocol-relative one ("//evil/x") and a
    // backslash path ("/\\evil/x") each DISCARD the base and resolve to another origin. The real
    // credential is attached below, so without this the one request a prompt-injected worker can
    // already make — it holds the sentinel by design — exfiltrates the real token to a host of its
    // choosing, through the boundary built to prevent exactly that.
    const declared = new URL(destination.upstreamBaseUrl);
    const requested = new URL(req.url ?? "/", declared);
    if (requested.origin !== declared.origin) {
      log(boundaryLedgerRow(destination.host, "refuse", "refused", "request target resolves off the declared destination"));
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("boundary: request target is not on the declared destination");
      return;
    }
    // REBUILT FROM THE DECLARED BASE, not from `requested`, so the forwarded HOST is structurally
    // incapable of coming from the request: only the path and query cross over. The refusal above
    // already covers every shape, and this makes the guarantee hold by CONSTRUCTION rather than by
    // a comparison someone could later reorder or drop — which is also what lets a taint analysis
    // see it. CodeQL kept the SSRF alert on the compared-origin form for exactly that reason.
    // EXTRACTED rather than inline: while the refusal above stands, the two defences are
    // observationally identical, so a test driving this THROUGH the proxy passes whether the
    // rebuild exists or not (measured). {@link forwardedTarget} can be called with a target the
    // refusal would have rejected, which is the only way to falsify it.
    const target = forwardedTarget(req.url, destination.upstreamBaseUrl);
    const headers = new Headers();
    const apiKeyHeader = destination.credentialHeader === "x-api-key";
    for (const [k, v] of Object.entries(req.headers)) {
      const name = k.toLowerCase();
      if (!v || name === "host" || name === "authorization" || (apiKeyHeader && name === "x-api-key")) continue;
      headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    }
    if (apiKeyHeader) headers.set("x-api-key", real);
    else headers.set("authorization", `Bearer ${real}`);
    try {
      const upstream = await fetchFn(target, {
        method: req.method,
        headers,
        body: body.length > 0 ? body : undefined,
      });
      log(boundaryLedgerRow(destination.host, "allow", String(upstream.status), "substituted for a declared destination"));
      res.writeHead(upstream.status, Object.fromEntries(upstream.headers));
      res.end(Buffer.from(await upstream.arrayBuffer()));
    } catch (err) {
      log(boundaryLedgerRow(destination.host, "refuse", "error", `upstream request failed: ${String(err)}`));
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end("boundary: upstream request failed");
    }
  }

  const server = createHttpServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

/** What `secretBoundaryEnv` needs to build a worker's env: the running proxy's own sentinel and
 *  loopback URL, plus (optionally) the credential-helper socket a worktree's git config points
 *  at. Omitting `credentialHelperSocketPath` leaves git's own credential path untouched by this
 *  call — see worker.ts's git-config wiring, which is gated on the same field. W1-T5115: the model
 *  substitution applies only when BOTH model fields are set, so a socket-only handle is git alone. */
export interface SecretBoundaryHandles {
  readonly modelSentinel?: string;
  readonly modelBaseUrl?: string;
  readonly credentialHelperSocketPath?: string;
}

/**
 * The env a worker's process tree actually gets: `buildWorkerEnv`'s output (env.ts), with the
 * real `CLAUDE_CODE_OAUTH_TOKEN` it copied removed and replaced by a sentinel bearer plus the
 * loopback base URL. `boundary` UNSET is a deliberate no-op — this call is byte-identical to
 * `builtEnv` unchanged, so every existing caller of `buildWorkerEnv` keeps its current env until
 * it opts in by supplying one (Standing rule: a defect on this path stops the fleet).
 *
 * `GH_TOKEN` is left untouched here on purpose: `gh`'s own API calls (e.g. opening a PR) read it
 * directly and have no proxy-substitution path yet — only git's OWN credential protocol moves
 * behind the socket (worker.ts's git-config wiring). Narrowing `gh`'s own token is out of this
 * shard's one concern; see the PR's Follow-ups.
 */
export function secretBoundaryEnv(
  builtEnv: Record<string, string>,
  boundary?: SecretBoundaryHandles,
): Record<string, string> {
  const modelSentinel = boundary?.modelSentinel;
  const modelBaseUrl = boundary?.modelBaseUrl;
  if (modelSentinel === undefined || modelBaseUrl === undefined) return builtEnv;
  const out = { ...builtEnv };
  delete out.CLAUDE_CODE_OAUTH_TOKEN;
  out.ANTHROPIC_AUTH_TOKEN = modelSentinel;
  out.ANTHROPIC_BASE_URL = modelBaseUrl;
  return out;
}

export interface CredentialHelperSocketHandle {
  readonly socketPath: string;
  close(): Promise<void>;
}

export const RUN_CHILD_DIR_ENV = "RMD_RUN_CHILD_DIR";
export const RUN_CHILD_SOCKET_ENV = "RMD_RUN_CHILD_GIT_SOCKET";

/** A child never falls back to the daemon's socket, including on a host using ambient credentials. */
export function runChildCredentialSocket(daemonSocket?: string): string | undefined {
  return process.env[RUN_CHILD_DIR_ENV] ? process.env[RUN_CHILD_SOCKET_ENV] : daemonSocket;
}

/** One mint outcome the socket server relays — never the failure's internals, only a named reason. */
export type ScopedTokenMint = (repo: string) => Promise<{ ok: true; token: string; expiresAtMs?: number } | { ok: false; reason: string }>;

/**
 * Parse git's own credential-helper request body (`key=value` lines, blank-line terminated) into
 * the one field this helper needs: a `repo` to mint a token for. `path` (present only when the
 * caller's `credential.useHttpPath` is set) wins over a bare `host`, because a path names the
 * actual `owner/name` a scoped token should be minted for; a bare host falls back to `host` itself
 * so a request naming no path still resolves to SOMETHING nameable in the ledger reason.
 */
export function repoFromCredentialRequest(raw: string): string {
  const fields = new Map<string, string>();
  for (const line of raw.split("\n")) {
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    fields.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  const path = fields.get("path");
  if (path) return path.replace(/\.git$/, "");
  return fields.get("host") ?? "unknown";
}

export const CREDENTIAL_CONSUMER_FIELD = "rmd_consumer";

export function consumerFromCredentialRequest(raw: string): string | undefined {
  const line = raw.split("\n").find((entry) => entry.startsWith(`${CREDENTIAL_CONSUMER_FIELD}=`));
  const value = line?.slice(CREDENTIAL_CONSUMER_FIELD.length + 1).trim();
  return value && /^[\w.:-]{1,200}$/.test(value) ? value : undefined;
}

/**
 * Start the git credential-helper socket (design (iii)): a unix domain socket that, on each
 * connection, reads git's own credential-request body, mints a fresh scoped token for the named
 * repo (`opts.mint`, production wires `mintScopedToken`, github-app.ts), and answers in git's own
 * `username=...\npassword=...\n` reply shape — over the wire ONLY. Nothing here ever opens a file
 * in the worktree; the token exists only in this response and whatever git holds in memory for
 * the single request it serves.
 */
export function startCredentialHelperSocket(opts: {
  socketPath: string;
  mint: ScopedTokenMint;
  log?: (row: BoundaryLedgerRow) => void;
  /** The host named in the ledger row — the credential's OWN identity, never a value. */
  host?: string;
  clock?: Clock;
}): Promise<CredentialHelperSocketHandle> {
  const log = opts.log ?? (() => {});
  const clock = opts.clock ?? systemClock;
  const host = opts.host ?? "github.com";
  if (existsSync(opts.socketPath)) unlinkSync(opts.socketPath);

  // `allowHalfOpen: true` is load-bearing: a plain `net.Socket` auto-ends its OWN writable side the
  // instant the remote FIN arrives, and `opts.mint` is async — by the time it resolves, an
  // auto-closed socket turns this handler's own `socket.end(reply)` into ERR_STREAM_WRITE_AFTER_END.
  // MEASURED against Node 22.22.3 rather than assumed.
  const server = createNetServer({ allowHalfOpen: true }, (socket: Socket) => {
    let buf = "";
    // A git that ends before the mint answers leaves nobody to reply to. Unheard, the failed write would end this thread.
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
    });
    socket.on("end", () => {
      void respond();
    });
    async function respond(): Promise<void> {
      const repo = repoFromCredentialRequest(buf);
      const consumer = consumerFromCredentialRequest(buf);
      try {
        const result = await opts.mint(repo);
        if (!result.ok) {
          log(boundaryLedgerRow(host, "refuse", "refused", result.reason));
          socket.end("");
          return;
        }
        const use: CredentialUseFields | undefined = consumer === undefined ? undefined : { consumer, scoped_repo: repo,
          minted_at: clock.iso(),
          ...(result.expiresAtMs === undefined ? {} : { expires_at: fixedClock(result.expiresAtMs).iso() }) };
        log({ ...boundaryLedgerRow(host, "allow", "minted", `scoped token minted for ${repo}`), ...(use ? { credential: use } : {}) });
        const receipt = use ? Object.entries(use).map(([key, value]) => `rmd_${key}=${value}\n`).join("") : "";
        socket.end(`username=x-access-token\npassword=${result.token}\n${receipt}`);
      } catch (err) {
        log(boundaryLedgerRow(host, "refuse", "error", `mint threw: ${String(err)}`));
        socket.end("");
      }
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.socketPath, () => {
      resolve({
        socketPath: opts.socketPath,
        close: () => new Promise<void>((res, rej) => server.close((err) => (err ? rej(err) : res()))),
      });
    });
  });
}

/** W1-T5115: the daemon's one git credential socket, in a 0700 directory under its state root, or under /tmp when
 *  the state root is too deep for a unix socket path. */
export function daemonGitCredentialSocketPath(stateDir: string): string {
  // A state dir too deep for sun_path (a Mac's per-user TMPDIR) binds in a per-state-dir 0700 dir
  // under /tmp instead; listen() would otherwise refuse the path. Linux's state dirs fit unchanged.
  const name = `rmd-gc-${createHash("sha256").update(resolve(stateDir)).digest("hex").slice(0, 12)}`;
  return shortPathWhenTooLong(join(stateDir, "git-credential", "helper.sock"), (root) => join(root, name, "helper.sock"),
    (path) => Buffer.byteLength(path) <= MAX_UNIX_SOCKET_PATH_BYTES, existsSync);
}

/** A socket dir outside the state root sits in shared /tmp: it must be a real directory this process owns. */
function ownedSocketDir(dir: string): boolean {
  const stat = lstatSync(dir);
  return stat.isDirectory() && stat.uid === process.getuid?.();
}

/** How long a minted scoped token is reported valid — one git request uses it at once. */
const SCOPED_TOKEN_TTL_MS = 10 * 60 * 1000;
const SOCKET_THREAD_KIND = "rmd-git-credential-socket";

type DaemonLog = (step: string, fields: Record<string, unknown>) => void;
type SocketThreadMessage =
  | { type: "listening" }
  | { type: "failed"; reason: string }
  | { type: "log"; step: string; fields: Record<string, unknown> }
  | { type: "closed" };

function rowFields(row: BoundaryLedgerRow): Record<string, unknown> {
  return { host: row.host, decision: row.decision, status: row.status, reason: row.reason, ...(row.credential ?? {}) };
}

/** W1-T11851: a host GitHub App identity — ids and the key PATH, never the key bytes or a token. */
export interface HostAppIdentity { appId: string; installationId: string; keyPath: string }

/** The private env a mint for `identity` reads: exactly the three App variables, never `process.env`. */
export function hostAppIdentityEnv(identity: HostAppIdentity): NodeJS.ProcessEnv {
  return { [GH_APP_ID_ENV]: identity.appId, [GH_APP_INSTALLATION_ID_ENV]: identity.installationId,
    [GH_APP_PRIVATE_KEY_PATH_ENV]: identity.keyPath };
}

/** Validate the granted scope, keeping the token and App identity private to this mint. */
export async function plannerPrWriteToken(
  identity: HostAppIdentity,
  ownerRepo: string,
  opts: { mint?: typeof mintScopedToken } = {},
): Promise<{ ok: true; token: string } | { ok: false; reason: string; missing: string[] }> {
  let minted;
  try {
    minted = await (opts.mint ?? mintScopedToken)(ownerRepo, SCOPED_TOKEN_TTL_MS, { env: hostAppIdentityEnv(identity) });
  } catch (err) {
    // A mint exception can contain credentials; report only the failed boundary, never its text.
    void err;
    return { ok: false, reason: "PR-create token mint threw", missing: ["token"] };
  }
  if (!minted.ok || !minted.token) return { ok: false, reason: "PR-create token mint failed", missing: ["token"] };
  const missing = ["contents", "pull_requests"].filter((name) => minted.permissions?.[name] !== "write");
  const repo = ownerRepo.split("/")[1];
  if (!repo || minted.repositories?.length !== 1 || minted.repositories[0] !== repo) missing.push("repositories");
  return missing.length > 0
    ? { ok: false, reason: "insufficient PR-create token scope", missing }
    : { ok: true, token: minted.token };
}

export function realScopedMint(log: DaemonLog, mint: typeof mintScopedToken = mintScopedToken, identity?: HostAppIdentity): ScopedTokenMint {
  return async (repo) => {
    const minted = await mint(repo, SCOPED_TOKEN_TTL_MS, {
      log: (step, extra) => log(step, extra ?? {}), ...(identity ? { env: hostAppIdentityEnv(identity) } : {}) });
    return minted.ok && minted.token
      ? { ok: true, token: minted.token, ...(minted.expiresAtMs === undefined ? {} : { expiresAtMs: minted.expiresAtMs }) }
      : { ok: false, reason: minted.reason ?? "mint returned no token" };
  };
}

function runSocketThread(port: MessagePort, socketPath: string, identity?: HostAppIdentity): void {
  const post = (message: SocketThreadMessage) => port.postMessage(message);
  const log: DaemonLog = (step, fields) => post({ type: "log", step, fields });
  startCredentialHelperSocket({ socketPath, mint: realScopedMint(log, mintScopedToken, identity), log: (row) => log(row.step, rowFields(row)) }).then(
    (handle) => {
      port.on("message", (message) => {
        if (message !== "close") return;
        void handle.close().finally(() => {
          post({ type: "closed" });
          port.close();
        });
      });
      post({ type: "listening" });
    },
    (err) => post({ type: "failed", reason: String(err) }),
  );
}

if (!isMainThread && (workerData as { kind?: unknown } | undefined)?.kind === SOCKET_THREAD_KIND && parentPort) {
  const data = workerData as { socketPath: string; identity?: HostAppIdentity };
  runSocketThread(parentPort, data.socketPath, data.identity);
}

/** On its OWN thread because the daemon's git is synchronous (`gitPushRunBranch` is an `execFileSync`): a socket on
 *  the blocked main thread never answers the helper that push spawns, and both wait forever (MEASURED, W1-T5115). */
function startSocketThread(socketPath: string, log: DaemonLog, threadUrl: URL, identity?: HostAppIdentity): Promise<CredentialHelperSocketHandle> {
  const worker = new Worker(threadUrl, { name: threadName("secretSocket"), workerData: { kind: SOCKET_THREAD_KIND, socketPath, ...(identity ? { identity } : {}) }, env: { ...process.env } });
  let closing = false;
  let onClosed: (() => void) | undefined;
  const close = (): Promise<void> =>
    new Promise<void>((resolve) => {
      closing = true;
      worker.ref();
      onClosed = resolve;
      worker.once("exit", () => resolve());
      worker.postMessage("close");
    }).then(() => worker.terminate().then(() => undefined));
  const safeLog: DaemonLog = (step, fields) => {
    try {
      log(step, fields);
    } catch (err) {
      // A failed ledger write must not crash the daemon from a thread message; stderr keeps it visible.
      process.stderr.write(`git credential socket: ledger write failed: ${String(err)}\n`);
    }
  };
  worker.on("exit", (code) => {
    if (!closing) safeLog(LEDGER_REQUEST_STEP, rowFields(boundaryLedgerRow("github.com", "refuse", "error", `git credential socket thread exited (${code})`)));
  });
  return new Promise((resolve, reject) => {
    worker.on("message", (message: SocketThreadMessage) => {
      if (message.type === "log") safeLog(message.step, message.fields);
      else if (message.type === "listening") {
        worker.unref();
        resolve({ socketPath, close });
      } else if (message.type === "failed") {
        closing = true;
        void worker.terminate();
        reject(new Error(message.reason));
      } else onClosed?.();
    });
    worker.once("error", reject);
  });
}

export function runChildGitCredentialSocketPath(runDir: string): string {
  const resolved = resolve(runDir);
  const name = `rmd-rc-${createHash("sha256").update(resolved).digest("hex").slice(0, 12)}`;
  return shortPathWhenTooLong(join(resolved, "git.sock"), (root) => join(root, name, "git.sock"),
    (path) => Buffer.byteLength(path) <= MAX_UNIX_SOCKET_PATH_BYTES, existsSync);
}

/** A child owns its socket, with a private short directory when its run directory is too deep. */
export async function startRunChildGitCredentialSocket(opts: {
  runDir: string;
  log: DaemonLog;
  mint?: ScopedTokenMint;
  threadUrl?: URL;
  /** W1-T11851: the thread mints as this App identity, carried in workerData, not the env. */
  identity?: HostAppIdentity;
}): Promise<CredentialHelperSocketHandle> {
  const socketPath = runChildGitCredentialSocketPath(opts.runDir);
  if (Buffer.byteLength(socketPath) > MAX_UNIX_SOCKET_PATH_BYTES) {
    throw new Error("run credential socket path exceeds the unix socket limit");
  }
  const outsideRun = socketPath !== join(resolve(opts.runDir), "git.sock");
  let ownsShortDir = false;
  let handle: CredentialHelperSocketHandle | undefined;
  const close = async (): Promise<void> => {
    try { await handle?.close(); }
    finally {
      if (!outsideRun || ownsShortDir) rmSync(socketPath, { force: true });
      if (ownsShortDir) rmdirSync(dirname(socketPath));
    }
  };
  try {
    chmodSync(opts.runDir, 0o700);
    if (outsideRun) {
      mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
      if (!ownedSocketDir(dirname(socketPath))) throw new Error(`${dirname(socketPath)} is not a directory this child owns`);
      ownsShortDir = true;
      chmodSync(dirname(socketPath), 0o700);
    }
    handle = opts.mint
      ? await startCredentialHelperSocket({ socketPath, mint: opts.mint, log: (row) => opts.log(row.step, rowFields(row)) })
      : await startSocketThread(socketPath, opts.log, opts.threadUrl ?? bundledWorkerUrl(import.meta.url), opts.identity);
    chmodSync(socketPath, 0o600);
    setHarnessCredentialSocket(socketPath);
    return { socketPath, close: async () => {
      setHarnessCredentialSocket(undefined);
      await close();
    } };
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * W1-T5115: start the daemon's git credential socket once `ready` — the App refresh's first-mint barrier, present only
 * on an App-configured host — settles; with no `ready`, start nothing and keep the ambient helper. Owner-only (0600 in
 * a 0700 directory). A start failure ledgers a value-free refusal and returns `undefined` rather than refusing the boot.
 * `mint` is a test seam serving in-process; production gets {@link startSocketThread} and the real `mintScopedToken`.
 */
export async function startDaemonGitCredentialSocket(opts: {
  ready: Promise<unknown> | undefined;
  stateDir: string;
  log: DaemonLog;
  mint?: ScopedTokenMint;
  threadUrl?: URL;
  socketStarter?: typeof startCredentialHelperSocket;
}): Promise<CredentialHelperSocketHandle | undefined> {
  if (!opts.ready) return undefined;
  await opts.ready;
  const socketPath = daemonGitCredentialSocketPath(opts.stateDir);
  const outsideState = socketPath !== join(opts.stateDir, "git-credential", "helper.sock");
  const ledgerRow = (row: BoundaryLedgerRow) => opts.log(row.step, rowFields(row));
  let handle: CredentialHelperSocketHandle | undefined;
  let ownsShortDir = false;
  const close = async (): Promise<void> => {
    setHarnessCredentialSocket(undefined);
    await handle?.close();
    rmSync(socketPath, { force: true });
    // A short /tmp dir proven ours goes too, once empty; the state root keeps its dir.
    if (ownsShortDir) rmdirSync(dirname(socketPath));
  };
  try {
    mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
    if (outsideState && !ownedSocketDir(dirname(socketPath))) throw new Error(`${dirname(socketPath)} is not a directory this daemon owns`);
    ownsShortDir = outsideState;
    chmodSync(dirname(socketPath), 0o700);
    handle = opts.mint
      ? await (opts.socketStarter ?? startCredentialHelperSocket)({ socketPath, mint: opts.mint, log: ledgerRow })
      : await startSocketThread(socketPath, opts.log, opts.threadUrl ?? bundledWorkerUrl(import.meta.url));
    chmodSync(socketPath, 0o600);
  } catch (err) {
    ledgerRow(boundaryLedgerRow("github.com", "refuse", "error", `git credential socket did not start: ${String(err)}`));
    // A socket that bound but could not be made owner-only is closed, never handed to a worker.
    await close().catch((closeErr) =>
      opts.log(LEDGER_REQUEST_STEP, rowFields(boundaryLedgerRow("github.com", "refuse", "error", `socket did not close: ${String(closeErr)}`))),
    );
    return undefined;
  }
  // W1-T6148: the host git leaf re-adds the socket helper from this, never from a worktree's config.
  setHarnessCredentialSocket(socketPath);
  return { socketPath, close };
}

/** W1-T11851: which credential `rmd plan`'s own git pushes present. `ambient` only when there is no registry. */
export type PlannerHostGitCredential = { registryPath: string } & (
  | ({ kind: "app" } & HostAppIdentity)
  | { kind: "ambient" }
  | { kind: "refused"; reason: string });

/** The container path the registry's `gh_app_private_key_path` names; the host holds it under `claude_dir`. */
const CONTAINER_CLAUDE_DIR = "/home/node/.claude/";

/** Each instance's raw fields, in the registry's line grammar. Only called once `parseInstanceRegistry` has
 *  accepted the text, so the structure is already proven; this reads the fields that parser does not carry. */
function registryInstanceFields(text: string): Array<Map<string, string>> {
  const rows: Array<Map<string, string>> = [];
  let inInstances = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "").replace(/\s+$/, "");
    if (line === "" || /^\s*#/.test(line)) continue;
    if (/^\S/.test(line)) { inInstances = line === "instances:"; continue; }
    if (!inInstances) continue;
    if (/^ {2}[A-Za-z0-9_-]+:$/.test(line)) { rows.push(new Map()); continue; }
    const field = /^ {4}([A-Za-z_]+):\s*(.*)$/.exec(line);
    if (field) rows.at(-1)?.set(field[1]!, field[2]!.replace(/^"|"$/g, ""));
  }
  return rows;
}

/** The host path of an instance's App key, by install-host-units.sh's `host_alert_key_path` rule: the explicit
 *  host path, else the `claude_dir` file behind the container's /home/node/.claude/. Undefined when neither maps. */
function hostKeyPath(fields: Map<string, string>): string | undefined {
  const explicit = fields.get("gh_app_private_key_host_path");
  if (explicit) return explicit;
  const container = fields.get("gh_app_private_key_path");
  const claudeDir = fields.get("claude_dir");
  if (container === undefined || !container.startsWith(CONTAINER_CLAUDE_DIR) || container.length === CONTAINER_CLAUDE_DIR.length || !claudeDir) return undefined;
  return `${claudeDir.replace(/\/+$/, "")}/${container.slice(CONTAINER_CLAUDE_DIR.length)}`;
}

/**
 * W1-T11851: resolve `rmd plan`'s git credential from the host instance registry, never from a shell profile.
 * `app` needs every instance naming `ownerRepo` to agree on all three App fields and the key to be readable
 * (`access(R_OK)`; its bytes are not read here). A missing registry is `ambient`, today's helpers unchanged.
 * Anything else present but unusable is `refused` with a named reason, so the caller can stop before any id is
 * claimed. Never calls gh.
 */
export async function plannerHostGitCredential(
  ownerRepo: string,
  opts: { registryPath?: string; access?: (path: string) => Promise<void> } = {},
): Promise<PlannerHostGitCredential> {
  const registryPath = opts.registryPath ?? DEFAULT_HOST_INSTANCE_REGISTRY_PATH;
  const access = opts.access ?? ((path: string) => fsAccess(path, fsConstants.R_OK));
  let text: string;
  try {
    text = await readFile(registryPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { kind: "ambient", registryPath };
    return { kind: "refused", registryPath, reason: `host instance registry unreadable: ${(err as NodeJS.ErrnoException)?.code ?? String(err)}` };
  }
  try {
    parseInstanceRegistry(text);
  } catch (err) {
    return { kind: "refused", registryPath, reason: `host instance registry malformed: ${(err as Error).message}` };
  }
  const want = ownerRepo.toLowerCase();
  const matches = registryInstanceFields(text).filter((f) => (f.get("github_repo") || f.get("repo"))?.toLowerCase() === want);
  if (matches.length === 0) return { kind: "refused", registryPath, reason: `no host instance names ${ownerRepo}` };
  const identities = matches.map((f) => ({ appId: f.get("gh_app_id") ?? "", installationId: f.get("gh_app_installation_id") ?? "",
    keyPath: hostKeyPath(f) ?? "" }));
  const [identity] = identities;
  if (identities.some((i) => i.appId !== identity!.appId || i.installationId !== identity!.installationId || i.keyPath !== identity!.keyPath)) {
    return { kind: "refused", registryPath, reason: `${matches.length} host instances name ${ownerRepo} with different App identities` };
  }
  if (!identity!.appId || !identity!.installationId) return { kind: "refused", registryPath, reason: `the ${ownerRepo} instance names no gh_app_id or gh_app_installation_id` };
  if (!identity!.keyPath) return { kind: "refused", registryPath, reason: `the ${ownerRepo} instance's App key path does not map onto this host` };
  try {
    await access(identity!.keyPath);
  } catch (err) {
    return { kind: "refused", registryPath, reason: `the ${ownerRepo} App key is not readable: ${(err as NodeJS.ErrnoException)?.code ?? String(err)}` };
  }
  return { kind: "app", registryPath, ...identity! };
}

/** W1-T11851: one `rmd plan` run's git credential, from the resolved source to teardown. */
export interface PlannerGitCredentialLane {
  /** Route `worktree`'s git to the scoped socket. A refusal reason (already ledgered) when it could not be;
   *  undefined when wired, or when the credential is ambient and nothing is wired. Never throws. */
  wire(worktree: string): string | undefined;
  /** If wired: run `release` from `worktree` (it still presents the scoped token), then unwire. Once only. */
  retire(worktree: string, release: (cwd: string) => void): void;
  /** Close the socket and remove its directory; a close failure is ledgered, never thrown. */
  close(): Promise<void>;
}

export interface OpenPlannerGitCredentialOpts {
  /** This run's own socket directory, created 0700. */
  runDir: string;
  log: DaemonLog;
  /** worker.ts's wireCredentialHelperSocket / unwireCredentialHelperSocket, injected: worker.ts imports this module. */
  wire: (cwd: string, socketPath: string) => void;
  unwire: (cwd: string) => unknown;
  /** True for a checkout whose git config is never wired: the managed clone and the operator checkout. */
  shared: (cwd: string) => boolean;
  startSocket?: typeof startRunChildGitCredentialSocket;
}

/**
 * W1-T11851: open the plan lane's credential. `refused`, or an App socket that does not start, ledgers
 * `plan.credential_refused` {reason, registry_path} and returns `ok: false` — the caller stops before any id is
 * claimed or any worker spawns. `ambient` wires nothing, so today's helpers apply unchanged. `app` mints on a socket
 * thread (the reservation pushes are synchronous, W1-T5115) holding only the identity; no env var is written.
 */
export async function openPlannerGitCredential(
  credential: PlannerHostGitCredential,
  opts: OpenPlannerGitCredentialOpts,
): Promise<{ ok: true; lane: PlannerGitCredentialLane } | { ok: false; reason: string }> {
  const refuse = (reason: string) => {
    opts.log("plan.credential_refused", { reason, registry_path: credential.registryPath });
    return { ok: false as const, reason };
  };
  if (credential.kind === "refused") return refuse(credential.reason);
  let socket: CredentialHelperSocketHandle | undefined;
  if (credential.kind === "app") {
    const { appId, installationId, keyPath } = credential;
    try {
      mkdirSync(opts.runDir, { recursive: true, mode: 0o700 });
      socket = await (opts.startSocket ?? startRunChildGitCredentialSocket)({ runDir: opts.runDir, log: opts.log, identity: { appId, installationId, keyPath } });
    } catch (err) {
      const reason = `git credential socket did not start: ${String((err as Error)?.message ?? err)}`;
      rmSync(opts.runDir, { recursive: true, force: true });
      return refuse(reason);
    }
  }
  let wired = false;
  const lane: PlannerGitCredentialLane = {
    wire(worktree) {
      if (!socket) return undefined;
      if (opts.shared(worktree)) return refuse(`${worktree} is a shared checkout; its git config is never wired`).reason;
      try {
        opts.wire(worktree, socket.socketPath);
      } catch (err) {
        const reason = `git credential helper not wired: ${String((err as Error)?.message ?? err)}`;
        return refuse(reason).reason;
      }
      wired = true;
      return undefined;
    },
    retire(worktree, release) {
      if (!wired) return;
      wired = false;
      release(worktree);
      opts.unwire(worktree);
    },
    async close() {
      const open = socket;
      socket = undefined;
      if (!open) return;
      try {
        await open.close();
      } catch (err) {
        opts.log("plan.credential_close_failed", { error: String((err as Error)?.message ?? err) });
      } finally {
        rmSync(opts.runDir, { recursive: true, force: true });
      }
    },
  };
  return { ok: true, lane };
}
