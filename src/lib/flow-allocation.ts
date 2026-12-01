import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import { FLOW_SNAPSHOT_SUBDIR, flowSnapshotFileName, type FlowLane, type FlowSnapshot } from "./flow-snapshot.js";
import { defaultMemoryLedgerLocation, type MemoryReservationEntry, type WorkerClass } from "./host-memory-ledger.js";
import { installPolicyPath, PolicyError } from "./policy.js";

const LANES: readonly FlowLane[] = ["build", "review", "fix"];
const HOUR_MS = 3_600_000;
const laneCounts = (): Record<FlowLane, number> => ({ build: 0, review: 0, fix: 0 });
const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
const nonnegative = (n: unknown): n is number => n === 0 || positive(n);
export type FlowAllocationMode = "shadow" | "enforce";

export interface ObservedFlowSnapshot {
  snapshot: FlowSnapshot;
  passIntervalMs: number | undefined;
  inFlight: Record<FlowLane, number> | null;
  averageOccupiedLanes?: Record<FlowLane, number>;
}

interface InstanceAllocation {
  instance: string;
  shares: Record<FlowLane, number>;
  in_flight: Record<FlowLane, number> | null;
  open_pull_requests: number;
  in_flight_target: number;
  build_held: boolean;
}

interface Demand {
  allocation: InstanceAllocation;
  lane: FlowLane;
  hoursToDrain: number;
}

interface ClaimObservation {
  published_at_ms: number;
  fresh_until_ms: number;
  review_backlog: number;
}

interface ClaimDrainCounts {
  open_pull_requests: number;
  in_flight_target: number;
  review_backlog: number;
}

type ClaimDrainAdvice =
  | { action: "proceed"; counts?: ClaimDrainCounts; override?: ClaimDrainCounts & {
      step: "claim.drain_override"; instance: string; reason: string;
    } }
  | { action: "defer"; counts: ClaimDrainCounts };

/** Decide from the daemon's allocation at claim time, using the snapshot's original freshness window. */
export function claimDrainAdvice(input: {
  allocation?: Readonly<Record<string, unknown>> | undefined;
  instance: string;
  now: number;
  notBefore?: number;
  operatorOverrideReason?: string | undefined;
}): ClaimDrainAdvice {
  const { allocation, instance, now } = input;
  const mode = allocation?.mode;
  if (mode !== "shadow" && mode !== "enforce") return { action: "proceed" };
  const observation = (allocation?.claim_observations as Record<string, Partial<ClaimObservation>> | undefined)?.[instance];
  if (observation == null || !nonnegative(observation.published_at_ms) || !nonnegative(observation.fresh_until_ms) ||
      observation.published_at_ms < (input.notBefore ?? 0) || now < observation.published_at_ms ||
      now > observation.fresh_until_ms || !nonnegative(observation.review_backlog)) return { action: "proceed" };

  const allocations = allocation?.instances;
  const share = Array.isArray(allocations)
    ? (allocations as Array<InstanceAllocation | null>).find(row => row?.instance === instance)
    : undefined;
  if (share?.shares?.build !== 0 || !nonnegative(share.open_pull_requests) || !nonnegative(share.in_flight_target)) {
    return { action: "proceed" };
  }
  const counts = { open_pull_requests: share.open_pull_requests, in_flight_target: share.in_flight_target,
    review_backlog: observation.review_backlog };
  if (mode === "shadow") return { action: "proceed", counts };
  const reason = input.operatorOverrideReason?.trim();
  if (!reason) return { action: "defer", counts };
  return { action: "proceed", counts, override: { step: "claim.drain_override", instance, reason, ...counts } };
}

