import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config, WorkerProviderId } from "./config.js";
import { claudeAliasLeadOf, type Mount, type Mounts } from "./mounts.js";
import type { MountHeadroomArm, MountHeadroomCell } from "./mount-recommender.js";
import { systemClock, type Clock } from "./clock.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import { runRouted, type SpawnRequest, type SpawnResult } from "./spawn-helper.js";

export interface MountExplorationPolicy {
  kind: "bounded-fraction";
  fraction: number;
}

/**
 * PRIMARY CONTROL: at most this share of eligible implementation dispatches may ride an
 * exploratory arm. Bounded exploration supplies the variation `recommendMounts` needs without
 * silently rewriting the committed mounts table.
 */
export const MOUNT_EXPLORATION_POLICY: MountExplorationPolicy = {
  kind: "bounded-fraction",
  fraction: 0.05,
};

const EXCLUDED_LANES = new Set(["architect", "judge"]);

export type MountExplorationRefusalReason =
  | "excluded-risk"
  | "excluded-lane"
  | "missing-cell"
  | "unmatched-arms"
  | "on-policy-arm-missing"
  | "runner-up-unavailable"
  | "invalid-policy"
  | "outside-fraction";

export interface MountExplorationArm {
  armKey: string;
  provider: WorkerProviderId;
  servedModel: string;
  effort: string;
  n: number;
}

export interface MountExplorationDispatch {
  kind: "explore";
  policy: MountExplorationPolicy;
  cellKey: string;
  type: string;
  risk: string;
  taskClass: string;
  onPolicyArm: MountExplorationArm;
  exploredArm: MountExplorationArm;
  mount: Mount;
  sampleUnit: number;
  reason: "bounded-fraction-runner-up";
  codexModelPreference?: { capability: string; effort: string; model: string };
}

export interface MountExplorationRefusal {
  kind: "refusal";
  policy: MountExplorationPolicy;
  reason: MountExplorationRefusalReason;
  detail: string;
  cellKey?: string;
  exclusion?: "risk" | "lane";
}

export type MountExplorationDecision = MountExplorationDispatch | MountExplorationRefusal;

export interface ExploreMountInput {
  cells: readonly MountHeadroomCell[];
  mounts: Mounts;
  taskType: string;
  risk: string;
  taskClass: string;
  currentMount: Mount;
  runId: string;
  taskId?: string;
  enabledProviders: readonly WorkerProviderId[];
  policy?: MountExplorationPolicy;
  sampleUnit?: number;
}

interface ExpressedArm {
  arm: MountExplorationArm;
  mount: Mount;
  codexModelPreference?: { capability: string; effort: string; model: string };
}

function cellKeyOf(input: Pick<ExploreMountInput, "taskType" | "risk" | "taskClass">): string {
  return `${input.taskType}::${input.risk}::${input.taskClass}`;
}

function stableUnit(parts: readonly string[]): number {
  const hex = createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 13);
  return Number.parseInt(hex, 16) / 0x10000000000000;
}

function asWorkerProvider(value: string): WorkerProviderId | undefined {
  return value === "claude" || value === "codex" ? value : undefined;
}

/** W1-T18778: the draw that puts one run in the explored fraction, from the run and its cell alone, so it can be made before
 *  the cells are read. */
export function explorationSampleUnit(input: Pick<ExploreMountInput, "runId" | "taskId" | "taskType" | "risk" | "taskClass">): number {
  return stableUnit([input.runId, input.taskId ?? "", cellKeyOf(input)]);
}

/** Whether a run can explore at all. One that cannot never needs the cells, whose read unpacks the whole ledger history. */
function canExplore(input: Pick<ExploreMountInput, "runId" | "taskId" | "taskType" | "risk" | "taskClass">, policy: MountExplorationPolicy): boolean {
  return input.risk !== "high" && !EXCLUDED_LANES.has(input.taskType) && explorationSampleUnit(input) < policy.fraction;
}

function armSummary(arm: MountHeadroomArm): MountExplorationArm | undefined {
  const provider = asWorkerProvider(arm.provider);
  if (!provider) return undefined;
  return { armKey: arm.armKey, provider, servedModel: arm.servedModel, effort: arm.effort, n: arm.n };
}

