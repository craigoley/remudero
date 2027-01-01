/**
 * W1-T4837: account for every minute a build lane sat empty while a dispatchable task existed, by cause.
 *
 * MEASURED 2026-09-30 over 24 h: 734 of 1,440 minutes had zero task builds running while 225 tasks were
 * queued, and the visible holds (wip deferrals, pauses, value refusals) did not add up to it. Nothing said
 * why a lane was empty, so throughput work had no evidence to be chosen on.
 *
 * The unit is a SAMPLE: the daemon states, at a moment, how many lanes are building, how many tasks could be
 * dispatched, and (when it knows) why nothing was started. The interval since the previous sample is charged
 * to that previous sample's verdict — the state that held over the interval, not the state observed at its
 * end. Every idle minute lands in exactly ONE cause. `unknown` is a cause in its own right: a minute the
 * daemon cannot explain is reported as unexplained and never folded into a named cause, because folding it
 * would hide the very gap this accounting exists to expose.
 *
 * Pure and clock-free: the caller supplies timestamps, so the whole ledger is reproducible from its samples.
 */

/** Every reason an idle lane minute can be charged to. Exactly one per minute. */
export const IDLE_LANE_CAUSES = [
  "wip_limit",
  "memory",
  // `pause` is a PAUSE whose nature the step did not say (no detail). W1-T8235 names the natures it hid.
  "pause",
  "operator_pause",
  "recycle_drain",
  "freshness_drain",
  "phase_bound",
  "boot_gate",
  "governor",
  "restart",
  "value_refusal",
  "claim_race",
  "capacity_headroom",
  "selection_empty",
  "unknown",
] as const;

export type IdleLaneCause = (typeof IDLE_LANE_CAUSES)[number];

/** The state the daemon observed at one moment. */
export interface IdleLaneSample {
  /** Epoch milliseconds of the observation. */
  atMs: number;
  /** Task builds running at this moment. Anything above zero means the lane is not idle. */
  busyLanes: number;
  /** Tasks that could have been dispatched at this moment. Zero means an empty lane is simply an empty queue. */
  dispatchable: number;
  /** The named cause the daemon observed this tick, when it observed one. */
  cause?: IdleLaneCause;
  /** An open freshness drain holds every unused slot, even before the queue has been read. */
  freshnessDrain?: boolean;
  /** True when candidate selection ran this tick and returned nothing — the `selection_empty` cause. */
  selectionRan?: boolean;
  /**
   * W1-T8235: the lanes the daemon would fill right now. When given, the idle SLOTS are `capacity - busyLanes`, so
   * an empty lane beside a busy one is idle. Absent, the sample keeps its W1-T4837 meaning: any busy lane means
   * the fleet is not idle.
   */
  capacity?: number;
  /** W1-T8235: the hold behind a pause-type cause — reason, setter pid, session id and actor, as recorded. */
  hold?: IdleLaneHold;
}

/** W1-T8235: who set the hold that emptied a slot, as the PAUSE flag recorded it. Every field is optional. */
export interface IdleLaneHold {
  reason?: string;
  pid?: string | number;
  session_id?: string;
  actor?: string;
}

/** W1-T8235: the state one sample describes — what `lane.idle_changed` records on a transition. */
export interface IdleLaneState {
  /** The cause holding the empty slots, or null when no slot is idle-with-work. */
  cause: IdleLaneCause | null;
  idleSlots: number;
  capacity: number | null;
  dispatchable: number;
  hold: IdleLaneHold | null;
}

export const NOT_IDLE_LANE_STATE: IdleLaneState = { cause: null, idleSlots: 0, capacity: null, dispatchable: 0, hold: null };

