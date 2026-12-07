import { median } from "./fix-round-economics.js";
import { windowKind } from "./usage-telemetry.js";

const HOUR_MS = 3_600_000;
const ISO_RESET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
// W1-T15399 removed the adaptive WIP cap. Its former backstop still limits this extra admission.
const WIP_BOUND_BACKSTOP_MULTIPLE = 3;
const CASH_FALLBACK_RULES = new Set(["cash-fallback", "cash-opus-fallback", "cash-sonnet-fallback"]);

interface ResetWindow {
  name: string;
  usedPercent: number;
  resetsAt?: number | string;
}

/** A window's length in minutes, read from the name its reader gives it ("session (5h)", "weekly (…)",
 *  "<model> primary 10080m"), so a capacity reading and its ledger snapshot keep their recorded shape. */
export function windowDurationMinutes(name: string): number | undefined {
  const { durationMs } = windowKind(name);
  return durationMs === null ? undefined : durationMs / 60_000;
}

/** Hours to a reset given as ISO (Claude) or epoch seconds (Codex). Human reset text has no instant. */
export function windowHoursToReset(resetsAt: number | string | undefined, nowMs: number): number | null {
  const resetMs = typeof resetsAt === "number" ? resetsAt * 1_000
    : typeof resetsAt === "string" && ISO_RESET.test(resetsAt.trim()) ? Date.parse(resetsAt.trim()) : NaN;
  return Number.isFinite(resetMs) && Number.isFinite(nowMs) ? (resetMs - nowMs) / HOUR_MS : null;
}

export interface ResetBudget {
  usableBudget: number;
  hoursToReset: number;
  burn: number;
  budgetPerHour: number;
  leftAtReset: number;
}

function usableWindowBudget(window: ResetWindow, reservePercent: number, creditsLane: boolean): number {
  return 100 - (creditsLane ? 0 : reservePercent) - window.usedPercent;
}

/** All budget and burn quantities use percentage points of the same quota window. */
export function resetBudget(window: ResetWindow, reservePercent: number, nowMs: number, { creditsLane }: { creditsLane: boolean }): ResetBudget | undefined {
  const hoursToReset = windowHoursToReset(window.resetsAt, nowMs);
  const duration = windowDurationMinutes(window.name);
  if (hoursToReset === null || hoursToReset <= 0 || duration === undefined) return undefined;
  const elapsed = duration / 60 - hoursToReset;
  if (elapsed < 0 || (elapsed === 0 && window.usedPercent !== 0)) return undefined;
  const usableBudget = usableWindowBudget(window, reservePercent, creditsLane);
  const burn = elapsed === 0 ? 0 : window.usedPercent / elapsed;
  return { usableBudget, hoursToReset, burn, budgetPerHour: usableBudget / hoursToReset, leftAtReset: usableBudget - burn * hoursToReset };
}

type Row = Record<string, unknown>;
type Subscription = "codex" | "claude";
interface Reading {
  at: number;
  windows: ResetWindow[];
  readable: boolean;
  eligible: boolean;
  reservePercent: number | undefined;
  creditsLane: boolean;
  creditsBalance: number | null;
}

type QueueHold = "queue-not-draining" | "queue-pressure-held";
interface AdmissionOptions {
  reservePercent?: number;
  laneCount: number;
  baseWipLimit: number;
  ownedOpen: number;
  stuck: number;
  windowMinutes: number;
  hold?: QueueHold;
}

interface ProviderBudgetEvidence {
  provider: Subscription;
  used_percent: number | null;
  reserve_percent: number | null;
  usable_budget: number | null;
  resets_at: number | string | null;
  hours_to_reset: number | null;
  burn: number | null;
  burn_source: "window-average" | "trailing-assignments" | null;
  budget_per_hour: number | null;
  budget_left_at_reset: number | null;
  credits_balance: number | null;
  credits_expiry_read: boolean;
  per_build_cost: number | null;
  per_build_cost_source: "implement.done" | null;
  build_length_hours: number | null;
  build_length_source: "dispatch.claim-to-implement.done" | null;
  extra_lanes: number;
  reason: string;
}

function record(value: unknown): Row | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Row : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function subscription(value: unknown): value is Subscription {
  return value === "codex" || value === "claude";
}