function capabilityForClaudeModel(mounts: Mounts, model: string): string | undefined {
  return mounts.capabilities?.claude[model];
}

function claudeCandidatesFor(mounts: Mounts, capability: string | undefined): readonly string[] {
  if (!capability) return [];
  return mounts.capabilities?.claudeCandidates?.[capability] ?? [];
}

function codexCapabilityForArm(mounts: Mounts, arm: MountExplorationArm): string | undefined {
  const codex = mounts.capabilities?.codex;
  if (!codex) return undefined;
  return Object.entries(codex).find(([, byEffort]) => byEffort[arm.effort]?.includes(arm.servedModel))?.[0];
}

function armMatchesCurrentMount(mounts: Mounts, arm: MountExplorationArm, currentMount: Mount): boolean {
  if (arm.effort !== currentMount.effort) return false;
  const capability = capabilityForClaudeModel(mounts, currentMount.model);
  if (arm.provider === "claude") {
    return arm.servedModel === currentMount.model || claudeCandidatesFor(mounts, capability).includes(arm.servedModel);
  }
  return mounts.capabilities?.codex[capability ?? ""]?.[currentMount.effort]?.includes(arm.servedModel) ?? false;
}

/**
 * Exploration never explores UP (operator ruling 2026-09-22: Opus and Sol only for work the lower
 * tier could not do). Step-up attempts ride the same lane, so their served models appear as arms.
 */
function atOrBelowCurrentMount(mounts: Mounts, currentMount: Mount, model: string): boolean {
  const tier = mounts.tiers[model];
  const currentTier = mounts.tiers[currentMount.model];
  const ladder = mounts.capabilities?.ladder ?? {};
  const capability = capabilityForClaudeModel(mounts, model);
  const rank = ladder[capability ?? ""];
  const currentRank = ladder[capabilityForClaudeModel(mounts, currentMount.model) ?? ""];
  if (tier === undefined) {
    // Concrete provider candidates need not be mount aliases in `tiers`; their declared capability bounds them.
    return claudeCandidatesFor(mounts, capability).includes(model)
      && rank !== undefined && currentRank !== undefined && rank <= currentRank;
  }
  if (currentTier === undefined || tier > currentTier) return false;
  return rank === undefined || currentRank === undefined || rank <= currentRank;
}

function expressArm(mounts: Mounts, currentMount: Mount, arm: MountExplorationArm): ExpressedArm | undefined {
  if (arm.provider === "claude") {
    if (!atOrBelowCurrentMount(mounts, currentMount, arm.servedModel)) return undefined;
    return { arm, mount: { ...currentMount, model: arm.servedModel, effort: arm.effort } };
  }
  const capability = codexCapabilityForArm(mounts, arm);
  const requestedModel = claudeAliasLeadOf(mounts.capabilities, capability);
  if (!capability || !requestedModel) return undefined;
  if (!atOrBelowCurrentMount(mounts, currentMount, requestedModel)) return undefined;
  return {
    arm,
    mount: { ...currentMount, model: requestedModel, effort: arm.effort },
    codexModelPreference: { capability, effort: arm.effort, model: arm.servedModel },
  };
}

function bySampleThenKey(a: MountExplorationArm, b: MountExplorationArm): number {
  return b.n - a.n || (a.armKey < b.armKey ? -1 : a.armKey > b.armKey ? 1 : 0);
}

function refuse(
  policy: MountExplorationPolicy,
  reason: MountExplorationRefusalReason,
  detail: string,
  extra: Pick<MountExplorationRefusal, "cellKey" | "exclusion"> = {},
): MountExplorationRefusal {
  return { kind: "refusal", policy, reason, detail, ...extra };
}