function allocate(demands: Demand[], budget: number): number {
  demands.sort((a, b) => b.hoursToDrain - a.hoursToDrain);
  if (budget <= demands.length) {
    const firstByInstance = new Set(demands.map(({ allocation }) => allocation));
    const first = demands.filter(({ allocation }) => firstByInstance.delete(allocation));
    const priority = new Set(first);
    for (const { allocation, lane } of [...first, ...demands.filter(d => !priority.has(d))].slice(0, budget)) {
      allocation.shares[lane] = 1;
    }
    return 0;
  }
  // Pin quotas below one before applying largest remainder to the remaining budget.
  while (demands.length > 0) {
    const scale = demands[0]!.hoursToDrain;
    const total = demands.reduce((sum, d) => sum + d.hoursToDrain / scale, 0);
    const quotas = demands.map(d => ({ ...d, quota: (d.hoursToDrain / scale) / total * budget }));
    if (quotas.at(-1)!.quota < 1) {
      const { allocation, lane } = demands.pop()!;
      allocation.shares[lane] = 1;
      budget--;
      continue;
    }
    let remaining = budget;
    for (const { allocation, lane, quota } of quotas) {
      const share = Math.max(1, Math.floor(quota));
      allocation.shares[lane] = share;
      remaining -= share;
    }
    quotas.sort((a, b) => (b.quota % 1) - (a.quota % 1));
    for (const { allocation, lane } of quotas.slice(0, remaining)) allocation.shares[lane]++;
    return 0;
  }
  return budget;
}

export function computeFlowAllocation(input: {
  snapshots: readonly ObservedFlowSnapshot[];
  now: number;
  hostWorkerBudget: number;
  wipLimit: number;
  mode?: FlowAllocationMode;
}) {
  const instances: InstanceAllocation[] = [];
  const claimObservations: Array<[string, ClaimObservation]> = [];
  const ignored: string[] = [];
  const demand: Array<Omit<Demand, "hoursToDrain"> & { backlog: number; rate: number }> = [];
  const rates: Record<FlowLane, number[]> = { build: [], review: [], fix: [] };
  const ordered = [...input.snapshots].sort((a, b) => a.snapshot.instance.localeCompare(b.snapshot.instance));
  for (const { snapshot, passIntervalMs, inFlight, averageOccupiedLanes } of ordered) {
    const publishedAt = Date.parse(snapshot.publishedAt); // expiring-fixture: exempt -- freshness is 2x the measured pass interval, no fixed threshold; tests stamp from a fixed NOW.
    const age = input.now - publishedAt;
    if (!nonnegative(age) || !positive(passIntervalMs) || age > 2 * passIntervalMs) {
      ignored.push(snapshot.instance);
      continue;
    }
    const { perHour, p50LeadTimeMs, leadTimeSamples } = snapshot.merges;
    const target = positive(perHour) && nonnegative(p50LeadTimeMs) && leadTimeSamples > 0
      ? perHour * (p50LeadTimeMs / HOUR_MS) : input.wipLimit;
    const buildHeld = snapshot.open.total > target;
    const allocation: InstanceAllocation = { instance: snapshot.instance, shares: laneCounts(), in_flight: inFlight,
      open_pull_requests: snapshot.open.total, in_flight_target: target, build_held: buildHeld };
    instances.push(allocation);
    const { fleet, operator } = snapshot.stages;
    const backlogs = { build: buildHeld ? 0 : snapshot.runnableTasks ?? 0,
      review: fleet.awaiting_review + operator.awaiting_review, fix: fleet.failing + operator.failing };
    claimObservations.push([snapshot.instance, { published_at_ms: publishedAt,
      fresh_until_ms: publishedAt + 2 * passIntervalMs, review_backlog: backlogs.review }]);
    for (const lane of LANES) {
      const width = averageOccupiedLanes?.[lane];
      const laneHours = snapshot.completions.windowHours * (positive(width) ? width : 1);
      const rate = laneHours > 0 ? snapshot.completions[lane] / laneHours : 0;
      if (positive(rate)) rates[lane].push(rate);
      if (backlogs[lane] > 0) demand.push({ allocation, lane, backlog: backlogs[lane], rate });
    }
  }
  // A cold lane borrows an observed rate. If all lanes are cold, backlog counts alone set the proportions.
  const mean = (values: number[]) => values.reduce((sum, rate) => sum + rate, 0) / values.length;
  const commonRate = mean(Object.values(rates).flat()) || 1;
  const demands = demand.map(({ allocation, lane, backlog, rate }) => ({
    allocation, lane, hoursToDrain: backlog / (positive(rate) ? rate : mean(rates[lane]) || commonRate),
  }));
  const unallocated = allocate(demands, input.hostWorkerBudget);
  return { mode: input.mode ?? "shadow", host_worker_budget: input.hostWorkerBudget, instances, ignored_instances: ignored,
    unallocated, claim_observations: Object.fromEntries(claimObservations) };
}

