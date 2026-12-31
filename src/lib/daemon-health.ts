/**
 * lib/daemon-health.ts — the GLANCE layer's daemon-health widget (W1-T159, MASTER-PLAN §7/§9):
 * last poll, a live next-poll countdown, disk free, and rate-limit remaining, each traced to a
 * real source — never a placeholder (the task's own falsifier: "a widget with a placeholder
 * value fails").
 *
 * SOURCES (verified from source, not assumed — the task's design note explicitly distrusts its
 * own recon here):
 *   - LAST POLL: `src/lib/daemon.ts`'s `runDaemon` loop has no SINGLE ledger step name that fires
 *     unconditionally every tick (`daemon.pause`/`daemon.headroom`/`daemon.idle`/
 *     `daemon.iteration`/etc each fire on a DIFFERENT branch). W1-T1274 CORRECTS A FALSE CLAIM
 *     THAT USED TO STAND HERE: "every branch that does not exit the process logs at least one
 *     `daemon.`-prefixed line before its next tick" was MEASURED FALSE — the prefix went silent
 *     for 102.5 minutes on 2026-08-23 while the daemon stayed alive, because the only RECURRING
 *     `daemon.`-prefixed emitter (`daemon.alive`) is a ticker confined to three windows (retro,
 *     full sweep, dispatch settling), and every stretch of the loop outside those three — plain
 *     inter-iteration sleep, or an early return at the freshness check — wrote nothing with this
 *     prefix at all. `runDaemon` now writes an UNCONDITIONAL `daemon.tick` row as the first
 *     statement of every iteration, on every path, which is what makes the MAX `ts` among every
 *     `daemon.`-prefixed ledger line a real, always-advancing "last poll" signal today.
 *   - NEXT-POLL COUNTDOWN: that same winning line's own `poll_interval_ms` (already logged on
 *     most of those lines) added to its `ts`; falls back to an injected default
 *     (`daemon.ts`'s `DEFAULT_POLL_INTERVAL_MS`) when the winning line carries none.
 *   - DISK FREE: `fs.statfsSync(path).bavail * bsize` (real, injectable for tests — the SAME
 *     injectable-implementation shape `ghGateway`'s `exec` option already uses in status.ts).
 *   - RATE-LIMIT REMAINING (this widget's own display value): `gh api rate_limit`'s
 *     `resources.core.remaining` — CORE, not GraphQL: status.ts's `ghGateway`/
 *     `buildBatchedGithub` (the board's own GitHub reads) both shell real `gh` subcommands
 *     (`pr view`/`pr list`/`issue view`), which spend the REST/core budget, so core is the
 *     budget an operator glancing at fleet health actually cares about. Read via an
 *     INJECTABLE `exec: (args: string[]) => string`, mirroring `ghGateway`'s own pattern
 *     (status.ts) so this is unit-testable without a real network call.
 *
 * W1-T372 (the daemon's TICK, not this widget's pull-only display): the CORE-only choice
 * above was correct for a GLANCE widget but left the daemon itself blind to the OTHER bucket
 * — GraphQL, which `gh pr create`/`gh pr view --json` actually spend, and which has sat at
 * 0/5000 while core held thousands unused. {@link readGhRateLimitBuckets} reads BOTH buckets
 * off the SAME `gh api rate_limit` payload {@link readGhRateLimitRemaining} already fetches
 * (never a second exec call for the second number) and is consulted from `runDaemon`'s tick
 * (daemon.ts), not from this route.
 */

