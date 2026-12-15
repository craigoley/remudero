/**
 * HeadroomTracker v0 — parser for `claude -p "/usage"` (MASTER-PLAN §9, W1-T4).
 *
 * Window pressure is the REAL limit on a subscription, and it is tracked by
 * parsing `/usage` — confirmed machine-readable headless in WS-0 (`/status` is
 * NOT). The captured shape, inside the agent's `result` text, is:
 *
 *   You are currently using your subscription to power your Claude Code usage
 *   Current session: NN% used · resets <ts> (<tz>)
 *   Current week (all models): NN% used · resets <ts>
 *   Current week (<model>): NN% used · resets <ts>
 *   … Last 24h · N requests · N sessions … Last 7d · …
 *
 * Two invariants this parser upholds:
 *
 *   1. The weekly cap is labelled by a MODEL NAME and the lineup shifts, so the
 *      label is read as DATA from the line, never hardcoded. A fixture that
 *      names a different model parses identically.
 *   2. This module does WINDOW MATH ONLY. The notional API-equivalent spend
 *      figure reported per run is NEVER consulted here — on a subscription it is
 *      notional (a runaway tripwire / api-mode meter), not a window signal, so
 *      it has no place in headroom accounting and is absent from this file.
 */

/** How the account is being billed, per the `/usage` preamble line. */
export type BillingMode = "subscription" | "api" | "unknown";

/** One usage window: how much is consumed and when it refills. */
export interface UsageWindow {
  /** Percent of the window consumed, 0–100 (may be fractional). */
  percentUsed: number;
  /**
   * Reset moment, as the raw timestamp string `/usage` printed — **ABSENT when the line
   * carried no `· resets …` clause at all**, which is a real shape this CLI emits (see
   * {@link WINDOW_TAIL}). Absent is NOT "unknown-and-therefore-fine": every consumer that
   * needs an instant resolves it through `resolveHeadroomLimitPct(null, …)`, which returns
   * the WIDEST rung — the strict reserve, never the relaxed final-day ceiling.
   */
  resetsAt?: string;
  /** Timezone, when the line carried a trailing `(…)` (the session line does). */
  tz?: string;
}

/**
 * What a window's reset renders as when the line carried no `· resets …` clause. A NAMED
 * sentinel rather than `""`/`undefined` leaking into a ledger line or a console cell: an
 * empty string reads as a rendering bug, and `undefined` stringifies to the word
 * "undefined", which an operator cannot tell from a defect. It is also greppable.
 */
export const RESET_UNKNOWN = "unknown";

/** A weekly window, whose {@link label} is parsed as data (never hardcoded). */
export interface WeeklyWindow extends UsageWindow {
  /** The parenthesised label, e.g. `all models` or a model name. */
  label: string;
}

/** Everything the HeadroomTracker reads from one `/usage` capture. */
export interface UsageSnapshot {
  billingMode: BillingMode;
  /**
   * The 5-hour rolling session window. ABSENT when the reading had no session window (W1-T12153:
   * the CLI panel since 2026-11-11 prints weekly lines only). Absent is never 0% used: a reader
   * leaves the window out, and the weekly windows bind.
   */
  session?: UsageWindow;
  /**
   * The weekly windows, in the order `/usage` lists them. Max reports two — an
   * all-models cap and a model-specific cap — each with its own reset. Order is
   * preserved rather than keyed by label, since the label is volatile data.
   */
  weekly: WeeklyWindow[];
}

/** Thrown when a `/usage` capture is missing a window the tracker requires. */
export class UsageParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageParseError";
  }
}