export function exploreMount(input: ExploreMountInput): MountExplorationDecision {
  const policy = input.policy ?? MOUNT_EXPLORATION_POLICY;
  if (!(policy.fraction > 0 && policy.fraction <= 1)) {
    return refuse(policy, "invalid-policy", `mount exploration policy fraction must be > 0 and <= 1, got ${policy.fraction}.`);
  }
  if (input.risk === "high") {
    return refuse(policy, "excluded-risk", "risk:high cells are excluded from mount exploration.", { exclusion: "risk" });
  }
  if (EXCLUDED_LANES.has(input.taskType)) {
    return refuse(policy, "excluded-lane", `${input.taskType} lanes are excluded from mount exploration.`, {
      exclusion: "lane",
    });
  }

  const cellKey = cellKeyOf(input);
  const cell = input.cells.find((candidate) => candidate.cellKey === cellKey);
  if (!cell) return refuse(policy, "missing-cell", `no mount-headroom cell exists for ${cellKey}.`, { cellKey });
  const enabled = new Set(input.enabledProviders);
  const arms = cell.arms
    .map(armSummary)
    .filter((arm): arm is MountExplorationArm => arm !== undefined && enabled.has(arm.provider));
  if (arms.length < 2) {
    return refuse(policy, "unmatched-arms", `cell ${cellKey} has fewer than two enabled provider arms to explore.`, {
      cellKey,
    });
  }

  const onPolicyArm = arms
    .filter((arm) => armMatchesCurrentMount(input.mounts, arm, input.currentMount))
    .sort(bySampleThenKey)[0];
  if (!onPolicyArm) {
    return refuse(policy, "on-policy-arm-missing", `cell ${cellKey} has no arm matching the current mount.`, { cellKey });
  }

  const runnerUp = arms
    .filter((arm) => arm.armKey !== onPolicyArm.armKey)
    .sort(bySampleThenKey)
    .map((arm) => expressArm(input.mounts, input.currentMount, arm))
    .find((candidate): candidate is ExpressedArm => candidate !== undefined);
  if (!runnerUp) {
    return refuse(policy, "runner-up-unavailable", `cell ${cellKey} has no runner-up arm expressible as spawn knobs.`, {
      cellKey,
    });
  }

  const sample = input.sampleUnit ?? explorationSampleUnit(input);
  if (!(sample >= 0 && sample < policy.fraction)) {
    return refuse(
      policy,
      "outside-fraction",
      `cell ${cellKey} sampled ${sample.toFixed(6)}, outside the declared ${policy.fraction} exploration fraction.`,
      { cellKey },
    );
  }

  return {
    kind: "explore",
    policy,
    cellKey,
    type: cell.type,
    risk: cell.risk,
    taskClass: cell.taskClass,
    onPolicyArm,
    exploredArm: runnerUp.arm,
    mount: runnerUp.mount,
    sampleUnit: sample,
    reason: "bounded-fraction-runner-up",
    ...(runnerUp.codexModelPreference ? { codexModelPreference: runnerUp.codexModelPreference } : {}),
  };
}

export function mountExplorationLedgerFields(decision: MountExplorationDispatch): Record<string, unknown> {
  return {
    cell: decision.cellKey,
    task_type: decision.type,
    risk: decision.risk,
    task_class: decision.taskClass,
    on_policy_arm: decision.onPolicyArm.armKey,
    explored_arm: decision.exploredArm.armKey,
    on_policy: {
      provider: decision.onPolicyArm.provider,
      served_model: decision.onPolicyArm.servedModel,
      effort: decision.onPolicyArm.effort,
      n: decision.onPolicyArm.n,
    },
    explored: {
      provider: decision.exploredArm.provider,
      served_model: decision.exploredArm.servedModel,
      effort: decision.exploredArm.effort,
      n: decision.exploredArm.n,
    },
    sample_unit: decision.sampleUnit,
    reason: decision.reason,
    policy: decision.policy,
  };
}

export function configForMountExploration(config: Config, decision: MountExplorationDispatch): Config {
  return {
    ...config,
    workerProviders: {
      ...config.workerProviders,
      enabled: [decision.exploredArm.provider],
      ...(decision.exploredArm.provider === "codex" ? { codexModel: decision.exploredArm.servedModel } : {}),
    },
  };
}

// ── WIRING: the seam between `runTask` and the decision above ────────────────────────────────────
//
// This block used to sit inline in `runTask`, and two of its arms were unreachable from any test.
// `runId` there is the task id joined to the spawn's epoch-millis stamp, and the sampler hashes it,
// so which dispatches explore
// is a function of the wall clock: a harness CANNOT steer `runTask` onto the explore arm without
// becoming time-dependent, and a time-dependent test of a 5%-sampled path is a flake generator. The
// arm that matters most — the one that actually redirects the spawn — was therefore the one nothing
// could cover, and the catch arm that makes this whole rung non-fatal was never exercised either.
//
// Seaming it fixes both: the cell source (a dynamic import of `scripts/mount-headroom-sweep.mjs`)
// and the mounts table become injectable, so the explore arm and the failure arm are each reachable
// by passing a fake, while `runTask` keeps the real ones.