function rowRecords(value: unknown): Row[] {
  if (!Array.isArray(value)) return [];
  return value.map(record).filter((entry) => entry !== undefined);
}

function observedWindows(value: unknown): ResetWindow[] {
  return rowRecords(value).flatMap(({ name, usedPercent, resetsAt }) => {
    const used = finite(usedPercent);
    if (typeof name !== "string" || used === undefined || used < 0 || used > 100) return [];
    return [{ name, usedPercent: used, resetsAt: typeof resetsAt === "string" ? resetsAt : finite(resetsAt) }];
  });
}

interface Completion { runId: string; at: number; cost: number | undefined }

function trailingBurn(window: ResetWindow, latestAt: number, previous: Reading[], nowMs: number, sinceMs: number): number {
  const hours = windowHoursToReset(window.resetsAt, nowMs);
  for (const reading of previous) {
    if (reading.at < sinceMs) break;
    if (reading.at >= latestAt || (!reading.readable && !reading.creditsLane)) continue;
    const earlier = reading.windows.find((candidate) => candidate.name === window.name &&
      windowHoursToReset(candidate.resetsAt, nowMs) === hours);
    if (earlier) return Math.max(0, window.usedPercent - earlier.usedPercent) * HOUR_MS / (latestAt - reading.at);
  }
  return 0;
}

function providerAdmission(provider: Subscription, readings: Reading[], claims: Map<string, number>,
  completions: Map<number, Completion[]>, nowMs: number, sinceMs: number, opts: AdmissionOptions): ProviderBudgetEvidence {
  readings.reverse().sort((a, b) => b.at - a.at);
  const [latest, ...previous] = readings;
  const window = latest.windows.reduce<ResetWindow | undefined>((tightest, next) =>
    !tightest || next.usedPercent > tightest.usedPercent ? next : tightest, undefined);
  const reserve = opts.reservePercent ?? latest.reservePercent;
  const hours = windowHoursToReset(window?.resetsAt, nowMs);
  const usable = window && reserve !== undefined ? usableWindowBudget(window, reserve, latest.creditsLane) : null;
  const budget = window && reserve !== undefined ? resetBudget(window, reserve, nowMs, latest) : undefined;
  const samples = hours === null ? [] : completions.get(hours) ?? [];
  const costs = samples.flatMap(({ cost }) => cost ?? []);
  const cost = costs.length > 0 ? costs.reduce((sum, value) => sum + value, 0) / costs.length : null;
  const durations = new Map<string, number>();
  for (const { runId, at } of samples) {
    const claim = claims.get(runId);
    if (claim === undefined || at <= claim) continue;
    const duration = (at - claim) / HOUR_MS;
    durations.set(runId, Math.min(duration, durations.get(runId) ?? duration));
  }
  const length = median([...durations.values()]) ?? null;
  const trailing = window && budget ? trailingBurn(window, latest.at, previous, nowMs, sinceMs) : 0;
  const burn = budget ? Math.max(budget.burn, trailing) : null;
  const left = budget && burn !== null ? budget.usableBudget - burn * budget.hoursToReset : null;
  const reason = !latest.eligible ? "provider-ineligible" : !latest.readable && !latest.creditsLane ? "provider-unreadable"
    : !budget || left === null ? "reset-budget-unmeasured" : left <= 0 ? "budget-spent-before-reset"
      : cost === null || cost <= 0 ? "per-build-cost-unmeasured" : length === null ? "build-length-unmeasured" : "budget-left-at-reset";
  const extraLanes = reason === "budget-left-at-reset" && left !== null && cost !== null && length !== null && hours !== null
    ? Math.ceil(left / (cost * hours / length)) : 0;
  return {
    provider, used_percent: window?.usedPercent ?? null, reserve_percent: reserve ?? null,
    usable_budget: usable, resets_at: window?.resetsAt ?? null, hours_to_reset: hours,
    burn, burn_source: !budget ? null : trailing > budget.burn ? "trailing-assignments" : "window-average",
    budget_per_hour: usable !== null && hours !== null && hours > 0 ? usable / hours : null, budget_left_at_reset: left,
    // The installed CreditsSnapshot carries the balance alone. Credits never contribute window percentage points.
    credits_balance: latest.creditsBalance, credits_expiry_read: false,
    per_build_cost: cost, per_build_cost_source: cost === null ? null : "implement.done",
    build_length_hours: length, build_length_source: length === null ? null : "dispatch.claim-to-implement.done",
    extra_lanes: extraLanes, reason,
  };
}