/**
 * `NN% used`, then an OPTIONAL `· resets <ts>` with an optional trailing `(<tz>)`.
 *
 * THE RESET CLAUSE IS OPTIONAL, AND THAT IS THE WHOLE POINT. It used to be mandatory, and on
 * 2026-07-31 that cost the fleet its entire headroom read for hours. The account in use began
 * emitting a SECOND weekly line — the third usage window — with no reset clause at all:
 *
 *   Current week (all models): 2% used · resets Aug 2 at 1am (America/New_York)
 *   Current week (Fable): 0% used                    <-- no `· resets …`
 *
 * `WEEKLY_LINE` matches that line happily and hands `0% used` to {@link parseTail}, which threw
 * `unparseable weekly (Fable) window: 0% used`. `parseUsage` has no per-window tolerance, so ONE
 * resetless line discarded the session window AND the all-models window — both of which parsed
 * perfectly — and `readUsageSnapshot`'s bare `catch` turned the whole thing into `undefined` on
 * every 60-second tick. The last `daemon.headroom` line of any kind was 14:59:05.671Z.
 *
 * The causal token was the ABSENT clause, not the label and not the zero: a resetless
 * `all models` line throws identically, and a resetless `Fable` line at 3% throws identically,
 * while the same capture with a reset clause added to the Fable line parses. So this is widened
 * at exactly the token that was wrong and nowhere else.
 *
 * WHAT IS *NOT* OPTIONAL: the `NN% used` head. A window with no readable percentage is still a
 * hard {@link UsageParseError} — the percentage is the only thing the governor compares against
 * its ceiling, so inventing one would be the fail-open this parser exists to prevent. Widening
 * the tail must not be mistaken for making the parser permissive; see
 * `test/headroom-resetless.test.ts`'s fail-closed lock.
 *
 * WHY NOT SKIP UNPARSEABLE WINDOWS INSTEAD (the rejected alternative). Dropping a window that
 * fails to parse would let the reading survive with fewer windows — but if the dropped one is
 * the BINDING window, the snapshot reports a rosier number than the truth, at exactly the
 * boundary daemon.ts's own comment says must never fail open ("cannot-read-the-budget must never
 * render as proceed-as-if-unlimited"). Keeping the window with its reset recorded as absent is
 * strictly safer: the percentage — the only thing enforcement reads — survives intact.
 *
 * THE DAY TOKEN IS OPTIONAL TOO (W1-T16874). Since 2026-12-11 the CLI prints a `· day N of M`
 * token between `used` and the reset clause:
 *
 *   Current week (all models): 7% used · day 1 of 7 · resets Dec 20, 5am (UTC)
 *
 * and every read threw `unparseable weekly (all models) window: …`. The same rule applies: this
 * is widened at exactly that token — integers only, in that place — and the token is not stored.
 * Any other text between `used` and the reset clause is still unparseable.
 */
const WINDOW_TAIL =
  /(\d+(?:\.\d+)?)%\s*used\s*(?:·\s*day\s+\d+\s+of\s+\d+\s*)?(?:·\s*resets\s+(.+?)\s*(?:\(([^)]+)\))?)?\s*$/;

const SESSION_LINE = /^\s*Current session:\s*(.+)$/im;
const WEEKLY_LINE = /^\s*Current week\s*\(([^)]+)\):\s*(.+)$/gim;

function parseTail(rest: string, kind: string): UsageWindow {
  const m = WINDOW_TAIL.exec(rest.trim());
  if (!m) {
    throw new UsageParseError(`unparseable ${kind} window: ${rest.trim()}`);
  }
  const win: UsageWindow = { percentUsed: Number(m[1]) };
  // ABSENT, not empty-string: `resetsAt` is omitted entirely when the line carried no clause,
  // so a consumer's `w.resetsAt ? … : …` test is a real presence test rather than a truthiness
  // accident, and `RESET_UNKNOWN` is applied once at the render boundary instead of being
  // smeared through the parse.
  if (m[2] !== undefined) win.resetsAt = m[2].trim();
  if (m[3]) win.tz = m[3].trim();
  return win;
}

function parseBillingMode(text: string): BillingMode {
  if (/using your subscription/i.test(text)) return "subscription";
  if (/\bAPI\b|pay-as-you-go/i.test(text)) return "api";
  return "unknown";
}

const PANEL_LINE = /^\s*Current\b/im;

/** The reason for an output that has no account panel at all (W1-T12153 criterion 3). */
export const NO_USAGE_PANEL_REASON = "no account panel in /usage output (no 'Current' line)";

/**
 * Parse a `claude -p "/usage"` capture into a {@link UsageSnapshot}.
 *
 * Accepts the raw `result` text (extra lines such as the Last-24h/7d summary are
 * ignored). Throws {@link UsageParseError} — fail-closed — if there is no panel, a
 * window has no readable percentage, or no weekly line is present, so a garbled
 * capture can never read as "0% used". A panel with weekly lines and no session line
 * gives a snapshot with no `session` (the CLI form of the SDK `weekly-only` case).
 */