import { readFileSync, statfsSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { ghExec, ghJsonAsync } from "./github-transport.js";
import type { ServerResponse } from "node:http";
import { readLedgerLines, type LedgerReader } from "./status.js";
import { systemClock, type Clock } from "./clock.js";
import { DEFAULT_POLL_INTERVAL_MS, IDLE_STARVED_PULSE_MS, IDLE_STARVED_PULSE_STEP } from "./poll-interval.js";
import type { Route } from "./service.js";
import { parseGhRateLimitHeaders } from "./worker.js";

type EventLoopDelayHistogram = ReturnType<typeof monitorEventLoopDelay>;

/** {@link deriveLastPoll}'s result — see this module's header for each field's own source. */
export interface DaemonPollInfo {
  /** ISO-8601 `ts` of the most recent `daemon.`-prefixed ledger line; absent if there is none. */
  lastPollTs?: string;
  /** That line's own `poll_interval_ms`, the idle pulse's known cadence, or the injected default when it carries none. */
  pollIntervalMs: number;
}

/**
 * The MAX `ts` among every ledger line whose `step` starts with `"daemon."` — real, ledger-
 * sourced, and advancing every tick the daemon runs (see this module's header for why no single
 * step name is unconditional, why `runDaemon` now writes one unconditionally regardless
 * (`daemon.tick`, W1-T1274), and why the max-over-the-prefix — never narrowed to `daemon.tick`
 * alone — is the correct read: every OTHER `daemon.`-prefixed line (`daemon.idle`,
 * `daemon.iteration`, `daemon.alive`, boot-time rows, …) is an equally valid, equally real
 * "the daemon is alive" signal, and this reader has always taken the newest of all of them
 * rather than any one step name. Ties/out-of-order lines are handled by comparing PARSED
 * timestamps, never assuming ledger order.
 */
export function deriveLastPoll(
  lines: ReadonlyArray<Record<string, unknown>>,
  defaultPollIntervalMs: number = DEFAULT_POLL_INTERVAL_MS,
): DaemonPollInfo {
  let bestTs: string | undefined;
  let bestParsed = -Infinity;
  let bestPollIntervalMs: number | undefined;
  for (const line of lines) {
    const step = typeof line.step === "string" ? line.step : undefined;
    if (!step || !step.startsWith("daemon.")) continue;
    const ts = typeof line.ts === "string" ? line.ts : undefined;
    const parsed = ts ? Date.parse(ts) : NaN;
    if (!Number.isFinite(parsed) || parsed < bestParsed) continue;
    bestParsed = parsed;
    bestTs = ts;
    bestPollIntervalMs = typeof line.poll_interval_ms === "number" ? line.poll_interval_ms
      : step === IDLE_STARVED_PULSE_STEP ? IDLE_STARVED_PULSE_MS : undefined;
  }
  return { lastPollTs: bestTs, pollIntervalMs: bestPollIntervalMs ?? defaultPollIntervalMs };
}

/** PRIMARY CONTROL (W1-T19008): a daemon silent this long no longer reads its state root. A live one writes a row each minute. */
export const DAEMON_GONE_AFTER_MS = 24 * 60 * 60_000;

/** W1-T19008: the newest daemon row's time when it is more than {@link DAEMON_GONE_AFTER_MS} old, else undefined.
 *  No daemon row is no evidence: rotation or a fresh state root can leave none. */
export function goneDaemonLastSeen(lines: ReadonlyArray<Record<string, unknown>>, nowMs: number): string | undefined {
  const { lastPollTs } = deriveLastPoll(lines);
  return lastPollTs !== undefined && nowMs - Date.parse(lastPollTs) > DAEMON_GONE_AFTER_MS ? lastPollTs : undefined;
}

/** Minimal shape {@link readDiskFreeBytes} needs off a `statfs` result — real `fs.statfsSync`
 *  returns more fields; only these two are consulted. */
export interface StatfsLike {
  bavail: number | bigint;
  bsize: number | bigint;
  /** Total blocks. Optional so an existing caller's two-field fixture still satisfies the shape;
   *  {@link readDiskTotalBytes} returns `undefined` without it rather than inventing a size. */
  blocks?: number | bigint;
}

/**
 * Real disk headroom: `bavail * bsize` (available blocks for an unprivileged process, times
 * block size) — never a decorative estimate. `statfs` is injectable (default the real
 * `fs.statfsSync`) so a test never touches the real filesystem's actual free space. Fails soft
 * (`undefined`, never a fake `0`) on any read error — a caller renders "unknown", not "0 bytes
 * free" as fact, mirroring this codebase's `readFailed`/`indeterminate` discipline elsewhere.
 */
/** ONE statfs read, and the ONE place it can fail. Both readers below share it, so adding a second
 *  reader adds no second erasure site: `readDiskTotalBytes` was written with its own try/catch first
 *  and the catch-erasure ratchet counted it (4 > baseline 3), correctly — two catches is one more
 *  place for "unreadable" to become indistinguishable from "zero". */
function readStatfs(path: string, statfs: (path: string) => StatfsLike): StatfsLike | undefined {
  try {
    return statfs(path);
  } catch {
    return undefined;
  }
}

function nativeStatfs(path: string): StatfsLike {
  return statfsSync(path, { bigint: true });
}

function diskBlockBytes(blocks: number | bigint | undefined, size: number | bigint): number | undefined {
  if (blocks === undefined || (typeof blocks === "number" && !Number.isSafeInteger(blocks)) ||
      (typeof size === "number" && !Number.isSafeInteger(size))) return undefined;
  const count = BigInt(blocks), blockSize = BigInt(size);
  if (count < 0n || blockSize <= 0n) return undefined;
  const bytes = count * blockSize;
  return bytes > BigInt(Number.MAX_SAFE_INTEGER) ? undefined : Number(bytes);
}

export function readDiskFreeBytes(path: string, statfs: (path: string) => StatfsLike = nativeStatfs): number | undefined {
  const stat = readStatfs(path, statfs);
  return stat === undefined ? undefined : diskBlockBytes(stat.bavail, stat.bsize);
}

/** Total volume size — `blocks * bsize` — the denominator a PROPORTIONAL headroom threshold needs.
 *  Same injectable `statfs` and same fail-soft contract as {@link readDiskFreeBytes}: `undefined`
 *  when unreadable or when the shape carries no `blocks`, never a fabricated size, because a wrong
 *  denominator would move a threshold rather than skip one. */
export function readDiskTotalBytes(path: string, statfs: (path: string) => StatfsLike = nativeStatfs): number | undefined {
  const stat = readStatfs(path, statfs);
  return stat === undefined ? undefined : diskBlockBytes(stat.blocks, stat.bsize);
}

/**
 * `gh api rate_limit`'s `resources.core.remaining` — the REST/core budget status.ts's own
 * `gh pr view`/`pr list`/`issue view` calls spend (see this module's header for why core, not
 * graphql). `exec` is injectable exactly like `ghGateway`'s own `opts.exec` (status.ts) — real
 * callers omit it and get the actual `ghExec(args, ...)` call; a unit test injects a
 * fake so this is provable without a real network call. Fails soft (`undefined`, never a fake
 * number) on any read/parse error.
 */
export function readGhRateLimitRemaining(exec: (args: string[]) => string = defaultGhExec): number | undefined {
  try {
    const parsed = JSON.parse(exec(["api", "rate_limit"])) as { resources?: { core?: { remaining?: number } } };
    const remaining = parsed.resources?.core?.remaining;
    return typeof remaining === "number" ? remaining : undefined;
  } catch {
    return undefined;
  }
}

/** `gh api rate_limit`'s REST core `remaining`, read without blocking; `undefined` when it does not answer a number. */
export async function readGhRateLimitRemainingAsync(json: (args: string[]) => Promise<unknown> = ghJsonAsync): Promise<number | undefined> {
  const remaining = ((await json(["api", "rate_limit"])) as { resources?: { core?: { remaining?: unknown } } } | undefined)?.resources?.core?.remaining;
  return typeof remaining === "number" ? remaining : undefined;
}

/** PRIMARY CONTROL (W1-T13833): how long /v1/daemon-health answers with one rate-limit reading before it reads again. */
export const DAEMON_HEALTH_RATE_LIMIT_HOLD_MS = 60_000;

/**
 * W1-T13833 — the route's rate-limit reading, held. `gh api rate_limit` ran synchronously on serve's request loop
 * on every GET (2.45 s of a 10-minute host profile, 2026-11-19, in `defaultGhExec`). Now one read is in flight at a
 * time, off the loop: a request before the first reading lands awaits it, and every later request answers at once
 * with the held reading, starting a fresh read when it is older than {@link DAEMON_HEALTH_RATE_LIMIT_HOLD_MS}. A
 * read that fails holds `undefined`, so the field is absent, as before.
 */
export function createRateLimitHold(read: () => Promise<number | undefined>, clock: Pick<Clock, "now">, holdMs = DAEMON_HEALTH_RATE_LIMIT_HOLD_MS): () => Promise<number | undefined> {
  let held: { value: number | undefined; atMs: number } | undefined;
  let pending: Promise<number | undefined> | undefined;
  const refresh = (): Promise<number | undefined> => {
    pending ??= read().catch(() => {
      // Deliberate: a failed or non-numeric read collapses to "no reading", the absent field readGhRateLimitRemaining
      // has always answered; the next request past the hold reads again, so the failure is not held for good.
      return undefined;
    }).then((value) => {
      held = { value, atMs: clock.now() };
      pending = undefined;
      return value;
    });
    return pending;
  };
  return async () => {
    if (held === undefined) return refresh();
    if (clock.now() - held.atMs >= holdMs) void refresh();
    return held.value;
  };
}

function defaultGhExec(args: string[]): string {
  return ghExec(args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** One bucket's reading — {@link readGhRateLimitBuckets}. */
export interface GhRateLimitBucket {
  remaining: number;
  /** ISO-8601, converted from `gh api rate_limit`'s Unix-epoch-seconds `reset` field — the
   *  same string shape `daemon.headroom`'s own `resets_at` already carries, so a quota
   *  exhaustion's dedup episode key (W1-T372) is built the identical way. */
  resetsAt: string;
}

/**
 * Is this bucket out of budget?
 *
 * THE SAME QUESTION `runDaemon`'s quota tick asks, written down once so the drain's end-of-run
 * report cannot come to a different answer about the same reading. `<= 0` rather than `=== 0`
 * mirrors that tick exactly (it clears its latch on `remaining > 0` and escalates otherwise), so
 * a negative reading off a malformed payload keeps reading as exhausted rather than as healthy.
 *
 * THE DAEMON TICK STILL CARRIES ITS OWN INLINE BRANCH, and that is a constraint rather than an
 * oversight: `daemon.ts` imports this module TYPE-ONLY on purpose, because this module's default
 * poll interval (`DEFAULT_POLL_INTERVAL_MS`, sourced from the leaf module `poll-interval.ts`, not
 * `daemon.ts` — W1-T2895) would close a genuine cycle if imported straight back. Rewiring it was
 * rejected as scope for a drain reporting change. What guards the drift instead is an EQUIVALENCE
 * TEST that drives the real `runDaemon` tick and the real drain reporter over one shared table of
 * readings and asserts they escalate the same buckets — so tuning either side alone goes red.
 */
export function isBucketExhausted(reading: GhRateLimitBucket): boolean {
  return reading.remaining <= 0;
}

/** Both buckets `gh api rate_limit` reports off ONE payload — {@link readGhRateLimitBuckets}.
 *  Each bucket independently absent (never a fabricated reading) when its own sub-object
 *  could not be read/parsed. */
export interface GhRateLimitBuckets {
  core?: GhRateLimitBucket;
  graphql?: GhRateLimitBucket;
}

interface RawGhRateLimitPayload {
  resources?: {
    core?: { remaining?: number; reset?: number };
    graphql?: { remaining?: number; reset?: number };
  };
}

function parseGhRateLimitBucket(raw: { remaining?: number; reset?: number } | undefined): GhRateLimitBucket | undefined {
  if (!raw || typeof raw.remaining !== "number" || typeof raw.reset !== "number") return undefined;
  return { remaining: raw.remaining, resetsAt: new Date(raw.reset * 1000).toISOString() };
}

/**
 * `gh api rate_limit`'s REST/core AND GraphQL buckets, off a SINGLE exec call — never a
 * second `gh api rate_limit` shell-out to get the second number (this module's header,
 * W1-T372). GraphQL is the bucket `gh pr create`/`gh pr view --json` actually spend, and the
 * one {@link readGhRateLimitRemaining} above never reads — this is the daemon-tick counterpart
 * to that pull-only display value, consulted from `runDaemon` (daemon.ts), never from this
 * route. `exec` is injectable exactly like {@link readGhRateLimitRemaining}'s own seam. Fails
 * soft: `{}` on any read/parse error of the WHOLE payload, and each bucket independently
 * `undefined` (never a fabricated number) when only its own sub-object is missing/malformed —
 * the same discipline `readGhRateLimitRemaining` already applies to `core` alone.
 */
export function readGhRateLimitBuckets(exec: (args: string[]) => string = defaultGhExec): GhRateLimitBuckets {
  try {
    const parsed = JSON.parse(exec(["api", "rate_limit"])) as RawGhRateLimitPayload;
    return {
      core: parseGhRateLimitBucket(parsed.resources?.core),
      graphql: parseGhRateLimitBucket(parsed.resources?.graphql),
    };
  } catch {
    return {};
  }
}

// ── W1-T2305: PROVENANCE, not a new probe ───────────────────────────────────────────────────
//
// The investigation this task adopts (plan/tasks.d/W1-T2305-…yaml, its own rationale/design)
// measured `gh api rate_limit` — the call every reader above shells — disagreeing with itself:
// three calls in the SAME SECOND returned 10383, 0, 10383, and sixteen consecutive reads all
// gave a reset "exactly one hour ahead TO THE SECOND", a window manufactured at request time
// rather than a bucket. The endpoint is FREE (uncounted against any quota), which is exactly
// why it is unreliable: nothing about it is tied to a real, metered call.
//
// `lib/worker.ts`'s own `ghJson` (W1-T525) already solved this for its OWN call sites: it reads
// `X-Ratelimit-*` off the SAME response header block a real, metered `gh api …` call carried —
// never a separate probe — via its exported {@link parseGhRateLimitHeaders}. `GhRateLimitProvenance`
// below lifts that same discipline into a SHARED shape that also carries the ACTOR (the login the
// response's own body named), because the login does not identify the bucket (design (ii)): the
// operator's measurement found the fleet's `gh` children spend an installation-token bucket that
// every shell an operator can open never touches — a reading with no actor attached is silently
// assumed to be "the" bucket when it may describe a completely different identity's.
//
// `ghRateLimitWindow` is THE BRACKET RULE (design (ii)), stated once so every consumer asks it
// the same way: two readings are comparable — form a usable WINDOW — only when they name the
// SAME actor, the SAME resource, and the SAME reset epoch. Any of the three differing means the
// readings describe different identities or different reset periods, and treating them as
// comparable is exactly the manufactured-burst failure mode this task's own rationale (6)
// documents (a reset followed by a nonzero `used` is equally consistent with a genuine burst and
// with ordinary use spread across the prior window — nothing about a mismatched pair can tell
// them apart, so it must be DISCARDED, never subtracted).
//
// This is additive: none of the four existing readers above change shape or call site — every
// pinned expectation on `readGhRateLimitRemaining`/`readGhRateLimitBuckets` (this file) and
// `probeGithubThrottle` (lib/retro.ts) holds exactly as before. The shared primitive is here so a
// CONSUMER of a reading — concretely, `escalateQuotaExhaustion` (run-task.ts) — can refuse to act
// on a bracket that does not hold together, which is design (iv)'s own bar: "an escalation raised
// off a bucket whose reset epoch does not match the window it claims to describe is the one
// outcome this task must make impossible." Nothing here paces, sleeps, defers, or governs a call
// (design (v)) — both functions below are pure and synchronous.

/**
 * One GitHub rate-limit reading with full PROVENANCE: the actor (GitHub login) the response's
 * OWN body named, and the resource/remaining/reset its OWN response headers named — both read
 * off the SAME response, which must itself have been a real, metered call. `reset` is kept as
 * the header's raw Unix-epoch-seconds unit (never the derived ISO string) so a comparison can
 * never be fooled by a formatting difference that hides a real epoch mismatch.
 */
export interface GhRateLimitProvenance {
  actor: string;
  resource: string;
  remaining: number;
  reset: number;
}

/**
 * Build a {@link GhRateLimitProvenance} from ONE metered response: `actor` is supplied by the
 * caller (read off that SAME response's own body — e.g. `gh api user`'s `.login`, or GraphQL's
 * `.data.viewer.login` — never inferred or guessed), `resource`/`remaining`/`reset` come off that
 * SAME response's header block via {@link parseGhRateLimitHeaders} (lib/worker.ts). Returns
 * `undefined` — never a fabricated reading — when the actor is absent or the header block did
 * not carry all three fields, mirroring every other reader in this module's fail-soft discipline.
 */
export function ghRateLimitProvenanceFromResponse(
  actor: string | undefined,
  headerBlock: string,
): GhRateLimitProvenance | undefined {
  if (!actor) return undefined;
  const { resource, remaining, reset } = parseGhRateLimitHeaders(headerBlock);
  if (!resource || typeof remaining !== "number" || typeof reset !== "number") return undefined;
  return { actor, resource, remaining, reset };
}

/**
 * THE BRACKET RULE (design (ii)) — see this section's header. Two readings form a usable WINDOW
 * only when they agree on actor, resource, AND reset epoch; any disagreement DISCARDS the
 * bracket (`undefined`) rather than letting a caller subtract across it. A matching pair returns
 * `end` — the later reading is the current, validated state of that one window.
 */
export function ghRateLimitWindow(
  start: GhRateLimitProvenance,
  end: GhRateLimitProvenance,
): GhRateLimitProvenance | undefined {
  if (start.actor !== end.actor) return undefined;
  if (start.resource !== end.resource) return undefined;
  if (start.reset !== end.reset) return undefined;
  return end;
}

/** One `/proc/pressure/<resource>` reading (percent of wall time). */
export interface PressureReading {
  someAvg10: number;
  someAvg60: number;
  fullAvg10?: number;
}

/** W1-T4102: the HOST's pressure (also inside a container); `"unknown"`, never zero, when unreadable. */
export type HostPressure = Record<"cpu" | "io" | "memory", PressureReading | "unknown">;

export function parsePressure(text: string): PressureReading | undefined {
  const field = (line: string | undefined, key: string): number | undefined => {
    const m = line?.match(new RegExp(`\\b${key}=([0-9.]+)`));
    return m ? Number(m[1]) : undefined;
  };
  const lines = text.split("\n");
  const some = lines.find((l) => l.startsWith("some "));
  const full = lines.find((l) => l.startsWith("full "));
  const someAvg10 = field(some, "avg10");
  const someAvg60 = field(some, "avg60");
  if (someAvg10 === undefined || someAvg60 === undefined) return undefined;
  const fullAvg10 = field(full, "avg10");
  return fullAvg10 === undefined ? { someAvg10, someAvg60 } : { someAvg10, someAvg60, fullAvg10 };
}

export function readHostPressure(read: (path: string) => string = (path) => readFileSync(path, "utf8")): HostPressure {
  const one = (resource: string): PressureReading | "unknown" => {
    try {
      return parsePressure(read(`/proc/pressure/${resource}`)) ?? "unknown";
    } catch {
      // Deliberate: no PSI or a hidden /proc is "unknown", not idle.
      return "unknown";
    }
  };
  return { cpu: one("cpu"), io: one("io"), memory: one("memory") };
}

/** W1-T4102: serve's own event-loop blocking (a bare 401 took 1-20 s on 2026-09-23). */
export interface EventLoopLag {
  p50Ms: number;
  p99Ms: number;
  maxMs: number;
  windowMs: number;
}

const LAG_WINDOW_MS = 60_000;

/** A rolling one-minute `monitorEventLoopDelay` window, started on first read. */
export function createEventLoopLagMonitor(
  clock: Clock = systemClock,
  histogram: () => EventLoopDelayHistogram = () => monitorEventLoopDelay({ resolution: 20 }),
): () => EventLoopLag | undefined {
  let hist: EventLoopDelayHistogram | undefined;
  let startedAt = 0;
  return () => {
    if (!hist) {
      hist = histogram();
      hist.enable();
      startedAt = clock.now();
      return undefined;
    }
    const ms = (ns: number) => Math.round(ns / 1e5) / 10;
    const reading: EventLoopLag = {
      p50Ms: ms(hist.percentile(50)),
      p99Ms: ms(hist.percentile(99)),
      maxMs: ms(hist.max),
      windowMs: clock.now() - startedAt,
    };
    if (reading.windowMs >= LAG_WINDOW_MS) {
      hist.reset();
      startedAt = clock.now();
    }
    return hist.count === 0 && reading.maxMs === 0 ? undefined : reading;
  };
}

let defaultLagMonitor: (() => EventLoopLag | undefined) | undefined;
function defaultEventLoopLag(): EventLoopLag | undefined {
  defaultLagMonitor ??= createEventLoopLagMonitor();
  return defaultLagMonitor();
}

/** {@link buildDaemonHealthRoute}'s dependencies. */
export interface DaemonHealthDeps {
  /** `<root>/state/ledger.ndjson` — the SAME ledger every other daemon-health/board reader tails. */
  ledgerPath: string;
  /** Ledger reader; defaults to reading + parsing NDJSON from disk (mirrors DeriveDeps). */
  readLedger?: LedgerReader;
  /** The path to statfs for disk-free (typically `config.root`'s filesystem). */
  diskPath: string;
  /** Injectable `fs.statfsSync` stand-in — see {@link readDiskFreeBytes}. */
  statfs?: (path: string) => StatfsLike;
  /** Injectable `gh` invocation — see {@link readGhRateLimitRemaining}. The route calls it through its held,
   *  awaited reading (W1-T13833), never inline on the request. */
  exec?: (args: string[]) => string;
  /** W1-T13833: the route's rate-limit read; defaults to {@link readGhRateLimitRemainingAsync} (or `exec` when given). */
  rateLimit?: () => Promise<number | undefined>;
  /** Clock; defaults to `Date.now`. Injectable so a test can assert an exact `lastPollAgeMs`. */
  now?: () => number;
  /** Default poll interval when the winning `daemon.*` line carries none of its own. */
  defaultPollIntervalMs?: number;
  eventLoopLag?: () => EventLoopLag | undefined;
  hostPressure?: () => HostPressure;
  gatewayCheckout?: () => GatewayCheckoutState | undefined;
}

export interface GatewayCheckoutState {
  head: string | "unknown";
  behindBy: number | "unknown";
  dirty: boolean | "unknown";
  dirtyPaths?: string[];
  checkedAt: string | "unknown";
  detail?: string;
}

export const GATEWAY_CHECKOUT_UNCHECKED: GatewayCheckoutState = {
  head: "unknown",
  behindBy: "unknown",
  dirty: "unknown",
  checkedAt: "unknown",
  detail: "not checked yet",
};

/** `GET /v1/daemon-health`'s body — every field individually optional/absent (never a
 *  placeholder) when its own source could not be read. */
export interface DaemonHealthSnapshot {
  lastPollTs?: string;
  lastPollAgeMs?: number;
  pollIntervalMs: number;
  /** `lastPollTs + pollIntervalMs`, ISO-8601 — the client ticks a LIVE countdown to this instant
   *  (the same `.elapsed[data-started]` ticking mechanism the NOW section already drives, never a
   *  second clock). Absent when there is no `lastPollTs` to add to. */
  nextPollAt?: string;
  diskFreeBytes?: number;
  rateLimitRemaining?: number;
  eventLoopLag?: EventLoopLag;
  hostPressure: HostPressure;
  gatewayCheckout: GatewayCheckoutState;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/** `GET /v1/daemon-health` — read-scoped, computed fresh per request (this route is polled at a
 *  much coarser cadence than `/v1/status`, so no memoization layer is warranted), except the
 *  rate limit, which is a held reading read off the loop (W1-T13833, {@link createRateLimitHold}). */
export function buildDaemonHealthRoute(deps: DaemonHealthDeps): Route {
  const exec = deps.exec;
  const rateLimit = createRateLimitHold(
    deps.rateLimit ?? (exec ? async () => readGhRateLimitRemaining(exec) : () => readGhRateLimitRemainingAsync()),
    deps.now ? { now: deps.now } : systemClock,
  );
  return {
    method: "GET",
    path: "/v1/daemon-health",
    scope: "read",
    handler: async (_req, res) => {
      const now = deps.now ?? Date.now;
      const rateLimitRemaining = await rateLimit();
      const readLedger = deps.readLedger ?? readLedgerLines;
      const lines = readLedger(deps.ledgerPath);
      const poll = deriveLastPoll(lines, deps.defaultPollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
      const body: DaemonHealthSnapshot = {
        lastPollTs: poll.lastPollTs,
        lastPollAgeMs: poll.lastPollTs ? Math.max(0, now() - Date.parse(poll.lastPollTs)) : undefined,
        pollIntervalMs: poll.pollIntervalMs,
        nextPollAt: poll.lastPollTs ? new Date(Date.parse(poll.lastPollTs) + poll.pollIntervalMs).toISOString() : undefined,
        diskFreeBytes: readDiskFreeBytes(deps.diskPath, deps.statfs),
        rateLimitRemaining,
        eventLoopLag: (deps.eventLoopLag ?? defaultEventLoopLag)(),
        hostPressure: (deps.hostPressure ?? readHostPressure)(),
        gatewayCheckout: deps.gatewayCheckout?.() ?? GATEWAY_CHECKOUT_UNCHECKED,
      };
      sendJson(res, 200, body);
    },
  };
}