/** Reserve live work first, then pending launches and finally unused desired capacity.
 * A plan cannot represent inherited live work above the host budget. */
export function preserveOccupiedFlowSlots(instances: InstanceAllocation[], running: ReadonlyMap<string, Record<FlowLane, number>>,
  hostWorkerBudget: number, wipLimit: number, pending: ReadonlyMap<string, Record<FlowLane, number>> = new Map()): boolean {
  let runningTotal = 0;
  for (const counts of running.values()) for (const lane of LANES) runningTotal += counts[lane];
  if (runningTotal > hostWorkerBudget) return false;

  const represented = new Set(instances.map(row => row.instance));
  for (const instance of new Set([...running.keys(), ...pending.keys()])) {
    if (represented.has(instance) || LANES.every(lane => (running.get(instance)?.[lane] ?? 0) + (pending.get(instance)?.[lane] ?? 0) === 0)) continue;
    instances.push({
      instance, shares: laneCounts(), in_flight: null, open_pull_requests: 0, in_flight_target: wipLimit, build_held: true,
    });
  }
  const lanes: Array<{ row: InstanceAllocation; lane: FlowLane; live: number; requested: number }> = [];
  let reserved = 0;
  for (const row of instances) {
    const live = running.get(row.instance);
    const starting = pending.get(row.instance);
    const local = LANES.map(lane => ({ row, lane, live: live?.[lane] ?? 0, requested: (live?.[lane] ?? 0) + (starting?.[lane] ?? 0) }));
    if (live !== undefined || starting !== undefined) {
      const counts = laneCounts();
      for (const { lane, requested } of local) counts[lane] = requested;
      row.in_flight = counts;
    }
    let increase = 0;
    for (const { lane, requested } of local) {
      increase += Math.max(0, requested - row.shares[lane]);
      row.shares[lane] = Math.max(row.shares[lane], requested);
    }
    // Move spare slots within each instance before taking idle capacity from its peers.
    local.sort((a, b) => (row.shares[b.lane] - b.requested) - (row.shares[a.lane] - a.requested));
    for (const { lane, requested } of local) {
      const move = Math.min(row.shares[lane] - requested, increase);
      row.shares[lane] -= move;
      increase -= move;
      reserved += row.shares[lane];
    }
    lanes.push(...local);
  }
  for (const floor of ["requested", "live"] as const) {
    const surplus = lanes.map(entry => ({ ...entry, free: entry.row.shares[entry.lane] - entry[floor] }));
    surplus.sort((a, b) => b.free - a.free);
    for (const { row, lane, free } of surplus) {
      if (reserved <= hostWorkerBudget) return true;
      const relinquished = Math.min(free, reserved - hostWorkerBudget);
      row.shares[lane] -= relinquished;
      reserved -= relinquished;
    }
  }
  return true;
}

/** The mode is an optional policy row, in the same value/origin form as sweep.laneGovernor.mode. */
export function readFlowAllocationMode(path = installPolicyPath()): { mode: FlowAllocationMode; policy_error?: string } {
  try {
    const block = (parseYaml(readFileSync(path, "utf8")) as { sweep?: { flowAllocation?: { mode?: unknown } } } | null)?.sweep?.flowAllocation;
    if (block === undefined) return { mode: "shadow" };
    const row = block?.mode as { value?: unknown; origin?: unknown } | undefined;
    if (row?.origin === "proposal" && (row.value === "shadow" || row.value === "enforce")) return { mode: row.value };
    throw new PolicyError("policy.yaml: 'sweep.flowAllocation.mode' must carry a shadow or enforce value and proposal origin.");
  } catch (error) {
    // A bad mode leaves the observation in shadow and the allocation row names the policy error.
    return { mode: "shadow", policy_error: String(error) };
  }
}