export interface IdleLaneAccount {
  /** Start of the current summary window. */
  windowStartMs: number;
  /** The previous sample's timestamp; the next interval starts here. */
  lastAtMs: number | undefined;
  /** What the previous sample says held over the interval that follows it: a cause, or null when not idle. */
  holding: IdleLaneCause | null;
  /** Milliseconds charged to each cause in the current window: wall time with at least one idle slot. */
  idleMsByCause: Record<IdleLaneCause, number>;
  /** W1-T8235: idle slots that held over the interval after the previous sample (0 when `holding` is null). */
  holdingSlots: number;
  /** W1-T8235: slot-milliseconds per cause in the current window — wall time times the idle slots. */
  slotMsByCause: Record<IdleLaneCause, number>;
  /** W1-T8235: the state the previous sample described. */
  state: IdleLaneState;
  /** W1-T8235: the last hold seen for each cause in the current window. */
  holds: Partial<Record<IdleLaneCause, IdleLaneHold>>;
  /** W1-T8235: the largest capacity any sample in the current window reported. */
  capacity: number | null;
}

export interface IdleLaneSummaryRow {
  window_start_ms: number;
  window_end_ms: number;
  idle_minutes: number;
  minutes_by_cause: Record<IdleLaneCause, number>;
  /** The cause holding the most minutes, or null when the window had no idle minute at all. */
  largest_cause: IdleLaneCause | null;
  /** W1-T8235: the lanes the daemon would fill (the window's largest reported), or null when none was reported. */
  capacity: number | null;
  /** W1-T8235: idle lane-SLOT minutes per cause: a minute with two empty slots counts twice. */
  slot_minutes_by_cause: Record<IdleLaneCause, number>;
  /** W1-T8235: for each cause that carried a hold, the hold as recorded, so a detector can name it. */
  holds: Partial<Record<IdleLaneCause, IdleLaneHold>>;
}

const MS_PER_MINUTE = 60_000;

function zeroed(): Record<IdleLaneCause, number> {
  return Object.fromEntries(IDLE_LANE_CAUSES.map((c) => [c, 0])) as Record<IdleLaneCause, number>;
}

export function newIdleLaneAccount(startMs: number): IdleLaneAccount {
  return {
    windowStartMs: startMs, lastAtMs: undefined, holding: null, idleMsByCause: zeroed(), holdingSlots: 0,
    slotMsByCause: zeroed(), state: NOT_IDLE_LANE_STATE, holds: {}, capacity: null,
  };
}

/** Lanes empty right now: `capacity - busyLanes` when the sample states a capacity, else one slot iff nothing is busy. */
export function idleSlotsOf(sample: IdleLaneSample): number {
  if (sample.capacity === undefined) return sample.busyLanes > 0 ? 0 : 1;
  return Math.max(0, Math.floor(sample.capacity) - Math.max(0, sample.busyLanes));
}

/**
 * The single cause a sample names, or null when no lane is idle-with-work. A named cause wins; an
 * unnamed one becomes `selection_empty` only when selection actually ran and found nothing; every other
 * unexplained idle sample is `unknown`. A busy lane never hides an empty one (W1-T8235).
 */
export function idleLaneCauseOf(sample: IdleLaneSample): IdleLaneCause | null {
  if (idleSlotsOf(sample) <= 0) return null;
  if (sample.freshnessDrain) return "freshness_drain";
  if (sample.dispatchable <= 0) return null;
  if (sample.cause !== undefined) return sample.cause;
  return sample.selectionRan === true ? "selection_empty" : "unknown";
}

/** The state a sample describes: its cause, its idle slots and the hold behind it. */
export function idleLaneStateOf(sample: IdleLaneSample): IdleLaneState {
  const cause = idleLaneCauseOf(sample);
  return {
    cause,
    idleSlots: cause === null ? 0 : idleSlotsOf(sample),
    capacity: sample.capacity ?? null,
    dispatchable: sample.dispatchable,
    hold: cause === null ? null : sample.hold ?? null,
  };
}

/** W1-T8235: a transition is a change of the (cause, idle slots, hold) triple; capacity and queue depth alone are not one. */
export function idleLaneStateChanged(prev: IdleLaneState, next: IdleLaneState): boolean {
  return prev.cause !== next.cause || prev.idleSlots !== next.idleSlots ||
    JSON.stringify(prev.hold ?? null) !== JSON.stringify(next.hold ?? null);
}

/**
 * Fold one sample into the account: charge the interval since the previous sample to what held over it, then
 * remember this sample's verdict for the next interval. Returns a new account; the input is not mutated.
 * A sample stamped before the previous one charges nothing (a clock step must never mint negative minutes).
 */