export function parseUsage(text: string): UsageSnapshot {
  if (!PANEL_LINE.test(text)) throw new UsageParseError(NO_USAGE_PANEL_REASON);
  const sessionMatch = SESSION_LINE.exec(text);
  const session = sessionMatch ? parseTail(sessionMatch[1], "session") : undefined;

  const weekly: WeeklyWindow[] = [];
  WEEKLY_LINE.lastIndex = 0;
  for (let m = WEEKLY_LINE.exec(text); m; m = WEEKLY_LINE.exec(text)) {
    const win = parseTail(m[2], `weekly (${m[1]})`);
    weekly.push({ label: m[1].trim(), ...win });
  }
  if (weekly.length === 0) {
    throw new UsageParseError("no 'Current week (…):' lines in /usage output");
  }

  return { billingMode: parseBillingMode(text), ...(session ? { session } : {}), weekly };
}

/** Words of the `/usage` panel that a shape may keep. Every other word is masked. */
const USAGE_SHAPE_WORDS = new Set([
  "you", "are", "currently", "using", "your", "subscription", "to", "power", "claude", "code", "usage",
  "current", "session", "sessions", "week", "month", "all", "models", "model", "used", "resets", "reset",
  "what's", "contributing", "approximate", "on", "this", "machine", "only", "shares", "overlap", "last",
  "h", "d", "k", "requests", "request", "tokens", "per", "api", "plan", "extra", "limit", "limits",
  "account", "email", "organization", "login", "method", "opus", "sonnet", "haiku", "fable", "error",
  "total", "cost", "duration", "wall",
]);
const USAGE_SHAPE_LABEL_MAX = 32;
const USAGE_SHAPE_MAX = 400;

/**
 * W1-T12153: the shape of a `/usage` output for the `usage.probe_failed` row. It is the number
 * of lines and, for each line, the text before the first colon. Digits become `#`, and a word
 * that is not a panel word becomes `*`, so no account name, email or path is written.
 */