/** Size extra draining lanes from the same ledger read as the queue verdict. */
export function expiringBudgetAdmission(lines: readonly Row[], nowMs: number, opts: AdmissionOptions) {
  const sinceMs = nowMs - opts.windowMinutes * 60_000;
  const readings = new Map<Subscription, Reading[]>();
  const claims = new Map<string, number>();
  const completions = new Map<Subscription, Map<number, Completion[]>>();
  let cashFallback = false;
  for (const line of lines) {
    if (line.step !== "worker.assignment" && line.step !== "implement.done" && line.step !== "dispatch.claim") continue;
    const at = typeof line.ts === "string" ? Date.parse(line.ts) : NaN;
    if (!Number.isFinite(at) || at > nowMs) continue;
    if (line.step === "worker.assignment") {
      const assignment = record(line.worker_assignment);
      const routing = record(assignment?.routing);
      const decision = record(routing?.decision);
      if (at >= sinceMs && typeof decision?.rule === "string" && CASH_FALLBACK_RULES.has(decision.rule)) cashFallback = true;
      const reservePercent = finite(record(routing?.policy)?.reservePercent);
      const considered = rowRecords(decision?.considered);
      for (const candidate of rowRecords(assignment?.candidates)) {
        const { provider } = candidate;
        if (!subscription(provider)) continue;
        const verdict = considered.find((entry) => entry.provider === provider);
        const observed = readings.get(provider) ?? [];
        if (at < sinceMs) {
          if (observed.some((reading) => reading.at >= at)) continue;
          observed.length = 0;
        }
        observed.push({ at, reservePercent, windows: observedWindows(candidate.windows), readable: candidate.readable === true,
          eligible: verdict?.eligible === true, creditsLane: provider === "codex" && verdict?.lane === "codex-credits",
          creditsBalance: finite(verdict?.creditsBalance) ?? null });
        readings.set(provider, observed);
      }
    } else if (typeof line.run_id === "string") {
      if (line.step === "dispatch.claim" && line.outcome === "created") {
        claims.set(line.run_id, Math.min(at, claims.get(line.run_id) ?? at));
      } else if (line.step === "implement.done") {
        const consumption = record(line.window_consumption);
        const reset = consumption?.resets_at;
        const hours = windowHoursToReset(typeof reset === "string" ? reset : finite(reset), nowMs);
        const provider = consumption?.provider;
        if (!subscription(provider) || hours === null || hours <= 0) continue;
        const byReset = completions.get(provider) ?? new Map<number, Completion[]>();
        const samples = byReset.get(hours) ?? [];
        const cost = finite(consumption?.percent_consumed);
        samples.push({ runId: line.run_id, at, cost: cost !== undefined && cost >= 0 && cost <= 100 ? cost : undefined });
        byReset.set(hours, samples);
        completions.set(provider, byReset);
      }
    }
  }
  const providers = [...readings].map(([provider, observed]) =>
    providerAdmission(provider, observed, claims, completions.get(provider) ?? new Map(), nowMs, sinceMs, opts));
  const possible = providers.reduce((sum, provider) => sum + provider.extra_lanes, 0);
  const hold = opts.hold ?? (cashFallback ? "recent-cash-fallback"
    : opts.ownedOpen - opts.stuck >= opts.baseWipLimit * WIP_BOUND_BACKSTOP_MULTIPLE ? "wip-backstop" : undefined);
  const extraLanes = hold ? 0 : Math.max(0, Math.min(possible, opts.laneCount - 1));
  const reason = hold ?? (extraLanes > 0 ? "budget-left-at-reset" : possible > 0 ? "no-extra-lane-room"
    : providers.length === 0 ? "no-provider-readings" : providers.length === 1 ? providers[0].reason : "no-provider-with-measured-expiring-budget");
  return { extraLanes, reason, providers };
}