export function accountIdleLaneMinutes(account: IdleLaneAccount, sample: IdleLaneSample): IdleLaneAccount {
  const idleMsByCause = { ...account.idleMsByCause };
  const slotMsByCause = { ...account.slotMsByCause };
  if (account.lastAtMs !== undefined && account.holding !== null && sample.atMs > account.lastAtMs) {
    const ms = sample.atMs - account.lastAtMs;
    idleMsByCause[account.holding] += ms;
    slotMsByCause[account.holding] += ms * Math.max(1, account.holdingSlots);
  }
  const state = idleLaneStateOf(sample);
  const holds = { ...account.holds };
  if (state.cause !== null && state.hold !== null) holds[state.cause] = state.hold;
  return {
    windowStartMs: account.windowStartMs,
    lastAtMs: account.lastAtMs === undefined ? sample.atMs : Math.max(account.lastAtMs, sample.atMs),
    holding: state.cause,
    holdingSlots: state.idleSlots,
    idleMsByCause,
    slotMsByCause,
    state,
    holds,
    capacity: sample.capacity === undefined ? account.capacity : Math.max(account.capacity ?? 0, sample.capacity),
  };
}

/** The previous process's last lane state, anchored after any interval its summaries already charged. */
export interface IdleLaneLastRecord {
  atMs: number;
  idleSlots: number;
  capacity: number | null;
  dispatchable: number;
  checkpoint?: true;
  /** A checkpoint whose cause was an idle verdict (a freshness drain with an unread queue included). */
  held?: true;
  /** The window the checkpoint's process had charged but no summary has written yet. */
  openWindow?: IdleLaneOpenWindow;
}

/** W1-T11139: the charged, unsummarized window a checkpoint carries, so a kill cannot lose it. */
export interface IdleLaneOpenWindow {
  windowStartMs: number;
  idleMsByCause: Record<IdleLaneCause, number>;
  slotMsByCause: Record<IdleLaneCause, number>;
  holds: Partial<Record<IdleLaneCause, IdleLaneHold>>;
  capacity: number | null;
}

const nonZero = (ms: Record<IdleLaneCause, number>) => Object.fromEntries(IDLE_LANE_CAUSES.filter((c) => ms[c] > 0).map((c) => [c, ms[c]]));

/** The `open_window` field of a checkpoint row: the account's window so far, non-zero causes only. */
export function idleLaneOpenWindowRow(account: IdleLaneAccount): Record<string, unknown> {
  return { window_start_ms: account.windowStartMs, idle_ms_by_cause: nonZero(account.idleMsByCause),
    slot_ms_by_cause: nonZero(account.slotMsByCause), holds: account.holds, capacity: account.capacity };
}