/** A sweep child that did not hand back cells: `reason` names how, so the rung's refusal says why. */
export class MountSweepChildError extends RmdError {
  constructor(readonly reason: "sweep_child_spawn_failed" | "sweep_child_timed_out" | "sweep_child_exit" | "sweep_child_unparseable",
    detail: string) {
    super("child_process", GENERIC_EXIT_CODE, `${reason}: ${detail}`, { reason });
    this.name = "MountSweepChildError";
  }
}

/** Where the sweep child's measured durations live, beside the rung's cadence marker. */
export function mountSweepTimingPath(stateDir: string): string {
  return join(stateDir, "mount-headroom-sweep-timing.json");
}

function readSweepDurations(stateDir: string): number[] {
  try {
    const parsed = JSON.parse(readFileSync(mountSweepTimingPath(stateDir), "utf8")) as { durationsMs?: unknown };
    return Array.isArray(parsed.durationsMs) ? parsed.durationsMs.filter((v): v is number => typeof v === "number" && v > 0) : [];
  } catch {
    return []; // Reason: no measurement yet (first sweep, or an unreadable file) reads as none; the default budget applies.
  }
}

function recordSweepDuration(stateDir: string, ms: number): void {
  try {
    const durationsMs = [...readSweepDurations(stateDir), Math.round(ms)].slice(-7);
    mkdirSync(stateDir, { recursive: true });
    const path = mountSweepTimingPath(stateDir);
    writeFileSync(`${path}.tmp`, `${JSON.stringify({ durationsMs })}\n`);
    renameSync(`${path}.tmp`, path);
  } catch {
    // Reason: the timing record only sizes the next budget; failing to write it leaves the next sweep on the default.
  }
}

/**
 * The sweep child's budget, read from the sweeps it measured: four times the slowest of the last seven, and never
 * under five minutes. With nothing measured it is thirty minutes: tonight's in-process sweep held the loop 492 s,
 * and a child reading the same corpus off the loop takes no longer.
 */
export function mountSweepTimeoutMs(stateDir: string): number {
  const measured = readSweepDurations(stateDir);
  if (measured.length === 0) return 30 * 60_000;
  return Math.max(4 * Math.max(...measured), 5 * 60_000);
}

/**
 * W1-T14922: the observed per-cell arm population, read by the headroom sweep script in a CHILD process. Its
 * `--json` mode prints the same report `buildMountHeadroomSweep` returns. Run in the daemon, that script reads and
 * gunzips every rotated ledger synchronously, so an in-process import held the event loop for minutes (a 492 s
 * stall on 2026-11-26); a child does the same read while the loop stays free. The child runs through the routed
 * spawn with the tsx loader, because the script imports src/*.ts. A child that fails, overruns its measured
 * budget or prints anything but the report throws a {@link MountSweepChildError} naming how.
 */
