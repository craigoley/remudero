/**
 * Adaptive review admission for W1-T2853.
 *
 * This module owns decisions only. It cannot spawn, cancel, or signal a worker. The committed
 * review width remains the degraded-reading baseline; lane three must be earned from a sustained
 * healthy window, while direct pressure sheds only future admissions.
 */
import { readFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join } from "node:path";
import {
  buildHeldForHostMemorySince, cpuWeightShare, HOST_MEMORY_SHARED_STEP, hostMemorySharedPayload, pinnedSharedHostMemory, publishedLaneCpuBound, publishedLanesUseNoCpu, readCpuWeightShare, rereadSharedHostMemory,
  reReviewYieldsToBuild, sharedHostMemory, type SharedHostMemory, type SharedHostMemoryPass,
} from "./lane-governor.js";
import {
  creditsLaneRoom,
  PROVIDER_ROUTING_READING_MAX_AGE_MS,
  readProviderRoutingStatus,
  type ProviderRoutingStatus,
} from "./provider-routing-status.js";

/** W1-T11129 — the share now lives beside its reader in lane-governor.ts; re-exported for this module's callers. */
export { cpuWeightShare };

export function initialReviewCapacityState(baseWidth: number): ReviewCapacityState {
  return { effectiveWidth: Math.max(1, Math.trunc(baseWidth)), healthySamples: 0 };
}

export interface ReviewCapacityPolicy {
  hostWorkerBudget: number;
  workerMemoryReserveMib: number;
  healthyWindowSamples: number;
  sampleCadenceMs: number;
  telemetryCadenceMs: number;
  cpuPsiLowPct: number;
  memoryPsiLowPct: number;
  memoryPsiHighPct: number;
  providerAllowancePct: number;
  settlementWindowMs: number;
  unhealthySettlementThreshold: number;
  minHealthySettlements: number;
  latencyExpansionRatio: number;
}

export interface ReviewProviderCapacityObservation {
  fresh: boolean;
  readable: boolean;
  headroomPct?: number;
  reservePct?: number;
  ageMs?: number;
  /** A fresh, explicit provider-capacity refusal. Missing/stale telemetry is not a refusal. */
  refused?: boolean;
  /** The router's 60 s cache had lapsed, but the reading was recent enough to be judged fresh by
   *  {@link REVIEW_PROVIDER_READING_MAX_AGE_MS}. Diagnostic only: nothing branches on it. */
  cacheLapsed?: boolean;
  /** W1-T13855: the squeeze is carried by the Codex credits lane ({@link creditsLaneRoom}), so a raw
   *  headroom below the reserve is not a shortage of provider room. */
  creditsLane?: boolean;
}

export interface ReviewSettlementObservation {
  successes: number;
  failures: number;
  timeouts: number;
  /** Median wall time of the completed reviews in the long baseline window, EXCLUDING the recent
   *  set — so the baseline cannot chase the very samples it is compared against. */
  baselineLatencyMs?: number;
  /** Median wall time of the last {@link REVIEW_LATENCY_RECENT_SAMPLES} completions. */
  recentLatencyMs?: number;
  recentLatencySamples?: number;
  baselineLatencySamples?: number;
  /** The slowest recent review. Diagnostic only: the median above is what decides. */
  recentLatencyMaxMs?: number;
  /** The same two medians per review-size unit (1 + executed proofs). Present only when enough
   *  reviews on both sides carry a size; it can only EXCUSE a raw expansion, never create one. */
  baselineLatencyPerUnitMs?: number;
  recentLatencyPerUnitMs?: number;
  /** W1-T11150 — the median time of recent reviews' CPU phase (setup plus proofs). Taken from
   *  `setup_ms` + `proofs_ms` when a `review.posted` row carries both; otherwise from the fields the
   *  producer DOES write today — the `sweep.post_review.attempt` row's timestamp to the same head's
   *  `review.posted` (or `.done`) timestamp, an upper bound on the phase. Absent without history; the
   *  shed then settles in one telemetry cadence. */
  cpuPhaseMs?: number;
  /** W1-T11150 — reviews attempted and not yet settled whose age is within the CPU phase: the review
   *  lane's own CPU share, counted from the same `sweep.post_review.attempt` rows. */
  cpuPhaseChildren?: number;
}

export interface ReviewCapacityObservation {
  nowMs: number;
  queueDepth: number;
  activeWorkers: number;
  /** W1-T2989 — active workers known to wait on the model provider (reviews in their provider phase). They use no local CPU,
   *  so the host worker budget does not count them. Absent or 0: every worker counts. */
  providerPhaseWorkers?: number;
  /** W1-T17816 — active workers that are review children in their CPU phases (setup, proofs, or unread). The width this
   *  controller returns already holds a slot for each, so no sum with the width counts them again. Absent or 0: none. */
  cpuPhaseReviewWorkers?: number;
  memAvailableMib?: number;
  cpuPsiSomeAvg10Pct?: number;
  /** W1-T2985 — PSI `full`: the starvation signal the CPU shed decides on. */
  cpuPsiFullAvg10Pct?: number;
  /** W1-T11129 — this container's cpu.weight over the sum of the running containers' weights, in (0, 1]. Unread or
   *  stale, the CPU verdict holds: PSI alone never sheds. */
  cpuWeightShare?: number;
  /** W1-T11129 — the lane governor's learned CPU lane bound (`cpuLaneBound`); absent while unlearned or unread. */
  laneCpuBound?: number;
  /** W1-T19408 — the same reading measured that a build lane uses no CPU, so there is no bound to learn and the number of
   *  workers costs no review its lane. Absent or false: unlearned or unread, and the policy count applies. */
  lanesUseNoCpu?: boolean;
  memoryPsiSomeAvg10Pct?: number;
  /** 1-minute load average and core count: attribution only (`pressureSource`), never a gate. */
  hostLoad1?: number;
  hostCpuCount?: number;
  /** W1-T11150 — review children currently in their CPU phase: the review lane's own CPU share.
   *  Absent when the caller cannot count them; a suspension then lifts only on a source change. */
  reviewCpuChildren?: number;
  provider: ReviewProviderCapacityObservation;
  settlements: ReviewSettlementObservation;
}

/** W1-T11150 — a CPU shed awaiting, or past, the check of its own effect. */
export interface ReviewCpuShed {
  atMs: number;
  /** The PSI full reading that triggered the shed. */
  reading: number;
  widthBefore: number;
  widthAtShed: number;
  /** The lowest reading seen since the shed: the reference proportional relief is measured against. */
  lowest: number;
  source: ReviewPressureSource;
  effect: ReviewShedEffect;
}

/** W1-T11150 — CPU sheds suspended on a source because the last one did not lower the pressure. */
export interface ReviewCpuShedSuspension {
  source: ReviewPressureSource;
  reading: number;
  reviewCpuChildren?: number;
}

export type ReviewShedEffect = "effective" | "ineffective" | "pending";

export interface ReviewCapacityState {
  effectiveWidth: number;
  healthySamples: number;
  lastHealthySampleAtMs?: number;
  lastTelemetryAtMs?: number;
  lastTelemetrySignature?: string;
  /** W1-T11150 — recent CPU PSI full readings: the sample-to-sample spread is the noise band. */
  cpuReadings?: ReadonlyArray<{ atMs: number; v: number }>;
  shed?: ReviewCpuShed;
  suspended?: ReviewCpuShedSuspension;
}

export interface ReviewCapacityBounds {
  baseWidth: number;
  minWidth: number;
  maxWidth: number;
}

export type ReviewCapacityReason =
  | "flow-allocation"
  | "cpu-pressure"
  | "memory-pressure"
  | "memory-reserve"
  | "provider-refused"
  | "review-unhealthy"
  | "review-latency-expanded"
  /** Reviews ran slow, but host PSI is at or below both low watermarks right now: latency is a
   *  LAGGING symptom, so it blocks the lane above base and cannot shed below base. */
  | "review-latency-uncorroborated"
  | "telemetry-unavailable"
  /** W1-T2987 — host telemetry read fine; only the PROVIDER snapshot was absent or stale. Distinct
   *  from `telemetry-unavailable`, which means the host itself could not be read. */
  | "provider-telemetry-unavailable"
  | "backlog-not-sustained"
  /** W1-T12529 — PSI is not calm, but the run queue less review's CPU-phase children still exceeds the cores: base restored. */
  | "cpu-pressure-not-review"
  | "host-worker-budget"
  | "provider-headroom"
  | "review-history-insufficient"
  | "healthy-window";

export interface ReviewCapacityEvidence {
  queueDepth: number;
  effectiveWidth: number;
  minWidth: number;
  baseWidth: number;
  maxWidth: number;
  activeWorkers: number;
  /** W1-T2989 — the workers the host worker budget judged: active workers less those waiting on the provider. */
  localCpuWorkers: number;
  /** W1-T17816 — localCpuWorkers less the reviews the width already holds: what the budget and lane bound added to it. */
  workersBesideWidth: number;
  /** The worker count this decision was held to ({@link reviewWorkerBudget}). */
  workerBudget: number;
  healthySamples: number;
  memAvailableMib?: number;
  cpuPsiSomeAvg10Pct?: number;
  /** W1-T2985 — PSI `full`: the starvation signal the CPU shed decides on. */
  cpuPsiFullAvg10Pct?: number;
  /** W1-T3031 — which of the three host readings `hostTelemetryAvailable` conjoins were
   *  non-finite at decision time. EMPTY when telemetry was complete. Diagnostic only: nothing
   *  branches on this. */
  absentHostReadings: readonly string[];
  memoryPsiSomeAvg10Pct?: number;
  providerFresh: boolean;
  /** True when `providerFresh` was judged on the daemon's cadence after the router cache lapsed. */
  providerCacheLapsed: boolean;
  providerReadable: boolean;
  providerHeadroomPct?: number;
  providerReservePct?: number;
  providerStatusAgeMs?: number;
  /** W1-T13855: present when the Codex credits lane carried the provider squeeze this sample. */
  providerCreditsLane?: true;
  reviewSuccesses: number;
  reviewFailures: number;
  reviewTimeouts: number;
  reviewBaselineLatencyMs?: number;
  reviewRecentLatencyMs?: number;
  reviewRecentLatencySamples?: number;
  reviewBaselineLatencySamples?: number;
  reviewRecentLatencyMaxMs?: number;
  reviewBaselineLatencyPerUnitMs?: number;
  reviewRecentLatencyPerUnitMs?: number;
  /** The ratio the latency arm judged: min(raw, per-unit) when per-unit is known. */
  reviewLatencyRatio?: number;
  hostLoad1?: number;
  hostCpuCount?: number;
  /** Which class of load a pressure-type decision is attributed to; undefined when none fired. */
  pressureSource?: ReviewPressureSource;
  /** W1-T11150 — the shed's own effect, auditable from the row: undefined when no CPU shed is open
   *  or suspended. `shedReading` is the reading that triggered it, `noiseBand` the spread judged by. */
  shedEffect?: ReviewShedEffect;
  shedReading?: number;
  currentReading?: number;
  noiseBand?: number;
  shedSuspended: boolean;
}