/** The fields of a checkpoint row written outside a state change (the boot that recovered a charge). */
export function idleLaneCheckpointRow(account: IdleLaneAccount, atMs: number): Record<string, unknown> {
  const { cause, idleSlots, capacity, dispatchable, hold } = account.state;
  return { at_ms: atMs, checkpoint: true, cause, idle_slots: idleSlots, capacity: capacity ?? account.capacity,
    dispatchable, hold, open_window: idleLaneOpenWindowRow(account) };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCause = (k: string): k is IdleLaneCause => (IDLE_LANE_CAUSES as readonly string[]).includes(k);

/** A whole-shape read of `open_window`: one unknown cause, negative or non-finite figure voids it all. */
function msByCauseOf(raw: unknown): Record<IdleLaneCause, number> | undefined {
  if (!isRecord(raw)) return undefined;
  const ms = zeroed();
  for (const [k, v] of Object.entries(raw)) {
    if (!isCause(k) || typeof v !== "number" || !Number.isFinite(v) || v < 0) return undefined;
    ms[k] = v;
  }
  return ms;
}

function openWindowOf(raw: unknown, atMs: number): IdleLaneOpenWindow | undefined {
  if (!isRecord(raw)) return undefined;
  const start = raw.window_start_ms;
  const idle = msByCauseOf(raw.idle_ms_by_cause);
  const slot = msByCauseOf(raw.slot_ms_by_cause);
  const holds = raw.holds ?? {};
  const capacity = typeof raw.capacity === "number" && Number.isFinite(raw.capacity) ? raw.capacity
    : raw.capacity === null || raw.capacity === undefined ? null : undefined;
  if (typeof start !== "number" || !Number.isFinite(start) || start > atMs || !idle || !slot) return undefined;
  if (!isRecord(holds) || Object.entries(holds).some(([k, v]) => !isCause(k) || !isRecord(v))) return undefined;
  if (capacity === undefined) return undefined;
  return { windowStartMs: start, idleMsByCause: idle, slotMsByCause: slot,
    holds: holds as Partial<Record<IdleLaneCause, IdleLaneHold>>, capacity };
}

/** One ledger line as a row, or the reason it is not one — the reason is carried, never dropped. */
function parseLedgerLine(line: string): { row: Record<string, unknown> } | { error: string } {
  try { return { row: JSON.parse(line) as Record<string, unknown> }; }
  catch (reason) { return { error: reason instanceof Error ? reason.message : String(reason) }; }
}

/**
 * The newest `lane.idle_changed` or `lane.idle_checkpoint` (the daemon's boot write of a recovered charge) state,
 * anchored at the later of its timestamp and the last summary's end. A change's `at_ms` falls back to its `ts`.
 * A checkpoint's `open_window` is kept only when no summary ends at or after it. The newest record is chosen by
 * its own time, not its position, so a read that joins rotated archives to the live file in any order agrees.
 */
export function lastIdleLaneRecord(lines: readonly string[]): IdleLaneLastRecord | undefined {
  let last: IdleLaneLastRecord | undefined;
  let summaryEndMs = -Infinity;
  for (const line of lines) {
    if (!line.includes("lane.idle_changed") && !line.includes("lane.idle_checkpoint") &&
        !line.includes("lane.idle_summary")) continue;
    const parsed = parseLedgerLine(line);
    if ("error" in parsed) continue; // a torn line is not a record
    const row = parsed.row;
    if (row.step === "lane.idle_summary") {
      if (typeof row.window_end_ms === "number" && Number.isFinite(row.window_end_ms)) {
        summaryEndMs = Math.max(summaryEndMs, row.window_end_ms);
      }
      continue;
    }
    if (row.step !== "lane.idle_changed" && row.step !== "lane.idle_checkpoint") continue;
    const atMs = typeof row.at_ms === "number" ? row.at_ms : typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
    // A later line at the same instant is the later state; an older record never displaces a newer one.
    if (!Number.isFinite(atMs) || typeof row.idle_slots !== "number" || (last !== undefined && atMs < last.atMs)) continue;
    const checkpoint = row.checkpoint === true;
    const openWindow = checkpoint ? openWindowOf(row.open_window, atMs) : undefined;
    last = {
      atMs,
      idleSlots: row.idle_slots,
      capacity: typeof row.capacity === "number" ? row.capacity : null,
      dispatchable: typeof row.dispatchable === "number" ? row.dispatchable : 0,
      ...(checkpoint ? { checkpoint: true } : {}),
      ...(checkpoint && typeof row.cause === "string" && isCause(row.cause) ? { held: true } : {}),
      ...(openWindow ? { openWindow } : {}),
    };
  }
  if (last === undefined) return undefined;
  // A summary ending at or after the checkpoint already wrote its window; carrying it again would double-charge.
  const { openWindow, ...rest } = last;
  return { ...rest, atMs: Math.max(last.atMs, summaryEndMs), ...(openWindow && summaryEndMs < last.atMs ? { openWindow } : {}) };
}

/**
 * Charge a checkpoint through the new boot, on top of the window it carried. Older records retain their
 * first-sample boundary. Call this on a fresh account before its first sample.
 */
export function chargeRestartGap(account: IdleLaneAccount, last: IdleLaneLastRecord | undefined, bootMs = account.windowStartMs): IdleLaneAccount {
  if (last === undefined) return account;
  const carried = last.openWindow;
  const base = carried === undefined ? account : { ...account, windowStartMs: Math.min(carried.windowStartMs, account.windowStartMs),
    idleMsByCause: { ...carried.idleMsByCause }, slotMsByCause: { ...carried.slotMsByCause }, holds: { ...carried.holds },
    capacity: carried.capacity ?? account.capacity };
  if (last.idleSlots <= 0 || (last.dispatchable <= 0 && !last.held)) return base;
  if (last.checkpoint) {
    const gapMs = Math.max(0, bootMs - last.atMs);
    return { ...base, windowStartMs: carried?.windowStartMs ?? bootMs - gapMs, lastAtMs: bootMs,
      capacity: last.capacity ?? base.capacity, holding: "restart", holdingSlots: last.idleSlots,
      state: { cause: "restart", idleSlots: last.idleSlots, capacity: last.capacity,
        dispatchable: last.dispatchable, hold: null },
      idleMsByCause: { ...base.idleMsByCause, restart: base.idleMsByCause.restart + gapMs },
      slotMsByCause: { ...base.slotMsByCause, restart: base.slotMsByCause.restart + gapMs * last.idleSlots } };
  }
  return { ...base, lastAtMs: last.atMs, holding: "restart", holdingSlots: last.idleSlots };
}

/** The row the daemon writes as `lane.idle_summary`: whole-window minutes per cause, largest cause named. */
export function summarizeIdleLaneAccount(account: IdleLaneAccount, endMs: number): IdleLaneSummaryRow {
  const minutes = zeroed();
  const slotMinutes = zeroed();
  let total = 0;
  let largest: IdleLaneCause | null = null;
  for (const cause of IDLE_LANE_CAUSES) {
    const m = Math.round((account.idleMsByCause[cause] / MS_PER_MINUTE) * 100) / 100;
    minutes[cause] = m;
    slotMinutes[cause] = Math.round((account.slotMsByCause[cause] / MS_PER_MINUTE) * 100) / 100;
    total += m;
    if (m > 0 && (largest === null || m > minutes[largest])) largest = cause;
  }
  return {
    window_start_ms: account.windowStartMs,
    window_end_ms: endMs,
    idle_minutes: Math.round(total * 100) / 100,
    minutes_by_cause: minutes,
    largest_cause: largest,
    capacity: account.capacity,
    slot_minutes_by_cause: slotMinutes,
    holds: Object.fromEntries(
      IDLE_LANE_CAUSES.filter((c) => minutes[c] > 0 && account.holds[c] !== undefined).map((c) => [c, account.holds[c]]),
    ),
  };
}

/** Start a fresh window at `atMs`, keeping the interval in progress so no minute is lost across the seam. */
export function rollIdleLaneWindow(account: IdleLaneAccount, atMs: number): IdleLaneAccount {
  const open = account.holding === null ? undefined : account.holds[account.holding];
  return {
    windowStartMs: atMs, lastAtMs: account.lastAtMs, holding: account.holding, holdingSlots: account.holdingSlots,
    idleMsByCause: zeroed(), slotMsByCause: zeroed(), state: account.state,
    holds: account.holding !== null && open !== undefined ? { [account.holding]: open } : {},
    capacity: account.capacity,
  };
}

/** One summary row per hour. */
export const IDLE_LANE_SUMMARY_WINDOW_MS = 60 * MS_PER_MINUTE;

/**
 * The cause a ledger step implies for the tick that wrote it, or undefined when the step says nothing about
 * why a lane is empty. The daemon observes its own log stream rather than threading a flag through every
 * decline, so a hold written by any layer (including one the daemon does not own) is still charged.
 */
export function idleLaneCauseForStep(
  step: string,
  fields?: { state?: unknown; detail?: unknown; reason?: unknown; held_by?: unknown; control?: unknown; enforced?: unknown; over_ceiling?: unknown },
): IdleLaneCause | undefined {
  switch (step) {
    case "dispatch.new_build_held":
      // A verified reservation is capacity set aside for a heavy run. An unreadable
      // reservation is UNKNOWN, not evidence of either capacity or an empty selection.
      return fields?.state === "held" ? "capacity_headroom" : "unknown";
    case "dispatch.wip_deferred":
      return "wip_limit";
    case "daemon.queue_governor":
      return fields?.held_by === "memory" ? "memory" : "wip_limit";
    case "daemon.pause":
      return pauseCauseOf(fields?.detail);
    case "dispatch.lane_refill_held":
    case "dispatch.lane_parked":
      return idleLaneCauseForRefillReason(fields?.reason);
    case "daemon.admission_held":
      return fields?.control === "HEAP" ? "memory" : undefined;
    case "daemon.boot_gate.deferred":
      return "boot_gate";
    case "dispatch.value.refused":
      return "value_refusal";
    case "daemon.admission_stood_down":
      return "claim_race";
    case "daemon.cost_governor":
    // The daemon idles, dispatching nothing, while its usage stays unreadable past the bounded allowance.
    case "daemon.headroom.degraded":
      return "capacity_headroom";
    case "daemon.headroom":
      // A usage reading is written on every poll. It holds a lane only when the limit is enforced and exceeded.
      return fields?.enforced === true && fields.over_ceiling === true ? "capacity_headroom" : undefined;
    default:
      return undefined;
  }
}

/**
 * W1-T10423: the hold a `selection_empty` slot carries, so the detector names it instead of `selection_empty:unnamed`.
 * Refusals are summarised by count per reason; a reason with a zero count is not a refusal. Undefined when none was
 * recorded, which is the only case that still reads `:unnamed`.
 */
export function selectionRefusalReason(counts: Readonly<Record<string, number>>, fallback?: string): string | undefined {
  const parts = Object.entries(counts).filter(([, n]) => n > 0).map(([reason, n]) => `${reason}=${n}`);
  if (parts.length > 0) return `selection refused: ${parts.join(", ")}`;
  return fallback;
}

/**
 * W1-T10423: the hold a refill's own `dispatch.lane_refill_held` reason names when selection found nothing — the text
 * behind `no disjoint runnable task...` or a priority reservation. Other reasons have their own cause and hold.
 */
export function selectionHoldForStep(step: string, fields?: { reason?: unknown }): IdleLaneHold | undefined {
  if (step !== "dispatch.lane_refill_held" || typeof fields?.reason !== "string") return undefined;
  return /^(?:no disjoint runnable task|priority reservation)/.test(fields.reason) ? { reason: fields.reason } : undefined;
}

/** A PAUSE detail naming the container recycle is the fleet's own drain; any other detail is an operator's hold; none is `pause`. */
function pauseCauseOf(detail: unknown): IdleLaneCause {
  if (typeof detail !== "string" || detail.length === 0) return "pause";
  if (/container recycle/.test(detail)) return "recycle_drain";
  return /supervised serve restoration/.test(detail) ? "restart" : "operator_pause";
}

/**
 * W1-T8235: the cause a `dispatch.lane_refill_held` / `dispatch.lane_parked` reason implies — the reason strings the
 * daemon already writes. A reason it does not know names nothing (undefined), so the tick's earlier hold stands.
 */
export function idleLaneCauseForRefillReason(reason: unknown): IdleLaneCause | undefined {
  if (typeof reason !== "string") return undefined;
  if (/^stale code/.test(reason)) return "freshness_drain";
  if (/^phase bound/.test(reason)) return "phase_bound";
  if (/container recycle/.test(reason)) return "recycle_drain";
  if (/supervised serve restoration/.test(reason)) return "restart";
  if (/^pause/.test(reason) || /fleet PAUSE hold/.test(reason)) return "operator_pause";
  if (/fleet HEAP hold/.test(reason)) return "memory";
  if (/^no disjoint runnable task/.test(reason)) return "selection_empty";
  if (/^governor: memory(?: |$)/.test(reason)) return "memory";
  if (/^governor: queue/.test(reason) || /^lane budget/.test(reason)) return "wip_limit";
  if (/^governor: cost/.test(reason)) return "capacity_headroom";
  if (/^governor/.test(reason) || /^lane target/.test(reason)) return "governor";
  return undefined;
}