function parsedSnapshot(text: string, name: string): FlowSnapshot | undefined {
  const row = JSON.parse(text) as FlowSnapshot | null;
  if (row?.schema !== 1 || typeof row.instance !== "string" || !row.instance || flowSnapshotFileName(row.instance) !== name ||
    typeof row.publishedAt !== "string" || !Number.isFinite(Date.parse(row.publishedAt)) || row.open === null ||
    typeof row.open !== "object" || !nonnegative(row.open.total) ||
    (row.runnableTasks !== null && !nonnegative(row.runnableTasks)) || row.completions === null ||
    typeof row.completions !== "object" || !nonnegative(row.completions.windowHours) ||
    !LANES.every(lane => nonnegative(row.completions[lane])) || row.merges === null ||
    typeof row.merges !== "object" || !nonnegative(row.merges.leadTimeSamples)) return undefined;
  for (const owner of ["fleet", "operator"] as const) {
    if (row.stages === null || typeof row.stages !== "object" || row.stages[owner] === null ||
      typeof row.stages[owner] !== "object" || !nonnegative(row.stages[owner].awaiting_review) ||
      !nonnegative(row.stages[owner].failing)) return undefined;
  }
  return row;
}

const RESERVATION_LANE = new Map<WorkerClass, FlowLane>([["implement", "build"], ["review", "review"], ["fix", "fix"]]);

type ReviewReservation = { instance: string; flowClaimId?: string };

type OccupancyReading =
  | {
    occupied: Map<string, Record<FlowLane, number>>;
    registeredFlowClaims: ReadonlySet<string>;
    registeredReviews: ReadonlyMap<string, ReviewReservation>;
  }
  | { error?: string };

/** Read the reservation files without updating the memory admission reader's reset tracking. */
function readOccupiedLanes(dir: string): OccupancyReading {
  const identityPath = join(dir, ".ledger-id");
  try {
    const reservationFiles = () => readdirSync(dir, { withFileTypes: true }).filter(file => file.isFile() && file.name.endsWith(".json"));
    let identity: string;
    try {
      identity = readFileSync(identityPath, "utf8").trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && reservationFiles().length === 0 && !existsSync(identityPath)) return {};
      throw error;
    }
    if (!identity) return { error: "reservation ledger identity is empty" };
    const occupied = new Map<string, Record<FlowLane, number>>();
    const registeredFlowClaims = new Set<string>();
    const registeredReviews = new Map<string, ReviewReservation>();
    for (const file of reservationFiles()) {
      let raw: string;
      try {
        raw = readFileSync(join(dir, file.name), "utf8");
      } catch (error) {
        // A settled worker can be removed after the listing. It no longer holds a slot.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      const entry = JSON.parse(raw) as Partial<MemoryReservationEntry> | null;
      if (entry?.schema !== 1 || typeof entry.id !== "string" || `${entry.id}.json` !== file.name ||
        typeof entry.instance !== "string" || typeof entry.workerClass !== "string") {
        return { error: `unrecognized reservation entry ${file.name}` };
      }
      const lane = RESERVATION_LANE.get(entry.workerClass);
      if (!lane || entry.occupancyReleasedAt !== undefined) continue;
      const counts = occupied.get(entry.instance) ?? laneCounts();
      counts[lane]++;
      occupied.set(entry.instance, counts);
      if (typeof entry.flowClaimId === "string") registeredFlowClaims.add(entry.flowClaimId);
      if (lane === "review") registeredReviews.set(entry.id, { instance: entry.instance, flowClaimId: entry.flowClaimId });
    }
    return readFileSync(identityPath, "utf8").trim() === identity ? { occupied, registeredFlowClaims, registeredReviews }
      : { error: "reservation ledger identity changed during the scan" };
  } catch (error) {
    return { error: (error as NodeJS.ErrnoException).code ?? String(error) };
  }
}

interface Observation {
  publishedAt: number;
  passIntervalMs: number | undefined;
  occupancy?: { at: number; counts: Record<FlowLane, number> } | undefined;
  samples: Array<{ from: number; to: number; counts: Record<FlowLane, number> }>;
}

function sampleOccupiedLanes(observed: Observation, now: number, windowHours: number, inFlight: Record<FlowLane, number> | null) {
  const last = observed.occupancy;
  if (last && inFlight && now > last.at && now - last.at <= 2 * (observed.passIntervalMs ?? 0)) {
    observed.samples.push({ from: last.at, to: now, counts: last.counts });
  }
  observed.occupancy = inFlight ? { at: now, counts: inFlight } : undefined;
  const since = now - windowHours * HOUR_MS;
  observed.samples = observed.samples.filter(sample => sample.to > since);
  const totals = laneCounts();
  let coveredMs = 0;
  for (const { from, to, counts } of observed.samples) {
    const duration = to - Math.max(from, since);
    coveredMs += duration;
    for (const lane of LANES) totals[lane] += counts[lane] * duration;
  }
  if (coveredMs === 0) return undefined;
  for (const lane of LANES) totals[lane] /= coveredMs;
  return totals;
}