/** `fleet-budget`: fleet workers fill the host worker budget. `host-load`: the load average exceeds
 *  cores plus one runnable per fleet worker — load the fleet's own count does not explain (e.g. an
 *  operator's coverage run). `fleet-load`: the load is within that. `unknown`: no load reading. */
export type ReviewPressureSource = "fleet-budget" | "host-load" | "fleet-load" | "unknown";

const PRESSURE_REASONS: ReadonlySet<ReviewCapacityReason> = new Set([
  "cpu-pressure",
  "memory-pressure",
  "memory-reserve",
  "review-latency-expanded",
  "review-latency-uncorroborated",
  "host-worker-budget",
]);

/** Attribution only. Nothing branches on it: the host is shed whoever loads it. */
export function reviewPressureSource(
  observation: Pick<ReviewCapacityObservation, "activeWorkers" | "providerPhaseWorkers" | "hostLoad1" | "hostCpuCount">,
  hostWorkerBudget: number,
): ReviewPressureSource {
  const active = Math.max(0, Math.trunc(observation.activeWorkers));
  if (Math.max(0, Math.trunc(localCpuWorkers(observation))) >= hostWorkerBudget) return "fleet-budget";
  if (!finite(observation.hostLoad1) || !finite(observation.hostCpuCount)) return "unknown";
  return observation.hostLoad1 > observation.hostCpuCount + active ? "host-load" : "fleet-load";
}

/** The latency ratio the governor judges, or undefined when there is no verdict to give. Raw and
 *  per-unit medians must BOTH have expanded: size can explain a slow window away, never invent one. */
export function reviewLatencyRatio(settlements: ReviewSettlementObservation): number | undefined {
  const { baselineLatencyMs, recentLatencyMs, baselineLatencyPerUnitMs, recentLatencyPerUnitMs } = settlements;
  if (!finite(baselineLatencyMs) || !finite(recentLatencyMs) || baselineLatencyMs <= 0) return undefined;
  const raw = recentLatencyMs / baselineLatencyMs;
  if (!finite(baselineLatencyPerUnitMs) || !finite(recentLatencyPerUnitMs) || baselineLatencyPerUnitMs <= 0) {
    return raw;
  }
  return Math.min(raw, recentLatencyPerUnitMs / baselineLatencyPerUnitMs);
}

export interface ReviewCapacityDecision {
  effectiveWidth: number;
  reason: ReviewCapacityReason;
  shouldLog: boolean;
  evidence: ReviewCapacityEvidence;
}