export function usageOutputShape(text: string): string {
  const lines = text.replace(/\s+$/, "").split(/\r?\n/);
  const labels = lines.map((line) =>
    (line.split(":")[0] ?? "")
      .trim()
      .replace(/[\p{L}'’]+/gu, (w) => (USAGE_SHAPE_WORDS.has(w.toLowerCase()) ? w : "*"))
      .replace(/\d/g, "#")
      .slice(0, USAGE_SHAPE_LABEL_MAX));
  return `${lines.length} lines: ${labels.join(" | ")}`.slice(0, USAGE_SHAPE_MAX);
}

/** Default: at/near a window limit means ≥95% consumed. Never hammer the last 5%. */
/**
 * THE SDK CONTROL-REQUEST SHAPE, narrowed to what a headroom reading needs. Deliberately a LOCAL
 * structural type rather than an import of `SDKControlGetUsageResponse`: this module is pure and
 * must not depend on the SDK, and the method it comes from is named
 * `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET` — its own doc says it "may change or
 * be removed in any release without notice". A structural type absorbs an added field; an import
 * would make a renamed one a compile error in a module that has no business knowing about it.
 *
 * EVERY LEAF IS OPTIONAL AND NULLABLE, mirroring the pinned 0.3.220 declaration exactly
 * (`utilization: number | null`, `resets_at: string | null`, `rate_limits: {…} | null`). That is
 * not defensive padding — it is the shape, and reading it as non-null is how a missing window
 * becomes a fabricated 0%.
 */
export interface SdkUsageReading {
  subscription_type?: string | null;
  rate_limits_available?: boolean;
  rate_limits?: {
    five_hour?: { utilization?: number | null; resets_at?: string | null } | null;
    seven_day?: { utilization?: number | null; resets_at?: string | null } | null;
    model_scoped?: Array<{ display_name?: string; utilization?: number | null; resets_at?: string | null }> | null;
  } | null;
}

/**
 * The label an all-models weekly window carries when the SDK supplies none.
 *
 * THE ONE GAP IN AN OTHERWISE DATA-DRIVEN MAPPING, named rather than hidden. `model_scoped[]`
 * carries a server-supplied `display_name` (e.g. `Fable`), which is exactly what
 * {@link WeeklyWindow.label} wants and what `parseUsage` reads off the CLI panel as data. But
 * `rate_limits.seven_day` has NO label field at all, so its window needs one synthesized here.
 * A NAMED constant rather than an inline string: it is greppable, it is obviously ours rather
 * than the server's, and a reader comparing a CLI-sourced snapshot with an SDK-sourced one can
 * see at a glance which label was invented.
 */
export const WEEKLY_ALL_MODELS_LABEL = "all models";

/** One window's percent, or `undefined` when the SDK carried no usable number. NEVER 0. */
function sdkPercent(w: { utilization?: number | null } | null | undefined): number | undefined {
  return typeof w?.utilization === "number" && Number.isFinite(w.utilization) ? w.utilization : undefined;
}

/** One window's reset, or `undefined`. An absent reset is a real shape — see {@link UsageWindow.resetsAt}. */
function sdkReset(w: { resets_at?: string | null } | null | undefined): string | undefined {
  return typeof w?.resets_at === "string" && w.resets_at.length > 0 ? w.resets_at : undefined;
}

/**
 * Map an SDK usage control-request response onto the SAME {@link UsageSnapshot} the CLI panel
 * parses into — so every existing consumer (`headroomExhausted`, `resolveHeadroomWindows`, the
 * daemon's governor) reads one shape and cannot tell the two sources apart.
 *
 * RETURNS `undefined` FOR EVERY UNREADABLE STATE, NEVER A ZERO-USED SNAPSHOT. This is the law
 * this repo has corrected seven times, and the response type makes it easy to break: a missing
 * `rate_limits` read as `{}` yields a 0% session window, which reads as a COMPLETELY IDLE account
 * and would dispatch a fleet against an exhausted one. The three unreadable states are:
 *   - `rate_limits_available === false` — an API key / Bedrock / Vertex session, where plan limits
 *     legitimately do not apply. The credential is fine; there is simply nothing to report.
 *   - `rate_limits` null/absent — available was true (or unstated) but no windows came back.
 *   - `five_hour` carrying no usable `utilization` — the session window IS the governor's primary
 *     gate, so a snapshot without it is not a headroom reading at all.
 * The CALLER distinguishes those from a thrown call and from a missing method; this function only
 * ever says "usable snapshot" or "not one".
 *
 * `billingMode` is read from `subscription_type` as data: a non-empty string is a subscription, an
 * explicit `null` is an API-key session, and anything else is `"unknown"` — never guessed.
 */
export function usageSnapshotFromSdk(reading: SdkUsageReading | undefined): UsageSnapshot | undefined {
  if (!reading) return undefined;
  if (reading.rate_limits_available === false) return undefined;
  const limits = reading.rate_limits;
  if (!limits) return undefined;

  const sessionPct = sdkPercent(limits.five_hour);
  if (sessionPct === undefined) return undefined;

  const weekly = sdkWeeklyWindows(limits);
  return { billingMode: sdkBillingMode(reading), session: { percentUsed: sessionPct, resetsAt: sdkReset(limits.five_hour) }, weekly };
}

function sdkWeeklyWindows(limits: NonNullable<SdkUsageReading["rate_limits"]>): WeeklyWindow[] {
  const weekly: WeeklyWindow[] = [];
  const allModelsPct = sdkPercent(limits.seven_day);
  if (allModelsPct !== undefined) {
    weekly.push({ label: WEEKLY_ALL_MODELS_LABEL, percentUsed: allModelsPct, resetsAt: sdkReset(limits.seven_day) });
  }
  for (const m of limits.model_scoped ?? []) {
    const pct = sdkPercent(m);
    // A model bucket with no usable percent is DROPPED, not defaulted — an invented 0% for a
    // named model is worse than the window simply not being reported.
    if (pct === undefined) continue;
    const label = typeof m.display_name === "string" && m.display_name.length > 0 ? m.display_name : undefined;
    if (!label) continue; // an unlabelled model window cannot be attributed; omit it
    weekly.push({ label, percentUsed: pct, resetsAt: sdkReset(m) });
  }
  return weekly;
}

function sdkBillingMode(reading: SdkUsageReading): BillingMode {
  return typeof reading.subscription_type === "string" && reading.subscription_type.length > 0
    ? "subscription"
    : reading.subscription_type === null
      ? "api"
      : "unknown";
}

export type SdkUsageEmptyCase = "no-reading" | "rate-limits-unavailable" | "no-rate-limits" | "no-usable-window";

export type SdkUsageCase =
  | { kind: "session"; snapshot: UsageSnapshot }
  | { kind: "weekly-only"; weekly: WeeklyWindow[]; billingMode: BillingMode }
  | { kind: SdkUsageEmptyCase };

export function sdkUsageReadingCase(reading: SdkUsageReading | undefined): SdkUsageCase {
  if (!reading) return { kind: "no-reading" };
  if (reading.rate_limits_available === false) return { kind: "rate-limits-unavailable" };
  const limits = reading.rate_limits;
  if (!limits) return { kind: "no-rate-limits" };
  const snapshot = usageSnapshotFromSdk(reading);
  if (snapshot) return { kind: "session", snapshot };
  const weekly = sdkWeeklyWindows(limits);
  return weekly.length > 0 ? { kind: "weekly-only", weekly, billingMode: sdkBillingMode(reading) } : { kind: "no-usable-window" };
}

/** Which half of a usage read reported, as its `usage.probe_failed` row names it. */
export type UsageProbeStage = "spawn" | "parse" | "grant" | "sdk" | "weekly-only";
export type UsageProbeSink = (stage: UsageProbeStage, reason: string, shape?: string) => void;

export const SDK_NO_USABLE_WINDOWS_REASON = "usage control request returned no usable rate-limit windows — falling back";
export const SDK_WEEKLY_ONLY_REASON = "usage control request carried no usable five-hour window; read the weekly windows only";

/** W1-T13418: an SDK reading's key names, and which of them are null or absent. No value is written. */
export function sdkUsageReadingShape(raw: unknown): string {
  const shape = (value: unknown, depth: number): string => {
    if (value === null) return "=null";
    if (value === undefined) return "=absent";
    if (Array.isArray(value)) return `[${value.length}]${value.length > 0 ? shape(value[0], depth) : ""}`;
    if (typeof value !== "object") return "";
    if (depth > 2) return "{…}";
    return `{${Object.entries(value).map(([key, child]) => key + shape(child, depth + 1)).join(",")}}`;
  };
  if (raw === null || typeof raw !== "object") return `reading${shape(raw, 0) || ` ${typeof raw}`}`;
  const reading = raw as Record<string, unknown>;
  return `keys ${Object.keys(reading).join(",")}; rate_limits${shape(reading.rate_limits, 0)}`.slice(0, 400);
}

/**
 * W1-T13418: the daemon probe's snapshot for one SDK reading. A usable five-hour window gives the
 * session snapshot; weekly windows without one give a weekly-only snapshot and a `weekly-only` row
 * with the reading's shape, as the CLI panel does. No usable weekly percentage gives nothing.
 */
export function sdkProbeSnapshot(raw: unknown, onUnreadable: UsageProbeSink): UsageSnapshot | undefined {
  const found = sdkUsageReadingCase(raw as SdkUsageReading | undefined);
  if (found.kind === "session" && found.snapshot.weekly.length > 0) return found.snapshot;
  if (found.kind === "weekly-only") {
    onUnreadable("weekly-only", SDK_WEEKLY_ONLY_REASON, sdkUsageReadingShape(raw));
    return { billingMode: found.billingMode, weekly: found.weekly };
  }
  onUnreadable("sdk", SDK_NO_USABLE_WINDOWS_REASON);
  return undefined;
}

/** The SDK first, the CLI only when the SDK gave no snapshot. An SDK that cannot be opened is an
 *  `sdk` row, never a broken caller, unless `rethrow` claims the error. */
export async function readUsagePreferringSdk(
  viaSdk: (sink: UsageProbeSink) => Promise<UsageSnapshot | undefined>,
  viaCli: (sink: UsageProbeSink) => UsageSnapshot | undefined | Promise<UsageSnapshot | undefined>,
  sink: UsageProbeSink,
  rethrow: (error: unknown) => boolean,
): Promise<UsageSnapshot | undefined> {
  let fromSdk: UsageSnapshot | undefined;
  try {
    fromSdk = await viaSdk(sink);
  } catch (e) {
    if (rethrow(e)) throw e;
    sink("sdk", `usage control request could not be opened: ${String((e as Error)?.message ?? e)}`);
  }
  if (fromSdk) return fromSdk;
  return await viaCli(sink);
}

export const USAGE_READ_NO_REASON = "the usage read gave no snapshot and reported no reason";
const USAGE_UNREADABLE_REASON_MAX = 400;

export type UnreadableUsageRow = {
  enforced: false;
  reason: string;
  /** Milliseconds since this process's last readable read; null when it has had none. */
  last_good_age_ms: number | null;
};

/**
 * W1-T13418: unreadable reads while the governor is off, as episodes. The first unreadable read of an
 * episode gives one `daemon.headroom.unavailable` row; the next readable read ends the episode.
 */
export class UnreadableUsageEpisode {
  private lastGoodMs: number | undefined;
  private open = false;

  readable(nowMs: number): void {
    this.lastGoodMs = nowMs;
    this.open = false;
  }

  unreadable(nowMs: number, reports: readonly string[]): UnreadableUsageRow | undefined {
    if (this.open) return undefined;
    this.open = true;
    const reason = reports.length > 0 ? reports.join("; ").slice(0, USAGE_UNREADABLE_REASON_MAX) : USAGE_READ_NO_REASON;
    return { enforced: false, reason, last_good_age_ms: this.lastGoodMs === undefined ? null : nowMs - this.lastGoodMs };
  }
}

export const HEADROOM_LIMIT_PCT = 95;

/**
 * Default: CONSECUTIVE unreadable `/usage` reads a headroom-gated dispatch loop tolerates
 * before escalating to its own terminal degraded posture (daemon.ts: the in-process idle
 * heartbeat; drain.ts, W1-T290: a distinguishable terminal stop). A single blip (or a
 * handful) is a transient read failure, not evidence the budget is exhausted — but an
 * unreadable budget that never stops dispatching is the fail-open polarity at the spending
 * layer (recon R-7: the real read is unavailable ~78% of the time in the live ledger, so an
 * unconditional fail-closed-on-first-miss would halt the fleet most of the time — hence a
 * BOUNDED allowance, not an immediate halt). ONE constant, shared by both consumers, so
 * their ceilings cannot drift apart — daemon.ts's `DEFAULT_UNREADABLE_DEGRADED_LIMIT` and
 * drain.ts's own read of this export both resolve to this same number; each consumer tracks
 * its OWN consecutive-count state (this module does no I/O and holds no state itself), and a
 * single successful read resets that count to zero. POLICY DATA (rule 2) — W1-T252/W1-T253's
 * policy file is its eventual home; this literal is the fs-free fallback until then.
 */
export const UNREADABLE_DEGRADED_LIMIT = 3;

/**
 * Is any window (the 5-hour session or a weekly cap) at/near its limit? Returns
 * the tightest offending window + its reset, or `null` when there is headroom.
 * PURE — the drain calls this before each iteration so an unattended burst never
 * hammers a nearly-exhausted subscription pool (§9; the reason W1-T4 shipped first).
 */
export function headroomExhausted(
  snap: UsageSnapshot,
  limitPct: number = HEADROOM_LIMIT_PCT,
): { window: string; percentUsed: number; resetsAt: string } | null {
  // `?? RESET_UNKNOWN` at the boundary, so this function's `resetsAt: string` contract — which
  // `rmd drain` interpolates straight into a stop summary (drain.ts's "resets ${…}") — keeps
  // holding without a single caller change, and a resetless window renders the sentinel rather
  // than the literal text "undefined".
  const windows: Array<{ window: string; percentUsed: number; resetsAt: string }> = [
    // An absent session window is left out, never read as 0% used; the weekly windows bind.
    ...(snap.session ? [{ window: "session (5h)", percentUsed: snap.session.percentUsed, resetsAt: snap.session.resetsAt ?? RESET_UNKNOWN }] : []),
    ...snap.weekly.map((w) => ({
      window: `weekly (${w.label})`,
      percentUsed: w.percentUsed,
      resetsAt: w.resetsAt ?? RESET_UNKNOWN,
    })),
  ];
  const over = windows
    .filter((w) => w.percentUsed >= limitPct)
    .sort((a, b) => b.percentUsed - a.percentUsed);
  return over[0] ?? null;
}

/**
 * Does this snapshot carry the "dual weekly caps" signature (an all-models cap
 * PLUS a model-specific cap) rather than a single weekly window? Max plans have
 * been observed to report both; a single weekly window is consistent with a
 * lower-tier plan. This is a WEAK, passive signal (tier-discovery ladder rung 3,
 * MASTER-PLAN §9) — it can distinguish "some Max-family plan" from "not," but
 * NOT which multiplier (5x vs 20x). Callers needing tier resolution combine it
 * with stronger evidence (see `src/lib/tier.ts`, W1-T9b) rather than trusting it
 * alone.
 */
export function hasDualWeeklyCaps(snap: UsageSnapshot): boolean {
  return snap.weekly.length >= 2;
}

/** One rung of the headroom ceiling's time-to-reset curve — policy data rather than a code
 *  constant (operator ruling, 2026-07-21, rule 2). Ordered narrowest bound first;
 *  {@link resolveHeadroomLimitPct} picks the first rung covering a window's hours-to-reset.
 *  W1-T14200: lives here, beside {@link HEADROOM_LIMIT_PCT}, so the provider auction
 *  (worker-provider.ts) reads the same curve as the dispatch gate without importing daemon.ts. */
export interface HeadroomPolicyRule {
  /** This rung applies when hours-to-reset is <= this bound. */
  maxHoursToReset: number;
  /** The ceiling (percent used) that binds under this rung. */
  limitPct: number;
}

/** A time-to-reset → ceiling curve, DATA rather than a single constant. */
export type HeadroomPolicy = HeadroomPolicyRule[];

/** Final-day headroom expires at reset, so allow 100% then; otherwise hold the operator reserve.
 * This is plan/policy.yaml's filesystem-free fallback (W1-T253; operator 2026-07-21).
 * Expiring reserves once parked the fleet: docs/forensics/daemon.md (2026-07-20). */
export function buildDefaultHeadroomPolicy(holdLimitPct: number = HEADROOM_LIMIT_PCT): HeadroomPolicy {
  return [
    { maxHoursToReset: 24, limitPct: 100 },
    { maxHoursToReset: Infinity, limitPct: holdLimitPct },
  ];
}

/** Resolve the ceiling that binds for a window `hoursToReset` away. A null or non-finite
 *  hours-to-reset resolves to the last, widest rung: uncertainty is never read as "we must be in
 *  the final day", so the ceiling only relaxes on a confirmed close reset. */
export function resolveHeadroomLimitPct(hoursToReset: number | null, policy: HeadroomPolicy = buildDefaultHeadroomPolicy()): number {
  // Past resets indicate upstream lag; use the strict unknown fallback, never the relaxed rung.
  // Hardening: the production caller rolls forward. Forensics: docs/forensics/daemon.md.
  if (hoursToReset === null || !Number.isFinite(hoursToReset) || hoursToReset < 0) {
    return policy[policy.length - 1]?.limitPct ?? HEADROOM_LIMIT_PCT;
  }
  const rule = policy.find((r) => hoursToReset <= r.maxHoursToReset);
  return rule?.limitPct ?? HEADROOM_LIMIT_PCT;
}

/**
 * `plan/policy.yaml`'s `headroom.curve` (its `maxHoursToReset: number | null` catch-all)
 * converted into the {@link HeadroomPolicy} shape (`Infinity` catch-all,
 * `buildDefaultHeadroomPolicy`'s own convention) — W1-T253 (P37 CONSUMERS). This module does no
 * I/O: the daemon command and the worker auction load the policy and pass its curve here.
 */
export function headroomPolicyFromCurve(curve: ReadonlyArray<{ maxHoursToReset: number | null; limitPct: number }>): HeadroomPolicy {
  return curve.map((rung) => ({
    maxHoursToReset: rung.maxHoursToReset === null ? Infinity : rung.maxHoursToReset,
    limitPct: rung.limitPct,
  }));
}