export interface FlowAllocationReading {
  snapshots: ObservedFlowSnapshot[];
  registeredFlowClaims?: ReadonlySet<string>;
  registeredReviews?: ReadonlyMap<string, ReviewReservation>;
  occupiedByInstance?: ReadonlyMap<string, Record<FlowLane, number>>;
  occupancy_read_error?: string;
  unreadable_snapshots: number;
  snapshot_read_error?: string;
}

/** Read the shared snapshots and sample occupied worker lanes, retaining only in-memory observation history. */
export function createFlowAllocationReader(options: { dir?: string } = {}): (now: number) => FlowAllocationReading {
  const prior = new Map<string, Observation>();
  return (now) => {
    const snapshots: ObservedFlowSnapshot[] = [];
    let unreadable_snapshots = 0;
    let hostDir: string;
    let dir: string;
    let files: string[];
    try {
      hostDir = options.dir ?? defaultMemoryLedgerLocation().dir;
      dir = join(hostDir, FLOW_SNAPSHOT_SUBDIR);
      files = readdirSync(dir).filter(name => name.endsWith(".json"));
    } catch (error) {
      // Distinguish a failed directory read from a readable directory with no snapshots yet.
      const reason = (error as NodeJS.ErrnoException)?.code ?? String(error);
      return { snapshots, unreadable_snapshots, snapshot_read_error: reason, occupancy_read_error: reason };
    }
    const occupancy = readOccupiedLanes(hostDir);
    const occupied = "occupied" in occupancy ? occupancy.occupied : undefined;
    const seen = new Set<string>();
    for (const name of files) {
      let snapshot: FlowSnapshot | undefined;
      try {
        snapshot = parsedSnapshot(readFileSync(join(dir, name), "utf8"), name);
      } catch (error) {
        void error; // A vanished or malformed file increments the same unreadable count as an invalid snapshot.
      }
      if (!snapshot) {
        unreadable_snapshots++;
        continue;
      }
      const instance = snapshot.instance;
      const publishedAt = Date.parse(snapshot.publishedAt); // expiring-fixture: exempt -- freshness is 2x the measured pass interval, no fixed threshold; tests stamp from a fixed NOW.
      const observed: Observation = prior.get(instance) ?? { publishedAt, passIntervalMs: undefined, samples: [] };
      if (publishedAt > observed.publishedAt && publishedAt <= now) {
        const interval = publishedAt - observed.publishedAt;
        // After a stale period, don't use the outage itself as the new pass cadence.
        observed.passIntervalMs = observed.passIntervalMs && interval > 2 * observed.passIntervalMs ? undefined : interval;
        observed.publishedAt = publishedAt;
      }
      if (publishedAt === observed.publishedAt && publishedAt <= now) {
        prior.set(instance, observed);
        seen.add(instance);
      }
      const inFlight = occupied ? occupied.get(instance) ?? laneCounts() : null;
      const passIntervalMs = publishedAt === observed.publishedAt ? observed.passIntervalMs : undefined;
      const fresh = publishedAt <= now && now - publishedAt <= 2 * (passIntervalMs ?? 0);
      const averageOccupiedLanes = sampleOccupiedLanes(observed, now, snapshot.completions.windowHours, fresh ? inFlight : null);
      snapshots.push({ snapshot, passIntervalMs, inFlight, ...(averageOccupiedLanes ? { averageOccupiedLanes } : {}) });
    }
    for (const instance of prior.keys()) if (!seen.has(instance)) prior.delete(instance);
    return { snapshots, unreadable_snapshots, ...("occupied" in occupancy ? {
      registeredFlowClaims: occupancy.registeredFlowClaims, registeredReviews: occupancy.registeredReviews,
      occupiedByInstance: occupancy.occupied,
    } : occupancy.error === undefined ? {} : { occupancy_read_error: occupancy.error }) };
  };
}