function clampedWidth(value: number, bounds: ReviewCapacityBounds): number {
  const min = Math.max(1, Math.trunc(bounds.minWidth));
  const max = Math.max(min, Math.trunc(bounds.maxWidth));
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function finite(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** W1-T2989 — the active workers that use local CPU, never below 0 nor above activeWorkers. No count: activeWorkers itself. */
function localCpuWorkers(observation: Pick<ReviewCapacityObservation, "activeWorkers" | "providerPhaseWorkers">): number {
  const waiting = finite(observation.providerPhaseWorkers) ? Math.max(0, Math.trunc(observation.providerPhaseWorkers)) : 0;
  return waiting === 0 ? observation.activeWorkers : Math.max(0, observation.activeWorkers - waiting);
}

/** W1-T17816 — the local CPU workers the width does not already hold: the count that is added to a width. */
function workersBesideWidth(
  observation: Pick<ReviewCapacityObservation, "activeWorkers" | "providerPhaseWorkers" | "cpuPhaseReviewWorkers">,
): number {
  const held = finite(observation.cpuPhaseReviewWorkers) ? Math.max(0, Math.trunc(observation.cpuPhaseReviewWorkers)) : 0;
  const local = localCpuWorkers(observation);
  return held === 0 ? local : Math.max(0, local - held);
}

/** W1-T3031 — the names of whichever host readings are non-finite, in the fixed order
 *  `hostTelemetryAvailable` conjoins them. PURE, and deliberately NOT derived from that boolean:
 *  the whole defect being fixed is that one bit stood for three conditions.
 *
 *  ⚠ DIAGNOSTIC ONLY, AND THAT BOUNDARY IS THE POINT. Nothing branches on this list. It does not
 *  change `hostTelemetryAvailable`, which PSI metric gates capacity, or any width. Whether the
 *  widener should gate on cpu `full` — which the kernel documents as not meaningful at the root
 *  cgroup on some configurations — rather than `some` is a live question this makes ANSWERABLE and
 *  leaves to the operator; answering it here would be a policy change wearing an observability
 *  label. Why: 441 of 753 capacity decisions shed for a telemetry reason (measured 2026-09-07). */
export function absentHostReadings(
  observation: Pick<ReviewCapacityObservation, "memAvailableMib" | "cpuPsiFullAvg10Pct" | "memoryPsiSomeAvg10Pct">,
): readonly string[] {
  const absent: string[] = [];
  if (!finite(observation.memAvailableMib)) absent.push("mem_available_mib");
  if (!finite(observation.cpuPsiFullAvg10Pct)) absent.push("cpu_psi_full_avg10_pct");
  if (!finite(observation.memoryPsiSomeAvg10Pct)) absent.push("memory_psi_some_avg10_pct");
  return absent;
}

export type CpuPressureTier = "calm" | "hold" | "shed";

/**
 * W1-T11129 — the CPU shed's verdict, with no fixed high line. `full` PSI is judged against what the container's own
 * cpu.weight share predicts: with share s and `some` PSI S, contention the weight alone explains is (1 - s) * S, so
 * only `full` beyond that is the container's own overload. The shed line is the larger of that prediction and the low
 * watermark, plus one low-watermark width; beyond it the overload is the container's own: shed. Calm stays the low
 * watermark itself: the weight excuses contention from a shed, never from a widening, so a lane is added only on PSI
 * that is low outright. Between the two the verdict holds. HOW MUCH is shed and restored stays W1-T11150's (one review
 * per overloaded sample, restore in proportion to relief, the effect check). An UNREAD or stale share holds in BOTH
 * directions: PSI with no share cannot tell the container's own overload from the contention its low weight predicts
 * (MEASURED 2026-10-27: core's `full` of 36-44 was serve's weight, not core's load), nor its calm from a quiet moment
 * of a contended host, so nothing is shed and nothing added on PSI alone, and no fixed line stands in. The governor's
 * learned CPU lane bound is the controller's other CPU verdict (see `cpuOverloaded` there), not a tier. An unread PSI
 * is never calm and never sheds; a `some` below `full` is inconsistent and predicts nothing.
 */
export function cpuPressureTier(
  observation: Pick<ReviewCapacityObservation, "cpuPsiFullAvg10Pct" | "cpuPsiSomeAvg10Pct" | "cpuWeightShare" | "laneCpuBound">,
  policy: Pick<ReviewCapacityPolicy, "cpuPsiLowPct">,
): { tier: CpuPressureTier; calm: boolean } {
  const full = observation.cpuPsiFullAvg10Pct;
  if (!finite(full)) return { tier: "calm", calm: false };
  if (!(finite(observation.cpuWeightShare) && observation.cpuWeightShare > 0)) return { tier: "hold", calm: false };
  const share = Math.min(1, observation.cpuWeightShare);
  const some = finite(observation.cpuPsiSomeAvg10Pct) && observation.cpuPsiSomeAvg10Pct >= full ? observation.cpuPsiSomeAvg10Pct : 0;
  if (full > Math.max(policy.cpuPsiLowPct, (1 - share) * some) + policy.cpuPsiLowPct) return { tier: "shed", calm: false };
  if (full > policy.cpuPsiLowPct) return { tier: "hold", calm: false };
  return { tier: "calm", calm: true };
}

/** How many workers may run before the count alone costs a review its lane. The policy row is one worker per core, but most
 *  workers wait on a model. The lane governor's learned CPU bound is what this host was measured to carry, so it lifts the
 *  row; it never lowers it, because a bound below the row already sheds through the CPU verdict. No bound: the row.
 *  W1-T19408 — a lane measured to use no CPU has no bound either, and there the count alone costs nothing. */
export function reviewWorkerBudget(
  policy: Pick<ReviewCapacityPolicy, "hostWorkerBudget">,
  observation: Pick<ReviewCapacityObservation, "laneCpuBound" | "lanesUseNoCpu">,
): number {
  if (observation.lanesUseNoCpu === true) return Infinity;
  const row = Math.trunc(policy.hostWorkerBudget);
  return finite(observation.laneCpuBound) ? Math.max(row, Math.trunc(observation.laneCpuBound)) : row;
}

/** How many CPU readings the noise band looks back over. */
const CPU_READING_HISTORY = 16;

/** The reading's own spread: the median absolute sample-to-sample change since `fromMs`. Zero with
 *  fewer than two samples, so a single reading cannot excuse a shed that did nothing. */
function cpuNoiseBand(readings: ReadonlyArray<{ atMs: number; v: number }>, fromMs: number): number {
  const inWindow = readings.filter((entry) => entry.atMs >= fromMs);
  const steps: number[] = [];
  for (let i = 1; i < inWindow.length; i += 1) steps.push(Math.abs(inWindow[i]!.v - inWindow[i - 1]!.v));
  return median(steps) ?? 0;
}

/** More review children are in their CPU phase than when the suspension began. */
function childrenGrew(observation: Pick<ReviewCapacityObservation, "reviewCpuChildren">, held: ReviewCpuShedSuspension): boolean {
  return finite(observation.reviewCpuChildren) && finite(held.reviewCpuChildren) && observation.reviewCpuChildren > held.reviewCpuChildren;
}

/** Pure controller. Direct host pressure sheds one lane per sample; sustained, PSI-corroborated
 *  review latency sheds PROPORTIONALLY to its expansion; once PSI is back at or below both low
 *  watermarks a shed width returns to base in ONE sample (the PSI band between low and high is the
 *  hysteresis). Lanes above base are still earned one at a time by a sustained healthy window. */
export function selectAdaptiveReviewWidth(
  prior: ReviewCapacityState,
  policy: ReviewCapacityPolicy,
  observation: ReviewCapacityObservation,
  bounds: ReviewCapacityBounds,
  flowReviewShare?: number,
): { state: ReviewCapacityState; decision: ReviewCapacityDecision } {
  const minWidth = flowReviewShare === undefined ? clampedWidth(bounds.minWidth, bounds) : 0;
  const maxWidth = flowReviewShare ?? clampedWidth(bounds.maxWidth, bounds);
  const baseWidth = flowReviewShare ?? clampedWidth(bounds.baseWidth, bounds);
  let effectiveWidth = Math.min(maxWidth, Math.max(minWidth, Math.trunc(prior.effectiveWidth)));
  let healthySamples = Math.max(0, Math.trunc(prior.healthySamples));
  let lastHealthySampleAtMs = prior.lastHealthySampleAtMs;
  let reason: ReviewCapacityReason = "backlog-not-sustained";
  const localWorkers = localCpuWorkers(observation);
  const besideWidth = workersBesideWidth(observation);
  const readingNow = finite(observation.cpuPsiFullAvg10Pct) ? observation.cpuPsiFullAvg10Pct : undefined;
  const workerBudget = reviewWorkerBudget(policy, observation);
  const pressureSource = reviewPressureSource(observation, workerBudget);
  const settleMs = finite(observation.settlements.cpuPhaseMs) && observation.settlements.cpuPhaseMs > 0
    ? observation.settlements.cpuPhaseMs
    : policy.telemetryCadenceMs;
  const priorReadings = prior.cpuReadings ?? [];
  const cpuReadings =
    readingNow === undefined
      ? priorReadings
      : [...priorReadings, { atMs: observation.nowMs, v: readingNow }].slice(-CPU_READING_HISTORY);
  let shed: ReviewCpuShed | undefined = prior.shed ? { ...prior.shed } : undefined;
  let suspended: ReviewCpuShedSuspension | undefined = prior.suspended;
  // W1-T11129 — the weight-relative verdict replaces the fixed cpuPsiHighPct line everywhere this controller read it.
  // An unread or stale share holds both ways: no shed, and no calm to grow on.
  const cpu = cpuPressureTier(observation, policy);
  // W1-T11129 — WITH THE SHARE UNREAD OR STALE THE WHOLE CPU ARM HOLDS: every CPU shed, every effect judgement and every
  // relief restore reads PSI, and PSI with no share is no evidence either way, so none of them acts until a share is read.
  const shareKnown = finite(observation.cpuWeightShare) && observation.cpuWeightShare > 0;
  // W1-T11129 — THE SHED READS THE GOVERNOR'S CPU VERDICT too: reviews past the learned capacity (the CPU the host has,
  // less its measured baseline, over what a lane is measured to use) are CPU overload while PSI still shows pressure
  // (`full` above the low watermark, the latency arm's corroboration): past the bound on a calm host there is nothing
  // for W1-T11150's relief to measure, and a widening the healthy window earned there stays untouched. It sheds through
  // the SAME path as a PSI shed, so W1-T11150's record, effect check, suspension and proportional restore treat it like
  // any shed. Its corroboration and its effect check read PSI, so it too waits for a read share.
  const overLearnedCapacity = shareKnown && readingNow !== undefined && readingNow > policy.cpuPsiLowPct &&
    finite(observation.laneCpuBound) && besideWidth + effectiveWidth > observation.laneCpuBound;
  const cpuOverloaded = cpu.tier === "shed" || overLearnedCapacity;
  const cpuCalm = cpu.calm;

  const directPressure = (nextReason: ReviewCapacityReason): void => {
    effectiveWidth = Math.max(minWidth, effectiveWidth - 1);
    healthySamples = 0;
    lastHealthySampleAtMs = undefined;
    reason = nextReason;
  };

  const latencyRatio = reviewLatencyRatio(observation.settlements);
  const latencyExpanded = latencyRatio !== undefined && latencyRatio >= policy.latencyExpansionRatio;
  // 2026-10-06 — PSI AT OR BELOW BOTH LOW WATERMARKS, and only when both readings exist: an unread
  // PSI never counts as calm. `psiCalm` is the recovery condition, and it also needs the CPU verdict's calm, which an
  // unread share never gives (W1-T11129).
  const psiQuiet =
    finite(observation.cpuPsiFullAvg10Pct) &&
    finite(observation.memoryPsiSomeAvg10Pct) &&
    observation.cpuPsiFullAvg10Pct <= policy.cpuPsiLowPct &&
    observation.memoryPsiSomeAvg10Pct <= policy.memoryPsiLowPct;
  const psiCalm = psiQuiet && cpuCalm;
  // The latency arm's corroboration: a reading that EXISTS and is above its low watermark, share or no share. An
  // unread reading shows no pressure, so it neither sheds here nor counts as calm above.
  const psiShowsPressure =
    (finite(observation.cpuPsiFullAvg10Pct) && observation.cpuPsiFullAvg10Pct > policy.cpuPsiLowPct) ||
    (finite(observation.memoryPsiSomeAvg10Pct) && observation.memoryPsiSomeAvg10Pct > policy.memoryPsiLowPct);
  // Back to base in one sample, never past what the host worker budget leaves room for, and never
  // above base: lanes above it stay earned by the healthy window below.
  // W1-T12529 — the pressure is not review's own: without review's CPU-phase children the run queue still exceeds the cores.
  const notReviewsCpu = shareKnown &&
    finite(observation.memoryPsiSomeAvg10Pct) && observation.memoryPsiSomeAvg10Pct <= policy.memoryPsiLowPct &&
    finite(observation.reviewCpuChildren) && finite(observation.hostLoad1) && finite(observation.hostCpuCount) &&
    observation.hostCpuCount > 0 && observation.hostLoad1 - observation.reviewCpuChildren > observation.hostCpuCount;
  const restoreBase = (): void => {
    if (!(psiCalm || notReviewsCpu) || effectiveWidth >= baseWidth) return;
    const room = workerBudget - Math.max(0, Math.trunc(besideWidth));
    effectiveWidth = Math.max(effectiveWidth, Math.min(baseWidth, room));
  };

  // W1-T11150 — THE SHED CHECKS ITS OWN EFFECT. MEASURED 2026-11-02: all 78 cpu-pressure sheds in
  // the window were attributed to host-load, width sat at 1 for 75% of 24 h while core's PSI full
  // held a median 29%, and recovery needed <= 5, so the 5-20 band held the floor. Shedding review
  // lanes cannot lower pressure that review is not causing.
  if (suspended && (pressureSource !== suspended.source || psiCalm || childrenGrew(observation, suspended))) {
    suspended = undefined; // the source changed, the lane's own CPU share rose, or the pressure ended
  }
  const band = cpuNoiseBand(cpuReadings, (shed?.atMs ?? observation.nowMs) - settleMs);
  const roomNow = workerBudget - Math.max(0, Math.trunc(besideWidth));
  if (shed && shed.effect === "pending" && shareKnown && readingNow !== undefined && observation.nowMs - shed.atMs >= settleMs) {
    if (shed.reading - readingNow > band) {
      shed.effect = "effective";
    } else {
      // Ineffective: hand the lanes back and stop shedding on this source until it changes.
      const back = Math.min(clampedWidth(shed.widthBefore, bounds), Math.max(effectiveWidth, roomNow));
      effectiveWidth = Math.max(effectiveWidth, back);
      suspended = {
        source: shed.source,
        reading: shed.reading,
        ...(finite(observation.reviewCpuChildren) ? { reviewCpuChildren: observation.reviewCpuChildren } : {}),
      };
      shed = undefined;
    }
  }
  const previousReading = priorReadings.length > 0 ? priorReadings[priorReadings.length - 1]!.v : undefined;
  if (shed && shareKnown && readingNow !== undefined && !cpuOverloaded) {
    shed.lowest = Math.min(shed.lowest, readingNow);
    if (previousReading !== undefined && readingNow <= previousReading && effectiveWidth < baseWidth) {
      // Proportional restore: relief is the fraction of the shedding reading's excess (over the calm
      // line) that has gone, measured against the lowest reading seen since. Never past base or room.
      const excess = shed.reading - policy.cpuPsiLowPct;
      const relief = excess > 0 ? Math.min(1, Math.max(0, (shed.reading - shed.lowest) / excess)) : 1;
      if (relief > 0) {
        const target = shed.widthAtShed + Math.ceil((baseWidth - shed.widthAtShed) * relief);
        effectiveWidth = Math.max(effectiveWidth, Math.min(baseWidth, target, Math.max(effectiveWidth, roomNow)));
      }
    }
  }

  // W1-T2985 — DECIDE ON `full`, REPORT `some`. This read `cpuPsiSomeAvg10Pct >= cpuPsiHighPct`.
  // MEASURED on the fleet 2026-09-06, two builds and a retro running healthily: cpu `some
  // avg10=80.57` against a shed threshold of 20 and a recovery threshold of 5. Review width was
  // therefore pinned at the floor of 1 permanently and `healthySamples` reset to 0 on every sample,
  // so it could never recover — while cpu `full avg10` was 0.00, 23 GiB was free and
  // `active_workers` was 0. A bound that fires on a healthy condition is this repo's recurring
  // defect (W1-T312, W1-T380, W1-T382); here the number was not mis-sized, the SIGNAL was wrong.
  // `some` still rides along in the decision row below, where it is diagnosis rather than input.
  // W1-T11129 — NO FIXED SHED LINE. MEASURED 2026-10-27: core's cpu `full` of 36-44 crossed a fixed 20 and held review
  // at width 1 of 4 with 10 PRs queued, though core's cpu.weight was 59 against serve's 303, so its PSI measured the
  // weight's own contention. PSI over what the weight share predicts sheds, and so do reviews past the governor's learned
  // capacity; an unread share holds. Either way the shed is W1-T11150's: one lane per overloaded sample, recorded here,
  // and its effect check judges each one.
  if (flowReviewShare === undefined && readingNow !== undefined && cpuOverloaded && !suspended) {
    const widthBefore = effectiveWidth;
    directPressure("cpu-pressure");
    if (effectiveWidth < widthBefore) {
      if (shed && shed.effect === "pending") shed.widthAtShed = effectiveWidth;
      else {
        shed = {
          atMs: observation.nowMs,
          reading: readingNow,
          widthBefore,
          widthAtShed: effectiveWidth,
          lowest: readingNow,
          source: pressureSource,
          effect: "pending",
        };
      }
    }
  } else if (
    finite(observation.memoryPsiSomeAvg10Pct) &&
    observation.memoryPsiSomeAvg10Pct >= policy.memoryPsiHighPct
  ) {
    directPressure("memory-pressure");
  } else if (finite(observation.memAvailableMib) && observation.memAvailableMib < policy.workerMemoryReserveMib) {
    directPressure("memory-reserve");
  } else if (observation.provider.fresh && observation.provider.refused === true) {
    directPressure("provider-refused");
  } else if (flowReviewShare !== undefined) {
    effectiveWidth = flowReviewShare;
    reason = "flow-allocation";
  } else if (
    observation.settlements.failures >= policy.unhealthySettlementThreshold ||
    observation.settlements.timeouts >= policy.unhealthySettlementThreshold
  ) {
    directPressure("review-unhealthy");
  } else if (latencyExpanded && psiShowsPressure) {
    // MEASURED 2026-10-06 (Azure, base 4): this arm stepped 4 -> 3 -> 2 -> 1 on three samples
    // whose cpu `full` PSI read 2.18, 0.31 and 0; the third fired on reviews that had run long
    // during a load spike already gone, and recovery then took 30+ min. Latency is a lagging
    // symptom, so it sheds only while PSI still shows pressure, and PROPORTIONALLY: the target
    // is base * ratio / observed, at least one lane under base, and a sustained expansion holds
    // there instead of ratcheting a lane per sample.
    const target = Math.floor((baseWidth * policy.latencyExpansionRatio) / latencyRatio!);
    effectiveWidth = Math.min(effectiveWidth, Math.max(minWidth, Math.min(baseWidth - 1, target)));
    healthySamples = 0;
    lastHealthySampleAtMs = undefined;
    reason = "review-latency-expanded";
  } else if (besideWidth + effectiveWidth > workerBudget) {
    directPressure("host-worker-budget");
  } else {
    // W1-T2987 — THE TWO TELEMETRY SOURCES ARE SEPARATE, BECAUSE THEIR ABSENCES MEAN DIFFERENT
    // THINGS. Host readings come from files that always exist; provider readings come from
    // `provider-routing-status.json`, which carries `freshUntil = observedAt + 60s` and is rewritten
    // only when a WORKER SPAWNS. During a long build nothing spawns, so it expires a minute in and
    // stays expired — and review widening then depends on a signal that only the work whose absence
    // makes widening matter can refresh. MEASURED across the ledger union: `telemetry-unavailable`
    // is the LARGEST shed reason at 347 of 670 rows, ahead of cpu-pressure's 111, with
    // `effective_width` at the floor in 310 samples against 289 at base — while the rows themselves
    // show host telemetry perfectly readable (`cpu_psi 3.16`, `mem_available_mib 26516`).
    // W1-T3031: the SAME three readings `hostTelemetryAvailable` conjoins, named individually so
    // the row can say WHICH one was absent. Derived from the observation, never from the boolean —
    // a list computed off `hostTelemetryAvailable` could only ever say "all" or "none".
    const absentReadings = absentHostReadings(observation);
    const hostTelemetryAvailable =
      finite(observation.memAvailableMib) &&
      finite(observation.cpuPsiFullAvg10Pct) &&
      finite(observation.memoryPsiSomeAvg10Pct);
    const providerTelemetryAvailable =
      observation.provider.fresh &&
      observation.provider.readable &&
      finite(observation.provider.headroomPct) &&
      finite(observation.provider.reservePct);

    if (!hostTelemetryAvailable) {
      // Unchanged: with the host unreadable nothing can be authorised, and a prior shed stands.
      effectiveWidth = Math.min(effectiveWidth, baseWidth);
      healthySamples = 0;
      lastHealthySampleAtMs = undefined;
      reason = "telemetry-unavailable";
    } else if (latencyExpanded) {
      // Reached only with PSI calm (the shedding arm above took every other case).
      effectiveWidth = Math.min(effectiveWidth, baseWidth);
      restoreBase();
      healthySamples = 0;
      lastHealthySampleAtMs = undefined;
      reason = "review-latency-uncorroborated";
    } else if (!providerTelemetryAvailable) {
      // HOST TELEMETRY ALONE AUTHORISES THE BASE WIDTH; the provider gates only the lane ABOVE it,
      // which policy already calls "temporary capacity earned by a sustained healthy window". The
      // old branch ran `Math.min(effectiveWidth, baseWidth)` here, and from the floor that is
      // `min(1, 2) = 1` — so a width shed for any reason could never climb back while the provider
      // snapshot was quiet, which is most of the time. Recovery stays ADDITIVE, one lane per sample,
      // and never exceeds base on this path. A provider that genuinely REFUSES is unaffected: that
      // is `directPressure("provider-refused")` above, which sheds before this branch is reached.
      effectiveWidth = Math.min(effectiveWidth + 1, baseWidth);
      restoreBase();
      healthySamples = 0;
      lastHealthySampleAtMs = undefined;
      reason = "provider-telemetry-unavailable";
    } else if (observation.queueDepth <= effectiveWidth) {
      effectiveWidth = Math.min(effectiveWidth, baseWidth);
      restoreBase();
      healthySamples = 0;
      lastHealthySampleAtMs = undefined;
      reason = "backlog-not-sustained";
    } else if (besideWidth + Math.min(maxWidth, effectiveWidth + 1) > workerBudget) {
      restoreBase();
      healthySamples = 0;
      lastHealthySampleAtMs = undefined;
      reason = "host-worker-budget";
    } else if (
      !cpuCalm ||
      observation.memoryPsiSomeAvg10Pct! > policy.memoryPsiLowPct
    ) {
      healthySamples = 0;
      lastHealthySampleAtMs = undefined;
      reason = notReviewsCpu ? "cpu-pressure-not-review" : "backlog-not-sustained";
      restoreBase();
    } else if (
      // W1-T13855: a squeeze the credits lane carries is provider room; host bounds above still decide.
      observation.provider.creditsLane !== true &&
      observation.provider.headroomPct! < observation.provider.reservePct! + policy.providerAllowancePct
    ) {
      healthySamples = 0;
      lastHealthySampleAtMs = undefined;
      restoreBase();
      reason = "provider-headroom";
    } else if (observation.settlements.successes < policy.minHealthySettlements) {
      healthySamples = 0;
      lastHealthySampleAtMs = undefined;
      restoreBase();
      reason = "review-history-insufficient";
    } else {
      const sampleDue =
        lastHealthySampleAtMs === undefined || observation.nowMs - lastHealthySampleAtMs >= policy.sampleCadenceMs;
      if (sampleDue) {
        healthySamples = Math.min(policy.healthyWindowSamples, healthySamples + 1);
        lastHealthySampleAtMs = observation.nowMs;
      }
      if (healthySamples >= policy.healthyWindowSamples && effectiveWidth < maxWidth) {
        effectiveWidth += 1;
      }
      restoreBase();
      reason = "healthy-window";
    }
  }

  // W1-T17816 — the budget holds on every path: recovery without provider telemetry widened past it, and new builds could
  // leave a width over it for a few samples. The floor stays, so a budget other workers fill still leaves reviews one slot.
  // A caller that names no review count may be counting reviews in both terms, so its width keeps stepping down one lane.
  if (flowReviewShare === undefined && finite(observation.cpuPhaseReviewWorkers)) {
    effectiveWidth = Math.min(effectiveWidth, Math.max(minWidth, roomNow));
  }

  if (shed && effectiveWidth >= baseWidth) shed = undefined; // fully handed back
  const shedEffect: ReviewShedEffect | undefined = suspended ? "ineffective" : shed?.effect;
  const shedReading = shed?.reading ?? suspended?.reading;
  const evidence: ReviewCapacityEvidence = {
    queueDepth: Math.max(0, Math.trunc(observation.queueDepth)),
    effectiveWidth,
    minWidth,
    baseWidth,
    maxWidth,
    activeWorkers: Math.max(0, Math.trunc(observation.activeWorkers)),
    localCpuWorkers: Math.max(0, Math.trunc(localWorkers)),
    workersBesideWidth: Math.max(0, Math.trunc(besideWidth)),
    workerBudget,
    healthySamples,
    ...(finite(observation.memAvailableMib) ? { memAvailableMib: observation.memAvailableMib } : {}),
    ...(finite(observation.cpuPsiSomeAvg10Pct) ? { cpuPsiSomeAvg10Pct: observation.cpuPsiSomeAvg10Pct } : {}),
    ...(finite(observation.cpuPsiFullAvg10Pct) ? { cpuPsiFullAvg10Pct: observation.cpuPsiFullAvg10Pct } : {}),
    ...(finite(observation.memoryPsiSomeAvg10Pct) ? { memoryPsiSomeAvg10Pct: observation.memoryPsiSomeAvg10Pct } : {}),
    // W1-T3031: EMPTY on the healthy path (design iii), so a reader can filter on it directly
    // rather than having to distinguish "complete" from "not recorded".
    absentHostReadings: absentHostReadings(observation),
    providerFresh: observation.provider.fresh,
    providerCacheLapsed: observation.provider.cacheLapsed === true,
    providerReadable: observation.provider.readable,
    ...(finite(observation.provider.headroomPct) ? { providerHeadroomPct: observation.provider.headroomPct } : {}),
    ...(finite(observation.provider.reservePct) ? { providerReservePct: observation.provider.reservePct } : {}),
    ...(finite(observation.provider.ageMs) ? { providerStatusAgeMs: observation.provider.ageMs } : {}),
    ...(observation.provider.creditsLane === true ? { providerCreditsLane: true as const } : {}),
    reviewSuccesses: observation.settlements.successes,
    reviewFailures: observation.settlements.failures,
    reviewTimeouts: observation.settlements.timeouts,
    ...(finite(observation.settlements.baselineLatencyMs)
      ? { reviewBaselineLatencyMs: observation.settlements.baselineLatencyMs }
      : {}),
    ...(finite(observation.settlements.recentLatencyMs)
      ? { reviewRecentLatencyMs: observation.settlements.recentLatencyMs }
      : {}),
    ...(finite(observation.settlements.recentLatencySamples)
      ? { reviewRecentLatencySamples: observation.settlements.recentLatencySamples }
      : {}),
    ...(finite(observation.settlements.baselineLatencySamples)
      ? { reviewBaselineLatencySamples: observation.settlements.baselineLatencySamples }
      : {}),
    ...(finite(observation.settlements.recentLatencyMaxMs)
      ? { reviewRecentLatencyMaxMs: observation.settlements.recentLatencyMaxMs }
      : {}),
    ...(finite(observation.settlements.baselineLatencyPerUnitMs)
      ? { reviewBaselineLatencyPerUnitMs: observation.settlements.baselineLatencyPerUnitMs }
      : {}),
    ...(finite(observation.settlements.recentLatencyPerUnitMs)
      ? { reviewRecentLatencyPerUnitMs: observation.settlements.recentLatencyPerUnitMs }
      : {}),
    ...(latencyRatio !== undefined ? { reviewLatencyRatio: latencyRatio } : {}),
    ...(finite(observation.hostLoad1) ? { hostLoad1: observation.hostLoad1 } : {}),
    ...(finite(observation.hostCpuCount) ? { hostCpuCount: observation.hostCpuCount } : {}),
    ...(PRESSURE_REASONS.has(reason) ? { pressureSource } : {}),
    ...(shedEffect !== undefined ? { shedEffect } : {}),
    ...(shedReading !== undefined ? { shedReading, noiseBand: band } : {}),
    ...(readingNow !== undefined ? { currentReading: readingNow } : {}),
    shedSuspended: suspended !== undefined,
  };
  const signature = `${effectiveWidth}:${reason}`;
  const shouldLog =
    prior.lastTelemetrySignature !== signature ||
    prior.lastTelemetryAtMs === undefined ||
    observation.nowMs - prior.lastTelemetryAtMs >= policy.telemetryCadenceMs;
  const state: ReviewCapacityState = {
    effectiveWidth,
    healthySamples,
    ...(lastHealthySampleAtMs !== undefined ? { lastHealthySampleAtMs } : {}),
    lastTelemetrySignature: signature,
    lastTelemetryAtMs: shouldLog ? observation.nowMs : prior.lastTelemetryAtMs,
    ...(cpuReadings.length > 0 ? { cpuReadings } : {}),
    ...(shed ? { shed } : {}),
    ...(suspended ? { suspended } : {}),
  };
  return { state, decision: { effectiveWidth, reason, shouldLog, evidence } };
}

function parseMemAvailableMib(raw: string): number | undefined {
  const match = /^MemAvailable:\s*(\d+)\s*kB\s*$/m.exec(raw);
  return match ? Number(match[1]) / 1024 : undefined;
}

function parsePsiSomeAvg10(raw: string): number | undefined {
  const match = /^some\s+[^\n]*\bavg10=(\d+(?:\.\d+)?)\b/m.exec(raw);
  return match ? Number(match[1]) : undefined;
}

/** W1-T2985 — the FULL line. PSI `some` means "at least one task waited"; PSI `full` means "every
 *  non-idle task was stalled". On a box with more runnable threads than cores `some` is high by
 *  construction and says nothing about whether throughput is impaired, which is why it cannot
 *  decide admission. `full` is the starvation signal. MEASURED on the fleet 2026-09-06 while two
 *  builds and a retro ran healthily: cpu `some avg10=80.57`, cpu `full avg10=0.00`. */
function parsePsiFullAvg10(raw: string): number | undefined {
  const match = /^full\s+[^\n]*\bavg10=(\d+(?:\.\d+)?)\b/m.exec(raw);
  return match ? Number(match[1]) : undefined;
}

export function readReviewHostObservation(
  read: (path: string, encoding: BufferEncoding) => string = readFileSync,
  hostLoad: () => { load1: number; cpuCount: number } = () => ({ load1: loadavg()[0]!, cpuCount: cpus().length }),
  sharedMemAvailableMib?: number,
): Pick<
  ReviewCapacityObservation,
  "memAvailableMib" | "cpuPsiSomeAvg10Pct" | "cpuPsiFullAvg10Pct" | "memoryPsiSomeAvg10Pct" | "hostLoad1" | "hostCpuCount"
> {
  const safeRead = (path: string): string | undefined => {
    try {
      return read(path, "utf8");
    } catch {
      // Optional telemetry read: absence/failure is carried as undefined and cannot authorise scale-up.
      return undefined;
    }
  };
  // A caller-supplied MemAvailable replaces the kernel read; PSI and host load are still read.
  // The runtime width passes none: its legacy ceiling needs the CURRENT kernel reading (W1-T14903).
  const mem = sharedMemAvailableMib === undefined ? safeRead("/proc/meminfo") : undefined;
  const cpuPressure = safeRead("/sys/fs/cgroup/cpu.pressure") ?? safeRead("/proc/pressure/cpu");
  const memoryPressure = safeRead("/sys/fs/cgroup/memory.pressure") ?? safeRead("/proc/pressure/memory");
  const { load1, cpuCount } = hostLoad();
  return {
    // Attribution only: a non-finite or zero reading is dropped and the source reads `unknown`.
    ...(finite(load1) ? { hostLoad1: load1 } : {}),
    ...(finite(cpuCount) && cpuCount > 0 ? { hostCpuCount: cpuCount } : {}),
    ...(sharedMemAvailableMib !== undefined
      ? { memAvailableMib: sharedMemAvailableMib }
      : mem ? { memAvailableMib: parseMemAvailableMib(mem) } : {}),
    ...(cpuPressure ? { cpuPsiSomeAvg10Pct: parsePsiSomeAvg10(cpuPressure) } : {}),
    ...(cpuPressure ? { cpuPsiFullAvg10Pct: parsePsiFullAvg10(cpuPressure) } : {}),
    ...(memoryPressure ? { memoryPsiSomeAvg10Pct: parsePsiSomeAvg10(memoryPressure) } : {}),
  };
}

/** How old a provider-routing reading may be before the review widener stops trusting it: three of
 *  the daemon's own headroom sampling intervals (`3 * HEADROOM_SAMPLE_MAX_AGE_MS`, src/lib/daemon.ts;
 *  a test pins the equality, since importing daemon.ts here would close an import ring). It is the
 *  bound #9370 gave analytics for the same file. The snapshot's `freshUntil` (observedAt + 60 s) is
 *  the ROUTER's cache validity, and the file is rewritten only when a worker spawns, so between
 *  spawns it lapses a minute in. MEASURED 2026-10-05/06: `provider-telemetry-unavailable` was the
 *  commonest `review.capacity` reason (142 of 316 rows) at provider_status_age_ms ~500-800 s, so
 *  the lane above base could almost never be earned. KIND: PRIMARY CONTROL — every sample consults
 *  it to decide whether a lapsed reading may authorise the lane above base. */
export const REVIEW_PROVIDER_READING_MAX_AGE_MS = PROVIDER_ROUTING_READING_MAX_AGE_MS;

export function reviewProviderObservation(status: ProviderRoutingStatus, nowMs: number): ReviewProviderCapacityObservation {
  const observedMs = status.observedAt ? Date.parse(status.observedAt) : Number.NaN;
  const ageMs = Number.isFinite(observedMs) ? Math.max(0, nowMs - observedMs) : undefined;
  // A lapsed BLOCKED reading stays untrusted, exactly as before: a refusal sheds only while the
  // router's own cache vouches for it, and an old refusal must not quietly authorise anything.
  const cacheLapsed =
    status.freshness === "stale" &&
    status.state !== "blocked" &&
    ageMs !== undefined &&
    ageMs <= REVIEW_PROVIDER_READING_MAX_AGE_MS;
  const fresh = status.freshness === "fresh" || cacheLapsed;
  if (!fresh) return { fresh: false, readable: false, ...(ageMs !== undefined ? { ageMs } : {}) };
  const reservePct = status.reservePercent;
  const readable = (status.providers ?? []).filter((provider) => provider.readable && provider.windows.length > 0);
  const headrooms = readable.map((provider) =>
    Math.min(...provider.windows.map((window) => 100 - window.usedPercent)),
  );
  return {
    fresh: true,
    readable: headrooms.length > 0,
    ...(headrooms.length > 0 ? { headroomPct: Math.max(...headrooms) } : {}),
    ...(finite(reservePct) ? { reservePct } : {}),
    ...(ageMs !== undefined ? { ageMs } : {}),
    ...(status.state === "blocked" ? { refused: true } : {}),
    ...(cacheLapsed ? { cacheLapsed: true } : {}),
    ...(creditsLaneRoom(status, nowMs) ? { creditsLane: true } : {}),
  };
}

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const ordered = [...values].sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 === 0 ? (ordered[middle - 1]! + ordered[middle]!) / 2 : ordered[middle];
}

/** How many of the most recent completed reviews the latency verdict takes its median over, and
 *  the fewest either side of the comparison may hold before a verdict is given at all. A median of
 *  three cannot be moved by one review: MEASURED 2026-10-06, a single 21-minute review (PR #9702)
 *  among ~2-4 minute ones read as `recent 1,276 s` against `baseline 223 s` because the old fold
 *  took the median of TWO samples, i.e. their mean. KIND: PRIMARY CONTROL — every sample's latency
 *  verdict is the median of this many reviews. */
export const REVIEW_LATENCY_RECENT_SAMPLES = 5;
/** KIND: BACKSTOP — fewer samples than this on either side means no latency verdict at all. */
export const REVIEW_LATENCY_MIN_SAMPLES = 3;
/** The baseline looks back this many settlement windows (6 x 30 min = 3 h on the fleet), so it moves
 *  slowly: MEASURED 2026-10-06 the old in-window baseline drifted 92 s -> 223 s in 26 minutes.
 *  KIND: PRIMARY CONTROL — it sizes the population every latency verdict is compared against. */
export const REVIEW_LATENCY_BASELINE_WINDOWS = 6;

/** A review's size unit: 1 for the reviewer pass plus one per proof it executed, read from the
 *  `review.posted` row the review run already writes. Undefined when the row is absent. */
function reviewSizeUnits(line: Record<string, unknown>): number | undefined {
  if (!Array.isArray(line.proof_exec)) return undefined;
  return 1 + line.proof_exec.filter((entry) => typeof entry === "string" && entry.startsWith("executed")).length;
}

interface CompletedReview {
  latencyMs: number;
  units?: number;
}

/** The median per size unit over `reviews`, or undefined when too few carry a size. */
function medianPerUnit(reviews: readonly CompletedReview[]): number | undefined {
  const sized = reviews.filter((review) => review.units !== undefined);
  if (sized.length < REVIEW_LATENCY_MIN_SAMPLES) return undefined;
  return median(sized.map((review) => review.latencyMs / review.units!));
}

/** Fold the reviewer outcome window already present in the sweep's ledger read. Successes, failures
 *  and timeouts count the settlement window; latency compares the median of the last
 *  {@link REVIEW_LATENCY_RECENT_SAMPLES} completions with the median of the OTHER completions in a
 *  window {@link REVIEW_LATENCY_BASELINE_WINDOWS} times longer.
 *
 *  The time a review only waited for a CPU place or a test slot (`proof_wait_ms`) is no part of its latency. That line has
 *  its own admission, and starting fewer reviews makes no proof in it faster. MEASURED 2026-12-23: Console's width went
 *  4 -> 2 -> 1 for ten minutes over such waits while five green pull requests stood in line. */
export function summarizeReviewSettlements(
  lines: ReadonlyArray<Record<string, unknown>>,
  nowMs: number,
  windowMs: number,
): ReviewSettlementObservation {
  const cutoff = nowMs - windowMs;
  const baselineCutoff = nowMs - windowMs * REVIEW_LATENCY_BASELINE_WINDOWS;
  const attempts = new Map<string, number>();
  const unitsBySha = new Map<string, number>();
  const proofWaitBySha = new Map<string, number>();
  const cpuPhases: number[] = [];
  /** W1-T11150 — attempts not yet settled, by head: `sweep.post_review.attempt` is the one start mark
   *  production writes for hosted and in-process reviews alike. A `reuse` review runs no setup or
   *  proofs, so it is neither timed nor counted as a CPU child. */
  const startedByHead = new Map<string, { tsMs: number; cheap: boolean }>();
  const wallPhases: number[] = [];
  const completed: Array<CompletedReview & { tsMs: number }> = [];
  let successes = 0;
  let failures = 0;
  let timeouts = 0;
  const recent = lines
    .map((line) => ({ line, tsMs: typeof line.ts === "string" ? Date.parse(line.ts) : Number.NaN }))
    .filter(({ tsMs }) => Number.isFinite(tsMs) && tsMs >= baselineCutoff && tsMs <= nowMs)
    .sort((a, b) => a.tsMs - b.tsMs);
  for (const { line, tsMs } of recent) {
    const key = `${String(line.pr_number ?? "")}:${String(line.head_sha ?? "")}`;
    const inWindow = tsMs >= cutoff;
    if (line.step === "sweep.post_review.attempt") {
      attempts.set(key, tsMs);
      if (typeof line.head_sha === "string") startedByHead.set(line.head_sha, { tsMs, cheap: line.review_mode === "reuse" });
    } else if (line.step === "review.posted") {
      const units = reviewSizeUnits(line);
      if (units !== undefined && typeof line.head_sha === "string") unitsBySha.set(line.head_sha, units);
      if (typeof line.head_sha === "string") proofWaitBySha.set(line.head_sha, typeof line.proof_wait_ms === "number" ? Math.max(0, line.proof_wait_ms) : 0);
      // W1-T11150: setup-plus-proofs, when the row carries both phases; otherwise the wall time from
      // this head's attempt row to this row, which production always writes.
      const started = typeof line.head_sha === "string" ? startedByHead.get(line.head_sha) : undefined;
      if (finite(line.setup_ms as number | undefined) && finite(line.proofs_ms as number | undefined)) {
        cpuPhases.push((line.setup_ms as number) + (line.proofs_ms as number));
      } else if (started && !started.cheap && tsMs >= started.tsMs) {
        wallPhases.push(tsMs - started.tsMs);
      }
      if (typeof line.head_sha === "string") startedByHead.delete(line.head_sha);
    } else if (line.step === "sweep.post_review.done") {
      if (typeof line.head_sha === "string") startedByHead.delete(line.head_sha);
      if (inWindow) successes += 1;
      const startedAt = attempts.get(key);
      if (startedAt !== undefined && tsMs >= startedAt) {
        const units = typeof line.head_sha === "string" ? unitsBySha.get(line.head_sha) : undefined;
        const proofWaitMs = typeof line.head_sha === "string" ? proofWaitBySha.get(line.head_sha) ?? 0 : 0;
        completed.push({ latencyMs: Math.max(0, tsMs - startedAt - proofWaitMs), tsMs, ...(units !== undefined ? { units } : {}) });
      }
      attempts.delete(key);
    } else if (line.step === "sweep.post_review.failed") {
      if (typeof line.head_sha === "string") startedByHead.delete(line.head_sha);
      if (inWindow) {
        failures += 1;
        if (/timeout|timed out|abandon/i.test(String(line.error ?? ""))) timeouts += 1;
      }
      attempts.delete(key);
    }
  }
  // The recent set is drawn from the settlement window only: a slow spell that has stopped
  // completing reviews must not keep speaking for the present.
  const recentSet = completed.filter((review) => review.tsMs >= cutoff).slice(-REVIEW_LATENCY_RECENT_SAMPLES);
  const baselineSet = completed.slice(0, completed.length - recentSet.length);
  const verdict = recentSet.length >= REVIEW_LATENCY_MIN_SAMPLES && baselineSet.length >= REVIEW_LATENCY_MIN_SAMPLES;
  const baselinePerUnit = verdict ? medianPerUnit(baselineSet) : undefined;
  const recentPerUnit = verdict ? medianPerUnit(recentSet) : undefined;
  const cpuPhaseMs = cpuPhases.length > 0 ? median(cpuPhases) : median(wallPhases.slice(-REVIEW_LATENCY_RECENT_SAMPLES));
  // A review still unsettled after its usual CPU phase (or the settlement window, with no history)
  // is waiting on the reviewer, not loading the CPU — and a crashed one never settles.
  const phaseBoundMs = cpuPhaseMs !== undefined && cpuPhaseMs > 0 ? cpuPhaseMs : windowMs;
  let cpuPhaseChildren = 0;
  for (const started of startedByHead.values()) {
    if (!started.cheap && nowMs - started.tsMs <= phaseBoundMs) cpuPhaseChildren += 1;
  }
  return {
    successes,
    failures,
    timeouts,
    ...(cpuPhaseChildren > 0 ? { cpuPhaseChildren } : {}),
    ...(cpuPhaseMs !== undefined ? { cpuPhaseMs } : {}),
    ...(verdict
      ? {
          baselineLatencyMs: median(baselineSet.map((review) => review.latencyMs)),
          recentLatencyMs: median(recentSet.map((review) => review.latencyMs)),
          recentLatencySamples: recentSet.length,
          baselineLatencySamples: baselineSet.length,
          recentLatencyMaxMs: Math.max(...recentSet.map((review) => review.latencyMs)),
        }
      : {}),
    ...(baselinePerUnit !== undefined && recentPerUnit !== undefined
      ? { baselineLatencyPerUnitMs: baselinePerUnit, recentLatencyPerUnitMs: recentPerUnit }
      : {}),
  };
}

/**
 * W1-T14903 — the memory the review width reads: the lower of its own MemAvailable and the shared snapshot's projected
 * availability (lane-governor.ts {@link SharedHostMemory}), so reviews never spend memory the build lane already counted
 * for in-flight workers. Lower only: a reading can never rise above its own (INVARIANT width-never-grows), and with no
 * fresh snapshot the review lane reads exactly what it read before.
 */
export function sharedMemoryAvailableMib(ownMib: number | undefined, shared: SharedHostMemory | undefined): number | undefined {
  if (shared === undefined || !Number.isFinite(shared.availableMib)) return ownMib;
  // Its own reading unread, the snapshot is the only reading there is; the width it cuts is still bounded by the legacy
  // ceiling, which reads the unread own reading exactly as origin/main does.
  if (ownMib === undefined || !Number.isFinite(ownMib)) return shared.availableMib;
  return Math.min(ownMib, shared.availableMib);
}

/** W1-T14903 — whether review admission yields re-reviews of already-judged heads to builds: the snapshot (a pass's
 *  pinned one, else the live one at `nowMs`) has no room for one more build AND a review at `reviewNeedMib`
 *  ({@link reReviewYieldsToBuild}). No fresh snapshot: nothing yields. */
export function reviewYieldsReReviews(nowMs: number, reviewNeedMib = 0, pass?: SharedHostMemoryPass): boolean {
  return reReviewYieldsToBuild(pass === undefined ? sharedHostMemory(nowMs) : pinnedSharedHostMemory(pass, nowMs), reviewNeedMib);
}

/** W1-T17054 — since when the build that re-reviews may yield to has waited on host memory (the pass's pinned answer,
 *  else the live one), or null when they yield to nothing: the snapshot has room for both, or no build waits on it. */
export function reReviewsYieldToBuildSince(nowMs: number, reviewNeedMib = 0, pass?: SharedHostMemoryPass): number | null {
  if (!reviewYieldsReReviews(nowMs, reviewNeedMib, pass)) return null;
  return (pass === undefined ? buildHeldForHostMemorySince(nowMs) : pass.buildHeldSinceMs) ?? null;
}

/** W1-T14903 — re-exported for review admission (sweep.ts), which records the re-reviews it held back. */
export { HOST_MEMORY_SHARED_STEP, hostMemorySharedPayload, sharedHostMemory };

const runtimeStates = new Map<string, ReviewCapacityState>();
// Keep the legacy ceiling's hysteresis independent. A shared-memory shed must not make the
// comparator inherit that shed and later recover above what the legacy controller would allow.
const legacyCeilingStates = new Map<string, ReviewCapacityState>();
const flowStates = new Map<string, { share: number; state: ReviewCapacityState }>();

export interface RuntimeReviewCapacityInput extends ReviewCapacityBounds {
  root: string;
  queueDepth: number;
  activeWorkers: number;
  /** W1-T2989 — active workers waiting on the model provider; the sweep passes reviewPhaseSplit's judge-phase count. */
  providerPhaseWorkers?: number;
  /** W1-T17816 — review children in their CPU phases: active workers the returned width already holds a slot for. */
  cpuPhaseReviewWorkers?: number;
  nowMs: number;
  ledgerLines: ReadonlyArray<Record<string, unknown>>;
  policy: ReviewCapacityPolicy;
  /** The fresh enforced share for this instance, including zero. */
  flowReviewShare?: number;
  log: (step: string, extra?: Record<string, unknown>) => void;
  /** W1-T11129 — the container's weight share; absent, the host tuner's record under `root` is read. */
  cpuWeightShare?: number;
  /** W1-T11129 — the governor's learned CPU lane bound; absent, the daemon's last published one is read. */
  laneCpuBound?: number;
  /** W1-T19408 — whether a build lane was measured to use no CPU; absent, the daemon's last published reading is read. */
  lanesUseNoCpu?: boolean;
  /** W1-T11149: hands the sample's provider reading to the sweep's provider bound and returns the review phase split the row
   *  records. Absent: no split is recorded. */
  observeReviewPhases?: (provider: ReviewProviderCapacityObservation, width: number, legacyWidth: number) => {
    cpuPhaseInFlight: number; judgePhaseInFlight: number; providerBound: number;
  };
  /** W1-T14903 — the sweep pass this width is cut for: its pinned snapshot is read, and the shared row is recorded into
   *  the pass, which writes it once. Absent (a direct caller): the live snapshot is read and the row written here. */
  memoryPass?: SharedHostMemoryPass;
  /** W1-T14903 — the lane's CURRENT host readings, its own MemAvailable included: the legacy ceiling's input, read
   *  every call. Absent: {@link readReviewHostObservation} reads the host files, /proc/meminfo included. */
  readHostObservation?: () => ReturnType<typeof readReviewHostObservation>;
  /** W1-T15455 — handed this decision's reason on every call, logged or not, so the pass that cut the width decides review
   *  precedence on its own reason rather than on the ledger row an earlier decision wrote. */
  onDecision?: (reason: string) => void;
}

/** Production adapter. It reads only local host files and the age-bounded provider snapshot. */
export function selectRuntimeReviewWidth(input: RuntimeReviewCapacityInput): number {
  const prior = runtimeStates.get(input.root) ?? initialReviewCapacityState(input.baseWidth);
  const legacyPrior = legacyCeilingStates.get(input.root) ?? initialReviewCapacityState(input.baseWidth);
  const providerStatus = readProviderRoutingStatus(input.root, { now: () => input.nowMs });
  const settlements = summarizeReviewSettlements(input.ledgerLines, input.nowMs, input.policy.settlementWindowMs);
  // W1-T11129 — the share's producer is the host tuner's cpu-weights.json in this instance's state dir; unread or
  // stale, the observation carries no share and the CPU verdict holds rather than shedding on PSI alone.
  const weightShare = input.cpuWeightShare ?? readCpuWeightShare(join(input.root, "state"), input.nowMs);
  // W1-T14903: ONE snapshot per pass (pinned, else live) is the shared reading. The lane's OWN reading is a current
  // /proc/meminfo read (origin/main's input), never the snapshot's cached measuredMib, which can be minutes old: the
  // legacy ceiling fed it read room the kernel no longer had. The fresh read only lowers widths (width-never-grows).
  let shared = input.memoryPass === undefined ? sharedHostMemory(input.nowMs) : pinnedSharedHostMemory(input.memoryPass, input.nowMs);
  const host = (input.readHostObservation ?? (() => readReviewHostObservation()))();
  const observation: ReviewCapacityObservation = {
    nowMs: input.nowMs,
    queueDepth: input.queueDepth,
    activeWorkers: input.activeWorkers,
    ...(finite(input.providerPhaseWorkers) ? { providerPhaseWorkers: input.providerPhaseWorkers } : {}),
    ...(finite(input.cpuPhaseReviewWorkers) ? { cpuPhaseReviewWorkers: input.cpuPhaseReviewWorkers } : {}),
    ...host,
    ...(weightShare !== undefined ? { cpuWeightShare: weightShare } : {}),
    ...((input.laneCpuBound ?? publishedLaneCpuBound()) !== undefined ? { laneCpuBound: input.laneCpuBound ?? publishedLaneCpuBound() } : {}),
    lanesUseNoCpu: input.lanesUseNoCpu ?? publishedLanesUseNoCpu(),
    // W1-T11150 — the review lane's own CPU share: reviews attempted and still inside their CPU phase.
    // Absent from the fold means none were counted: always supplied, so a later rise is visible.
    reviewCpuChildren: settlements.cpuPhaseChildren ?? 0,
    provider: reviewProviderObservation(providerStatus, input.nowMs),
    settlements,
  };
  const share = input.flowReviewShare;
  const flowPrior = flowStates.get(input.root);
  const flowState = share === undefined ? undefined : flowPrior?.share === share ? flowPrior.state : initialReviewCapacityState(share);
  // W1-T14903: compare the shared controller with an independently advanced legacy ceiling. The latter tracks the
  // old controller's hysteresis across passes, so a shared shed cannot let a later recovery exceed that ceiling. The
  // ceiling reads the lane's OWN MemAvailable (origin/main's input): fed the projection, its one-lane reserve cut fired
  // before, and so masked, the proportional latency cut origin/main makes. Only the shared controller reads the snapshot.
  const legacyOwn = selectAdaptiveReviewWidth(legacyPrior, input.policy, observation, input);
  const own = flowState === undefined ? legacyOwn : selectAdaptiveReviewWidth(flowState, input.policy, observation, input, share);
  const decideOn = (snapshot: SharedHostMemory | undefined) => {
    const memAvailableMib = sharedMemoryAvailableMib(host.memAvailableMib, snapshot);
    const sharedObservation: ReviewCapacityObservation = {
      ...observation, ...(memAvailableMib === undefined ? {} : { memAvailableMib }),
    };
    const legacyShared = selectAdaptiveReviewWidth(prior, input.policy, sharedObservation, input);
    const sharedCut = flowState === undefined ? legacyShared
      : memAvailableMib === host.memAvailableMib ? own
        : selectAdaptiveReviewWidth(flowState, input.policy, sharedObservation, input, share);
    return { memAvailableMib, legacyShared, sharedCut, lowers: sharedCut.decision.effectiveWidth < own.decision.effectiveWidth };
  };
  let decided = decideOn(shared);
  // W1-T17817: a snapshot can be minutes old, and one that was not read for this decision is read again before it costs a review.
  if (decided.lowers && shared !== undefined && shared.atMs < input.nowMs) {
    const replaced = shared;
    const reread = rereadSharedHostMemory(input.nowMs, input.memoryPass);
    if (reread !== undefined) {
      if (input.memoryPass === undefined) {
        input.log(HOST_MEMORY_SHARED_STEP, hostMemorySharedPayload(replaced, {
          ownMib: host.memAvailableMib ?? null, readMib: decided.memAvailableMib ?? null, width: null, yielded: "none" }));
      }
      shared = reread;
      decided = decideOn(shared);
    }
  }
  const { memAvailableMib, legacyShared, sharedCut } = decided;
  const legacy = legacyShared.decision.effectiveWidth < legacyOwn.decision.effectiveWidth ? legacyShared : legacyOwn;
  runtimeStates.set(input.root, legacy.state);
  legacyCeilingStates.set(input.root, legacyOwn.state);
  const result = decided.lowers ? sharedCut : own;
  if (share === undefined) flowStates.delete(input.root);
  else flowStates.set(input.root, { share, state: result.state });
  input.onDecision?.(result.decision.reason);
  const phaseSplit = input.observeReviewPhases?.(observation.provider, result.decision.effectiveWidth,
    legacy.decision.effectiveWidth);
  if (shared !== undefined && input.memoryPass !== undefined) {
    const yieldedWidth = result === sharedCut && sharedCut.decision.effectiveWidth < own.decision.effectiveWidth;
    input.memoryPass.width = {
      ownMib: host.memAvailableMib ?? null, readMib: memAvailableMib ?? null, width: result.decision.effectiveWidth,
      ownWidth: own.decision.effectiveWidth, yieldedWidth: yieldedWidth || input.memoryPass.width?.yieldedWidth === true,
    };
  } else if (shared !== undefined) {
    const payload = hostMemorySharedPayload(shared, {
      ownMib: host.memAvailableMib ?? null,
      readMib: memAvailableMib ?? null,
      width: result.decision.effectiveWidth,
      ownWidth: own.decision.effectiveWidth,
      yielded: result === sharedCut ? "review-width" : "none",
    });
    // This row is a pass boundary audit record, not telemetry-change logging: repeated passes
    // over the same snapshot still need one row apiece.
    input.log(HOST_MEMORY_SHARED_STEP, payload);
  }
  if (result.decision.shouldLog) {
    input.log("review.capacity", {
      reason: result.decision.reason,
      queue_depth: result.decision.evidence.queueDepth,
      effective_width: result.decision.evidence.effectiveWidth,
      min_width: result.decision.evidence.minWidth,
      base_width: result.decision.evidence.baseWidth,
      max_width: result.decision.evidence.maxWidth,
      active_workers: result.decision.evidence.activeWorkers,
      local_cpu_workers: result.decision.evidence.localCpuWorkers,
      workers_beside_width: result.decision.evidence.workersBesideWidth,
      healthy_samples: result.decision.evidence.healthySamples,
      mem_available_mib: result.decision.evidence.memAvailableMib ?? null,
      cpu_psi_some_avg10_pct: result.decision.evidence.cpuPsiSomeAvg10Pct ?? null,
      memory_psi_some_avg10_pct: result.decision.evidence.memoryPsiSomeAvg10Pct ?? null,
      // W1-T3031 — THE FIELD THE DECISION ACTUALLY GATES ON. `hostTelemetryAvailable` requires
      // `cpuPsiFullAvg10Pct` to be finite, and until this line the row recorded only the `some`
      // metric — so the largest shed reason in the fleet (`telemetry-unavailable`, 349 of 753
      // decisions measured 2026-09-07) could not be diagnosed from its own row. `some` is KEPT
      // beside it: the `cpu-pressure` arm still consults it, and dropping it would trade one blind
      // spot for another.
      cpu_psi_full_avg10_pct: result.decision.evidence.cpuPsiFullAvg10Pct ?? null,
      // W1-T11129 — the CPU verdict's two learned inputs, so a shed or hold is auditable from its own row.
      cpu_weight_share: observation.cpuWeightShare ?? null,
      lane_cpu_bound: observation.laneCpuBound ?? null,
      // W1-T19408: null with `lanes_use_no_cpu`: the builds were measured to use no CPU, so no worker count applied.
      worker_budget: Number.isFinite(result.decision.evidence.workerBudget) ? result.decision.evidence.workerBudget : null,
      lanes_use_no_cpu: observation.lanesUseNoCpu === true,
      // Which host readings were non-finite. Empty whenever telemetry was complete.
      telemetry_absent: result.decision.evidence.absentHostReadings,
      provider_fresh: result.decision.evidence.providerFresh,
      provider_cache_lapsed: result.decision.evidence.providerCacheLapsed,
      provider_readable: result.decision.evidence.providerReadable,
      provider_headroom_pct: result.decision.evidence.providerHeadroomPct ?? null,
      provider_reserve_pct: result.decision.evidence.providerReservePct ?? null,
      provider_status_age_ms: result.decision.evidence.providerStatusAgeMs ?? null,
      provider_credits_lane: result.decision.evidence.providerCreditsLane === true,
      review_successes: result.decision.evidence.reviewSuccesses,
      review_failures: result.decision.evidence.reviewFailures,
      review_timeouts: result.decision.evidence.reviewTimeouts,
      review_baseline_latency_ms: result.decision.evidence.reviewBaselineLatencyMs ?? null,
      review_recent_latency_ms: result.decision.evidence.reviewRecentLatencyMs ?? null,
      // 2026-10-06 — the robust latency verdict's own inputs, so a host reading can prove it.
      review_recent_latency_samples: result.decision.evidence.reviewRecentLatencySamples ?? null,
      review_baseline_latency_samples: result.decision.evidence.reviewBaselineLatencySamples ?? null,
      review_recent_latency_max_ms: result.decision.evidence.reviewRecentLatencyMaxMs ?? null,
      review_baseline_latency_per_unit_ms: result.decision.evidence.reviewBaselineLatencyPerUnitMs ?? null,
      review_recent_latency_per_unit_ms: result.decision.evidence.reviewRecentLatencyPerUnitMs ?? null,
      review_latency_ratio: result.decision.evidence.reviewLatencyRatio ?? null,
      host_load1: result.decision.evidence.hostLoad1 ?? null,
      host_cpu_count: result.decision.evidence.hostCpuCount ?? null,
      review_cpu_children: observation.reviewCpuChildren ?? null,
      pressure_source: result.decision.evidence.pressureSource ?? null,
      // W1-T11150 — the CPU shed's own measured effect, so every shed is auditable from the ledger.
      shed_effect: result.decision.evidence.shedEffect ?? null,
      shed_reading: result.decision.evidence.shedReading ?? null,
      current_reading: result.decision.evidence.currentReading ?? null,
      noise_band: result.decision.evidence.noiseBand ?? null,
      shed_suspended: result.decision.evidence.shedSuspended,
      // W1-T11149 — the admission gate's split: reviews the CPU width bounds, reviews the provider bound covers, and that bound.
      ...(phaseSplit === undefined ? {} : {
        cpu_phase_in_flight: phaseSplit.cpuPhaseInFlight,
        judge_phase_in_flight: phaseSplit.judgePhaseInFlight,
        provider_bound: phaseSplit.providerBound,
      }),
    });
  }
  return result.decision.effectiveWidth;
}

/**
 * W1-T15116 — THE DAEMON'S OWN CGROUP, READ PER ADMISSION. MEASURED 2026-11-27: one sweep pass admitted four reviews in
 * three seconds against one pre-admission PSI and MemAvailable reading, and their children (1.4 to 2.0 GB each) held the
 * daemon cgroup at memory.current 18.7 GB over memory.high 17.5 GB for over 80 minutes. These are the readings the pass
 * re-takes before EACH review it admits. Every outcome is its own kind, so no caller can mistake one for another:
 * `bounded` (memory.high is a number), `unbounded` (memory.high reads `max`: the kernel never throttles at high) and
 * `unread` (a file could not be read; the reason names which).
 *
 * The working set is memory.current less memory.stat's inactive_file: page cache the kernel reclaims first at
 * memory.high, before it throttles anything. Charging it would hold reviews on a healthy, cache-full container.
 */
export type DaemonCgroupMemoryReading =
  | { kind: "bounded"; cgroupDir: string; highMib: number; currentMib: number; workingSetMib: number; inactiveFileMib?: number;
      /** memory.stat could not be read: the working set is memory.current whole, which can only overstate it. */
      statUnread?: string }
  | { kind: "unbounded"; cgroupDir: string }
  | { kind: "unread"; reason: string };

export interface DaemonCgroupMemoryIo {
  readFile?: (path: string) => string;
  /** The cgroup v2 mount. Default /sys/fs/cgroup. */
  cgroupMount?: string;
  /** This process's /proc/<pid>/cgroup. Default /proc/self/cgroup. */
  selfCgroupFile?: string;
}

const MIB = 1024 * 1024;

export function readDaemonCgroupMemory(io: DaemonCgroupMemoryIo = {}): DaemonCgroupMemoryReading {
  const read = io.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const mount = io.cgroupMount ?? "/sys/fs/cgroup";
  let membership: string;
  try {
    membership = read(io.selfCgroupFile ?? "/proc/self/cgroup");
  } catch (error) {
    return { kind: "unread", reason: `cgroup membership unreadable: ${String((error as Error)?.message ?? error)}` };
  }
  // cgroup v2 is the single `0::<path>` line; with a private cgroup namespace the path is `/`.
  const path = /^0::(\/.*)$/m.exec(membership)?.[1];
  if (path === undefined) return { kind: "unread", reason: "no cgroup v2 membership line (0::) in the process's cgroup file" };
  const cgroupDir = join(mount, path);
  let highText: string;
  let currentText: string;
  try {
    highText = read(join(cgroupDir, "memory.high")).trim();
    currentText = read(join(cgroupDir, "memory.current")).trim();
  } catch (error) {
    return { kind: "unread", reason: `${cgroupDir} memory.high or memory.current unreadable: ${String((error as Error)?.message ?? error)}` };
  }
  if (highText === "max") return { kind: "unbounded", cgroupDir };
  if (!/^\d+$/.test(highText) || !/^\d+$/.test(currentText)) {
    return { kind: "unread", reason: `${cgroupDir} memory.high "${highText}" or memory.current "${currentText}" is not a byte count` };
  }
  const highMib = Number(highText) / MIB;
  const currentMib = Number(currentText) / MIB;
  try {
    const inactive = /^inactive_file (\d+)$/m.exec(read(join(cgroupDir, "memory.stat")))?.[1];
    if (inactive === undefined) {
      return { kind: "bounded", cgroupDir, highMib, currentMib, workingSetMib: currentMib, statUnread: "no inactive_file line in memory.stat" };
    }
    const inactiveFileMib = Number(inactive) / MIB;
    return { kind: "bounded", cgroupDir, highMib, currentMib, workingSetMib: Math.max(0, currentMib - inactiveFileMib), inactiveFileMib };
  } catch (error) {
    return { kind: "bounded", cgroupDir, highMib, currentMib, workingSetMib: currentMib,
      statUnread: `memory.stat unreadable: ${String((error as Error)?.message ?? error)}` };
  }
}

/** W1-T15116 — what one more review admission would add: the admitted reviews still running, each charged its
 *  unrealized part (its learned peak less what its running tree already holds, which the working set already counts),
 *  plus the candidate's own learned peak, whole. */
export interface ReviewMemoryHighCharge {
  /** Admitted full reviews still running in this process. */
  admitted: number;
  /** Those reviews' charge, MiB: the sum of max(0, estimate - resident) (host-memory-admission.ts reviewAdmissionCharge). */
  admittedChargeMib: number;
  /** How many of them had their own child's RSS read, and that RSS: inside the working set already, never charged. */
  measured?: number;
  measuredMib?: number;
  /** The candidate's learned peak, MiB. */
  candidateMib: number;
  /** W1-T18794: this daemon runs nothing, no review and no other worker, whose end could free room. */
  nothingRunning?: boolean;
}

export type ReviewMemoryHighVerdict = { admit: true; why: "fits" | "unbounded" | "unread" | "nothing-to-wait-for" } | { admit: false; reason: string };

/**
 * W1-T15116 — admit the next review only while the daemon cgroup's working set, plus this pass's admitted reviews'
 * charge, plus the candidate, stays at or under memory.high. No count, width or time bound: room admits every
 * candidate (INVARIANT room-still-admits). `unbounded` and `unread` admit as before this task, and say which they were;
 * the memory-pressure and memory-reserve sheds of the width above are untouched. Pure.
 * W1-T18794: a review that does not fit waits for running work to end. With none running nothing would ever free the room,
 * so it is admitted, as the host's memory admission does for the same reason ("nothing-to-wait-for"). That admission still
 * holds each process the review starts under observed pressure, and the container's memory.max still bounds the review.
 */
export function reviewMemoryHighVerdict(reading: DaemonCgroupMemoryReading, charge: ReviewMemoryHighCharge): ReviewMemoryHighVerdict {
  if (reading.kind === "unbounded") return { admit: true, why: "unbounded" };
  if (reading.kind === "unread") return { admit: true, why: "unread" };
  const projected = reading.workingSetMib + charge.admittedChargeMib + charge.candidateMib;
  if (projected <= reading.highMib) return { admit: true, why: "fits" };
  if (charge.nothingRunning === true && charge.admitted === 0) return { admit: true, why: "nothing-to-wait-for" };
  const mib = (n: number): string => `${Math.round(n)} MiB`;
  return {
    admit: false,
    reason: `held for a later pass: daemon cgroup memory.high headroom (W1-T15116) — working set ${mib(reading.workingSetMib)}` +
      ` (memory.current ${mib(reading.currentMib)}${reading.inactiveFileMib === undefined ? "" : `, inactive_file ${mib(reading.inactiveFileMib)}`})` +
      ` + ${charge.admitted} admitted review(s) still running charged ${mib(charge.admittedChargeMib)}` +
      (charge.measured ? ` (${charge.measured} measured, their ${mib(charge.measuredMib ?? 0)} RSS already in the working set)` : "") +
      ` + this review's learned peak ${mib(charge.candidateMib)} = ${mib(projected)} > memory.high ${mib(reading.highMib)}`,
  };
}