export async function loadMountHeadroomCells(
  repoRoot: string,
  stateDir: string,
  opts: { run?: (request: SpawnRequest) => Promise<SpawnResult>; clock?: Clock } = {},
): Promise<MountHeadroomCell[]> {
  const run = opts.run ?? runRouted;
  const clock = opts.clock ?? systemClock;
  const began = clock.now();
  const result = await run({
    file: process.execPath,
    args: ["--import", "tsx", join(repoRoot, "scripts", "mount-headroom-sweep.mjs"), "--state-dir", stateDir, "--json"],
    cwd: repoRoot,
    timeoutMs: mountSweepTimeoutMs(stateDir),
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.timedOut) throw new MountSweepChildError("sweep_child_timed_out", result.stderr.slice(-500));
  if (result.exitCode === null && result.signal === null) {
    throw new MountSweepChildError("sweep_child_spawn_failed", result.error ?? result.stderr.slice(-500));
  }
  if (result.exitCode !== 0) {
    throw new MountSweepChildError("sweep_child_exit", `exit ${result.exitCode ?? result.signal}: ${result.stderr.slice(-500)}`);
  }
  let report: unknown;
  try {
    report = JSON.parse(result.stdout);
  } catch (error) {
    throw new MountSweepChildError("sweep_child_unparseable", String((error as Error).message ?? error));
  }
  const cells = (report as { cells?: unknown } | null)?.cells;
  if (!Array.isArray(cells)) throw new MountSweepChildError("sweep_child_unparseable", "the report has no cells array");
  recordSweepDuration(stateDir, clock.now() - began);
  return cells as MountHeadroomCell[];
}

/** W1-T17188: the refusals that mean a drawn run's cell cannot be compared. Only these are ledgered; an exclusion or a draw outside the fraction stays quiet. */
const UNCOMPARABLE_CELL_REASONS: ReadonlySet<MountExplorationRefusalReason> = new Set([
  "missing-cell",
  "unmatched-arms",
  "on-policy-arm-missing",
  "runner-up-unavailable",
]);

export interface MountExplorationWiringInput {
  taskType: string;
  risk: string;
  taskClass: string;
  currentMount: Mount;
  config: Config;
  runId: string;
  taskId: string;
  enabledProviders: WorkerProviderId[];
}

/**
 * Resolve the mount and config the implement spawn should ride.
 *
 * NEVER THROWS. Exploration is an optional measurement rung: if the sweep cannot be read, the
 * mounts table will not load, or the sampler itself faults, the run proceeds on its ON-POLICY mount
 * rather than failing. A rung that can take the dispatch down with it is worse than no rung, so the
 * failure is ledgered (`mount.exploration.error`) and swallowed — silence here would be the real
 * defect, which is why the catch logs rather than merely returning.
 */
export async function resolveMountExplorationDispatch(
  input: MountExplorationWiringInput,
  // DECLARED INLINE, NOT AS A NAMED `*Deps` INTERFACE. `test/deps-interface-census.test.ts` holds a
  // one-way ratchet on how many named `*Deps` shapes exist under src/, because a NAMED shape is the
  // one that gets imported, widened and copied into the next rung — which is the proliferation it
  // exists to stop. These three seams are consumed by exactly one caller and exported to nobody, so
  // an inline type keeps the injection (the whole reason the arms below are testable) without adding
  // to that population. Reusing an existing seam was considered first: DaemonDeps, DrainDeps and the
  // sweep's shapes are each specific to their own rung and carry none of these three.
  deps: {
    /** The observed per-cell arm population. Injected because the real one is a dynamic import. */
    loadCells: () => Promise<MountHeadroomCell[]>;
    loadMountsTable: () => Mounts;
    log: (step: string, fields: Record<string, unknown>) => void;
  },
): Promise<{ mount: Mount; config: Config }> {
  try {
    // Most runs are outside the sample or excluded by policy, so the draw comes before the read: on 2026-12-24 the read took
    // a median of 117 s and every low- and medium-risk build waited for it. `exploreMount` still decides on its own.
    if (!canExplore(input, MOUNT_EXPLORATION_POLICY)) return { mount: input.currentMount, config: input.config };
    const cells = await deps.loadCells();
    const exploration = exploreMount({
      cells,
      mounts: deps.loadMountsTable(),
      taskType: input.taskType,
      risk: input.risk,
      taskClass: input.taskClass,
      currentMount: input.currentMount,
      runId: input.runId,
      taskId: input.taskId,
      enabledProviders: input.enabledProviders,
    });
    if (exploration.kind === "explore") {
      deps.log("mount.exploration", { run_id: input.runId, ...mountExplorationLedgerFields(exploration) });
      return { mount: exploration.mount, config: configForMountExploration(input.config, exploration) };
    }
    if (UNCOMPARABLE_CELL_REASONS.has(exploration.reason)) {
      deps.log("mount.exploration.refused", {
        run_id: input.runId,
        reason: exploration.reason,
        cell: exploration.cellKey,
        risk: input.risk,
        class: input.taskClass,
      });
    }
    return { mount: input.currentMount, config: input.config };
  } catch (error) {
    deps.log("mount.exploration.error", { reason: String((error as Error)?.message ?? error) });
    return { mount: input.currentMount, config: input.config };
  }
}
