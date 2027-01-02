import { execFileRouted } from "./spawn-helper.js";
/**
 * lib/deployer.ts — the out-of-process deploy supervisor's decision core. The daemon cannot
 * cleanly self-restart, so a separate job fast-forwards its checkout and kickstarts it.
 *
 * INVARIANT — HUMAN-GATED BY DEFAULT, EXCEPT A PUBLISHED IMAGE: deploy only when the operator
 * marker is set (`rmd deploy`) and the install is behind origin/main; deploy-on-every-merge is the
 * opt-in {@link TriggerInputs.autoMode}. The watchdog tick recycles published image drift itself
 * (operator ruling 2026-09-22; state/DEPLOY_IMAGE_MANUAL opts out).
 * INVARIANT — IDLE-GATED RESTART: the pull is safe anytime; the kickstart, which SIGKILLs a
 * mid-task worker, runs only at a verified idle gap re-checked just before it fires.
 * INVARIANT — HEALTH-CHECK + ROLLBACK: an unhealthy boot rolls back to a known-good sha and
 * alerts, so a bad merge leaves "last-good daemon + alert", never a restart storm.
 * INVARIANT — THE RESTART SEAM ADAPTS TO ITS HOST (W1-T3200): {@link selectRestartBackend} picks
 * a {@link RestartBackend} by probed capability (launchctl, else `deploy/recycle-container.sh`);
 * a host with neither refuses loudly.
 *
 * Every side effect is injected via {@link DeployDeps}; the real restart is also gated by `dryRun`.
 */
// Why: design rationale and measured incidents — docs/forensics/deployer.md#file-header

import { resolveRepoLayout } from "./repo-layout.js";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { writeAtomic } from "./fs-race-safe.js";
import { basename, isAbsolute, join } from "node:path";
import { stopDetail } from "./fleet-control.js";
import { appendLedger } from "./ledger.js";
import { createHash } from "node:crypto";
import { fixedClock } from "./clock.js";
import { InstanceRegistryRuntimeError, runtimeInstanceRegistryPrivateFile, runtimeInstanceRegistryText,
  runtimeInstanceRegistryInstanceName, assertInstanceRegistryRuntimeCurrent, trustedInstanceRegistryLaunchPacket } from "./instance-registry-selection.js";
import { createSelectedRegistryObserver, observeSelectedRegistry, selectedRegistryObserverInContext,
  selectedRegistryLaunchEnv, type SelectedRegistryConsumerOptions } from "./selected-registry-consumers.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import {
  DEPLOY_RESTART_PRESSURE_STEP,
  DEPLOY_RESTART_RATE_CEILING_MS,
  DEPLOY_RESTART_RATE_LIMITED_STEP,
  DEPLOY_RESTART_SCORE_THRESHOLD,
  IMAGE_BAKED_PATHS,
  accumulateDeployRestartPressure,
  imageBakedPathsForRole,
  judgeDeployWorth,
  resetDeployRestartPressure,
  type DeployRestartPressureState,
  type DeployWorthChange,
  type DeployWorthJudge,
  type RecordedDeployRestartThreshold,
} from "./deploy-judge.js";

type DeploySteps<R> = Generator<() => unknown, R, unknown>;
function* deployStep<T>(effect: () => T | Promise<T>): DeploySteps<T> {
  return (yield effect) as T;
}

function driveDeploySteps<R>(steps: DeploySteps<R>): R;
function driveDeploySteps<R>(steps: DeploySteps<R>, async: boolean): R | Promise<R>;
function driveDeploySteps<R>(steps: DeploySteps<R>, async = false): R | Promise<R> {
  const advance = (next: IteratorResult<() => unknown, R>): R | Promise<R> => {
    while (!next.done) {
      let value: unknown;
      try { value = next.value(); }
      catch (error) { next = steps.throw(error); continue; }
      if (async) return Promise.resolve(value).then(
        result => advance(steps.next(result)), error => advance(steps.throw(error)),
      );
      next = steps.next(value);
    }
    return next.value;
  };
  return async ? Promise.resolve().then(() => advance(steps.next())) : advance(steps.next());
}

// ── Pure decisions ─────────────────────────────────────────────────────────────

export interface TriggerInputs {
  /** state/DEPLOY_REQUESTED present (an operator asked for a deploy). */
  markerPresent: boolean;
  /** Explicit opt-in to deploy on ANY new main without a per-deploy marker. */
  autoMode: boolean;
  /** Auto-mode restart pressure over the pending mounted-code changes; omitted keeps the old behavior. */
  autoRestartPressure?: { restart: boolean; reason: string; total: number; threshold: number };
  /** The install's current HEAD sha. */
  installHead: string;
  /** origin/main's sha after a fetch. */
  originMain: string;
  /** Auto mode only: the last HEAD whose deploy FAILED, never auto-retried (a marker always retries). */
  lastFailedHead?: string;
  /** Why that head failed, so the skip line names the real cause (docs/forensics/deployer.md#triggerinputslastfailedkind).
   *  Undefined for older records. */
  lastFailedKind?: DeployFailureKind;
  /** Actual daemon liveness, `undefined` when not observed; only an explicit `false` triggers a liveness restart. */
  daemonAlive?: boolean;
  /** Is a STOP marker set? `undefined` reads as PRESENT (fail-safe): a halted fleet never restarts into its refusal. */
  stopPresent?: boolean;
  /** The sha the daemon process booted on, captured at its boot, since the checkout always matches
   *  (see {@link decideDeployTrigger}). `undefined` for a daemon that booted before this field. */
  runningHead?: string;
  /** W1-T3240: how many BAKED-PATH commits the running IMAGE predates ({@link bakedPathCommitsBehind}).
   *  The other three heads are read off the bind-mounted checkout, so all can agree while the image is
   *  months old (2026-09-09: a published `core.bare` repair was not running). `undefined` is UNKNOWN,
   *  never zero (the image sha is unreadable when the container is down) and changes no decision. */
  imageBakedCommitsBehind?: number;
  /** W1-T3245: the watchdog's RECYCLE question: image drift only, since the freshness restart owns mount staleness. */
  imageDriftOnly?: boolean;
  /** W1-T4267: expected-versus-live Docker limits from the watchdog tick; undefined is UNKNOWN, never drift. */
  resourcePolicyDrift?: ResourcePolicyDrift[];
  mountPlanDrift?: MountPlanDrift[]; // W1-T6110: scratch binds read by the tick; undefined is UNKNOWN
  /** W1-T19456: launch settings main changed since the running container was created; undefined is UNKNOWN, never drift. */
  launchDrift?: readonly string[];
  /** Is the image for the newest image-input commit published? `undefined` is UNKNOWN and never recycles. */
  imagePublished?: boolean;
  /** The newest commit on origin/main touching {@link IMAGE_BAKED_PATHS}, named in the reason. */
  newestBakedSha?: string;
  /** state/DEPLOY_IMAGE_MANUAL present: the operator put image recycles back behind `rmd deploy`. */
  imageRecycleManual?: boolean;
  /** When the last recorded deploy failure happened; an automatic image recycle waits an hour after one. */
  lastFailedAtMs?: number;
  /** The decision's clock, for the failure back-off above. */
  nowMs?: number;
  /** W1-T8138: the last failure was a drain refusal; the recycle then waits on its named blockers, not the hour. */
  drainRefusal?: DrainRefusalState;
}

export interface ResourcePolicyDrift {
  /** cgroup memory.high in bytes, carried as the {@link MEMORY_HIGH_ANNOTATION} annotation (deploy/resource-policy.sh). */
  field: "Memory" | "MemorySwap" | "CpuShares" | "MemoryReservation" | "MemoryHigh";
  expected: number;
  actual: number;
}

/** The OCI annotation runc's systemd driver turns into the scope's MemoryHigh (cgroup memory.high). */
export const MEMORY_HIGH_ANNOTATION = "org.systemd.property.MemoryHigh";

const POLICY_FIELD_BY_FLAG = {
  memory: "Memory",
  "memory-swap": "MemorySwap",
  "cpu-shares": "CpuShares",
  "memory-reservation": "MemoryReservation",
} as const;

/** The line readResourcePolicyDrift adds when deploy/memory-high-tuner.sh learned a memory.high: the policy's floor in bytes. */
export const LEARNED_MEMORY_HIGH_FLOOR = "learned-memory-high-floor=";

/** W1-T18693: the line readResourcePolicyDrift adds for serve: the memory.high its cgroup holds now, in bytes. */
export const LIVE_MEMORY_HIGH = "live-memory-high=";

/** W1-T4267: the policy's `docker run` flags (one per line) against `docker inspect`'s HostConfig
 *  JSON. An omitted flag expects Docker's 0; unparseable JSON or a non-numeric field is UNKNOWN.
 *
 *  memory.high has a second owner: once deploy/memory-high-tuner.sh learned a value (a
 *  {@link LEARNED_MEMORY_HIGH_FLOOR} line) it sets the live value, so any annotation at or above the
 *  policy's floor is current; otherwise each tuner step would recycle back to policy. W1-T18693: an
 *  annotation below a grown policy is also current while {@link LIVE_MEMORY_HIGH} reads at or above it. */
export function resourcePolicyDriftFrom(expectedArgs: string, hostConfigJson: string): ResourcePolicyDrift[] | undefined {
  const expected: Record<ResourcePolicyDrift["field"], number> = { Memory: 0, MemorySwap: 0, CpuShares: 0, MemoryReservation: 0, MemoryHigh: 0 };
  const highArg = `--annotation=${MEMORY_HIGH_ANNOTATION}=uint64 `;
  let learnedFloor: number | undefined;
  let liveHigh: number | undefined;
  for (const arg of expectedArgs.split("\n")) {
    const m = /^--(memory|memory-swap|cpu-shares|memory-reservation)=(\d+)(m?)$/.exec(arg.trim());
    if (m) expected[POLICY_FIELD_BY_FLAG[m[1] as keyof typeof POLICY_FIELD_BY_FLAG]] = Number(m[2]) * (m[3] ? 1024 * 1024 : 1);
    if (arg.trim().startsWith(highArg) && /^\d+$/.test(arg.trim().slice(highArg.length))) expected.MemoryHigh = Number(arg.trim().slice(highArg.length));
    const floor = arg.trim().startsWith(LEARNED_MEMORY_HIGH_FLOOR) ? arg.trim().slice(LEARNED_MEMORY_HIGH_FLOOR.length) : "";
    if (/^\d+$/.test(floor) && Number(floor) > 0) learnedFloor = Number(floor);
    const live = arg.trim().startsWith(LIVE_MEMORY_HIGH) ? arg.trim().slice(LIVE_MEMORY_HIGH.length) : "";
    if (/^\d+$/.test(live)) liveHigh = Number(live);
  }
  let hostConfig: Record<string, unknown>;
  try {
    hostConfig = JSON.parse(hostConfigJson) as Record<string, unknown>;
  } catch {
    return undefined; // not a HostConfig at all — UNKNOWN, the same no-storm rule as a failed inspect
  }
  const drift: ResourcePolicyDrift[] = [];
  for (const field of Object.values(POLICY_FIELD_BY_FLAG)) {
    const actual = hostConfig?.[field];
    if (typeof actual !== "number") return undefined;
    if (actual !== expected[field]) drift.push({ field, expected: expected[field], actual });
  }
  // memory.high: null annotations (a container older than the budget) are a real 0; another shape is UNKNOWN.
  const annotations = hostConfig?.Annotations;
  if (annotations !== undefined && annotations !== null && typeof annotations !== "object") return undefined;
  const raw = (annotations as Record<string, unknown> | null | undefined)?.[MEMORY_HIGH_ANNOTATION];
  let actualHigh = 0;
  if (raw !== undefined) {
    const m = typeof raw === "string" ? /^uint64 (\d+)$/.exec(raw) : null;
    if (!m) return undefined;
    actualHigh = Number(m[1]);
  }
  const learnedCurrent = learnedFloor !== undefined && expected.MemoryHigh > 0 && actualHigh >= Math.min(learnedFloor, expected.MemoryHigh);
  const grownLive = liveHigh !== undefined && actualHigh > 0 && actualHigh < expected.MemoryHigh
    && liveHigh >= Math.min(learnedFloor ?? expected.MemoryHigh, expected.MemoryHigh);
  if (actualHigh !== expected.MemoryHigh && !learnedCurrent && !grownLive) drift.push({ field: "MemoryHigh", expected: expected.MemoryHigh, actual: actualHigh });
  return drift;
}

/** W1-T4267: compare `role`'s policy from deploy/resource-policy.sh with `container`'s live HostConfig.
 *  Any failure is UNKNOWN (`undefined`). */
export function readResourcePolicyDrift(
  exec: (cmd: string, args: string[]) => string,
  installPath: string,
  role: "serve" | "build",
  container: string,
  stateRoot?: string, // config.root: where the tuner records a learned memory.high (state/memory-high-tuned-*.json)
): ResourcePolicyDrift[] | undefined {
  try {
    const expectedArgs = exec("env", [
      `rmd_policy_file=${join(installPath, "deploy", "resource-policy.sh")}`,
      `rmd_policy_role=${role}`,
      `rmd_policy_container=${container}`,
      `rmd_policy_state_root=${stateRoot ?? ""}`,
      "bash", "-c",
      'STATE_DIR="$rmd_policy_state_root"; source "$rmd_policy_file" || exit 2; ' +
        'if [ "$rmd_policy_role" = serve ]; then resource_policy_serve_args; a=("${RESOURCE_POLICY_SERVE_ARGS[@]}"); ' +
        'else resource_policy_build_args "$rmd_policy_container"; a=("${RESOURCE_POLICY_BUILD_ARGS[@]}"); fi; printf "%s\\n" "${a[@]}"; ' +
        `if [ -n "\${RP_HIGH_LEARNED:-}" ] && [ -n "\${RP_HIGH_POLICY:-}" ]; then printf '${LEARNED_MEMORY_HIGH_FLOOR}%s\\n' "$((RP_HIGH_POLICY * 1024 * 1024))"; fi; ` +
        `if [ "$rmd_policy_role" = serve ] && live="$(resource_policy_live_high "$rmd_policy_container")"; then printf '${LIVE_MEMORY_HIGH}%s\\n' "$live"; fi`,
    ]);
    return resourcePolicyDriftFrom(expectedArgs, exec("docker", ["inspect", container, "--format", "{{json .HostConfig}}"]));
  } catch {
    return undefined; // no policy file, no bash, or no such container — never a recycle trigger
  }
}

const LIVE_POLICY_FLAGS = {
  Memory: "memory", MemorySwap: "memory-swap", CpuShares: "cpu-shares", MemoryReservation: "memory-reservation",
} as const;
type LivePolicyField = keyof typeof LIVE_POLICY_FLAGS;

/** W1-T13981: whether every drift is a limit already set that only rises, which `docker update` gives a running container.
 *  memory.high is an annotation and needs a new container. Memory-swap counts memory too, so it must rise by at least as
 *  much as memory does, or the container's swap allowance would shrink. */
export function resourcePolicyOnlyRises(drift: readonly ResourcePolicyDrift[]): boolean {
  const rise = (field: LivePolicyField): number => drift.filter((d) => d.field === field).reduce((sum, d) => sum + d.expected - d.actual, 0);
  return drift.length > 0 && drift.every(({ field, expected, actual }) => field !== "MemoryHigh" && actual > 0 && expected > actual)
    && rise("MemorySwap") >= rise("Memory");
}

/** W1-T13981: raise `container`'s limits to `drift`'s expected values without a new container. Docker keeps the values in
 *  its HostConfig, so they hold after a restart. Every raised field is read back there, and memory.max and memory.swap.max
 *  from the live cgroup; a difference throws and names the field, and the caller recycles as before. */
export function applyResourcePolicyLive(
  exec: (cmd: string, args: string[]) => string, installPath: string, container: string, drift: readonly ResourcePolicyDrift[],
): void {
  const read = (): Record<LivePolicyField, number> =>
    JSON.parse(exec("docker", ["inspect", container, "--format", "{{json .HostConfig}}"])) as Record<LivePolicyField, number>;
  const want = read();
  for (const { field, expected } of drift) if (field !== "MemoryHigh") want[field] = expected;
  const raised = new Set(drift.map((d) => d.field));
  // Docker refuses a memory limit above the stored memory-swap, so the pair always goes together.
  if (raised.has("Memory") || raised.has("MemorySwap")) raised.add("Memory").add("MemorySwap");
  const fields = (Object.keys(LIVE_POLICY_FLAGS) as LivePolicyField[]).filter((field) => raised.has(field));
  exec("docker", ["update", ...fields.map((field) => `--${LIVE_POLICY_FLAGS[field]}=${want[field]}`), container]);
  const stored = read();
  for (const field of fields) {
    if (stored[field] !== want[field]) throw new Error(`${field} reads ${stored[field]} after the update, not ${want[field]}`);
  }
  if (!raised.has("Memory")) return;
  const live = exec("env", [
    `rmd_tuner_file=${join(installPath, "deploy", "memory-high-tuner.sh")}`, `rmd_policy_container=${container}`, "bash", "-c",
    'source "$rmd_tuner_file" && cg="$(mht_cgroup_dir "$(docker inspect --format "{{.Id}}" "$rmd_policy_container")")" && cat "$cg/memory.max" "$cg/memory.swap.max"',
  ]).trim().split(/\s+/);
  const limits = [["memory.max", want.Memory], ["memory.swap.max", want.MemorySwap - want.Memory]] as const;
  limits.forEach(([file, bytes], n) => {
    if (live[n] !== String(bytes)) throw new Error(`${file} reads ${live[n] ?? "nothing"} after the update, not ${bytes}`);
  });
}

export interface MountPlanDrift {
  target: string; // a bind's container path, or `env <NAME>`
  expected: string;
  actual: string | undefined; // undefined: the container has no such bind or variable
}

export function mountPlanDriftFrom(planText: string, inspectJson: string): MountPlanDrift[] | undefined {
  const binds: [string, string][] = [];
  const env: [string, string][] = [];
  for (const line of planText.split("\n")) {
    const [kind, a, b] = line.split("\t");
    if (kind === "bind" && a && b) binds.push([a, b]);
    if (kind === "env" && a?.includes("=")) env.push([a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]);
  }
  if (binds.length === 0) return undefined; // W1-T6110: only what the plan names is compared
  let live: { Mounts?: unknown; Env?: unknown };
  try {
    live = JSON.parse(inspectJson) as { Mounts?: unknown; Env?: unknown };
  } catch {
    return undefined; // not an inspect at all — UNKNOWN, the same no-storm rule as a failed inspect
  }
  if (live === null || typeof live !== "object") return undefined;
  if (!Array.isArray(live.Mounts) || !(Array.isArray(live.Env) || live.Env === null)) return undefined;
  const mounts = live.Mounts as { Source?: unknown; Destination?: unknown; RW?: unknown }[];
  const vars = (live.Env ?? []) as unknown[];
  const drift: MountPlanDrift[] = [];
  for (const [source, destination] of binds) {
    const m = mounts.find((x) => x?.Destination === destination);
    const actual = m === undefined ? undefined : `${String(m.Source)}${m.RW === false ? " (read-only)" : ""}`;
    if (actual !== source) drift.push({ target: destination, expected: source, actual });
  }
  for (const [name, value] of env) {
    const entry = vars.find((v): v is string => typeof v === "string" && v.startsWith(`${name}=`));
    const actual = entry?.slice(name.length + 1);
    if (actual !== value) drift.push({ target: `env ${name}`, expected: value, actual });
  }
  return drift;
}

export function readMountPlanDrift(
  exec: (cmd: string, args: string[]) => string,
  installPath: string,
  stateDir: string,
  container: string,
): MountPlanDrift[] | undefined {
  try {
    const plan = exec("env", [
      `rmd_scratch_file=${join(installPath, "deploy", "scratch-mounts.sh")}`,
      `rmd_scratch_state_root=${stateDir}`,
      `rmd_scratch_container=${container}`,
      `rmd_serve_launcher=${join(installPath, "deploy", "serve-container.sh")}`,
      "bash", "-c",
      '(source "$rmd_scratch_file" || exit 2; scratch_plan "$rmd_scratch_state_root" "$rmd_scratch_container" || exit 3; ' +
        // W1-T13278: a green serve (a blue-green swap's replacement) owns the -green /tmp, so its plan is green's.
        "case \"$rmd_scratch_container\" in *-serve) [ \"$(docker inspect --format '{{index .Config.Labels \"rmd.serve.color\"}}' \"$rmd_scratch_container\" 2>/dev/null)\" != green ] || " +
        "scratch_serve_colour -green ;; esac; " +
        'for d in "${SCRATCH_DIRS[@]}"; do [ "$d" = "$(scratch_test_slot_dir)" ] && continue; p="$d"; ' +
        'while [ ! -e "$p" ]; do p="$(dirname "$p")"; done; { [ -d "$p" ] && [ -w "$p" ]; } || exit 4; done; ' +
        "printf '%s\\n' \"$SCRATCH_BINDS\" | while IFS=\"$(printf '\\t')\" read -r s t; do " +
        "[ -n \"$s\" ] && printf 'bind\\t%s\\t%s\\n' \"$s\" \"$t\"; done; " +
        'i=0; while [ "$i" -lt "${#SCRATCH_ARGS[@]}" ]; do [ "${SCRATCH_ARGS[$i]}" = -e ] && ' +
        "printf 'env\\t%s\\n' \"${SCRATCH_ARGS[$((i + 1))]}\"; i=$((i + 2)); done); " +
        'if [ "$rmd_scratch_container" = remudero-serve ] && [ -f "$rmd_serve_launcher" ]; then bash "$rmd_serve_launcher" --fleet-auth-plan || exit 5; fi; exit 0',
    ]);
    return mountPlanDriftFrom(
      plan,
      exec("docker", ["inspect", container, "--format", '{"Mounts":{{json .Mounts}},"Env":{{json .Config.Env}}}']),
    );
  } catch {
    return undefined; // no plan file, scratch off or unusable, no bash, or no such container
  }
}

/** W1-T19456: the scripts that supply launch arguments. resource-policy.sh and scratch-mounts.sh have their own drift readers. */
export const LAUNCH_SETTING_FILES = ["deploy/recycle-container.sh", "deploy/app-private-key-mount.sh", "deploy/claude-directory.sh",
  "deploy/codex-sessions-mount.sh", "deploy/launch-instance-name.sh", "deploy/runtime-env-vars.sh"] as const;

const codeLines = (script: string): string[] =>
  script.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#") && !line.startsWith("echo "));

/**
 * W1-T19456: the lines of recycle-container.sh that decide how a container is created: the block from `DOCKER_RUN_ARGS=(` to
 * its `docker run`, every assignment to a name the block uses, and every assignment to a name those fill its lists with.
 * Undefined when the script has no such block. In the 60 days to 2026-12-27, 11 of 30 commits to LAUNCH_SETTING_FILES changed a compared line.
 */
export function launchSettings(script: string): string[] | undefined {
  const lines = codeLines(script);
  const start = lines.findIndex((line) => line.startsWith("DOCKER_RUN_ARGS=("));
  const end = lines.findIndex((line) => line.startsWith('docker run "${DOCKER_RUN_ARGS[@]}"'));
  if (start < 0 || end < start) return undefined;
  const block = lines.slice(start, end + 1);
  const names = (from: readonly string[]) => new Set(from.flatMap((line) => [...line.matchAll(/\$\{?#?([A-Za-z_]\w*)/g)].map((m) => m[1]!)));
  const assigning = (wanted: ReadonlySet<string>) => lines.filter((line) => {
    const name = /^([A-Za-z_]\w*)\+?=/.exec(line)?.[1];
    return name !== undefined && wanted.has(name);
  });
  const fills = assigning(names(block));
  const sources = assigning(names(fills.filter((line) => /^\w+_ARGS\+?=/.test(line))));
  return [...new Set([...block, ...fills, ...sources])];
}

/** W1-T19456: the launch lines `after` has and `before` lacks, and the other way round, each named by its file. Undefined is UNKNOWN. */
export function launchDriftFrom(file: string, before: string, after: string): string[] | undefined {
  const read = file === LAUNCH_SETTING_FILES[0] ? launchSettings : codeLines;
  const [was, is] = [read(before), read(after)];
  if (was === undefined || is === undefined) return undefined;
  return [...is.filter((line) => !was.includes(line)).map((line) => `${file} +${line}`),
    ...was.filter((line) => !is.includes(line)).map((line) => `${file} -${line}`)];
}

/** W1-T19456: what main changed in the launch settings since `container` was created, from the copy of the launch scripts that
 *  recycle-container.sh kept and the label that ties it to this container. No copy, no label or another launch's label is
 *  UNKNOWN, and replaces nothing. */
export function readLaunchDrift(
  exec: (cmd: string, args: string[]) => string,
  installPath: string,
  stateDir: string,
  container: string,
): string[] | undefined {
  const record = join(stateDir, "state", "launch-settings", container);
  const text = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "");
  try {
    const id = text(join(record, "id")).trim();
    if (id === "" || exec("docker", ["inspect", container, "--format", '{{index .Config.Labels "rmd.launch"}}']).trim() !== id) return undefined;
    const drift: string[] = [];
    for (const file of LAUNCH_SETTING_FILES) {
      const found = launchDriftFrom(file, text(join(record, basename(file))), text(join(installPath, file)));
      if (found === undefined) return undefined;
      drift.push(...found);
    }
    return drift;
  } catch {
    return undefined; // no such container, no docker or an unreadable copy: UNKNOWN
  }
}

/** An automatic image recycle does not follow a recorded deploy failure sooner than this. */
export const IMAGE_RECYCLE_FAILURE_BACKOFF_MS = 60 * 60_000;

// ── A REFUSED RECYCLE RETRIES WHEN ITS BLOCKERS SETTLE, AND WAITS AS LONG AS ITS LANES NEED (W1-T8138) ──
// The fixed hour above was a clock that ignored whether the refusing lane still ran. Both bounds below are
// READ FROM DATA (the refusal's blockers, the ledger, `implement.done` run lengths); no history says so.

/** One thing the drain was still waiting on when it refused, as the script's `recycle-blockers-json:` line names it. */
export interface DrainBlocker {
  kind: "lock" | "worker";
  /** A lock's task id. */
  taskId?: string;
  /** A lock's run id — the key the ledger's `verdict` / `run.freshness_handoff` rows settle it under. */
  runId?: string;
  /** A lane-less worker's pid. */
  pid?: number;
  /** A lane-less worker's kind. */
  workerKind?: "review" | "retro" | "fix-rung" | "unknown";
  /** How old it was when the script looked, in seconds. */
  ageS: number;
}

/** The persisted record of the last drain refusal: when, for which head, and what it was waiting on. */
export interface DrainRefusalRecord {
  atMs: number;
  toHead: string;
  blockers: DrainBlocker[];
}

/** Parse the script's `recycle-blockers-json:` line out of a refusal message. `undefined` (no line, unparseable,
 *  or empty) means not a drain refusal, so the hour's back-off applies. */
export function parseDrainBlockers(message: string): DrainBlocker[] | undefined {
  const line = /^\s*recycle-blockers-json:\s*(\[.*\])\s*$/m.exec(message)?.[1];
  if (line === undefined) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (err) {
    // A torn or hand-edited line names no blockers, so the hour's back-off applies: never retry on unread evidence.
    void err;
    return undefined;
  }
  if (!Array.isArray(raw)) return undefined;
  const out: DrainBlocker[] = [];
  for (const e of raw as Record<string, unknown>[]) {
    const ageS = typeof e?.age_s === "number" && Number.isFinite(e.age_s) ? e.age_s : 0;
    if (e?.kind === "lock" && typeof e.task_id === "string") {
      out.push({ kind: "lock", taskId: e.task_id, ...(typeof e.run_id === "string" && e.run_id ? { runId: e.run_id } : {}), ageS });
    } else if (e?.kind === "worker" && typeof e.pid === "number") {
      const k = e.worker_kind;
      out.push({
        kind: "worker",
        pid: e.pid,
        workerKind: k === "review" || k === "retro" || k === "fix-rung" ? k : "unknown",
        ageS,
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

/** "lock W1-T1 (run r1), worker pid 77 (review)" — for a reason line. */
export function describeDrainBlockers(blockers: readonly DrainBlocker[]): string {
  return blockers
    .map((b) => (b.kind === "lock" ? `lock ${b.taskId}${b.runId ? ` (run ${b.runId})` : ""}` : `worker pid ${b.pid} (${b.workerKind ?? "unknown"})`))
    .join(", ");
}

/** A drain-refused recycle, with the blockers a tick has NOT seen settle. */
export interface DrainRefusalState {
  blockers: DrainBlocker[];
  unsettled: DrainBlocker[];
}

/** The automatic recycle's hold after a failure: a drain refusal holds while a named blocker is unsettled;
 *  every other failure keeps the hour's back-off. */
function failureHold(i: TriggerInputs): { hold: boolean; why: string } {
  if (i.drainRefusal !== undefined) {
    const hold = i.drainRefusal.unsettled.length > 0;
    return {
      hold,
      why: `the last recycle was refused on its drain wait and still waits on ${describeDrainBlockers(i.drainRefusal.unsettled)}`,
    };
  }
  const hold = i.lastFailedAtMs !== undefined && i.nowMs !== undefined && i.nowMs - i.lastFailedAtMs < IMAGE_RECYCLE_FAILURE_BACKOFF_MS;
  return { hold, why: "a deploy failed under an hour ago" };
}

/** The quantile of the observed run lengths a lane is expected to finish within. A statistical level, not a duration. */
export const DRAIN_WAIT_QUANTILE = 0.95;
/** The drain's poll granularity in seconds (the script's default poll interval): a wait is never shorter. */
export const DRAIN_WAIT_GRANULARITY_S = 5;
/** What the script waits when nothing supplies a wait; labelled `no_history_fallback` wherever it is used. */
export const DRAIN_WAIT_FALLBACK_S = 3000;

/** W1-T18169: the fewest measured fix rounds a fix lane is predicted from; under it the quantile is just the max. */
export const FIX_ROUND_MIN_SAMPLES = Math.ceil(1 / (1 - DRAIN_WAIT_QUANTILE));

/** One in-flight lane as the supervisor reads it. */
export interface DrainWaitLane {
  runId: string;
  taskId?: string;
  ageS: number;
  /** The quiet-worker watchdog's `worker.recycle_yield` verdict: `ended` its round, or `end_failed`. Absent = unjudged. */
  judged?: "ended" | "end_failed";
}

export interface DrainWaitLaneRead {
  run_id: string;
  task_id?: string;
  age_s: number;
  judged?: "ended" | "end_failed";
  remaining_s: number;
  /** `ended`: not waited for. `conditioned_quantile`: the high quantile of runs at least this old, less its age.
   *  `beyond_history`: older than every observed run, so the fallback applies. */
  basis: "ended" | "conditioned_quantile" | "beyond_history";
  /** W1-T18169: the lane is a fix round, predicted from measured fix rounds. Absent = predicted from the runs given. */
  measured_from?: "fix_rounds";
}

export interface DerivedDrainWait {
  waitS: number;
  source: "observed" | "observed_with_fallback_lane" | "no_history_fallback";
  samples: number;
  quantile: number;
  lanes: DrainWaitLaneRead[];
}

function quantileOf(sorted: readonly number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!;
}

/** W1-T18169: a fix round's claim id (sweep.ts `fixRoundClaimId`) ends in the PR number and the claim time in ms. */
const FIX_CLAIM_RUN_ID = /:fix-claim:\d+:(\d+)$/;

/** Is this lane held by a fix round? */
export function fixRoundClaimLane(lane: Pick<DrainWaitLane, "runId">): boolean {
  return FIX_CLAIM_RUN_ID.test(lane.runId);
}

/** W1-T18169: each fix round's lane time in ms, from its claim to its `fix.done` row (lane ages count from the claim). */
export function readFixRoundDurationsMs(rows: ReadonlyArray<Record<string, unknown>>): number[] {
  const out: number[] = [];
  for (const row of rows) {
    if (row.step !== "fix.done" || typeof row.worker_duration_ms !== "number" || typeof row.branch_claim_run_id !== "string") continue;
    const ms = Date.parse(String(row.ts)) - Number(FIX_CLAIM_RUN_ID.exec(row.branch_claim_run_id)?.[1]);
    if (Number.isFinite(ms) && ms > 0) out.push(ms);
  }
  return out;
}

/** The drain wait the in-flight lanes need: the largest lane remainder, each the {@link DRAIN_WAIT_QUANTILE} of
 *  observed runs at least as old as the lane, less its age. An ended lane is not waited for; an end_failed one is.
 *  No lane in flight reads as one dispatched now (age 0). W1-T18169: a fix round's lane uses `fixRoundsMs` once
 *  it holds {@link FIX_ROUND_MIN_SAMPLES} rounds. */
export function deriveDrainWait(
  durationsMs: readonly number[],
  lanes: readonly DrainWaitLane[],
  fallbackS: number = DRAIN_WAIT_FALLBACK_S,
  fixRoundsMs: readonly number[] = [],
): DerivedDrainWait {
  const usable = (values: readonly number[]): number[] => values.filter((d) => Number.isFinite(d) && d > 0).sort((a, b) => a - b);
  const sorted = usable(durationsMs);
  const fixRounds = usable(fixRoundsMs);
  const fromFixRounds = (lane: DrainWaitLane): boolean => fixRounds.length >= FIX_ROUND_MIN_SAMPLES && fixRoundClaimLane(lane);
  if (sorted.length === 0 && (lanes.length === 0 || !lanes.every(fromFixRounds))) {
    return { waitS: fallbackS, source: "no_history_fallback", samples: 0, quantile: DRAIN_WAIT_QUANTILE, lanes: [] };
  }
  const considered: DrainWaitLane[] = lanes.length > 0 ? [...lanes] : [{ runId: "(none in flight)", ageS: 0 }];
  let beyond = false;
  const reads = considered.map((lane): DrainWaitLaneRead => {
    const base = { run_id: lane.runId, ...(lane.taskId ? { task_id: lane.taskId } : {}), age_s: lane.ageS, ...(lane.judged ? { judged: lane.judged } : {}),
      ...(fromFixRounds(lane) ? { measured_from: "fix_rounds" as const } : {}) };
    if (lane.judged === "ended") return { ...base, remaining_s: 0, basis: "ended" };
    const ageMs = Math.round(lane.ageS * 1000);
    const older = (fromFixRounds(lane) ? fixRounds : sorted).filter((d) => d >= ageMs);
    if (older.length === 0) {
      beyond = true;
      return { ...base, remaining_s: fallbackS, basis: "beyond_history" };
    }
    return { ...base, remaining_s: Math.max(0, Math.ceil(quantileOf(older, DRAIN_WAIT_QUANTILE) / 1000 - lane.ageS)), basis: "conditioned_quantile" };
  });
  return {
    waitS: Math.max(DRAIN_WAIT_GRANULARITY_S, ...reads.map((r) => r.remaining_s)),
    source: beyond ? "observed_with_fallback_lane" : "observed",
    samples: sorted.length,
    quantile: DRAIN_WAIT_QUANTILE,
    lanes: reads,
  };
}

/** W1-T8138: a task's in-flight lock holder (`state/inflight/<task>.lock`), or null; read locally, as deploy
 *  logic must not import run logic (inflight-lock.ts). */
function readLockHolder(inflightDir: string, taskId: string): { run_id: string; startedAt: string } | null {
  try {
    const o = JSON.parse(readFileSync(join(inflightDir, `${taskId}.lock`), "utf8")) as { run_id?: unknown; startedAt?: unknown };
    return typeof o.run_id === "string" ? { run_id: o.run_id, startedAt: typeof o.startedAt === "string" ? o.startedAt : "" } : null;
  } catch {
    return null; // missing, unreadable, or garbage — no valid holder
  }
}

/** W1-T8138: the observed `implement.done` run lengths, in ms, off a ledger's text. */
export function readImplementDurationsMs(ledgerText: string): number[] {
  const out: number[] = [];
  for (const line of ledgerText.split("\n")) {
    if (!line.includes('"step":"implement.done"') || !line.includes("worker_duration_ms")) continue;
    try {
      const ms = (JSON.parse(line) as { worker_duration_ms?: unknown }).worker_duration_ms;
      if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) out.push(ms);
    } catch {
      continue; // a torn or foreign line is not a sample
    }
  }
  return out;
}

/** W1-T12247: a recycle's time outside its wait when the ledger has no replacing recycle (core max to 2026-11-11: 759 s). */
const RECYCLE_REST_FALLBACK_S = 760;

/** W1-T12247: the largest time in seconds a replacing recycle spent outside its wait (`recycle.invoked` to
 *  `recycle.ended`, less `waited_s`). `undefined` = no such recycle. */
function readRecycleRestS(ledgerText: string): number | undefined {
  const invokedMs = new Map<string, number>();
  let rest: number | undefined;
  for (const line of ledgerText.split("\n")) {
    const invoked = line.includes('"step":"recycle.invoked"');
    if (!invoked && !line.includes('"step":"recycle.ended"')) continue;
    try {
      const row = JSON.parse(line) as { ts?: unknown; run_id?: unknown; outcome?: unknown; waited_s?: unknown };
      const atMs = Date.parse(String(row.ts));
      if (typeof row.run_id !== "string" || !Number.isFinite(atMs)) continue;
      if (invoked) {
        invokedMs.set(row.run_id, atMs);
        continue;
      }
      const beganMs = invokedMs.get(row.run_id);
      if (row.outcome !== "replaced" || beganMs === undefined || typeof row.waited_s !== "number") continue;
      const s = Math.ceil((atMs - beganMs) / 1000) - row.waited_s;
      if (s >= 0 && (rest === undefined || s > rest)) rest = s;
    } catch {
      continue; // a torn or foreign line is not a sample
    }
  }
  return rest;
}

/** W1-T12247: does a recycle's wait plus its time outside the wait fit what the tick leaves its deploy step?
 *  With no known step end (a hand run, an older launcher) the limit is unknown and the recycle runs as before. */
function recycleWaitFits(i: { waitS: number; stepEndsAtS: number | undefined; nowS: number; restS: number }): {
  fits: boolean;
  limit: "known" | "unknown";
  counted_wait_s: number;
  rest_s: number;
  step_ends_at_s: number | null;
  step_left_s: number | null;
} {
  const inputs = { counted_wait_s: i.waitS, rest_s: i.restS };
  if (i.stepEndsAtS === undefined) return { fits: true, limit: "unknown", ...inputs, step_ends_at_s: null, step_left_s: null };
  const left = i.stepEndsAtS - i.nowS;
  return { fits: i.waitS + i.restS <= left, limit: "known", ...inputs, step_ends_at_s: i.stepEndsAtS, step_left_s: left };
}

/** W1-T12294: how long a recycle may wait for a tick it fits: the longest observed run (else the fallback wait)
 *  plus the time outside the wait. */
function fitDeferralBound(durationsMs: readonly number[], restS: number): {
  bound_s: number;
  bound_source: "observed" | "no_history_fallback";
} {
  if (durationsMs.length === 0) return { bound_s: DRAIN_WAIT_FALLBACK_S + restS, bound_source: "no_history_fallback" };
  return { bound_s: Math.ceil(Math.max(...durationsMs) / 1000) + restS, bound_source: "observed" };
}

/** W1-T12294: a recycle that does not fit its deploy step waits for a tick it fits, not a refusal; this map marks
 *  the plain Error, so only this file can make a deferral. */
interface DeferredFit {
  since_ms: number;
  deferred_s: number;
  bound_s: number;
  bound_source: "observed" | "no_history_fallback";
  counted_wait_s: number;
  rest_s: number;
  step_left_s: number | null;
  runs_in_flight: number | null;
}
const deferredFits = new WeakMap<Error, DeferredFit>();

function deferredFitError(message: string, fit: DeferredFit): Error {
  const err = new Error(message);
  deferredFits.set(err, fit);
  return err;
}

/** W1-T8138: runs settled in the ledger (a `verdict`, `run.freshness_handoff` or acted `worker.recycle_yield`
 *  row), and the watchdog's judgment; `end_failed` is a yield whose round end failed. */
export function readRunSettlement(ledgerText: string): { settled: Set<string>; judged: Map<string, "ended" | "end_failed"> } {
  const settled = new Set<string>();
  const judged = new Map<string, "ended" | "end_failed">();
  for (const line of ledgerText.split("\n")) {
    const isVerdict = line.includes('"step":"verdict"');
    const isHandoff = line.includes('"step":"run.freshness_handoff"');
    const isYield = line.includes('"step":"worker.recycle_yield"');
    if (!isVerdict && !isHandoff && !isYield) continue;
    try {
      const row = JSON.parse(line) as { run_id?: unknown; decision?: unknown };
      if (typeof row.run_id !== "string") continue;
      if (isYield) {
        if (row.decision === "acted") {
          judged.set(row.run_id, "ended");
          settled.add(row.run_id);
        } else if (!judged.has(row.run_id)) {
          judged.set(row.run_id, "end_failed");
        }
      } else {
        settled.add(row.run_id);
      }
    } catch {
      continue; // a torn line settles nothing
    }
  }
  return { settled, judged };
}

/** The unsettled lane holders under a state directory, with ages at the caller's clock. */
export function readDrainWaitLanes(stateDir: string, ledgerText: string, clock: () => number): DrainWaitLane[] {
  const inflightDir = join(stateDir, "inflight");
  const { settled, judged } = readRunSettlement(ledgerText);
  const lanes: DrainWaitLane[] = [];
  if (!existsSync(inflightDir)) return lanes;
  for (const name of readdirSync(inflightDir)) {
    if (!name.endsWith(".lock")) continue;
    const taskId = name.slice(0, -".lock".length);
    const holder = readLockHolder(inflightDir, taskId);
    if (!holder || settled.has(holder.run_id)) continue;
    const startedMs = Date.parse(holder.startedAt);
    const verdict = judged.get(holder.run_id);
    lanes.push({
      runId: holder.run_id,
      taskId,
      ageS: Number.isFinite(startedMs) ? Math.max(0, Math.floor((clock() - startedMs) / 1000)) : 0,
      ...(verdict ? { judged: verdict } : {}),
    });
  }
  return lanes;
}

export interface Decision {
  deploy: boolean;
  reason: string;
  /** Set ONLY on the `up-to-date` skip: `true` iff the checkout matches origin/main AND liveness was
   *  OBSERVED alive, so the request is safe to consume. Unobserved liveness leaves it `undefined`,
   *  so a dead daemon's marker is never discarded (see runDeployCycle's skip branch). */
  satisfied?: boolean;
  /** W1-T3694: the watchdog tick (`imageDriftOnly`) saw a stale-running daemon and, per W1-T3245, did
   *  not restart it. Carried as DATA so the ledger or a status row can name both shas without parsing. */
  blocker?: StaleRunningDaemonBlocker;
  /** W1-T6249: set ONLY on the tick's AUTOMATIC recycles (published image, create-time drift), so
   *  runDeployCycle can hand a busy one to a self-draining backend. */
  recycle?: "image" | "create-drift";
}

/** W1-T3694's own blocker shape — see {@link Decision.blocker}. */
export interface StaleRunningDaemonBlocker {
  kind: "stale_running_daemon";
  /** The sha the DAEMON PROCESS actually booted on — {@link TriggerInputs.runningHead}. */
  runningHead: string;
  /** origin/main's sha at comparison time; the checkout is current with it, only the daemon process is not. */
  originMain: string;
  /** Why the tick did not act — names W1-T3245 so a reader is not left to guess. */
  note: string;
}

/** Same commit, tolerating a short-vs-full sha on either side: a format mismatch would read as
 *  STALE and restart the daemon every cycle. */
export function sameCommit(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 7 && long.startsWith(short);
}

/** The BAKED paths, the only files whose change can make a running image stale; everything else reaches
 *  the fleet through the bind mount at merge. Mirrors `acr-build.yml`'s `paths:` filter, which decides
 *  whether a new image is built. */
export { IMAGE_BAKED_PATHS };

/** W1-T3732: the instance registry's BASENAME. Its directory comes from `resolveRepoLayout(root).stateDir`,
 *  never an inline state-directory literal (`repo-layout.test.ts` ratchets those). `recycle-container.sh`
 *  resolves the SAME path, so the script and its only automated caller agree on the registry. */
export const DAEMON_INSTANCE_REGISTRY_BASENAME = "daemon-instances.yaml";

/** The bound registry, or the registry on the deploy checkout when no selection is active. */
export function daemonInstanceRegistryPath(installPath: string): string {
  return runtimeInstanceRegistryPrivateFile() ?? join(resolveRepoLayout(installPath).stateDir, DAEMON_INSTANCE_REGISTRY_BASENAME);
}

/**
 * W1-T3732: each declared instance mapped to the `state_dir` the registry records for it.
 *
 * DELIBERATELY NOT A YAML PARSER: it reads the instance name and `state_dir` exactly as
 * `recycle-container.sh`'s `read_instance_registry` does, so the two agree about what is declared.
 * Anything unreadable is absent; the caller treats an empty map like an unreadable file.
 */
export function daemonInstanceStateDirs(text: string): Map<string, string> {
  return new Map([...daemonInstanceRows(text)].map(([name, row]) => [name, row.stateDir]));
}

/** W1-T3733 — the fields the deploy path needs from one instance's registry row. */
export interface DaemonInstanceRow {
  stateDir: string;
  /** The container that instance runs, as `docker inspect` reported it when the registry was written. */
  containerName?: string;
  /** The `registry/name:tag` image the instance is recycled onto. */
  image?: string;
  /** W1-T4527: present when the row declares `primary:`; true only for `primary: true` on a row not `retired: true`. */
  primary?: boolean;
}

/** W1-T3733: every declared instance's `state_dir`, `container_name`, `image` and `primary`, from one
 *  pass. See {@link daemonInstanceStateDirs} for why this is not a YAML parser. */
export function daemonInstanceRows(text: string): Map<string, DaemonInstanceRow> {
  /** Fields seen per instance, accumulated in any order: the live registry writes `container_name`
   *  before `state_dir`, and an earlier draft dropped it. */
  const seen = new Map<string, Partial<DaemonInstanceRow> & { retired?: boolean }>();
  let inInstances = false;
  let current: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(raw)) continue;
    if (/^instances:\s*$/.test(raw)) {
      inInstances = true;
      continue;
    }
    if (!inInstances) continue;
    // Any further top-level key ends the block, so a sibling section's fields are never read as an instance's.
    if (/^\S/.test(raw)) break;
    const name = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(raw);
    if (name) {
      current = name[1];
      if (!seen.has(current)) seen.set(current, {});
      continue;
    }
    if (current === undefined) continue;
    const row = seen.get(current)!;
    const stateDir = /^ {4}state_dir:\s*(\S+)\s*$/.exec(raw);
    if (stateDir) row.stateDir = stateDir[1];
    const container = /^ {4}container_name:\s*(\S+)\s*$/.exec(raw);
    if (container) row.containerName = container[1];
    const image = /^ {4}image:\s*(\S+)\s*$/.exec(raw);
    if (image) row.image = image[1];
    const primary = /^ {4}primary:\s*(true|false)\s*$/.exec(raw);
    if (primary) row.primary = primary[1] === "true";
    const retired = /^ {4}retired:\s*(true|false)\s*$/.exec(raw);
    if (retired) row.retired = retired[1] === "true";
  }
  // A row with no `state_dir` can never match this deployment, so it is dropped, not carried empty.
  const out = new Map<string, DaemonInstanceRow>();
  for (const [name, { stateDir, containerName, image, primary, retired }] of seen) {
    if (stateDir === undefined) continue;
    out.set(name, {
      stateDir,
      ...(containerName === undefined ? {} : { containerName }),
      ...(image === undefined ? {} : { image }),
      ...(primary === undefined ? {} : { primary: primary && retired !== true }),
    });
  }
  return out;
}

/** Trailing separators are not identity: `/a/b` and `/a/b/` are one directory. */
function normalisedDir(dir: string): string {
  return dir.replace(/\/+$/, "");
}

/**
 * W1-T3732: the instance whose recorded `state_dir` IS this deployment's state root. Matched on the
 * state directory, not the container name (W1-T3596: two instances can share a container, never a
 * state mount). `undefined` on no match or an ambiguous one, so the script is invoked as before.
 */
/**
 * W1-T3733: the container this deployment's image drift is read from. MEASURED 2026-09-17: the
 * literal `remudero-daemon` made the site and console ticks read CORE's image while their own sat stale.
 *
 * Resolved through the SAME state-root match `--instance` uses. No match, no `container_name`, or an
 * unreadable registry falls back to {@link IMAGE_SHA_CONTAINER}, so core is byte-for-byte unchanged.
 */
export function imageShaContainerFor(registryText: string, stateRoot: string): string {
  const name = instanceForStateRoot(registryText, stateRoot);
  return (name !== undefined ? daemonInstanceRows(registryText).get(name)?.containerName : undefined) ?? IMAGE_SHA_CONTAINER;
}

/** The image this deployment's instance is recycled onto, from its registry row. */
export function imageRefFor(registryText: string, stateRoot: string): string | undefined {
  const name = instanceForStateRoot(registryText, stateRoot);
  return name === undefined ? undefined : daemonInstanceRows(registryText).get(name)?.image;
}

export function instanceForStateRoot(registryText: string, stateRoot: string): string | undefined {
  const want = normalisedDir(stateRoot);
  const matches = [...daemonInstanceStateDirs(registryText)].filter(([, dir]) => normalisedDir(dir) === want);
  return matches.length === 1 ? matches[0][0] : undefined;
}

/**
 * W1-T4527: whether THIS deployment's instance is the registry's primary (the one that decides a
 * release), via {@link instanceForStateRoot}. `undefined` (unreadable, no match, ambiguous) means
 * "behave as today", never "not primary"; a matched instance with no `primary:` is `false`.
 */
export function isPrimaryDeployment(registryText: string, stateRoot: string): boolean | undefined {
  const name = instanceForStateRoot(registryText, stateRoot);
  if (name === undefined) return undefined;
  const row = daemonInstanceRows(registryText).get(name);
  return row === undefined ? undefined : row.primary === true;
}

/** Where the image writes its build sha: the file `scripts/fleet-heartbeat.sh` reads for `image_build_sha`
 *  (W1-T496), so the beat and the deploy trigger agree on which image runs. */
export const IMAGE_BUILD_SHA_PATH = "/etc/rmd-build-sha";

/** The daemon container the image sha is read out of, matching the heartbeat's own default. */
export const IMAGE_SHA_CONTAINER = "remudero-daemon";

/**
 * W1-T3240: how many BAKED-PATH commits `origin/main` has that the running image does not; `> 0`
 * means a merged image-only change is not running (MEASURED 2026-09-09: the `core.bare` repair).
 *
 * RETURNS `undefined` FOR UNKNOWN, AND THE CALLER MUST NOT COERCE IT TO ZERO. The sha read
 * (`docker exec <container> cat /etc/rmd-build-sha`) fails exactly when the container is down, and
 * unknown must read neither "current" nor "stale" (a restart storm), as `scripts/fleet-heartbeat.sh`
 * records `IMAGE_BUILD_SHA_SOURCE`.
 */
export function bakedPathCommitsBehind(
  imageBuildSha: string | undefined,
  runGit: (args: readonly string[]) => string,
  role?: string,
): number | undefined {
  return driveDeploySteps(bakedPathCommitsBehindSteps(imageBuildSha, runGit, role));
}

function* bakedPathCommitsBehindSteps(
  imageBuildSha: string | undefined,
  runGit: (args: readonly string[]) => string | Promise<string>,
  role?: string,
): DeploySteps<number | undefined> {
  const sha = imageBuildSha?.trim();
  if (!sha) return undefined;
  let out: string;
  try {
    // W1-T9094 — only the inputs THIS role executes from the image; an unknown role counts them all.
    out = (yield* deployStep(() => runGit(["rev-list", "--count", `${sha}..origin/main`, "--", ...imageBakedPathsForRole(role)])));
  } catch {
    return undefined; // an unknown sha, a shallow clone, no git — UNKNOWN, never zero
  }
  const n = Number.parseInt(String(out).trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export const IMAGE_DRIFT_SCOPED_STEP = "deploy.image_drift_scoped";

/**
 * W1-T9094: {@link bakedPathCommitsBehind} for `role`, ledgering `deploy.image_drift_scoped` when it
 * differs from the full list's count, with `files` naming the withheld baked paths touched.
 */
export function roleScopedBakedCommitsBehind(
  imageBuildSha: string | undefined,
  runGit: (args: readonly string[]) => string,
  role: string | undefined,
  log: (step: string, data?: Record<string, unknown>) => void,
): number | undefined {
  return driveDeploySteps(roleScopedBakedCommitsBehindSteps(imageBuildSha, runGit, role, log));
}

function* roleScopedBakedCommitsBehindSteps(
  imageBuildSha: string | undefined,
  runGit: (args: readonly string[]) => string | Promise<string>,
  role: string | undefined,
  log: (step: string, data?: Record<string, unknown>) => void,
): DeploySteps<number | undefined> {
  const behindRole = (yield* bakedPathCommitsBehindSteps(imageBuildSha, runGit, role));
  const rolePaths = imageBakedPathsForRole(role);
  if (rolePaths === IMAGE_BAKED_PATHS) return behindRole;
  const behindAll = (yield* bakedPathCommitsBehindSteps(imageBuildSha, runGit));
  if (behindAll === behindRole) return behindRole;
  const withheld = IMAGE_BAKED_PATHS.filter((path) => !rolePaths.includes(path));
  let files: string[] = [];
  let filesError: string | undefined;
  try {
    const out = (yield* deployStep(() => runGit(["log", "--format=", "--name-only", `${imageBuildSha!.trim()}..origin/main`, "--", ...withheld])));
    files = [...new Set(String(out).split("\n").map((line) => line.trim()).filter(Boolean))].sort();
  } catch (err) {
    filesError = err instanceof Error ? err.message : String(err); // the counts stand; say why files is empty
  }
  log(IMAGE_DRIFT_SCOPED_STEP, {
    role,
    behind_all: behindAll ?? null,
    behind_role: behindRole ?? null,
    files,
    ...(filesError === undefined ? {} : { files_error: filesError }),
  });
  return behindRole;
}

/**
 * W1-T4061: the ROOT lockfile, deliberately NOT in {@link IMAGE_BAKED_PATHS}: it changed 12 times in
 * 30 days, mostly unrelated bumps. Only the pinned playwright-core version, which `deploy/Dockerfile`
 * resolves PW_VERSION from, is real image drift.
 */
export const ROOT_LOCKFILE_PATH = "package-lock.json";

/** W1-T10366: the recipe can fall back to a full clean install, so every lock/manifest field counts except
 *  object order and whitespace. Missing, old-format, malformed and incomplete inputs remain UNKNOWN. */
export function imageDependencyInputFingerprint(
  ref: string,
  runGit: (args: readonly string[]) => string,
): string | undefined {
  return driveDeploySteps(imageDependencyInputFingerprintSteps(ref, runGit));
}

function* imageDependencyInputFingerprintSteps(
  ref: string,
  runGit: (args: readonly string[]) => string | Promise<string>,
): DeploySteps<string | undefined> {
  try {
    const object = (value: unknown): value is Record<string, unknown> =>
      value !== null && typeof value === "object" && !Array.isArray(value);
    const lock: unknown = JSON.parse((yield* deployStep(() => runGit(["show", `${ref}:${ROOT_LOCKFILE_PATH}`]))));
    if (!object(lock) || (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) || !object(lock.packages) || !object(lock.packages[""])) return undefined;
    const manifests = new Set(["package.json"]);
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (!object(entry)) return undefined;
      if (path && entry.link !== true && typeof entry.version !== "string") return undefined;
      if (entry.link === true) {
        if (typeof entry.resolved !== "string" || !/^[\w@./-]+$/.test(entry.resolved) ||
          entry.resolved.startsWith("/") || entry.resolved.split("/").some(part => part === "..") ||
          !object(lock.packages[entry.resolved])) return undefined;
        manifests.add(`${entry.resolved}/package.json`);
      }
    }
    const inputs: Record<string, unknown> = { [ROOT_LOCKFILE_PATH]: lock };
    for (const path of [...manifests].sort()) {
      const manifest: unknown = JSON.parse((yield* deployStep(() => runGit(["show", `${ref}:${path}`]))));
      if (!object(manifest)) return undefined;
      inputs[path] = manifest;
    }
    const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
      : object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
    return JSON.stringify(canonical(inputs));
  } catch {
    return undefined; // UNKNOWN input, not an empty dependency graph or a known no-op.
  }
}

export function imageDependenciesCommitsBehind(
  imageBuildSha: string | undefined,
  runGit: (args: readonly string[]) => string,
): number | undefined {
  return driveDeploySteps(imageDependenciesCommitsBehindSteps(imageBuildSha, runGit));
}

function* imageDependenciesCommitsBehindSteps(
  imageBuildSha: string | undefined,
  runGit: (args: readonly string[]) => string | Promise<string>,
): DeploySteps<number | undefined> {
  if (imageBuildSha === undefined || imageBuildSha.trim() === "") return undefined;
  const before = (yield* imageDependencyInputFingerprintSteps(imageBuildSha.trim(), runGit));
  const after = (yield* imageDependencyInputFingerprintSteps("origin/main", runGit));
  return before === undefined || after === undefined ? undefined : before === after ? 0 : 1;
}

/** First-parent push boundaries match the workflow's before/head pairs, merges included. An unreadable
 *  newer input is never skipped to misname an older commit as the build input. */
export function newestImageDependencyInputSha(runGit: (args: readonly string[]) => string): string | undefined {
  return driveDeploySteps(newestImageDependencyInputShaSteps(runGit));
}

function* newestImageDependencyInputShaSteps(runGit: (args: readonly string[]) => string | Promise<string>): DeploySteps<string | undefined> {
  try {
    const shas = (yield* deployStep(() => runGit(["log", "--first-parent", "--format=%H", "origin/main", "--", ROOT_LOCKFILE_PATH, "package.json", "packages"])))
      .trim().split("\n").filter(Boolean);
    for (const sha of shas) {
      const after = (yield* imageDependencyInputFingerprintSteps(sha, runGit));
      if (after === undefined) return undefined;
      const parents = (yield* deployStep(() => runGit(["rev-list", "--parents", "-n", "1", sha]))).trim().split(/\s+/);
      if (parents.length === 1) return sha;
      const before = (yield* imageDependencyInputFingerprintSteps(`${sha}^`, runGit));
      if (before === undefined) return undefined;
      if (before !== after) return sha;
    }
    return undefined;
  } catch {
    return undefined; // Git history is unavailable; no invented newest-input identity.
  }
}

/** The npm-lockfile key `deploy/Dockerfile` reads to pick Chromium, shared with the workflow guard. */
const PLAYWRIGHT_CORE_LOCKFILE_KEY = "node_modules/playwright-core";

/** The pinned playwright-core version in a `package-lock.json`'s TEXT, or undefined when it does not parse
 *  or lacks the key. Never throws, so a caller fails closed instead of crashing the trigger. */
export function extractPlaywrightCoreVersion(lockfileText: string): string | undefined {
  try {
    const parsed = JSON.parse(lockfileText) as { packages?: Record<string, { version?: string }> };
    return parsed.packages?.[PLAYWRIGHT_CORE_LOCKFILE_KEY]?.version;
  } catch {
    return undefined; // not parseable JSON — unreadable, never a false "no version present"
  }
}

/**
 * True IFF the pinned playwright-core version differs between two `package-lock.json` texts (the
 * change W1-T4061 catches). An unparseable or version-less side answers false: unknown never reads
 * as stale, as in {@link bakedPathCommitsBehind}.
 */
export function playwrightCoreVersionChanged(
  oldLockfileText: string | undefined,
  newLockfileText: string | undefined,
): boolean {
  const oldVersion = oldLockfileText === undefined ? undefined : extractPlaywrightCoreVersion(oldLockfileText);
  const newVersion = newLockfileText === undefined ? undefined : extractPlaywrightCoreVersion(newLockfileText);
  if (oldVersion === undefined || newVersion === undefined) return false;
  return oldVersion !== newVersion;
}

/**
 * W1-T4061: how many playwright-core VERSION commits the image is behind, read off
 * {@link ROOT_LOCKFILE_PATH}: a version change between the image's build sha and `origin/main` counts
 * one, an unrelated edit to the file counts zero. UNKNOWN (undefined) when either side is unreadable,
 * never coerced to zero.
 */
export function playwrightCoreVersionCommitsBehind(
  imageBuildSha: string | undefined,
  runGit: (args: readonly string[]) => string,
): number | undefined {
  const sha = imageBuildSha?.trim();
  if (!sha) return undefined;
  let oldLockfile: string;
  let newLockfile: string;
  try {
    oldLockfile = runGit(["show", `${sha}:${ROOT_LOCKFILE_PATH}`]);
    newLockfile = runGit(["show", `origin/main:${ROOT_LOCKFILE_PATH}`]);
  } catch {
    return undefined; // an unknown sha, a shallow clone, no git — UNKNOWN, never zero
  }
  return playwrightCoreVersionChanged(oldLockfile, newLockfile) ? 1 : 0;
}

/** W1-T5367: the lockfile key acr-build.yml's image guard reads (W1-T5018) for the worker SDK baked into `/app`. */
const WORKER_SDK_LOCKFILE_KEY = "node_modules/@anthropic-ai/claude-agent-sdk";

/**
 * W1-T5367: the worker SDK's pin in a `package-lock.json`'s TEXT, serialised as the workflow guard does
 * (`JSON.stringify([version, integrity])`). The pin when present, `null` when the lockfile has no such
 * entry (a removal is a change), `undefined` when it does not parse (UNKNOWN). Never throws.
 */
export function extractWorkerSdkPin(lockfileText: string): string | null | undefined {
  try {
    const parsed = JSON.parse(lockfileText) as { packages?: Record<string, { version?: string; integrity?: string }> };
    const entry = parsed.packages?.[WORKER_SDK_LOCKFILE_KEY];
    return entry ? JSON.stringify([entry.version, entry.integrity]) : null;
  } catch {
    return undefined; // not parseable JSON — UNKNOWN, never a false "entry removed"
  }
}

/**
 * W1-T5367: true IFF the worker SDK's version+integrity differs between two lockfile texts, an added
 * or removed entry included, as acr-build.yml's guard counts. An unparseable or missing side is false.
 */
export function workerSdkChanged(oldLockfileText: string | undefined, newLockfileText: string | undefined): boolean {
  const oldPin = oldLockfileText === undefined ? undefined : extractWorkerSdkPin(oldLockfileText);
  const newPin = newLockfileText === undefined ? undefined : extractWorkerSdkPin(newLockfileText);
  if (oldPin === undefined || newPin === undefined) return false;
  return oldPin !== newPin;
}

/**
 * W1-T5367: the sibling of {@link playwrightCoreVersionCommitsBehind} for the worker-SDK pin: 1 when it
 * differs from `origin/main`'s, 0 for unrelated churn, UNKNOWN (undefined) when unreadable.
 */
export function workerSdkCommitsBehind(
  imageBuildSha: string | undefined,
  runGit: (args: readonly string[]) => string,
): number | undefined {
  const sha = imageBuildSha?.trim();
  if (!sha) return undefined;
  let oldPin: string | null | undefined;
  let newPin: string | null | undefined;
  try {
    oldPin = extractWorkerSdkPin(runGit(["show", `${sha}:${ROOT_LOCKFILE_PATH}`]));
    newPin = extractWorkerSdkPin(runGit(["show", `origin/main:${ROOT_LOCKFILE_PATH}`]));
  } catch {
    return undefined; // an unknown sha, a shallow clone, no git — UNKNOWN, never zero
  }
  if (oldPin === undefined || newPin === undefined) return undefined; // unparseable — UNKNOWN
  return oldPin !== newPin ? 1 : 0;
}

/**
 * W1-T4061: the newest `origin/main` commit that MOVED the playwright-core pin, walking the lockfile's
 * history newest-first rather than taking the newest commit that merely touched it. Mirrors
 * `acr-build.yml`'s guard walk, so this is exactly the sha that workflow tags when it builds.
 */
export function newestPlaywrightVersionChangeSha(
  runGit: (args: readonly string[]) => string,
): string | undefined {
  return newestLockfileChangeSha(runGit, (before, after) =>
    before === undefined ? extractPlaywrightCoreVersion(after) !== undefined : playwrightCoreVersionChanged(before, after),
  );
}

/** The newest-first walk over {@link ROOT_LOCKFILE_PATH}'s history: the first commit whose (parent, own)
 *  lockfile pair `moved` accepts; `before` is undefined for the commit that added the file. */
function newestLockfileChangeSha(
  runGit: (args: readonly string[]) => string,
  moved: (before: string | undefined, after: string) => boolean,
): string | undefined {
  let touchingShas: string[];
  try {
    touchingShas = runGit(["log", "--format=%H", "origin/main", "--", ROOT_LOCKFILE_PATH])
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return undefined; // no git answer at all — UNKNOWN, same contract as bakedPathCommitsBehind
  }
  for (const sha of touchingShas) {
    let after: string;
    try {
      after = runGit(["show", `${sha}:${ROOT_LOCKFILE_PATH}`]);
    } catch {
      continue; // an unreadable blob for this commit — skip it, never treat as a change
    }
    let before: string | undefined;
    try {
      before = runGit(["show", `${sha}^:${ROOT_LOCKFILE_PATH}`]);
    } catch {
      before = undefined; // the commit that first added the file
    }
    if (moved(before, after)) return sha;
  }
  return undefined;
}

/**
 * Deploy IFF a trigger is present AND the fleet is not already running the checkout's code: BEHIND
 * (fast-forward + restart) or RUNNING STALE (checkout current, daemon not on it: restart only). An
 * UNKNOWN running sha reads as STALE (fail-eager), costing at most one self-correcting restart.
 */
// Why: docs/forensics/deployer.md#decidedeploytrigger
export function decideDeployTrigger(i: TriggerInputs): Decision {
  const behind = !sameCommit(i.installHead, i.originMain);
  const runningStale = !sameCommit(i.runningHead, i.installHead);
  // W1-T3240: the fourth quantity; `behind` and `runningStale` both read the bind-mounted checkout. UNKNOWN is
  // deliberately NOT stale: an unreadable image sha means the container is down, and restarting would storm.
  const imageStale = (i.imageBakedCommitsBehind ?? 0) > 0;
  const resourcePolicyDrift = i.resourcePolicyDrift ?? [];
  // W1-T3245: TWO DECISIONS. `imageDriftOnly` is the WATCHDOG TICK asking whether a RECYCLE is due, blind
  // to mount staleness, which the daemon's own freshness exit (75) already handles; acting on it too would
  // race the daemon. W1-T4200: a PRESENT operator marker widens the tick to the full reading, since the
  // launcher passes `--image-drift-only` on every tick; with no marker the tick stays blind.
  const tickBlind = i.imageDriftOnly === true && !i.markerPresent;
  const restartReasons = tickBlind ? false : behind || runningStale;
  // W1-T3694: THE TICK'S OWN BLOCKER. The tick discards `runningStale` (correctly), but it must not read
  // "up-to-date" (2026-09-16: a stale daemon read healthy for an hour). An `undefined` `runningHead`
  // has no sha to name, so only the reason text covers it.
  const runningStaleIgnoredByTick = tickBlind && runningStale;
  const staleDaemonBlocker: StaleRunningDaemonBlocker | undefined =
    runningStaleIgnoredByTick && i.runningHead !== undefined
      ? {
          kind: "stale_running_daemon",
          runningHead: i.runningHead,
          originMain: i.originMain,
          note:
            "the recycle tick does not restart on mount staleness — that is the daemon's own " +
            "freshness check's job (W1-T3245)",
        }
      : undefined;
  const alreadyFailed = i.lastFailedHead !== undefined && i.originMain === i.lastFailedHead;
  // W1-T3245: the tick's REASON names the image too; "install behind origin/main" would send the
  // reader to the checkout, the misattribution W1-T3240 fixed.
  const why = tickBlind
    ? `running image predates ${i.imageBakedCommitsBehind} baked-path commit(s) — a merged change to ` +
      `${IMAGE_BAKED_PATHS.join(" or ")} is published and not running (mount staleness is the daemon's own restart)`
    : behind
    ? "install behind origin/main"
    : runningStale
      ? "daemon running stale code (install is current)"
      : `running image predates ${i.imageBakedCommitsBehind} baked-path commit(s) — a merged change to ` +
        `${IMAGE_BAKED_PATHS.join(" or ")} is published and not running (install and daemon are current)`;

  // Liveness is checked BEFORE the sha short-circuit, since a dead daemon's boot sha still matches.
  // A liveness restart needs STOP to be known unset: relaunching into a STOP refusal is a storm.
  // Why: docs/forensics/deployer.md#decidedeploytrigger-liveness
  const stopUnknownOrSet = i.stopPresent !== false;
  if (i.daemonAlive === false && !stopUnknownOrSet) {
    return { deploy: true, reason: "daemon is not running and no STOP is set — restarting it" };
  }
  const createDrift = [ // W1-T4267 limits and W1-T6110 binds apply only at create: one path, same holds
    {
      noun: "resource policy drift",
      recycle: "automatic resource-policy recycle",
      details: resourcePolicyDrift.map(({ field, expected, actual }) => `${field} expected=${expected} actual=${actual}`),
    },
    {
      noun: "mount plan drift",
      recycle: "automatic mount-plan recycle",
      details: (i.mountPlanDrift ?? []).map(({ target, expected, actual }) => `${target} expected=${expected} actual=${actual ?? "absent"}`),
    },
    { noun: "launch settings drift", recycle: "automatic launch-settings recycle", details: (i.launchDrift ?? []).slice(0, 3) },
  ].filter((d) => d.details.length > 0);
  if (i.imageDriftOnly === true && createDrift.length > 0) {
    const what = createDrift.map((d) => `${d.noun} (${d.details.join(", ")})`).join("; ");
    if (stopUnknownOrSet) {
      return { deploy: false, reason: `${what}, but STOP is set or unknown — no automatic recycle` };
    }
    const failure = failureHold(i);
    if (failure.hold) {
      return { deploy: false, reason: `${what}; ${failure.why} — the automatic recycle backs off` };
    }
    return { deploy: true, reason: createDrift.map((d) => `${d.recycle}: ${d.details.join(", ")}`).join("; "), recycle: "create-drift" };
  }
  if (!restartReasons && !imageStale) {
    // W1-T3694: a running-stale daemon the tick ignores is NOT "up-to-date"; name it, and never
    // consume an operator's request over a fleet that is not current.
    if (runningStaleIgnoredByTick) {
      return {
        deploy: false,
        reason:
          i.runningHead !== undefined
            ? `daemon running stale code (install HEAD == origin/main; running head ${i.runningHead} ` +
              "predates it) — the recycle tick does not restart on mount staleness, which is the " +
              "daemon's own freshness check's job (W1-T3245)"
            : "daemon running head not recorded (install HEAD == origin/main) — mount staleness " +
              "cannot be ruled out, and the recycle tick does not restart on it either way (W1-T3245)",
        satisfied: undefined,
        ...(staleDaemonBlocker ? { blocker: staleDaemonBlocker } : {}),
      };
    }
    // "up-to-date" is reserved for an OBSERVED alive daemon on the current checkout (W1-T3694).
    return {
      deploy: false,
      reason:
        i.daemonAlive === true
          ? "up-to-date (install HEAD == origin/main, daemon alive and running it)"
          : "daemon liveness not observed (install HEAD == origin/main) — cannot confirm the " +
            "running code is actually current",
      // Only `daemonAlive === true` is OBSERVED; otherwise a request is never consumed.
      satisfied: i.daemonAlive === true ? true : undefined,
    };
  }
  // W1-T6282: a published image pending on the tick is an IMAGE RECYCLE on every path, DEPLOY_AUTO included
  // (2026-10-07: core's lacked `recycle` and was idle-gated on boot-settling instead of drained).
  const pendingImage = i.imageDriftOnly === true && imageStale && i.imagePublished === true
    ? ({ recycle: "image" } as const)
    : {};
  if (i.markerPresent) return { deploy: true, reason: `operator marker present + ${why}`, ...pendingImage };
  // IMAGE DRIFT RECYCLES ITSELF (operator ruling 2026-09-22), since mounted source already restarts itself.
  // Bounded: the tick only, a PUBLISHED image, STOP respected, failure back-off, the idle gate and health
  // check in runDeployCycle, and an opt-out. DEPLOY_AUTO keeps its own older path below.
  if (i.imageDriftOnly === true && imageStale && !i.autoMode && i.imageRecycleManual !== true) {
    if (stopUnknownOrSet) return { deploy: false, reason: `${why}, but STOP is set or unknown — no automatic recycle` };
    const image = i.newestBakedSha ? `the image for ${i.newestBakedSha.slice(0, 9)}` : "the new image";
    const failure = failureHold(i);
    if (failure.hold) {
      return { deploy: false, reason: `${why}; ${failure.why} — the automatic image recycle backs off` };
    }
    if (i.imagePublished === true) {
      return { deploy: true, reason: `automatic image recycle: ${why}, and ${image} is published`, recycle: "image" };
    }
    return {
      deploy: false,
      reason: `${why}, but ${image} is ${i.imagePublished === false ? "not published yet" : "of unknown publication"} — waiting for the build`,
    };
  }
  if (i.autoMode && alreadyFailed) {
    return { deploy: false, reason: `auto: origin/main already failed to deploy (${describeFailureKind(i.lastFailedKind)}) — not retried; see state/DEPLOY_FAILED` };
  }
  // Source-change pressure decides MOUNTED staleness; it never vetoes an image the tick found stale.
  if (i.autoMode && i.autoRestartPressure && !(i.imageDriftOnly === true && imageStale)) {
    if (i.autoRestartPressure.restart) {
      return {
        deploy: true,
        reason: `auto mode + ${why}; ${i.autoRestartPressure.reason}`,
      };
    }
    return {
      deploy: false,
      reason: `${why} but ${i.autoRestartPressure.reason}`,
    };
  }
  // W1-T4589: with image drift as the only staleness, auto mode waits for the build too; recycling
  // earlier restarts onto the old :latest image.
  if (i.autoMode && imageStale && !restartReasons && i.imagePublished !== true) {
    return {
      deploy: false,
      reason: `auto: ${why}, but the new image is ${i.imagePublished === false ? "not published yet" : "of unknown publication"} — waiting for the build`,
    };
  }
  if (i.autoMode) return { deploy: true, reason: `auto mode + ${why}`, ...pendingImage };
  return { deploy: false, reason: `${why} but no operator marker (human-gated; run rmd deploy)` };
}

export interface IdleProbe {
  /** Live Claude or Codex workers (build/review/probe). */
  workers: number;
  /** `*.lock` files under state/inflight/. */
  inflightLocks: number;
  /** `<name>.lock` files beside a run worktree (an active build). */
  worktreeLocks: number;
  /** Which probe reads FAILED, never folded into the counts: an unreadable read is UNKNOWN, never zero
   *  (`buildShellRoute`). Absent means every read succeeded. */
  unreadable?: readonly string[];
  /** W1-T5764 — booted recently, no `sweep.pass` since. Optional: absent means not settling. */
  bootSettling?: boolean;
}

/**
 * The idle gap the manual deploy used: no worker mid-flight, no in-flight task. The drain loop
 * staying alive is EXPECTED (the kickstart restarts it).
 */
export function daemonIsIdle(p: IdleProbe): boolean {
  // UNKNOWN is not idle; deferral is bounded by DEPLOY_IDLE_DEFER_CEILING_MS, and the alternative costs a SIGKILLed worker.
  if (p.unreadable !== undefined && p.unreadable.length > 0) return false;
  if (p.bootSettling === true) return false;
  return p.workers === 0 && p.inflightLocks === 0 && p.worktreeLocks === 0;
}

/** Why {@link daemonIsIdle} reads the probe busy (`boot-settling` among them); empty ⇔ idle. */
export function idleBlockers(p: IdleProbe): string[] {
  const out: string[] = [];
  if (p.unreadable !== undefined && p.unreadable.length > 0) out.push("unreadable");
  if (p.bootSettling === true) out.push("boot-settling");
  if (p.workers !== 0) out.push("workers");
  if (p.inflightLocks !== 0) out.push("inflight-locks");
  if (p.worktreeLocks !== 0) out.push("worktree-locks");
  return out;
}

/** W1-T5764 — BACKSTOP on how long a sweep-less boot counts as settling (first sweep: median ~8 min). */
export const BOOT_SETTLING_BACKSTOP_MS = 15 * 60_000;

/** Latest `daemon.boot` younger than `backstopMs` with no `sweep.pass` after it. No boot or no ledger
 *  is not settling; any other read failure is `unreadable`, never a quiet "not settling". */
export function readBootSettling(
  ledgerPath: string,
  nowMs: number,
  backstopMs: number = BOOT_SETTLING_BACKSTOP_MS,
): { settling: boolean; unreadable: boolean } {
  let text: string;
  try {
    text = readFileSync(ledgerPath, "utf8");
  } catch (err) {
    return { settling: false, unreadable: !lockReadFailureMeansZero(err) };
  }
  let bootMs: number | undefined;
  let swept = false;
  for (const line of text.split("\n")) {
    const isBoot = line.includes('"step":"daemon.boot"');
    if (!isBoot && !line.includes('"step":"sweep.pass"')) continue;
    const ts = /"ts":"([^"]+)"/.exec(line)?.[1];
    const ms = ts === undefined ? NaN : Date.parse(ts);
    if (!Number.isFinite(ms)) continue;
    if (isBoot) {
      if (bootMs === undefined || ms >= bootMs) {
        bootMs = ms;
        swept = false;
      }
    } else if (bootMs !== undefined && ms >= bootMs) {
      swept = true;
    }
  }
  if (bootMs === undefined || swept) return { settling: false, unreadable: false };
  return { settling: nowMs - bootMs < backstopMs, unreadable: false };
}

/** Does this `pgrep` failure mean a TRUE zero (exit 1, nothing matched)? An absent binary (ENOENT/127)
 *  or pgrep's fatal exits (2, 3) produced no answer and must never count as zero workers. */
export function pgrepFailureMeansZero(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { status?: unknown }).status === 1;
}

/** The worker command lines probeIdle counts — host `pgrep -f` and the container read alike. */
const WORKER_PROCESS_PATTERN = "claude --output-format|codex exec";

/** W1-T6260: workers in ONE container's `docker top <c> -eo pid,ppid,args` table, a match under a matching
 *  parent (codex's musl binary under its node wrapper) counted once. `undefined` when no row was read. */
export function countContainerWorkers(top: string): number | undefined {
  const rows = top
    .split("\n")
    .slice(1)
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null);
  if (rows.length === 0) return undefined;
  const re = new RegExp(WORKER_PROCESS_PATTERN);
  const matched = rows.filter((m) => re.test(m[3]));
  const pids = new Set(matched.map((m) => m[1]));
  return matched.filter((m) => !pids.has(m[2])).length;
}

/** Does this `readdirSync` failure mean no locks? Only ENOENT; EACCES, ENOTDIR, EIO and EMFILE may hide
 *  a directory full of locks. */
export function lockReadFailureMeansZero(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === "ENOENT";
}

/**
 * W1-T341: the ceiling on how long the idle gate may defer a deploy. `daemonIsIdle` conjoins GLOBAL
 * counters, so a quiet window can grow arbitrarily rare; 30 minutes is above a typical run. A forced
 * deploy SIGKILLs running work, survivable only because daemon.ts's crash recovery re-dispatches
 * orphaned runs on every boot.
 */
// Why: the sizing argument in full — docs/forensics/deployer.md#deploy_idle_defer_ceiling_ms
export const DEPLOY_IDLE_DEFER_CEILING_MS = 30 * 60_000;

export interface IdleGateResult {
  /** The raw {@link daemonIsIdle} reading this cycle. */
  idle: boolean;
  /** The deploy should proceed now — either genuinely idle, or the ceiling elapsed. */
  proceed: boolean;
  /** `proceed && !idle`: the ceiling fired over a fleet that is still busy. */
  forced: boolean;
  /** ms since this deferral began; 0 for a fresh deferral or an unwired {@link DeployDeps.deferredSince}. */
  waitedMs: number;
}

/** {@link daemonIsIdle} with a ceiling: `proceed: true` once idle, or once `waitedMs` reaches `ceilingMs`
 *  (`forced: true`). An undefined `deferredSinceMs` is a fresh deferral, so an unwired caller keeps the
 *  unbounded wait, never a surprise forced deploy. */
export function evaluateIdleGate(
  p: IdleProbe,
  deferredSinceMs: number | undefined,
  nowMs: number,
  ceilingMs: number = DEPLOY_IDLE_DEFER_CEILING_MS,
): IdleGateResult {
  const idle = daemonIsIdle(p);
  const waitedMs = deferredSinceMs === undefined ? 0 : Math.max(0, nowMs - deferredSinceMs);
  if (idle) return { idle: true, proceed: true, forced: false, waitedMs };
  const forced = waitedMs >= ceilingMs;
  return { idle: false, proceed: forced, forced, waitedMs };
}

/**
 * ONE WAY THIS HOST MIGHT RESTART THE DAEMON: `launchctl kickstart -k`, `deploy/recycle-container.sh`,
 * or a future mechanism. {@link selectRestartBackend} picks by capability, never `process.platform`
 * (W1-T3200 design (i)).
 */
export interface RestartBackend {
  /** Stable, human-legible name for logs/alerts (e.g. "launchctl", "recycle-container"). */
  name: string;
  /** Is this backend usable on THIS host now? MUST NOT throw: a throwing probe would abort selection
   *  over every later backend. */
  probe: () => boolean;
  /** What a restart would do, in words. Dry-run calls this, NEVER `restart()`, on every backend
   *  (design (v)). */
  describe: () => string;
  /** Perform the real restart. A script's refusal THROWS; the caller reports it verbatim and never retries,
   *  suppresses it, or falls back to another backend or `docker restart` (design (iii)). `bootedImage`
   *  starts that local image instead of the newest published one. */
  restart: (bootedImage?: string, beforeStart?: () => void) => void;
  /** Keep the image the healthy daemon now runs, so that a later rollback can start it. Never throws. */
  keepBootedImage?: () => void;
  /** The image a rollback starts, or why there is none. Omitted where the checkout alone is the code (launchd). */
  rollbackImage?: () => { image: string } | { image?: undefined; reason: string };
  /** W1-T6249: the backend PAUSES dispatch and waits (bounded) for in-flight work itself, so a busy
   *  automatic recycle is handed to it rather than idle-gated. */
  drainsItself?: boolean;
}

/** The outcome of probing {@link RestartBackend}s: which one is usable and why, so an unsupported host
 *  SAYS SO to the operator (design (ii)) instead of declining invisibly. */
export interface RestartSelection {
  backend?: RestartBackend;
  reason: string;
}

/**
 * Pick the first backend that PROBES available, in declaration order: CAPABILITY decides, never a
 * host label (design (i)). No usable backend is a loud, reported refusal (design (ii)), never a
 * silent no-op.
 */
export function selectRestartBackend(backends: readonly RestartBackend[]): RestartSelection {
  for (const backend of backends) {
    if (backend.probe()) return { backend, reason: `${backend.name} probed available` };
  }
  const tried = backends.map((b) => b.name);
  return {
    backend: undefined,
    reason:
      tried.length > 0
        ? `no usable restart backend on this host — probed and unavailable: ${tried.join(", ")}`
        : "no restart backends registered",
  };
}

/** The three ways a deploy can fail and poison the auto-retry, never interchangeable: a dirty checkout,
 *  bad code rolled back, or a pull with no usable restart. */
export type DeployFailureKind = "dirty-tree-conflict" | "health-check-rollback" | "restart-refused";

/** Render a recorded failure kind for the skip line; an unrecorded kind is stated as unknown, never assumed. */
export function describeFailureKind(kind: DeployFailureKind | undefined): string {
  if (kind === "dirty-tree-conflict") return "dirty-tree conflict — local files block the fast-forward";
  if (kind === "health-check-rollback") return "failed health-check";
  if (kind === "restart-refused") return "pulled but not restarted — no usable restart backend, or the backend refused";
  return "reason not recorded";
}

export interface TreeFfInputs {
  /** Paths with uncommitted local modifications (git status --porcelain). */
  dirtyFiles: string[];
  /** Paths the incoming fast-forward would change (git diff HEAD..origin/main). */
  incomingFiles: string[];
  /** True when local `path` is BYTE-IDENTICAL to the incoming blob. Omitted: nothing is discardable,
   *  the old abort-on-any-overlap behaviour. */
  sameAsIncoming?: (path: string) => boolean;
}

export interface TreeFfResult {
  ok: boolean;
  /** The locally-modified paths the ff would also touch AND whose content differs — a real conflict. */
  conflicting: string[];
  /** Overlapping paths whose local bytes already equal what the ff writes: lossless to discard. */
  discardable: string[];
}

/**
 * Fast-forward is safe IFF no locally-modified file is ALSO in the incoming diff with different
 * content; a divergent file aborts, never forced or reset. A byte-identical one is discardable,
 * which closed a ~2-hour deadlock on the daemon's own exhaust (2026-08-02).
 */
// Why: docs/forensics/deployer.md#treeffsafe
export function treeFfSafe(i: TreeFfInputs): TreeFfResult {
  const incoming = new Set(i.incomingFiles);
  const conflicting: string[] = [];
  const discardable: string[] = [];
  for (const f of i.dirtyFiles) {
    if (!incoming.has(f)) continue;
    if (i.sameAsIncoming?.(f)) discardable.push(f);
    else conflicting.push(f);
  }
  const ok = conflicting.length === 0;
  return { ok, conflicting, discardable };
}

/** A boot's progress rows in write order: paths (before plan sync), boot_held (PAUSE), boot. */
export const BOOT_PROGRESS_STEPS = ["daemon.paths", "daemon.boot_held", "daemon.boot"] as const;
export type BootProgressStep = (typeof BOOT_PROGRESS_STEPS)[number];

/** BACKSTOP (W1-T5722): once a `daemon.paths` or `daemon.boot_held` row shows a boot in progress, the
 *  wait for `daemon.boot` extends to this (a 45 s window rolled back images that then booted, one
 *  ~75 s). No progress row at all still fails at 45 s. */
export const BOOT_IN_PROGRESS_WINDOW_MS = 180_000;

/** BACKSTOP (W1-T18399): a container Docker shows running since the kickstart, never restarted, is still in its
 *  entrypoint's pre-node work. On 2026-12-23 (load 55 on 8 cores) `daemon.boot` came 67 to 134 s after the old
 *  container stopped, and seven booting daemons were rolled back at 45 s; this is over twice the slowest. */
export const CONTAINER_STARTING_WINDOW_MS = 300_000;

/** What Docker says about the container a recycle started; `unknown` when it could not be read. */
export type StartedContainer = "starting" | "stopped-or-restarted" | "unknown";

/** Judge one `docker inspect` answer, `{"State":{…},"RestartCount":n}`. Throws on text that is not JSON. */
export function startedContainerFrom(inspected: string, sinceMs: number): StartedContainer {
  const row = JSON.parse(inspected) as { State?: { Running?: unknown; Restarting?: unknown; StartedAt?: unknown } | null; RestartCount?: unknown } | null;
  const startedMs = Date.parse(String(row?.State?.StartedAt));
  if (typeof row?.State?.Running !== "boolean" || typeof row.RestartCount !== "number" || !Number.isFinite(startedMs)) return "unknown";
  return row.State.Running && row.State.Restarting !== true && row.RestartCount === 0 && startedMs > sinceMs ? "starting" : "stopped-or-restarted";
}

export interface HealthInputs {
  /** A completed boot or a held boot of the target head was observed AFTER the kickstart instant. */
  bootObserved: boolean;
  /** The latest qualifying boot is held; its fleet control accompanies deploy.ok. */
  held?: true;
  control?: string;
  /** Distinct non-zero daemon exits seen in the window (KeepAlive restart-storm). */
  crashCount: number;
  /** Boot-progress rows seen after the kickstart, for the verdict row. Omitted ⇒ none seen. */
  rowsSeen?: BootProgressStep[];
  /** Docker's last answer about the started container, for the verdict row. Omitted ⇒ never asked. */
  container?: StartedContainer;
}

export interface HealthOpts {
  /** Non-zero exits at/above this in the window ⇒ crash-loop. Default 3. */
  crashThreshold?: number;
}

export interface HealthResult {
  healthy: boolean;
  reason: string;
}

/** Count `daemon.boot` ledger lines strictly after `sinceMs`; absent ledger ⇒ 0. Standalone (W1-T244) so a
 *  test proves it reads identically across a rotation (docs/forensics/deployer.md#countledgerbootsafter). */
export function countLedgerBootsAfter(ledgerPath: string, sinceMs: number): number {
  let n = 0;
  try {
    for (const line of readFileSync(ledgerPath, "utf8").split("\n")) {
      if (!line.includes('"daemon.boot"') && !line.includes('"step":"daemon.boot"')) continue;
      const m = line.match(/"ts":"([^"]+)"/);
      if (m && Date.parse(m[1]) > sinceMs) n++;
    }
  } catch {
    /* no ledger yet — 0 boots observed */
  }
  return n;
}

/** Boot-progress rows strictly after `sinceMs`; held boots count only when they name the target head. */
export function readBootProgressAfter(ledgerPath: string, sinceMs: number, toHead?: string): { boots: number; seen: BootProgressStep[]; held?: true; control?: string } {
  let boots = 0;
  let held: { held: true; control?: string } | undefined;
  const seen = new Set<BootProgressStep>();
  try {
    for (const line of readFileSync(ledgerPath, "utf8").split("\n")) {
      const step = /"step":"(daemon\.(?:paths|boot_held|boot))"/.exec(line)?.[1] as BootProgressStep | undefined;
      const ts = step ? /"ts":"([^"]+)"/.exec(line)?.[1] : undefined;
      if (!step || !ts || !(Date.parse(ts) > sinceMs)) continue;
      seen.add(step);
      if (step === "daemon.boot") {
        boots++;
        held = undefined;
      } else if (step === "daemon.boot_held" && sameCommit(/"head_sha":"([0-9a-fA-F]{7,40})"/.exec(line)?.[1], toHead)) {
        boots++;
        held = { held: true, control: /"control":"([^"]+)"/.exec(line)?.[1] };
      }
    }
  } catch {
    /* no ledger yet — nothing observed, the same reading as countLedgerBootsAfter */
  }
  return { boots, seen: BOOT_PROGRESS_STEPS.filter((s) => seen.has(s)), ...held };
}

/** The `head_sha` on the most recent completed or sha-bearing held boot, the code the daemon loaded. `undefined`
 *  when no boot line carries one, which {@link decideDeployTrigger} treats as stale. */
export function readLatestBootSha(ledgerPath: string): string | undefined {
  let sha: string | undefined;
  try {
    for (const line of readFileSync(ledgerPath, "utf8").split("\n")) {
      if (!/"step":"daemon\.(?:boot|boot_held)"/.test(line)) continue;
      const m = line.match(/"head_sha":"([0-9a-fA-F]{7,40})"/);
      if (m) sha = m[1];
    }
  } catch {
    /* no ledger yet — nothing recorded */
  }
  return sha;
}

/**
 * The newest `daemon.boot` `head_sha` that is NOT `excludeSha`: {@link runDeployCycle}'s rollback target.
 * NEVER `installHead()`, which self-sync.ts may have moved to the broken head (2026-08-05: seven
 * rollbacks onto itself, docs/forensics/deployer.md#readlastgoodbootsha). `excludeSha` guards a failed
 * sha that wrote a boot line. `undefined` (nothing qualifies, or aged out of the live ledger) means
 * callers MUST fall back to `installHead()`.
 */
export function readLastGoodBootSha(ledgerPath: string, excludeSha?: string): string | undefined {
  let sha: string | undefined;
  try {
    for (const line of readFileSync(ledgerPath, "utf8").split("\n")) {
      if (!line.includes('"daemon.boot"') && !line.includes('"step":"daemon.boot"')) continue;
      const m = line.match(/"head_sha":"([0-9a-fA-F]{7,40})"/);
      if (m && !(excludeSha && sameCommit(m[1], excludeSha))) sha = m[1];
    }
  } catch {
    /* no ledger yet — nothing recorded */
  }
  return sha;
}

/** Healthy IFF a fresh boot was seen AND the daemon did not restart-storm. */
export function assessBootHealth(i: HealthInputs, opts: HealthOpts = {}): HealthResult {
  const threshold = opts.crashThreshold ?? 3;
  if (i.crashCount >= threshold) return { healthy: false, reason: `crash-loop: ${i.crashCount} non-zero exits in the window` };
  if (!i.bootObserved) return { healthy: false, reason: "no daemon.boot heartbeat within the health window" };
  return { healthy: true, reason: "fresh boot observed, no crash-loop" };
}

function short(sha: string): string {
  return sha.slice(0, 9);
}

/** Console-up poll: ~30 s total, enough for a tsx boot without a 120 s supervisor cycle overlapping itself. */
const CONSOLE_UP_ATTEMPTS = 15;
const CONSOLE_UP_DELAY_MS = 2000;

/** The deploy tick's transient ref-lock retry budget, separate from the entrypoint's boot budget: the
 *  tick is a bounded supervisor attempt. */
const FETCH_LOCK_RETRY_MAX = 3;
const FETCH_LOCK_RETRY_PAUSE_MS = 250;

// ── The orchestrated cycle (all side effects injected) ─────────────────────────

/** W1-T8311: the serve launcher held its replace on a named admission refusal; nothing was changed. */
export interface ServeReplaceHold {
  held: string;
  detail: string;
}

export interface PendingFreshnessRebuild {
  reason: string;
  since_ms: number;
}
export interface FreshnessRebuildHandoff extends PendingFreshnessRebuild {
  requested_at_ms: number;
  deadline_ms: number;
}
export interface FreshnessRebuildState {
  pending(): PendingFreshnessRebuild | undefined;
  setPending(record: PendingFreshnessRebuild | undefined): void;
  handoff(): FreshnessRebuildHandoff | undefined;
  setHandoff(record: FreshnessRebuildHandoff | undefined): void;
  cadenceMs(nowMs: number): number | undefined;
}

/** One observation per tick: a pull, a skip, or a refusal before the pull. Intra-tick rows are not cadence. */
export function deployTickCadenceMs(lines: readonly string[], nowMs: number): number | undefined {
  const times = new Set<number>();
  for (const line of lines) {
    try {
      const value: unknown = JSON.parse(line);
      if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
      const row = value as { step?: unknown; phase?: unknown; ts?: unknown };
      if (row.step !== "deploy.pulled" && row.step !== "deploy.skip" && row.step !== "deploy.abort_dirty_tree" &&
          !(row.step === "deploy.not_idle" && row.phase === "pre-pull")) continue;
      if (typeof row.ts !== "string") continue;
      const at = Date.parse(row.ts);
      if (Number.isFinite(at) && at <= nowMs) times.add(at);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // A torn ledger append is no cadence observation.
    }
  }
  const sorted = [...times].sort((a, b) => a - b);
  return sorted.length < 2 ? undefined : sorted.at(-1)! - sorted.at(-2)!;
}

/** The same mounted state directory is visible to the daemon and the host deploy process. */
export function freshnessRebuildState(stateDir: string): FreshnessRebuildState {
  const read = (name: string): Record<string, unknown> | undefined => {
    try {
      const value: unknown = JSON.parse(readFileSync(join(stateDir, name), "utf8"));
      if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`invalid ${name}`);
      return value as Record<string, unknown>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const write = (name: string, record: unknown): void => {
    const path = join(stateDir, name);
    if (record !== undefined) { writeAtomic(path, JSON.stringify(record)); return; }
    try { unlinkSync(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  };
  const pending = (record: Record<string, unknown> | undefined): PendingFreshnessRebuild | undefined => {
    if (record === undefined) return undefined;
    if (typeof record.reason !== "string" || typeof record.since_ms !== "number" || !Number.isFinite(record.since_ms)) {
      throw new Error("invalid pending rebuild");
    }
    return { reason: record.reason, since_ms: record.since_ms };
  };
  return {
    pending: () => {
      const recorded = pending(read("DEPLOY_PENDING_REBUILD"));
      if (recorded) return recorded;
      const fit = read("DEPLOY_FIT_DEFERRAL");
      return fit === undefined ? undefined : pending({ ...fit, reason: "restart-deferred-fit" });
    },
    setPending: record => write("DEPLOY_PENDING_REBUILD", record),
    handoff: () => {
      const record = read("FRESHNESS_REBUILD_HANDOFF");
      const rebuild = pending(record);
      if (!record || !rebuild) return undefined;
      if (typeof record.requested_at_ms !== "number" || !Number.isFinite(record.requested_at_ms) ||
          typeof record.deadline_ms !== "number" || !Number.isFinite(record.deadline_ms) || record.deadline_ms <= record.requested_at_ms) {
        throw new Error("invalid freshness rebuild handoff");
      }
      return { ...rebuild, requested_at_ms: record.requested_at_ms, deadline_ms: record.deadline_ms };
    },
    setHandoff: record => write("FRESHNESS_REBUILD_HANDOFF", record),
    cadenceMs: nowMs => deployTickCadenceMs(readFileSync(join(stateDir, LEDGER_FILENAME), "utf8").split("\n"), nowMs),
  };
}

function settleFreshnessRebuildHandoff(deps: DeployDeps, action: "taken" | "lapsed"): void {
  const handoff = deps.rebuildState?.handoff();
  if (!handoff) return;
  const expired = deps.now() >= handoff.deadline_ms;
  if (action === "lapsed" && !expired) return;
  deps.rebuildState!.setHandoff(undefined);
  deps.log("deploy.freshness_rebuild_handoff", { ...handoff, action: expired ? "lapsed" : action });
}

function rebuildStateEffect(deps: DeployDeps, effect: () => void): void {
  try { effect(); }
  catch (error) { deps.log("deploy.freshness_rebuild_handoff", { action: "state_error", reason: String(error) }); }
}

export interface DeployDeps {
  rebuildState?: FreshnessRebuildState;
  log: (step: string, data?: Record<string, unknown>) => void;
  now: () => number;
  /** git fetch origin (updates remote-tracking refs; never touches the working tree). */
  fetch: () => void;
  installHead: () => string;
  originMain: () => string;
  markerPresent: () => boolean;
  autoMode: () => boolean;
  lastFailedHead: () => string | undefined;
  /** The recorded reason `lastFailedHead` failed, so the skip line can state it. */
  lastFailedKind?: () => DeployFailureKind | undefined;
  /** Is the daemon process alive? Omitted ⇒ liveness is simply not observed (today's behaviour). */
  daemonAlive?: () => boolean | undefined;
  /** Is a STOP marker set? Omitted ⇒ unknown, which the trigger treats as PRESENT (fail-safe). */
  stopPresent?: () => boolean | undefined;
  /** Local bytes at `path` == the blob `ref` would write there. Optional: absent ⇒ no discards. */
  sameAsIncoming?: (path: string, ref: string) => boolean;
  /** Drop a local file proven byte-identical to the incoming blob (checkout if tracked, else rm). */
  discardLocal?: (path: string) => void;
  /** The sha the running daemon recorded at ITS boot; undefined if none has. */
  runningHead: () => string | undefined;
  /** W1-T3240: how many BAKED-PATH commits the running IMAGE predates ({@link bakedPathCommitsBehind}
   *  over `/etc/rmd-build-sha`); {@link runningHead} reads the checkout and cannot substitute. Omitted
   *  leaves the decision as before image drift; `undefined` from a reader is UNKNOWN, never "current". */
  imageBakedCommitsBehind?: () => number | undefined;
  /** W1-T4267: compare policy arguments with Docker HostConfig. Undefined means UNKNOWN. */
  resourcePolicyDrift?: () => ResourcePolicyDrift[] | undefined;
  /** W1-T13981: raise the running container's limits to `drift`'s expected values; throws when one does not take. */
  raiseResourcePolicy?: (drift: readonly ResourcePolicyDrift[]) => void;
  mountPlanDrift?: () => MountPlanDrift[] | undefined; // W1-T6110; undefined means UNKNOWN
  launchDrift?: () => string[] | undefined; // W1-T19456; undefined means UNKNOWN
  // ── SERVE POLICY CONVERGENCE (serve-policy-convergence.ts) ── wired for the primary instance only.
  /** remudero-serve's live HostConfig against the serve role's policy; undefined is UNKNOWN. */
  servePolicyDrift?: () => ResourcePolicyDrift[] | undefined;
  /** Is a PAUSE marker set? Omitted or undefined reads as set. */
  pausePresent?: () => boolean | undefined;
  /** Has the supervisor an unfinished handoff (ledger)? undefined reads as in progress. */
  serveHandoffInProgress?: () => boolean | undefined;
  /** Is remudero-serve running and not restarting? */
  serveHealthy?: () => boolean | undefined;
  /** `deploy/serve-container.sh --replace`; throws when the launcher refuses or fails. W1-T8311: a host-pressure
   *  refusal before the first destructive step RETURNS a {@link ServeReplaceHold}, a hold and never a failure. */
  replaceServe?: () => void | ServeReplaceHold;
  /** W1-T18693: raise the running container's limits to `drift`'s expected values; throws when one does not take. */
  growServe?: (drift: ResourcePolicyDrift[]) => void;
  servePolicyLastFailedAtMs?: () => number | undefined;
  recordServePolicyFailure?: (message: string, atMs: number) => void;
  clearServePolicyFailure?: () => void;
  /** The newest origin/main commit touching {@link IMAGE_BAKED_PATHS}. */
  newestBakedSha?: () => string | undefined;
  /** Is an image CONTAINING that commit published (W1-T4809: tagged with it or built from a descendant)?
   *  `undefined` = could not tell. Asked only on drift. */
  imagePublished?: (sha: string) => boolean | undefined;
  /** W1-T4809: is an acr-build run queued or in progress? `undefined` never licenses a dispatch. */
  imageBuildInFlight?: () => boolean | undefined;
  /** W1-T4809: dispatch `acr-build.yml` on main. Throws when it could not be dispatched. */
  dispatchImageBuild?: () => void;
  /** state/DEPLOY_IMAGE_MANUAL present. */
  imageRecycleManual?: () => boolean;
  /** When the recorded deploy failure happened, from state/DEPLOY_FAILED. */
  lastFailedAtMs?: () => number | undefined;
  dirtyFiles: () => string[];
  incomingFiles: (from: string, to: string) => string[];
  /** Each merged change whose daemon impact adds restart pressure; optional for older callers. */
  pendingChanges?: (from: string, to: string) => DeployWorthChange[];
  /** Persisted accumulator for scored-but-not-yet-restarted merged changes. */
  restartPressureState?: () => DeployRestartPressureState;
  /** Store the accumulator after scoring, and reset it after a completed restart. */
  setRestartPressureState?: (state: DeployRestartPressureState) => void;
  /** Optional uplift judge. Omitted means deterministic path scoring only. */
  restartWorthJudge?: DeployWorthJudge;
  /** Recorded, tunable threshold with its rationale. */
  restartScoreThreshold?: () => RecordedDeployRestartThreshold;
  /** Hard ceiling on restart frequency, distinct from the score threshold. */
  restartRateCeilingMs?: () => number;
  /** git pull --ff-only / merge --ff-only origin/main. Throws on a non-ff. */
  pullFf: () => void;
  /** git reset --hard <ref> — rollback only (recovery). */
  resetHard: (ref: string) => void;
  /** The newest sha the daemon is OBSERVED to have booted on, excluding `excludeSha` ({@link readLastGoodBootSha}).
   *  Omitted: the rollback falls back to `installHead()`, never to no rollback. */
  lastGoodBootSha?: (excludeSha: string) => string | undefined;
  probeIdle: () => IdleProbe;
  /** launchctl kickstart -k the daemon job; the fallback backend when `restartBackends` is omitted. */
  kickstart: () => void;
  /** OPTIONAL: the restart backends usable on THIS host, tried in probe order (W1-T3200). Omitted: one
   *  always-available backend wrapping `kickstart`. Covers the DAEMON restart only, not the console. */
  restartBackends?: () => readonly RestartBackend[];
  /** Poll for boot health for the configured window; returns what was observed. */
  waitBootHealth: (sinceMs: number, toHead?: string) => HealthInputs;
  /** Record a failure for the operator (state/DEPLOY_FAILED) + the failed HEAD. */
  alert: (message: string, failedHead: string, kind: DeployFailureKind) => void;
  /** Consume the operator marker after a terminal outcome (success or rollback). */
  clearMarker: () => void;
  /** Retract the recorded failure (state/DEPLOY_FAILED + DEPLOY_LAST_FAILED) once a deploy is VERIFIED
   *  healthy; without it the latch outlived later `deploy.ok` rows by days (2026-09-29). */
  clearFailure?: (observedCurrentHead?: string) => void;

  // ── PERSISTING REFUSAL (W1-T6062) ── a backend refusing every recycle left only a marker and an hourly
  // row (2026-10-04 to 10-06). W1-T8138: a drain refusal names its blockers, and their settling drives the
  // retry. All OPTIONAL: an omitting caller keeps one marker and row, and the hour's back-off.
  /** The last drain refusal's blockers, persisted because each cycle is a fresh process. */
  drainRefusal?: () => DrainRefusalRecord | undefined;
  /** Store the drain refusal, or clear it with `undefined`. */
  setDrainRefusal?: (record: DrainRefusalRecord | undefined) => void;
  /** W1-T12294: since when a recycle has waited for a tick at which it fits (state/DEPLOY_FIT_DEFERRAL). */
  fitDeferral?: () => { since_ms: number } | undefined;
  /** Store the fit deferral, or clear it with `undefined`. */
  setFitDeferral?: (record: { since_ms: number } | undefined) => void;
  /** Has this blocker yielded or finished since the refusal? `undefined` = could not tell, which holds the retry. */
  blockerSettled?: (blocker: DrainBlocker, refusal: DrainRefusalRecord) => boolean | undefined;
  /** The streak of consecutive same-reason refusals, persisted because each cycle is a fresh process. */
  refusalStreak?: () => RefusalStreak | undefined;
  /** Store the streak, or clear it with `undefined`; false reports a failed removal. */
  setRefusalStreak?: (streak: RefusalStreak | undefined) => void | boolean;
  /** Open (or update) the one needs-human issue for this instance and reason; returns its url. */
  escalateRefusal?: (refusal: PersistingRefusal) => string | undefined;
  /** Close that issue once a recycle is VERIFIED healthy. */
  closeRefusalIssue?: (url: string, comment: string) => void;
  /** A verified recycle ended a streak whose issue url was spooled for the daemon to post: drop the
   *  spooled escalation, or spool the close of the one it opened. */
  withdrawRefusal?: (refusal: { instance: string; key: string }, comment: string) => void;
  /** The daemon instance this deployer serves, for naming the escalation. */
  refusalInstance?: () => string | undefined;

  // ── DEFERRAL CEILING (W1-T341) ── each cycle is a fresh one-shot, so the idle-gate wait needs a persisted
  // clock. All OPTIONAL: an omitting caller keeps `waitedMs` 0, the unbounded wait ({@link evaluateIdleGate}).
  /** When this deploy attempt's deferral began, or `undefined` if none is tracked. */
  deferredSince?: () => number | undefined;
  /** Record the start of a new deferral (only called when none is tracked yet). */
  setDeferredSince?: (ms: number) => void;
  /** Clear the deferral clock once it stops applying (no trigger, a conflict abort, or the gate let it proceed). */
  clearDeferredSince?: () => void;

  // ── CONSOLE RESTART ── `rmd serve` loads its code once via tsx, so it serves stale code until restarted
  // (once for two days: docs/forensics/deployer.md#deploydeps--the-console-restart-fields).
  /** launchctl kickstart -k the CONSOLE job (same mechanism as `kickstart`, serve label). */
  kickstartConsole: () => void;
  /** The console job's current pid, for before/after evidence in the ledger. */
  consolePid: () => number | undefined;
  /** Poll the configured port for a listener (no service token needed, impl-BZ); true once serving. */
  waitConsoleUp: () => boolean;
  /** Operator-visible alert that does NOT write the failed-HEAD marker, unlike {@link DeployDeps.alert}:
   *  a console failure must never freeze the pipeline for a sha the DAEMON deployed healthily. */
  alertConsoleOnly: (message: string) => void;
}

export interface DeployOpts {
  /** When true, run the WHOLE sequence but skip the real kickstart (validation). */
  dryRun?: boolean;
  /** W1-T3245: the watchdog tick's RECYCLE-only reading — see {@link TriggerInputs.imageDriftOnly}. */
  imageDriftOnly?: boolean;
  health?: HealthOpts;
  /** Override {@link DEPLOY_IDLE_DEFER_CEILING_MS}; tests only. */
  idleDeferCeilingMs?: number;
}

export interface DeployResult {
  deployed: boolean;
  reason: string;
  fromHead?: string;
  toHead?: string;
  rolledBackTo?: string;
  /** Files pulled but not yet restarted (idle vanished before kickstart) — retry next tick. */
  pulledPendingRestart?: boolean;
  /** The console was kickstarted this cycle (only ever after the daemon verified healthy). */
  consoleRestarted?: boolean;
  /** The console returned to listening within its window. `false` = loud failure, NOT a rollback. */
  consoleHealthy?: boolean;
  /** W1-T3694: {@link Decision.blocker} carried through on a skip, for the ledger row and `rmd deploy-run`. */
  blocker?: StaleRunningDaemonBlocker;
}

// ── A RECYCLE THAT KEEPS REFUSING IS ESCALATED (W1-T6062) ──────────────────────────────────────
// Tiered: the first refusal keeps the marker and `deploy.restart_refused` row; one recurring across
// consecutive ATTEMPTS (same instance and reason; W1-T8138) logs `deploy.refusal_persisting`; at
// REFUSAL_ESCALATE_AT it opens ONE needs-human issue per instance and reason, closed by a VERIFIED
// recycle. FALSIFIER: test/a-recycle-that-keeps-refusing-is-escalated.test.ts.

/** Consecutive refused attempts at which the refusal is logged as persisting. */
export const REFUSAL_PERSISTING_AT = 2;
/** Consecutive refused attempts at which the one needs-human issue is opened. */
export const REFUSAL_ESCALATE_AT = 3;

/** The run of consecutive same-reason refusals for one instance. */
export interface RefusalStreak {
  /** Digest of the normalised refusal reason — the "same reason" key. */
  key: string;
  count: number;
  firstAtMs: number;
  lastAtMs: number;
  /** The issue opened for this streak, once it has been. */
  issueUrl?: string;
  failedHead?: string;
}

/** What the escalation path is told about a persisting refusal. */
export interface PersistingRefusal {
  instance: string;
  key: string;
  count: number;
  firstAtIso: string;
  lastAtIso: string;
  /** Baked-path commits the running image predates; `undefined` = could not tell. */
  lagCommits: number | undefined;
  /** The refusal's own message, verbatim. */
  message: string;
  /** The refusal's own remedy line. */
  remedy: string;
  toHead: string;
  backend: string;
}

/** Stable key for "the same refusal": digits and whitespace are normalised so counts and timestamps do not differ. */
export function refusalReasonKey(message: string): string {
  const reason = message.split(/\r?\n/).filter((line) => !/^\s*(smoke-output\||recycle-blockers-json:)/.test(line)).join("\n");
  const norm = reason.replace(/\d+/g, "#").replace(/\s+/g, " ").trim().toLowerCase();
  return createHash("sha256").update(norm).digest("hex").slice(0, 10);
}

/** The refusal's own remedy: a line it labels as one, else its last non-empty line. */
export function refusalRemedyLine(message: string): string {
  const lines = message.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0 && !l.startsWith("smoke-output|") && !l.startsWith("recycle-blockers-json:"));
  const labelled = lines.find((l) => /^(remedy|fix|to fix|next|hint|run|re-?run|declared)\b/i.test(l));
  return labelled ?? lines[lines.length - 1] ?? "(the refusal carried no message)";
}

/** Record ONE refused recycle: count it, log it as persisting once it recurs, and escalate once it
 *  persists. Never throws, so an escalation fault cannot break the cycle. */
function recordRefusal(deps: DeployDeps, refusal: { toHead: string; backend: string; message: string }): void {
  if (!deps.setRefusalStreak) return;
  const nowMs = deps.now();
  const key = refusalReasonKey(refusal.message);
  const prior = deps.refusalStreak?.();
  const streak: RefusalStreak =
    prior && prior.key === key
      ? { ...prior, count: prior.count + 1, lastAtMs: nowMs }
      : { key, count: 1, firstAtMs: nowMs, lastAtMs: nowMs };
  streak.failedHead = refusal.toHead;
  const instance = deps.refusalInstance?.() ?? "default";
  const lagCommits = deps.imageBakedCommitsBehind?.();
  if (streak.count >= REFUSAL_PERSISTING_AT) {
    deps.log("deploy.refusal_persisting", {
      instance,
      count: streak.count,
      reason_key: key,
      baked_commits_behind: lagCommits ?? null,
      first_refused_at: fixedClock(streak.firstAtMs).iso(),
      to: short(refusal.toHead),
    });
  }
  if (streak.count >= REFUSAL_ESCALATE_AT && deps.escalateRefusal) {
    try {
      const url = deps.escalateRefusal({
        instance,
        key,
        count: streak.count,
        firstAtIso: fixedClock(streak.firstAtMs).iso(),
        lastAtIso: fixedClock(streak.lastAtMs).iso(),
        lagCommits,
        message: refusal.message,
        remedy: refusalRemedyLine(refusal.message),
        toHead: refusal.toHead,
        backend: refusal.backend,
      });
      if (url) streak.issueUrl = url;
      deps.log("deploy.refusal_escalated", { instance, count: streak.count, issue: url ?? null });
    } catch (err) {
      deps.log("deploy.refusal_escalation_failed", {
        instance,
        count: streak.count,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  try {
    deps.setRefusalStreak(streak);
  } catch (err) {
    deps.log("deploy.refusal_streak_unwritable", { error: err instanceof Error ? err.message : String(err) });
  }
}

/** W1-T12294: a recycle that does not fit is deferred to a later tick. No failure, no refusal streak, no alert. */
function deferRecycleForFit(deps: DeployDeps, f: DeferredFit, err: Error, fromHead: string, toHead: string): DeployResult {
  if (deps.fitDeferral?.() === undefined) {
    try {
      deps.setFitDeferral?.({ since_ms: f.since_ms });
    } catch (error) {
      deps.log("deploy.fit_deferral_unwritable", { error: error instanceof Error ? error.message : String(error) });
    }
  }
  deps.log("deploy.recycle_deferred_fit", {
    kind: "restart-deferred-fit",
    deferred_since: fixedClock(f.since_ms).iso(),
    deferred_s: f.deferred_s,
    bound_s: f.bound_s,
    bound_source: f.bound_source,
    counted_wait_s: f.counted_wait_s,
    rest_s: f.rest_s,
    step_left_s: f.step_left_s,
    runs_in_flight: f.runs_in_flight,
    to: short(toHead),
  });
  return { deployed: false, reason: `restart-deferred-fit: ${err.message}`, fromHead, toHead, pulledPendingRestart: true };
}

/** A verified healthy daemon ends the streak: close the issue it opened and forget the count. */
function retractRefusal(deps: DeployDeps, toHead: string, failedHead?: string): void {
  deps.setDrainRefusal?.(undefined); // a verified recycle ends the drain refusal's blocker list too
  deps.setFitDeferral?.(undefined);
  rebuildStateEffect(deps, () => deps.rebuildState?.setPending(undefined));
  const prior = deps.refusalStreak?.();
  if (!prior) return;
  const instance = deps.refusalInstance?.() ?? "default";
  let closed = false;
  const closing = `The daemon ${instance} at ${short(toHead)} was verified healthy after ${prior.count} refused window(s) — closing.`;
  if (prior.issueUrl && deps.closeRefusalIssue) {
    try {
      deps.closeRefusalIssue(prior.issueUrl, closing);
      closed = true;
    } catch (err) {
      deps.log("deploy.refusal_close_failed", {
        instance,
        issue: prior.issueUrl,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } else if (!prior.issueUrl && deps.withdrawRefusal) {
    try {
      deps.withdrawRefusal({ instance, key: prior.key }, closing);
    } catch (err) {
      deps.log("deploy.refusal_withdraw_failed", { instance, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (!deps.setRefusalStreak || deps.setRefusalStreak(undefined) === false) return;
  deps.log("deploy.failure_retracted", {
    marker: "DEPLOY_REFUSAL_STREAK",
    failed_head: prior.failedHead ?? failedHead ?? null,
    observed_current_head: toHead,
  });
  deps.log("deploy.refusal_cleared", { instance, count: prior.count, issue: prior.issueUrl ?? null, issue_closed: closed });
}

/**
 * Restart the console AFTER a deploy is verified healthy: `daemon.boot` follows a finished install, so
 * `node_modules` is never mid-install under it and it is never left on code about to roll back. A
 * CONSOLE FAILURE NEVER ROLLS BACK MAIN (the daemon is healthy); it raises a loud alert that skips the
 * failed-HEAD marker ({@link DeployDeps.alertConsoleOnly}).
 */
// Why: docs/forensics/deployer.md#restartconsole
export function restartConsole(deps: DeployDeps, toHead: string): { restarted: boolean; healthy: boolean } {
  const oldPid = deps.consolePid();
  deps.kickstartConsole();
  deps.log("deploy.console_kickstart", { to: short(toHead), old_pid: oldPid ?? null });

  if (deps.waitConsoleUp()) {
    const newPid = deps.consolePid();
    deps.log("deploy.console_ok", {
      to: short(toHead),
      old_pid: oldPid ?? null,
      new_pid: newPid ?? null,
      listening: true,
    });
    return { restarted: true, healthy: true };
  }

  const msg =
    `console did not return to listening after the deploy of ${short(toHead)} — the daemon is ` +
    `healthy on this sha and was NOT rolled back. launchd (KeepAlive) keeps retrying; if it stays ` +
    `down, check the serve log and kickstart it by hand.`;
  deps.log("deploy.console_unhealthy", { to: short(toHead), old_pid: oldPid ?? null, listening: false, rolled_back: false });
  deps.alertConsoleOnly(msg);
  return { restarted: true, healthy: false };
}

/** Run ONE supervisor cycle: a no-op unless a trigger fires AND the daemon is idle; restarts only at a
 *  verified idle gap and self-heals a bad deploy by rollback. Never throws on a routine no-op. */
export function runDeployCycle(deps: DeployDeps, opts: DeployOpts = {}): DeployResult {
  if (!opts.dryRun) rebuildStateEffect(deps, () => settleFreshnessRebuildHandoff(deps, "lapsed"));
  deps.fetch();
  const fromHead = deps.installHead();
  const origin = deps.originMain();
  const ceilingMs = opts.idleDeferCeilingMs ?? DEPLOY_IDLE_DEFER_CEILING_MS;

  const markerWasPresent = deps.markerPresent();
  const autoMode = deps.autoMode();
  const lastFailedHead = deps.lastFailedHead();
  const runningHead = deps.runningHead();
  let autoRestartPressure: TriggerInputs["autoRestartPressure"];
  const mountedStale = !sameCommit(fromHead, origin) || !sameCommit(runningHead, fromHead);
  const alreadyFailed = lastFailedHead !== undefined && origin === lastFailedHead;
  if (
    !markerWasPresent &&
    autoMode &&
    !alreadyFailed &&
    mountedStale &&
    deps.pendingChanges &&
    deps.restartPressureState &&
    deps.setRestartPressureState
  ) {
    const pressureNow = deps.now();
    try {
      const scoreFrom = runningHead && !sameCommit(runningHead, fromHead) ? runningHead : fromHead;
      const pressure = accumulateDeployRestartPressure(
        deps.pendingChanges(scoreFrom, origin),
        deps.restartPressureState(),
        {
          threshold: deps.restartScoreThreshold?.() ?? DEPLOY_RESTART_SCORE_THRESHOLD,
          nowMs: pressureNow,
          rateCeilingMs: deps.restartRateCeilingMs?.() ?? DEPLOY_RESTART_RATE_CEILING_MS,
          scoreChange: (change) => judgeDeployWorth(change, { judge: deps.restartWorthJudge }),
        },
      );
      for (const row of pressure.scoreRows) {
        const { step: _step, ...data } = row;
        deps.log(row.step, data);
      }
      deps.log(pressure.rateLimited ? DEPLOY_RESTART_RATE_LIMITED_STEP : DEPLOY_RESTART_PRESSURE_STEP, {
        decision: pressure.decision,
        reason: pressure.reason,
        total: pressure.total,
        threshold: pressure.threshold,
        threshold_reason: pressure.thresholdReason,
        scored_changes: pressure.scoreRows.length,
      });
      deps.setRestartPressureState(pressure.state);
      autoRestartPressure = {
        restart: pressure.wantRestart,
        reason: pressure.reason,
        total: pressure.total,
        threshold: pressure.threshold,
      };
    } catch (err) {
      const reason =
        `pending deploy changes unreadable (${err instanceof Error ? err.message : String(err)}) — ` +
        "failing closed to no automatic restart";
      deps.log(DEPLOY_RESTART_PRESSURE_STEP, {
        decision: "defer",
        reason,
        total: deps.restartPressureState().total,
        threshold: (deps.restartScoreThreshold?.() ?? DEPLOY_RESTART_SCORE_THRESHOLD).value,
        judge_failed: true,
      });
      autoRestartPressure = {
        restart: false,
        reason,
        total: deps.restartPressureState().total,
        threshold: (deps.restartScoreThreshold?.() ?? DEPLOY_RESTART_SCORE_THRESHOLD).value,
      };
    }
  }
  const imageBakedCommitsBehind = deps.imageBakedCommitsBehind?.();
  let resourcePolicyDrift = opts.imageDriftOnly === true ? deps.resourcePolicyDrift?.() : undefined;
  const mountPlanDrift = opts.imageDriftOnly === true ? deps.mountPlanDrift?.() : undefined;
  const launchDrift = opts.imageDriftOnly === true ? deps.launchDrift?.() : undefined;
  const imageDrift = opts.imageDriftOnly === true && (imageBakedCommitsBehind ?? 0) > 0;
  const newestBakedSha = imageDrift ? deps.newestBakedSha?.() : undefined;
  const imagePublished = newestBakedSha ? deps.imagePublished?.(newestBakedSha) : undefined;
  // W1-T4809: the registry ANSWERED that no image has the baked change, and a lost push event (two merges
  // seconds apart) can leave nothing building it. Dispatch once, only while no acr-build run is queued or running.
  if (newestBakedSha && imagePublished === false && deps.dispatchImageBuild && deps.imageBuildInFlight?.() === false) {
    try {
      deps.dispatchImageBuild();
      deps.log("deploy.image_build_dispatched", { baked: short(newestBakedSha), workflow: IMAGE_BUILD_WORKFLOW });
    } catch (err) {
      deps.log("deploy.image_build_dispatch_failed", {
        baked: short(newestBakedSha),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const stopPresent = deps.stopPresent?.();
  // W1-T8138: only a refusal whose record names blockers, with a reader for them, leaves the hour's back-off.
  // An unreadable blocker is unsettled and holds the retry.
  const drainRecord = deps.lastFailedKind?.() === "restart-refused" ? deps.drainRefusal?.() : undefined;
  const drainRefusal: DrainRefusalState | undefined =
    drainRecord && drainRecord.blockers.length > 0 && deps.blockerSettled
      ? {
          blockers: drainRecord.blockers,
          unsettled: drainRecord.blockers.filter((b) => deps.blockerSettled!(b, drainRecord) !== true),
        }
      : undefined;
  const decide = (): Decision => decideDeployTrigger({
    markerPresent: markerWasPresent,
    autoMode,
    autoRestartPressure,
    installHead: fromHead,
    originMain: origin,
    lastFailedHead,
    lastFailedKind: deps.lastFailedKind?.(),
    daemonAlive: deps.daemonAlive?.(),
    stopPresent,
    runningHead,
    // PRODUCER AND CONSUMER TOGETHER (the #1066 shape): an omitted reader yields `undefined`, which is UNKNOWN.
    imageBakedCommitsBehind,
    resourcePolicyDrift,
    mountPlanDrift,
    ...(launchDrift ? { launchDrift } : {}),
    imageDriftOnly: opts.imageDriftOnly,
    ...(newestBakedSha ? { newestBakedSha, imagePublished } : {}),
    imageRecycleManual: deps.imageRecycleManual?.(),
    lastFailedAtMs: deps.lastFailedAtMs?.(),
    nowMs: deps.now(),
    ...(drainRefusal ? { drainRefusal } : {}),
  });
  let decision = decide();
  // W1-T13981: limits that only rise reach the running container, so the recycle they alone asked for is not needed. Every
  // hold on that recycle (STOP, a recent failure) has already been weighed; a raise that does not take keeps the recycle.
  // An unread mount plan asks for no recreate by itself, so it does not stop a raise that needs none.
  const mountsUnchanged = mountPlanDrift === undefined || mountPlanDrift.length === 0;
  if (decision.recycle === "create-drift" && mountsUnchanged && resourcePolicyOnlyRises(resourcePolicyDrift ?? [])
    && deps.raiseResourcePolicy && opts.dryRun !== true) {
    const drift = resourcePolicyDrift!;
    try {
      deps.raiseResourcePolicy(drift);
      const left = deps.resourcePolicyDrift?.();
      if (left === undefined || left.length > 0) {
        throw new Error(`limits read back off the policy (${left?.map((d) => d.field).join(", ") ?? "unreadable"})`);
      }
      resourcePolicyDrift = left;
      deps.log("deploy.resource_policy_applied_live", { drift });
      decision = decide();
    } catch (err) {
      // deliberate: the recycle this decision already names is the fallback, and this row says why it was needed
      deps.log("deploy.resource_policy_live_failed", { drift, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (!opts.dryRun && deps.rebuildState) rebuildStateEffect(deps, () => {
    const previous = deps.rebuildState!.pending();
    deps.rebuildState!.setPending(decision.deploy && decision.recycle
      ? { reason: decision.reason, since_ms: previous?.since_ms ?? deps.now() } : undefined);
  });
  if (!decision.deploy) {
    deps.clearDeferredSince?.(); // nothing being deferred — no active deploy attempt
    // W1-T1239: no later tick revisits the `up-to-date` skip, so a request it satisfies is CONSUMED here,
    // gated on the `decision.satisfied` DATA rather than `reason` text.
    const request: "consumed" | "retained" | "none" = !markerWasPresent
      ? "none"
      : decision.satisfied
        ? "consumed"
        : "retained";
    if (request === "consumed") deps.clearMarker();
    if (decision.satisfied === true && sameCommit(fromHead, origin) && stopPresent === false) {
      deps.clearFailure?.(fromHead);
      retractRefusal(deps, fromHead, lastFailedHead);
    }
    // W1-T3694: the blocker rides the same skip row, naming both shas on one line.
    deps.log("deploy.skip", {
      reason: decision.reason,
      install: short(fromHead),
      origin: short(origin),
      request,
      ...(decision.blocker ? { blocker: decision.blocker } : {}),
    });
    return { deployed: false, reason: decision.reason, fromHead, ...(decision.blocker ? { blocker: decision.blocker } : {}) };
  }

  // Clean-tree guard — abort (never force) on a conflicting dirty tree.
  const tree = treeFfSafe({
    dirtyFiles: deps.dirtyFiles(),
    incomingFiles: deps.incomingFiles(fromHead, origin),
    sameAsIncoming: deps.sameAsIncoming ? (p) => deps.sameAsIncoming!(p, origin) : undefined,
  });
  if (!tree.ok) {
    deps.clearDeferredSince?.(); // blocked by the tree, not the idle gate — a distinct condition
    const msg = `deploy aborted: locally-modified files conflict with the fast-forward: ${tree.conflicting.join(", ")}`;
    deps.log("deploy.abort_dirty_tree", { conflicting: tree.conflicting });
    deps.alert(msg, origin, "dirty-tree-conflict");
    return { deployed: false, reason: "dirty-tree-conflict", fromHead };
  }
  // Lossless unblock: these already hold the bytes the ff would write (treeFfSafe). Logged by name so
  // the discard is never mistaken for a force-reset.
  if (tree.discardable.length > 0 && deps.discardLocal) {
    for (const f of tree.discardable) deps.discardLocal(f);
    deps.log("deploy.discarded_identical", { paths: tree.discardable, count: tree.discardable.length });
  }

  // THE RESTART SEAM (W1-T3200): probed CAPABILITIES pick the backend, never a platform string. Omitted:
  // one always-available fallback wrapping `kickstart` (Rule 25: a second implementation of the seam).
  const restartBackends: readonly RestartBackend[] = deps.restartBackends?.() ?? [
    {
      name: "kickstart",
      probe: () => true,
      describe: () => "the injected kickstart() dependency",
      restart: deps.kickstart,
    },
  ];

  // W1-T6249: A BUSY AUTOMATIC RECYCLE IS HANDED TO A BACKEND THAT DRAINS ITSELF (recycle-container.sh pauses
  // dispatch and waits, bounded); the idle gate only hopes for a gap, which on 2026-10-07 never came.
  const drainBackend = decision.recycle !== undefined ? selectRestartBackend(restartBackends).backend : undefined;
  const drainHandoff = drainBackend?.drainsItself === true;
  const handOff = (phase: string, fields: Record<string, unknown>): void => {
    deps.log("deploy.drain_handoff", { phase, recycle: decision.recycle, backend: drainBackend?.name, ...fields });
  };

  // Idle gate WITH A DEFERRAL CEILING (W1-T341): hold while a task is in flight, unless the deferral
  // has outlasted `ceilingMs` (see evaluateIdleGate).
  const probe1 = deps.probeIdle();
  const deferredSince1 = deps.deferredSince?.();
  const nowMs1 = deps.now();
  const gate1 = evaluateIdleGate(probe1, deferredSince1, nowMs1, ceilingMs);
  const gate1Fields = {
    waited_ms: gate1.waitedMs,
    ceiling_ms: ceilingMs,
    workers: probe1.workers,
    inflight_locks: probe1.inflightLocks,
    worktree_locks: probe1.worktreeLocks,
    unreadable: probe1.unreadable,
    boot_settling: probe1.bootSettling === true,
    blockers: idleBlockers(probe1),
  };
  if (!gate1.proceed && drainHandoff) {
    handOff("pre-pull", gate1Fields);
  } else if (!gate1.proceed) {
    if (deferredSince1 === undefined) deps.setDeferredSince?.(nowMs1); // start the clock, once
    deps.log("deploy.not_idle", { phase: "pre-pull", ...gate1Fields });
    return { deployed: false, reason: "not-idle (task in flight) — retry next interval", fromHead };
  }
  if (gate1.forced) {
    // The ceiling fired: the kickstart will SIGKILL in-flight work (see DEPLOY_IDLE_DEFER_CEILING_MS).
    deps.log("deploy.idle_ceiling_forced", { phase: "pre-pull", ...gate1Fields });
  }

  deps.pullFf();
  const toHead = deps.installHead();
  deps.log("deploy.pulled", { from: short(fromHead), to: short(toHead) });

  // RE-CHECK idle right before the kickstart: a task may have dispatched since. The pull is INERT on disk,
  // so aborting is safe; retry next tick on the same persisted clock.
  const probe2 = deps.probeIdle();
  const deferredSince2 = deps.deferredSince?.();
  const nowMs2 = deps.now();
  const gate2 = evaluateIdleGate(probe2, deferredSince2, nowMs2, ceilingMs);
  const gate2Fields = {
    waited_ms: gate2.waitedMs,
    ceiling_ms: ceilingMs,
    workers: probe2.workers,
    inflight_locks: probe2.inflightLocks,
    worktree_locks: probe2.worktreeLocks,
    unreadable: probe2.unreadable,
    boot_settling: probe2.bootSettling === true,
    blockers: idleBlockers(probe2),
  };
  if (!gate2.proceed && drainHandoff) {
    handOff("pre-kickstart", gate2Fields);
  } else if (!gate2.proceed) {
    if (deferredSince2 === undefined) deps.setDeferredSince?.(nowMs2); // start the clock, once
    deps.log("deploy.not_idle", {
      phase: "pre-kickstart",
      note: "pulled but NOT restarted — inert until a later idle tick",
      ...gate2Fields,
    });
    return { deployed: false, reason: "not-idle-at-kickstart — pulled, restart deferred", fromHead, toHead, pulledPendingRestart: true };
  }
  if (gate2.forced) {
    deps.log("deploy.idle_ceiling_forced", { phase: "pre-kickstart", ...gate2Fields });
  }

  // W1-T380: a deferral ends ONLY on a cycle that restarts, so dry-run keeps the persisted clock
  // (docs/forensics/deployer.md#rundeploycycle--the-dry-run-deferral-bug).
  if (opts.dryRun) {
    // DRY-RUN ON EVERY BACKEND (design (v)): `describe()` is read from each, `restart()` from none.
    deps.log("deploy.dry_run", {
      would_kickstart: true,
      to: short(toHead),
      retained_wait_ms: gate2.waitedMs,
      restart_backends: restartBackends.map((b) => ({ name: b.name, available: b.probe(), description: b.describe() })),
    });
    return { deployed: false, reason: "dry-run (pulled; kickstart skipped)", fromHead, toHead };
  }

  // THIS cycle restarts, so the episode ends. Cleared ABOVE the restart call, or the clock never
  // resets and every later tick forces a SIGKILL restart.
  deps.clearDeferredSince?.();

  const selection = selectRestartBackend(restartBackends);
  if (!selection.backend) {
    // NO USABLE BACKEND: refuse LOUDLY (design (ii)), never a silent decline. The pull is inert on disk
    // and the marker is kept, so a later tick retries like the idle-gate deferrals.
    deps.log("deploy.no_restart_backend", { to: short(toHead), reason: selection.reason });
    deps.setDrainRefusal?.(undefined);
    deps.alert(`deploy of ${toHead} was pulled but could not be restarted: ${selection.reason}`, toHead, "restart-refused");
    return { deployed: false, reason: `restart-refused: ${selection.reason}`, fromHead, toHead, pulledPendingRestart: true };
  }

  const kickstartAt = deps.now();
  try {
    if (decision.recycle && deps.rebuildState) {
      selection.backend.restart(undefined, () => rebuildStateEffect(deps, () => settleFreshnessRebuildHandoff(deps, "taken")));
    } else selection.backend.restart();
  } catch (err) {
    const deferred = err instanceof Error ? deferredFits.get(err) : undefined;
    if (deferred) return deferRecycleForFit(deps, deferred, err as Error, fromHead, toHead);
    // A BACKEND'S OWN REFUSAL IS AUTHORITATIVE (design (iii)): reported verbatim, never retried past,
    // suppressed, or replaced by another backend or a bare `docker restart`.
    const message = err instanceof Error ? err.message : String(err);
    const drainBlockers = parseDrainBlockers(message);
    deps.log("deploy.restart_refused", {
      to: short(toHead),
      backend: selection.backend.name,
      message,
      ...(drainBlockers ? { blockers: drainBlockers } : {}),
    });
    // W1-T8138: the next tick's retry is decided on this blocker list; a refusal naming none (pull, smoke,
    // health) clears a stale one and keeps the hour's back-off.
    deps.setDrainRefusal?.(drainBlockers ? { atMs: deps.now(), toHead, blockers: drainBlockers } : undefined);
    deps.alert(`deploy of ${toHead} was pulled but ${selection.backend.name} refused the restart: ${message}`, toHead, "restart-refused");
    recordRefusal(deps, { toHead, backend: selection.backend.name, message });
    return { deployed: false, reason: `restart-refused: ${message}`, fromHead, toHead, pulledPendingRestart: true };
  }
  deps.log("deploy.kickstart", { to: short(toHead), backend: selection.backend.name });

  const healthInputs = deps.waitBootHealth(kickstartAt, toHead);
  const health = assessBootHealth(healthInputs, opts.health);
  // W1-T5722: the verdict row names which boot-progress rows the window saw.
  const observedRows = healthInputs.rowsSeen ?? [];
  if (health.healthy) {
    deps.clearMarker();
    deps.clearFailure?.(toHead);
    retractRefusal(deps, toHead, lastFailedHead);
    deps.log("deploy.ok", { to: short(toHead), reason: health.reason, observed_rows: observedRows,
      ...(healthInputs.held ? { held: true, control: healthInputs.control } : {}) });
    selection.backend.keepBootedImage?.();
    deps.setRestartPressureState?.(
      resetDeployRestartPressure(deps.restartPressureState?.() ?? { total: 0, scoredShas: [] }, deps.now()),
    );
    // Restart the console ONLY here, once nothing can roll this sha back, and only under launchd: on the
    // container fleet launchctl threw ENOENT after every healthy recycle (2026-09-22T21:49:58Z).
    if (selection.backend.name === "recycle-container") {
      deps.log("deploy.console_skipped", { to: short(toHead), reason: `no launchd console job under the ${selection.backend.name} backend` });
      return { deployed: true, reason: "deployed + healthy", fromHead, toHead, consoleRestarted: false };
    }
    const con = restartConsole(deps, toHead);
    return {
      deployed: true,
      reason: "deployed + healthy",
      fromHead,
      toHead,
      consoleRestarted: con.restarted,
      consoleHealthy: con.healthy,
    };
  }

  // A restart starts the newest published image, the one that just failed; with no other booted image a
  // rollback would only stop the daemon again, so it is left as it is and the operator is told.
  const booted = selection.backend.rollbackImage?.();
  const leftRunning = (why: string): DeployResult => {
    deps.log("deploy.unhealthy_left_running", {
      failed: short(toHead),
      reason: health.reason,
      no_rollback: why,
      observed_rows: observedRows,
      ...(healthInputs.container === undefined ? {} : { container: healthInputs.container }),
    });
    deps.alert(`deploy of ${toHead} failed health-check (${health.reason}); the daemon was left as it is: ${why}`, toHead, "health-check-rollback");
    deps.clearMarker();
    return { deployed: false, reason: `health-check-failed-left-running: ${health.reason}`, fromHead, toHead };
  };
  if (booted !== undefined && booted.image === undefined) return leftRunning(booted.reason);

  // ROLLBACK to a head the daemon is OBSERVED to have booted on; `fromHead` may itself be the bad head
  // ({@link readLastGoodBootSha}), so it is only the fallback.
  const bootedSha = deps.lastGoodBootSha?.(toHead);
  const rollbackTo = bootedSha ?? fromHead;
  deps.log("deploy.unhealthy_rollback", {
    failed: short(toHead),
    reason: health.reason,
    rolling_back_to: short(rollbackTo),
    observed_rows: observedRows,
    ...(healthInputs.container === undefined ? {} : { container: healthInputs.container }),
    // Names a rollback that fell back to the install's own head, the shape that silently did nothing.
    anchor: bootedSha ? "booted" : "install-head",
    ...(booted === undefined ? {} : { image: booted.image }),
  });
  if (booted === undefined) deps.resetHard(rollbackTo);
  // The SAME backend selected above, not the raw `kickstart`: capability is decided once per cycle
  // (design (i)/(iii)), and this host may have no launchctl.
  if (booted === undefined) selection.backend.restart();
  else {
    // The image first, the checkout after it: an older checkout's script may not know how to start a kept image.
    try {
      selection.backend.restart(booted.image);
    } catch (err) {
      return leftRunning(`the rollback was refused: ${err instanceof Error ? err.message : String(err)}`);
    }
    deps.resetHard(rollbackTo);
  }
  deps.alert(`deploy of ${toHead} failed health-check (${health.reason}); rolled back to ${rollbackTo}`, toHead, "health-check-rollback");
  deps.clearMarker();
  return { deployed: false, reason: `health-check-failed-rolled-back: ${health.reason}`, fromHead, toHead, rolledBackTo: rollbackTo };
}

// ── Marker + alert file paths (state/) ──────────────────────────────────────────

/** Operator "please deploy at the next idle gap" request (`rmd deploy` writes it). */
export function deployMarkerPath(stateRoot: string): string {
  return join(stateRoot, "state", "DEPLOY_REQUESTED");
}
/** Explicit opt-in to deploy on ANY new main without a per-deploy marker. */
/** The operator's opt-out: present, image drift waits for `rmd deploy` like everything else. */
export function deployImageManualPath(stateRoot: string): string {
  return join(stateRoot, "state", "DEPLOY_IMAGE_MANUAL");
}

export function deployAutoPath(stateRoot: string): string {
  return join(stateRoot, "state", "DEPLOY_AUTO");
}
/** Last HEAD that failed health-check + rolled back (auto mode never retries it). */
export function deployLastFailedPath(stateRoot: string): string {
  return join(stateRoot, "state", "DEPLOY_LAST_FAILED");
}
/** Operator-facing failure alert. */
export function deployFailedAlertPath(stateRoot: string): string {
  return join(stateRoot, "state", "DEPLOY_FAILED");
}
/** W1-T341: since when THIS attempt has been deferred by the idle gate, the cross-cycle clock
 *  {@link evaluateIdleGate}'s ceiling measures (each `deploy-run` cycle is a fresh process). */
export function deployIdleDeferredSincePath(stateRoot: string): string {
  return join(stateRoot, "state", "DEPLOY_IDLE_DEFERRED_SINCE");
}
/** Accumulated daemon-impact score for merged changes not yet picked up by a healthy restart. */
export function deployRestartPressurePath(stateRoot: string): string {
  return join(stateRoot, "state", "DEPLOY_RESTART_PRESSURE");
}

/** W1-T8138: the last drain refusal's named blockers, the evidence the next tick's retry is decided on. */
export function deployDrainRefusalPath(stateRoot: string): string {
  return join(stateRoot, "state", "DEPLOY_DRAIN_REFUSAL");
}

/** W1-T6062: the persisted run of consecutive same-reason refused recycles. */
export function deployRefusalStreakPath(stateRoot: string): string {
  return join(stateRoot, "state", "DEPLOY_REFUSAL_STREAK");
}

/** `rmd deploy` — request a deploy at the next idle gap. */
export function requestDeploy(stateRoot: string, reason: string | undefined): void {
  const p = deployMarkerPath(stateRoot);
  writeAtomic(p, JSON.stringify({ reason, requestedAt: new Date().toISOString() }, null, 2));
}

// ── Real, injected side effects ─────────────────────────────────────────────────

export interface RealDeployOpts {
  selectedRegistryObservation?: SelectedRegistryConsumerOptions;
  /** The daemon's git checkout to fast-forward (its install path / repoRoot). */
  installPath: string;
  /** `<config.root>` (holds state/). */
  stateRoot: string;
  /** launchd job label to kickstart (e.g. com.remudero.daemon). */
  daemonLabel: string;
  /** launchd job label for the console (e.g. com.remudero.serve). */
  serveLabel: string;
  /** TCP port the console listens on — the no-auth health signal. */
  servePort: number;
  /** For `launchctl kickstart -k gui/<uid>/<label>`. */
  uid: number;
  ledgerPath: string;
  /** OPTIONAL since impl-EP: omitted ⇒ {@link buildDeployLogger} against `ledgerPath` (stdout AND the
   *  ledger). Supplied by tests that observe the calls. */
  log?: (step: string, data?: Record<string, unknown>) => void;
  /** Health window after kickstart (default 45s), extended to {@link BOOT_IN_PROGRESS_WINDOW_MS} once a
   *  boot is observed in progress (W1-T5722). */
  healthWindowMs?: number;
  /** Poll pace within the window (default 3s). */
  healthPollMs?: number;
  /** Injected blocking sleep (tests fake it; real = a busy-wait-free sleep). */
  sleep?: (ms: number) => void;
  /** W1-T3732: the daemon instance, passed to `recycle-container.sh` as `--instance`. Omitted ⇒ derived
   *  via {@link instanceForStateRoot}; still undefined ⇒ the script is invoked as before. */
  instance?: string;
  /** W1-T6062: open or update the one needs-human issue for a persisting refusal; returns its url.
   *  INJECTED (importing escalate.ts closes ten import cycles). Omitted ⇒ counted and logged, no issue. */
  escalateRefusal?: (refusal: PersistingRefusal) => string | undefined;
  /** W1-T6062 — close that issue with a citation once a recycle is verified healthy. */
  closeRefusalIssue?: (url: string, comment: string) => void;
  /** Withdraw a spooled refusal escalation once a recycle is verified healthy. */
  withdrawRefusal?: (refusal: { instance: string; key: string }, comment: string) => void;
  /** W1-T18169: the recent `fix.done` rows, archives included, read only while a fix round is in flight;
   *  INJECTED to keep the ledger memo out of this import closure. Omitted ⇒ no fix round is measured. */
  readDrainRows?: () => ReadonlyArray<Record<string, unknown>>;
  /** Injected subprocess runner (default execFileSync, utf8, RAW: `git status --porcelain`'s leading
   *  column is significant, so callers trim). Throws on a non-zero exit, like execFileSync. */
  execFile?: (cmd: string, args: string[], options?: { env: NodeJS.ProcessEnv }) => string;
}

/** Resolve the deploy supervisor's ledger from the state root it operates on, never the legacy
 *  `ledgerPath`, which may point at another instance's state. A relative or empty root is refused.
 */
export function deployLedgerPath(stateRoot: string): string {
  const validRoot =
    typeof stateRoot === "string" &&
    stateRoot.trim().length > 0 &&
    isAbsolute(stateRoot);
  if (!validRoot) {
    throw new Error(`cannot resolve deploy ledger — state root refused: ${String(stateRoot)}`);
  }
  return join(stateRoot, "state", LEDGER_FILENAME);
}

function parseDeployRestartPressureState(raw: string): DeployRestartPressureState {
  const parsed = JSON.parse(raw) as {
    total?: unknown;
    scoredShas?: unknown;
    lastRestartAtMs?: unknown;
  };
  const total = typeof parsed.total === "number" && Number.isFinite(parsed.total) && parsed.total > 0
    ? Math.floor(parsed.total)
    : 0;
  const scoredShas = Array.isArray(parsed.scoredShas)
    ? parsed.scoredShas.filter((sha): sha is string => typeof sha === "string" && sha.length > 0)
    : [];
  const lastRestartAtMs = typeof parsed.lastRestartAtMs === "number" && Number.isFinite(parsed.lastRestartAtMs)
    ? parsed.lastRestartAtMs
    : undefined;
  return {
    total,
    scoredShas,
    ...(lastRestartAtMs === undefined ? {} : { lastRestartAtMs }),
  };
}

/**
 * The deploy cycle's logger: stdout AND the ledger (impl-EP). Stdout alone hid 107 dirty-tree aborts
 * for eleven days (docs/forensics/deployer.md#builddeploylogger). `deploy.*` is already kept through
 * rotation by ledger.ts's health-window prefix rule. Best-effort: logging never fails a deploy.
 */
export function buildDeployLogger(
  ledgerPath: string,
  deps: { append?: typeof appendLedger; out?: (line: string) => void; now?: () => number } = {},
): (step: string, data?: Record<string, unknown>) => void {
  const append = deps.append ?? appendLedger;
  const out = deps.out ?? ((line: string) => console.log(line));
  const now = deps.now ?? (() => Date.now());
  return (step, data) => {
    out(`### [deploy] ${step}${data ? " " + JSON.stringify(data) : ""}`);
    try {
      append(ledgerPath, { run_id: `DEPLOY-${now()}`, task_id: "DEPLOY", step, ...(data ?? {}) });
    } catch {
      // stdout already carries it; a ledger write failure must not abort the deploy cycle.
    }
  };
}

/**
 * Wire {@link runDeployCycle}'s side effects to the real world: subprocesses through one injectable
 * `execFile`, file ops via node:fs against `stateRoot`. Health is judged by `daemon.boot` rows newer
 * than the kickstart: one is a clean boot, several a KeepAlive restart storm.
 */
/** W1-T4809: the workflow that builds the image, dispatched when a baked change has no build. */
export const IMAGE_BUILD_WORKFLOW = "acr-build.yml";
/** Run statuses that mean a build is still going to land. */
const IMAGE_BUILD_ACTIVE_STATUSES: readonly string[] = ["queued", "in_progress", "waiting", "pending", "requested"];
/** How many of the newest `image/*` tags are checked for one that contains the baked change. */
const IMAGE_TAG_SCAN_LIMIT = 10;

/**
 * W1-T14360: each pending commit's `Remudero-Task:` lines, read from its body (`%b`) as whole lines. Not
 * git's `%(trailers)`, which parses only the LAST paragraph and so misses a squash merge's trailer under
 * `Co-authored-by:` (39 of 400 commits found, against 381 here, measured 2026-11-22).
 */
const PENDING_COMMIT_TASKS_FORMAT = "--format=%x1e%H%x1f%b";
const TASK_TRAILER_LINE = /^Remudero-Task:\s*(\S+)\s*$/gm;

export function parsePendingCommitTasks(text: string): Map<string, string[]> {
  const tasks = new Map<string, string[]>();
  for (const record of text.split("\x1e")) {
    const split = record.indexOf("\x1f");
    if (split < 0) continue;
    const ids = [...new Set([...record.slice(split + 1).matchAll(TASK_TRAILER_LINE)].map((match) => match[1]!))];
    if (ids.length > 0) tasks.set(record.slice(0, split).trim(), ids);
  }
  return tasks;
}

/**
 * Tags each change with the tasks its commit names; a sha is read once while it stays pending. An
 * unreadable log tags nothing, so the minimum lifetime holds as without the trailer.
 */
export function pendingCommitTaskReader(git: (args: string[]) => Promise<string>) {
  let known = new Map<string, readonly string[] | undefined>();
  return async <C extends DeployWorthChange>(changes: readonly C[]): Promise<C[]> => {
    const unread = changes.map((change) => change.sha).filter((sha) => !known.has(sha));
    const read = new Map(known);
    if (unread.length > 0) {
      let text: string;
      try {
        text = await git(["log", "--no-walk=unsorted", PENDING_COMMIT_TASKS_FORMAT, ...unread]);
      } catch (error) {
        // Fail closed and uncached: an unreadable trailer names no task, and the next reading tries again.
        void error;
        return [...changes];
      }
      const parsed = parsePendingCommitTasks(text);
      for (const sha of unread) read.set(sha, parsed.get(sha));
    }
    known = new Map(changes.map((change) => [change.sha, read.get(change.sha)]));
    return changes.map((change) => {
      const tasks = known.get(change.sha);
      return tasks ? { ...change, tasks } : change;
    });
  };
}

/** `owner/name` of a github.com remote URL (https or ssh), else undefined. */
export function githubSlugOf(remoteUrl: string): string | undefined {
  return /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\s*$/.exec(remoteUrl.trim())?.[1];
}

type DeploySensorName = "newestBakedSha" | "imageBakedCommitsBehind" | "imagePublished" | "imageBuildInFlight" | "dispatchImageBuild";
export type AsyncDeploySensors = {
  [K in DeploySensorName]-?: (...args: Parameters<NonNullable<DeployDeps[K]>>) => Promise<ReturnType<NonNullable<DeployDeps[K]>>>;
} & Pick<DeployDeps, "imageRecycleManual">;

type DeploySensorExec = (cmd: string, args: string[]) => Promise<string>;

/** The fleet reconciler supplies its existing bounded GitHub transport. */
export function realDeploySensorsAsync(o: RealDeployOpts, gh: (args: string[]) => Promise<string>): AsyncDeploySensors {
  return realDeployDeps(o, (cmd, args) => {
    if (o.execFile) return Promise.resolve(o.execFile(cmd, args));
    return cmd === "gh" ? gh(args)
      : execFileRouted(cmd, args, { encoding: "utf8",
        ...(cmd === "docker" && args[0] === "inspect" ? { timeout: 10_000, maxBuffer: 64 * 1024 } : {}) }).then(({ stdout }) => stdout);
  });
}

type DeployFactName = "newestBakedSha" | "imagePublished" | "imageBuildInFlight" | "imageBakedCommitsBehind" | "imageRecycleManual";
/** Sync deploy deps or their async sensors: every getter may answer now or later. */
export type DeployFactSensors = {
  [K in DeployFactName]?: (...args: Parameters<NonNullable<DeployDeps[K]>>) =>
    ReturnType<NonNullable<DeployDeps[K]>> | Promise<ReturnType<NonNullable<DeployDeps[K]>>>;
};
/** W1-T9552: one pass's deploy facts; a getter that threw is kept by name so a reader can replay it. */
export interface DeployFacts {
  newestBakedSha?: string;
  imagePublished?: boolean;
  imageBuildInFlight?: boolean;
  imageBakedCommitsBehind?: number;
  imageRecycleManual?: boolean;
  thrown: Partial<Record<Exclude<DeployFactName, "newestBakedSha">, unknown>>;
}

/**
 * W1-T9552: the fleet-state reconciler's deploy facts, awaited once per pass; a failed read is
 * `undefined`. A `newestBakedSha` throw propagates; any other is kept in `thrown` so the reconciler
 * records `reconcile.unreadable`. `imageBuildInFlight` is read only for an unpublished image.
 */
export async function readDeployFactsAsync(sensors: DeployFactSensors): Promise<DeployFacts> {
  const facts: DeployFacts = { thrown: {} };
  const baked = await sensors.newestBakedSha?.();
  if (!baked) return facts;
  facts.newestBakedSha = baked;
  const read = async <K extends keyof DeployFacts["thrown"]>(name: K, get: () => unknown): Promise<void> => {
    try {
      (facts as unknown as Record<string, unknown>)[name] = await get();
    } catch (error) {
      // Kept, not erased: the snapshot reader rethrows it, so the row records `reconcile.unreadable`.
      facts.thrown[name] = error;
    }
  };
  await read("imagePublished", () => sensors.imagePublished?.(baked));
  if (facts.imagePublished === false) await read("imageBuildInFlight", () => sensors.imageBuildInFlight?.());
  await read("imageBakedCommitsBehind", () => sensors.imageBakedCommitsBehind?.());
  await read("imageRecycleManual", () => sensors.imageRecycleManual?.());
  return facts;
}

export function realDeployDeps(o: RealDeployOpts): DeployDeps;
export function realDeployDeps(o: RealDeployOpts, sensorExec: DeploySensorExec): Omit<DeployDeps, DeploySensorName> & AsyncDeploySensors;
export function realDeployDeps(o: RealDeployOpts, sensorExec?: DeploySensorExec): Omit<DeployDeps, DeploySensorName> & {
  [K in DeploySensorName]?: (...args: Parameters<NonNullable<DeployDeps[K]>>) =>
    ReturnType<NonNullable<DeployDeps[K]>> | Promise<ReturnType<NonNullable<DeployDeps[K]>>>;
} {
  o = { ...o };
  const selectedFile = runtimeInstanceRegistryPrivateFile();
  const selectedText = runtimeInstanceRegistryText();
  const selectedInstance = selectedText === undefined ? undefined
    : runtimeInstanceRegistryInstanceName() ?? instanceForStateRoot(selectedText, o.stateRoot);
  const selectedRow = selectedText === undefined || selectedInstance === undefined ? undefined : daemonInstanceRows(selectedText).get(selectedInstance);
  const containerNamespace = selectedRow !== undefined && normalisedDir(selectedRow.stateDir) !== normalisedDir(o.stateRoot);
  if (selectedFile !== undefined && (selectedRow === undefined || !isAbsolute(selectedRow.stateDir) || !isAbsolute(o.stateRoot)
    || !selectedRow.containerName || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(selectedRow.containerName)
    || instanceForStateRoot(selectedText!, selectedRow.stateDir) !== selectedInstance
    || (o.instance !== undefined && o.instance !== selectedInstance) || (containerNamespace && sensorExec === undefined))) {
    throw new InstanceRegistryRuntimeError("target_missing_or_mismatched");
  }
  const selectedPacket = selectedFile === undefined ? undefined : trustedInstanceRegistryLaunchPacket(selectedInstance);
  if (sensorExec !== undefined && selectedPacket !== undefined) {
    const transport = sensorExec, packet = selectedPacket.split("\n");
    sensorExec = async (cmd, args) => {
      await assertInstanceRegistryRuntimeCurrent();
      if (trustedInstanceRegistryLaunchPacket(selectedInstance) !== selectedPacket) throw new InstanceRegistryRuntimeError("revision_changed");
      if (containerNamespace) {
        try {
          const live = JSON.parse(await transport("docker", ["inspect", selectedRow!.containerName!, "--format",
            '{"Name":{{json .Name}},"Mounts":{{json .Mounts}},"Config":{"Env":{{json .Config.Env}}}}'])) as {
              Name?: unknown; Mounts?: Array<{ Type?: unknown; Source?: unknown; Destination?: unknown; RW?: unknown }>;
              Config?: { Env?: unknown };
            };
          const env = live.Config?.Env;
          const selectionName = Array.isArray(env) && env.some(value => typeof value === "string" && value.split("=")[0] === "RMD_SELECTED_INSTANCE_REGISTRY")
            ? "RMD_SELECTED_INSTANCE_REGISTRY" : "RMD_INSTANCE_REGISTRY";
          const expectedEnv = [`RMD_INSTANCE_NAME=${selectedInstance}`, `${selectionName}=${selectedFile}`,
            `RMD_INSTANCE_REGISTRY_DIGEST=${packet[2]}`, `RMD_INSTANCE_REGISTRY_FILE_BINDING=${packet[4]}`];
          const stateMounts = live.Mounts?.filter(mount => mount.Destination === o.stateRoot);
          const registryMounts = live.Mounts?.filter(mount => mount.Destination === selectedFile);
          if (selectedRow === undefined || selectedRow.containerName === undefined || live.Name !== `/${selectedRow.containerName}` || !Array.isArray(env)
            || expectedEnv.some(line => env.filter(value => typeof value === "string" && value.split("=")[0] === line.split("=")[0]).join() !== line)
            || stateMounts?.length !== 1 || stateMounts[0]!.Type !== "bind" || stateMounts[0]!.Source !== selectedRow.stateDir || stateMounts[0]!.RW !== true
            || registryMounts?.length !== 1 || registryMounts[0]!.Type !== "bind" || registryMounts[0]!.RW !== false
            || typeof registryMounts[0]!.Source !== "string" || !isAbsolute(registryMounts[0]!.Source)) throw new Error("binding mismatch");
        } catch (error) {
          // Docker failure, malformed inspect and foreign mounts are unknown binding, never public/core facts.
          throw new InstanceRegistryRuntimeError(error instanceof SyntaxError ? "container_binding_malformed" : "container_binding_unqualified");
        }
        await assertInstanceRegistryRuntimeCurrent();
      }
      const result = await transport(cmd, args);
      await assertInstanceRegistryRuntimeCurrent();
      return result;
    };
  }
  const ledgerPath = deployLedgerPath(o.stateRoot);
  const selectedObserver = o.selectedRegistryObservation === undefined ? selectedRegistryObserverInContext()
    : createSelectedRegistryObserver(o.selectedRegistryObservation);
  const clock = (): number => Date.now();
  const exec = o.execFile ?? ((cmd: string, args: string[], options?: { env: NodeJS.ProcessEnv }) =>
    execFileSync(cmd, args, { encoding: "utf8", ...options }).toString());
  const drive = <R>(steps: DeploySteps<R>): R | Promise<R> => driveDeploySteps(steps, sensorExec !== undefined);
  const execSensor = (cmd: string, args: string[]) => deployStep(() => sensorExec ? sensorExec(cmd, args) : exec(cmd, args));
  function git(args: readonly string[]): string;
  function git(args: readonly string[], run: DeploySensorExec): Promise<string>;
  function git(args: readonly string[], run: (cmd: string, argv: string[]) => string | Promise<string> = exec): string | Promise<string> {
    return run("git", ["-C", o.installPath, ...args]);
  }
  const gitSensor = (args: readonly string[]) => deployStep(() => sensorExec ? git(args, sensorExec) : git(args));
  const sleep = o.sleep ?? ((ms: number) => exec("sleep", [String(Math.ceil(ms / 1000))]));
  const log = o.log ?? buildDeployLogger(ledgerPath);
  const windowMs = o.healthWindowMs ?? 45_000;
  const pollMs = o.healthPollMs ?? 3_000;

  const isRefLockFailure = (error: unknown): boolean => {
    const e = error as { stderr?: unknown; message?: unknown } | null;
    return /cannot lock ref|unable to update local ref/i.test(`${String(e?.stderr ?? "")}\n${String(e?.message ?? error)}`);
  };

  const fetchWithRefLockRetry = (): void => {
    for (let attempt = 1; attempt <= FETCH_LOCK_RETRY_MAX; attempt += 1) {
      try {
        git(["fetch", "origin", "--quiet"]);
        if (attempt > 1) {
          log("deploy.fetch_recovered", { attempt, max_attempts: FETCH_LOCK_RETRY_MAX, reason: "ref-lock" });
        }
        return;
      } catch (error) {
        if (!isRefLockFailure(error) || attempt === FETCH_LOCK_RETRY_MAX) throw error;
        log("deploy.fetch_retry", { attempt, max_attempts: FETCH_LOCK_RETRY_MAX, reason: "ref-lock" });
        sleep(FETCH_LOCK_RETRY_PAUSE_MS);
      }
    }
  };


  // ── THE RESTART SEAM'S TWO REAL BACKENDS (W1-T3200) ── selected by PROBED capability, never
  // `process.platform`: launchctl where it exists (macOS), else `deploy/recycle-container.sh` with a
  // docker client on PATH (the Linux fleet host). See {@link selectRestartBackend}.
  const isBinaryAbsent = (err: unknown): boolean =>
    typeof err === "object" && err !== null && (err as { code?: unknown }).code === "ENOENT";
  const kickstartDaemon = () => {
    if (selectedPacket !== undefined) throw new InstanceRegistryRuntimeError("launcher_unsupported");
    observeSelectedRegistry(selectedObserver, "deploy-restart", lifecycleTarget,
      () => exec("launchctl", ["kickstart", "-k", `gui/${o.uid}/${o.daemonLabel}`]), true);
  };
  const launchctlBackend: RestartBackend = {
    name: "launchctl",
    // Probes the BINARY, not this job: `launchctl list` runs on any macOS host, so only ENOENT (the
    // binary absent, as on the Linux fleet host) reads as unavailable.
    probe: () => {
      if (selectedPacket !== undefined) return false;
      try {
        exec("launchctl", ["list"]);
        return true;
      } catch (err) {
        // Anything OTHER than ENOENT means launchctl RAN, and usable/not is all this probe answers.
        return !isBinaryAbsent(err);
      }
    },
    describe: () => `launchctl kickstart -k gui/${o.uid}/${o.daemonLabel}`,
    restart: kickstartDaemon,
  };
  const recycleContainerScript = join(o.installPath, "deploy", "recycle-container.sh");
  // W1-T3732: resolved ONCE per deps object from the deployed checkout's registry, and reused (W1-T3733)
  // for `--instance` and the image-sha container. Unreadable or absent is NOT a match: the invocation
  // stays as before, so a fault never selects a daemon or restores the unscoped default.
  const registryText = (() => {
    if (selectedText !== undefined) return selectedText;
    try {
      return readFileSync(daemonInstanceRegistryPath(o.installPath), "utf8");
    } catch {
      return undefined; // absent or unreadable — every consumer below keeps its pre-registry default
    }
  })();
  const registryStateRoot = selectedRow?.stateDir ?? o.stateRoot;
  const imageShaContainer = selectedRow === undefined
    ? registryText === undefined ? IMAGE_SHA_CONTAINER : imageShaContainerFor(registryText, registryStateRoot)
    : selectedRow.containerName!;
  const recycleInstance =
    o.instance ??
    (() => {
      try {
        return registryText === undefined ? undefined : instanceForStateRoot(registryText, o.stateRoot);
      } catch {
        // An absent or unreadable registry names no instance; keep the script's fail-closed unscoped refusal.
        return undefined;
      }
    })();
  const inflightDir = join(o.stateRoot, "state", "inflight");
  const lifecycleTarget = Object.freeze({ instanceName: recycleInstance, stateRoot: o.stateRoot,
    containerName: imageShaContainer, namespace: "host" as const });
  const readLedgerText = (): string => readFileSync(ledgerPath, "utf8");
  const fitDeferralPath = join(o.stateRoot, "state", "DEPLOY_FIT_DEFERRAL");
  const readFitDeferral = (): { since_ms: number } | undefined => {
    try {
      const r = JSON.parse(readFileSync(fitDeferralPath, "utf8")) as { since_ms?: unknown };
      return typeof r.since_ms === "number" && Number.isFinite(r.since_ms) ? { since_ms: r.since_ms } : undefined;
    } catch {
      return undefined; // absent or unreadable: no deferral yet, so this tick starts one
    }
  };
  /** W1-T18169: every measured fix round. A failed read is no sample: the lane keeps the build-based prediction
   *  and the derived-wait row names the error. */
  const readFixRounds = (): { durationsMs: number[]; error?: string } => {
    try {
      return { durationsMs: readFixRoundDurationsMs(o.readDrainRows?.() ?? []) };
    } catch (err) {
      return { durationsMs: [], error: err instanceof Error ? err.message : String(err) };
    }
  };
  /** W1-T8138: derive the drain wait from the ledger and the in-flight locks, and ledger what it read. */
  const deriveWaitFromState = (): (DerivedDrainWait & { runsInFlight: number; restS: number | undefined;
    bound: { bound_s: number; bound_source: "observed" | "no_history_fallback" } }) | undefined => {
    try {
      const text = readLedgerText();
      const lanes = readDrainWaitLanes(join(o.stateRoot, "state"), text, clock);
      const durationsMs = readImplementDurationsMs(text);
      const fixRounds = lanes.some(fixRoundClaimLane) ? readFixRounds() : undefined;
      const derived = deriveDrainWait(durationsMs, lanes, DRAIN_WAIT_FALLBACK_S, fixRounds?.durationsMs);
      const restS = readRecycleRestS(text);
      log("deploy.recycle_wait_derived", {
        wait_s: derived.waitS,
        source: derived.source,
        samples: derived.samples,
        quantile: derived.quantile,
        lanes: derived.lanes,
        ...(fixRounds === undefined ? {} : { fix_samples: fixRounds.durationsMs.length }),
        ...(fixRounds?.error === undefined ? {} : { fix_read_error: fixRounds.error }),
      });
      return {
        ...derived,
        runsInFlight: lanes.filter((lane) => lane.judged !== "ended").length,
        restS,
        bound: fitDeferralBound(durationsMs, restS ?? RECYCLE_REST_FALLBACK_S),
      };
    } catch (err) {
      log("deploy.recycle_wait_derive_failed", { error: err instanceof Error ? err.message : String(err) });
      return undefined; // unreadable ledger or lock dir: the script's labelled fallback applies
    }
  };
  // The last booted image is recorded as a never-started container made from it: Docker keeps an image a
  // container uses, so no prune removes it, and its label survives deploy/host-update.sh's container prune.
  const keptName = `${imageShaContainer}-last-booted`;
  const imageOf = (container: string): string | undefined => {
    try {
      const id = exec("docker", ["container", "inspect", "--format", "{{.Image}}", container]).trim();
      return /^sha256:[0-9a-f]{64}$/.test(id) ? id : undefined;
    } catch (err) {
      // No such container, or no Docker: nothing is known about its image.
      log("deploy.container_image_unread", { container, error: err instanceof Error ? err.message : String(err) });
      return undefined;
    }
  };
  const keepBootedImage = (): void => {
    const image = imageOf(imageShaContainer), kept = imageOf(keptName);
    if (image !== undefined && image === kept) return;
    try {
      if (image === undefined) throw new Error(`the image of ${imageShaContainer} could not be read`);
      if (kept !== undefined) exec("docker", ["container", "rm", keptName]);
      exec("docker", ["container", "create", "--name", keptName, "--label", "rmd.keep=last-booted", image, "true"]);
      log("deploy.booted_image_kept", { image });
    } catch (err) {
      log("deploy.booted_image_not_kept", { error: err instanceof Error ? err.message : String(err) });
    }
  };
  const recycleContainerBackend: RestartBackend = {
    name: "recycle-container",
    // Section 5 of the script: PAUSE, then a bounded wait for in-flight workers, refusing past it.
    drainsItself: true,
    // Usable when the SCRIPT is on this checkout AND a docker client is on PATH; everything past that is
    // the script's own refusal (design (iii)), never second-guessed here.
    probe: () => {
      if (!existsSync(recycleContainerScript)) return false;
      try {
        exec("docker", ["version", "--format", "{{.Client.Version}}"]);
        return true;
      } catch {
        return false; // docker absent, or unreachable — the script needs a working docker to run
      }
    },
    describe: () =>
      `${recycleContainerScript}${recycleInstance ? ` --instance ${recycleInstance}` : ""} ` +
      `(pause, drain, pull and replace the ${o.daemonLabel} container)`,
    keepBootedImage,
    rollbackImage: () => {
      const image = imageOf(keptName);
      if (image === undefined) return { reason: "no image is recorded as booted" };
      return image === imageOf(imageShaContainer) ? { reason: "the last image that booted is the one that failed" } : { image };
    },
    restart: (bootedImage, beforeStart) => observeSelectedRegistry(selectedObserver, "deploy-recycle", lifecycleTarget, () => {
      if (selectedPacket !== undefined && trustedInstanceRegistryLaunchPacket(selectedInstance) !== selectedPacket) {
        throw new InstanceRegistryRuntimeError("revision_changed");
      }
      // W1-T3732: NAME THE INSTANCE. The script REFUSES an unscoped invocation when the registry declares
      // instances (W1-T3596), which made every automated restart a refusal (2026-09-17T13:07:36Z). An
      // unresolved instance still invokes it bare, so the refusal stands rather than a guess.
      const script = [recycleContainerScript, ...(recycleInstance ? ["--instance", recycleInstance] : []),
        ...(bootedImage === undefined ? [] : ["--local-image", bootedImage])];
      const env: NodeJS.ProcessEnv = { ...process.env, RMD_RECYCLE_CALLER: "deploy-tick" };
      const runScript = (wait?: string) => {
        if (wait !== undefined) env.RMD_RECYCLE_WAIT_S = wait;
        beforeStart?.();
        if (selectedPacket === undefined) return exec("bash", script, { env });
        const packet = selectedPacket.split("\n");
        try {
          return exec("bash", script, { env: { ...env, ...selectedRegistryLaunchEnv(packet[1]!, packet[2]!, packet[3]!) } });
        } catch {
          // Child/OS errors can contain private binding bytes.
          throw new InstanceRegistryRuntimeError("launcher_failed");
        }
      };
      // W1-T8138: the drain wait comes from the lanes in flight; with no run history (or an operator's
      // RMD_RECYCLE_WAIT_S) the script keeps its labelled fallback.
      const derived = deriveWaitFromState();
      const useDerived = derived !== undefined && derived.source !== "no_history_fallback";
      // W1-T12247: a recycle that cannot end within the tick's deploy step is not started and pauses nothing.
      // With no run in flight the script waits for nothing, so no wait is counted.
      const ownWait = process.env.RMD_RECYCLE_WAIT_S ?? "";
      const stepEndsAt = process.env.RMD_DEPLOY_STEP_ENDS_AT ?? "";
      const waitS = /^\d+$/.test(ownWait) ? Number(ownWait) : useDerived ? derived.waitS : DRAIN_WAIT_FALLBACK_S;
      const fit = recycleWaitFits({
        waitS: derived?.runsInFlight === 0 ? 0 : waitS,
        stepEndsAtS: /^\d+$/.test(stepEndsAt) ? Number(stepEndsAt) : undefined,
        nowS: Math.floor(clock() / 1000),
        restS: derived?.restS ?? RECYCLE_REST_FALLBACK_S,
      });
      log("deploy.recycle_wait_fit", {
        wait_s: waitS,
        wait_source: /^\d+$/.test(ownWait) ? "environment" : useDerived ? "derived" : "script_fallback",
        runs_in_flight: derived?.runsInFlight ?? null,
        rest_source: derived?.restS === undefined ? "fallback" : "observed",
        ...fit,
      });
      if (!fit.fits) {
        const bound = derived?.bound ?? fitDeferralBound([], fit.rest_s);
        const nowMs = clock();
        const sinceMs = readFitDeferral()?.since_ms ?? nowMs;
        const deferredS = Math.max(0, Math.floor((nowMs - sinceMs) / 1000));
        const handoffWaitS = (fit.step_left_s ?? 0) - fit.rest_s;
        if (deferredS > bound.bound_s && handoffWaitS >= DRAIN_WAIT_GRANULARITY_S) {
          log("deploy.recycle_bounded_handoff", {
            wait_s: handoffWaitS,
            step_left_s: fit.step_left_s,
            rest_s: fit.rest_s,
            bound_s: bound.bound_s,
            deferred_since: fixedClock(sinceMs).iso(),
          });
          runScript(String(handoffWaitS));
          return;
        }
        throw deferredFitError(
          `recycle not started: it does not fit the deploy step. The wait is ${fit.counted_wait_s} s and a recycle needs ` +
            `${fit.rest_s} s outside its wait, but the step ends in ${fit.step_left_s} s. No pause was written.\n` +
            "Remedy: wait for the runs in flight to end, or run deploy/recycle-container.sh by hand, where no step limit applies.",
          {
            since_ms: sinceMs,
            deferred_s: deferredS,
            ...bound,
            counted_wait_s: fit.counted_wait_s,
            rest_s: fit.rest_s,
            step_left_s: fit.step_left_s,
            runs_in_flight: derived?.runsInFlight ?? null,
          },
        );
      }
      // A non-empty operator wait overrides the derived default.
      runScript(useDerived ? env.RMD_RECYCLE_WAIT_S || String(derived.waitS) : undefined);
    }, true),
  };

  return {
    log,
    rebuildState: freshnessRebuildState(join(o.stateRoot, "state")),
    now: clock,
    fetch: () => {
      fetchWithRefLockRetry();
    },
    installHead: () => git(["rev-parse", "HEAD"]).trim(),
    originMain: () => git(["rev-parse", "origin/main"]).trim(),
    markerPresent: () => existsSync(deployMarkerPath(o.stateRoot)),
    autoMode: () => existsSync(deployAutoPath(o.stateRoot)),
    lastFailedHead: () => {
      try {
        return readFileSync(deployLastFailedPath(o.stateRoot), "utf8").trim() || undefined;
      } catch {
        return undefined;
      }
    },
    lastFailedKind: () => {
      try {
        const k = (JSON.parse(readFileSync(deployFailedAlertPath(o.stateRoot), "utf8")) as { kind?: string }).kind;
        return k === "dirty-tree-conflict" || k === "health-check-rollback" || k === "restart-refused" ? k : undefined;
      } catch {
        return undefined; // absent/legacy/corrupt ⇒ "reason not recorded", never a guess
      }
    },
    // Byte-identity via BLOB SHA through the injected `git` helper. Decoded strings can false-MATCH binary
    // content (invalid UTF-8 collapses to U+FFFD), and `git diff --quiet` ignores UNTRACKED files, the very
    // exhaust this handles; hashing the working file covers both exactly. ANY failure answers false, so
    // only a positive match can unblock a deploy.
    sameAsIncoming: (path, ref) => {
      try {
        const local = git(["hash-object", "--", path]).trim();
        const incoming = git(["rev-parse", `${ref}:${path}`]).trim();
        return local.length > 0 && local === incoming;
      } catch {
        return false;
      }
    },
    // Tracked ⇒ restore from HEAD; untracked ⇒ remove. Never `reset --hard`: only paths proven byte-identical, one at a time.
    discardLocal: (path) => {
      const tracked = (() => {
        try {
          git(["ls-files", "--error-unmatch", "--", path]);
          return true;
        } catch {
          return false;
        }
      })();
      if (tracked) git(["checkout", "--", path]);
      else unlinkSync(join(o.installPath, path));
    },
    runningHead: () => readLatestBootSha(ledgerPath),
    // W1-T3240: THE PRODUCER, shipped with its consumer. `/etc/rmd-build-sha` is baked at build time, the only
    // sha here not read off the bind mount; read via `docker exec` like scripts/fleet-heartbeat.sh (W1-T496).
    // A failure means the container is down: UNKNOWN, never a restart.
    imageBakedCommitsBehind: () => drive((function* (): DeploySteps<number | undefined> {
      let sha: string | undefined;
      try {
        sha = (yield* execSensor("docker", ["exec", imageShaContainer, "cat", IMAGE_BUILD_SHA_PATH])).trim();
      } catch {
        return undefined; // container down / no docker — UNKNOWN, never "current"
      }
      // W1-T9094 — a build (daemon) container is stale only for the image inputs it executes.
      const role = process.env.RMD_RESOURCE_POLICY_ROLE;
      const baked = (yield* roleScopedBakedCommitsBehindSteps(sha, (args) => drive(gitSensor(args)), role, log));
      // W1-T4061: a playwright-core bump is image drift too, though only in the root lockfile. UNKNOWN only
      // when BOTH readings are, so one unreadable signal never swallows the other.
      const dependencies = (yield* imageDependenciesCommitsBehindSteps(sha, (args) => drive(gitSensor(args))));
      // A known positive survives an independent unknown, but a known zero cannot erase it.
      if ((baked ?? 0) > 0 || (dependencies ?? 0) > 0) return (baked ?? 0) + (dependencies ?? 0);
      return baked === undefined || dependencies === undefined ? undefined : 0;
    })()),
    resourcePolicyDrift: () =>
      // W1-T4267: the policy is evaluated by the SAME sourced shell file recycle-container.sh applies;
      // either side unreadable ⇒ UNKNOWN.
      readResourcePolicyDrift(
        exec,
        o.installPath,
        process.env.RMD_RESOURCE_POLICY_ROLE === "serve" ? "serve" : "build",
        process.env.RMD_RESOURCE_POLICY_CONTAINER || imageShaContainer,
        o.stateRoot, // a learned memory.high (deploy/memory-high-tuner.sh) is current, not drift
      ),
    raiseResourcePolicy: (drift) =>
      applyResourcePolicyLive(exec, o.installPath, process.env.RMD_RESOURCE_POLICY_CONTAINER || imageShaContainer, drift),
    mountPlanDrift: () => // the launcher's own scratch_plan, from the checkout the recycle launches with
      readMountPlanDrift(exec, o.installPath, o.stateRoot, process.env.RMD_RESOURCE_POLICY_CONTAINER || imageShaContainer),
    launchDrift: () => readLaunchDrift(exec, o.installPath, o.stateRoot, process.env.RMD_RESOURCE_POLICY_CONTAINER || imageShaContainer),
    newestBakedSha: () => drive((function* (): DeploySteps<string | undefined> {
      let newestBaked: string | undefined;
      try {
        newestBaked = (yield* gitSensor(["log", "-1", "--format=%H", "origin/main", "--", ...IMAGE_BAKED_PATHS])).trim() || undefined;
      } catch {
        newestBaked = undefined; // no git answer — the tick treats the image's publication as UNKNOWN and waits
      }
      // W1-T10366: the same semantic input pair that the workflow builds, not the latest touch.
      const newestPlaywright = (yield* newestImageDependencyInputShaSteps((args) => drive(gitSensor(args))));
      if (!newestPlaywright) return undefined; // Do not label an older baked commit current when dependency history is unknown.
      if (!newestBaked) return newestPlaywright;
      try {
        const bakedDistance = Number.parseInt((yield* gitSensor(["rev-list", "--count", `${newestBaked}..origin/main`])).trim(), 10);
        const playwrightDistance = Number.parseInt((yield* gitSensor(["rev-list", "--count", `${newestPlaywright}..origin/main`])).trim(), 10);
        if (Number.isFinite(bakedDistance) && Number.isFinite(playwrightDistance)) {
          return playwrightDistance <= bakedDistance ? newestPlaywright : newestBaked;
        }
      } catch {
        // fall through to the baked-path reading below
      }
      return newestBaked;
    })()),
    // Each image is tagged with its triggering commit (acr-build.yml), so the tag exists once it is published.
    imagePublished: (sha: string) => drive((function* (): DeploySteps<boolean | undefined> {
      const image = registryText === undefined ? undefined : imageRefFor(registryText, registryStateRoot);
      if (!image) return undefined;
      const repository = image.replace(/:[^:/]+$/, "");
      const ref = `${repository}:${sha}`;
      const errorText = (error: unknown): string => {
        const e = error as { message?: unknown; stderr?: unknown } | null;
        return `${String(e?.message ?? error)}\n${String(e?.stderr ?? "")}`;
      };
      const authFailure = (error: unknown): boolean =>
        /unauthorized|authentication required|authentication failed|requested access.*denied|\b401\b/i
          .test(errorText(error));
      const classify = (error: unknown): boolean | undefined =>
        !authFailure(error) && /no such manifest|manifest unknown|not found/i.test(errorText(error))
          ? false : undefined;
      // W1-T4809: a build of a DESCENDANT of `sha` carries the change too; its `image/<date>-<sha7>` git tag
      // names the commit and the registry confirms that commit's full-sha tag.
      const containingImagePublished = function* (): DeploySteps<boolean> {
        try {
          const tags = (yield* gitSensor(["tag", "--list", "image/*", "--sort=-creatordate"]))
            .split("\n").map((l) => l.trim()).filter(Boolean).slice(0, IMAGE_TAG_SCAN_LIMIT);
          for (const tag of tags) {
            try {
              const built = (yield* gitSensor(["rev-list", "-n", "1", tag])).trim();
              if (!/^[0-9a-f]{40}$/i.test(built)) continue;
              (yield* gitSensor(["merge-base", "--is-ancestor", sha, built])); // exit 1 (not an ancestor) throws
              (yield* execSensor("docker", ["manifest", "inspect", `${repository}:${built}`]));
              log("deploy.image_published_by_descendant", { baked: sha.slice(0, 9), built: built.slice(0, 9), tag });
              return true;
            } catch (skip) {
              void skip; // not an ancestor, unreadable tag, or that image is not in the registry — next
            }
          }
        } catch (unlisted) {
          void unlisted; // no tag list — nothing further to prove; the exact-tag answer stands
        }
        return false;
      };
      try {
        (yield* execSensor("docker", ["manifest", "inspect", ref]));
        return true;
      } catch (err) {
        if (!authFailure(err)) {
          // Only a registry that answered "no such tag" is a no; network trouble stays unknown.
          const exact = classify(err);
          return exact === false && (yield* containingImagePublished()) ? true : exact;
        }
      }
      // ACR's Docker token can expire under a valid Azure CLI session: refresh once and re-read the SAME tag.
      // Neither a failed refresh nor a second auth failure is absence.
      const registry = /^([a-z0-9-]+)\.azurecr\.io\//i.exec(image)?.[1];
      if (!registry) return undefined;
      let method: "managed-identity" | "stored-login" | "none" = "none";
      try {
        const refresh = JSON.parse(yield* execSensor("bash", [join(o.installPath, "deploy", "acr-login.sh"), "--probe", registry])) as {
          status?: unknown; method?: unknown; reason?: unknown;
        };
        if ((refresh.method !== "managed-identity" && refresh.method !== "stored-login" && refresh.method !== "none") || typeof refresh.status !== "number"
          || typeof refresh.reason !== "string") throw new Error("invalid registry authentication result");
        method = refresh.method;
        if (refresh.status !== 0 || method === "none") {
          log("deploy.image_auth_refresh", { outcome: "failed", registry, method, reason: refresh.reason });
          return undefined;
        }
      } catch (error) {
        log("deploy.image_auth_refresh", { outcome: "failed", registry, method,
          reason: error instanceof SyntaxError ? "registry authentication result was malformed" : "registry authentication helper failed" });
        return undefined;
      }
      try {
        (yield* execSensor("docker", ["manifest", "inspect", ref]));
        log("deploy.image_auth_refresh", { outcome: "recovered", registry, method });
        return true;
      } catch (err) {
        const published = classify(err);
        log("deploy.image_auth_refresh", { outcome: published === false ? "absent" : "unknown", registry, method });
        return published === false && (yield* containingImagePublished()) ? true : published;
      }
    })()),
    // W1-T4809: the two seams that heal a build nobody started, against this checkout's origin. Any
    // failure is UNKNOWN, never "no build running".
    imageBuildInFlight: () => drive((function* (): DeploySteps<boolean | undefined> {
      try {
        const slug = githubSlugOf((yield* gitSensor(["remote", "get-url", "origin"])));
        if (!slug) return undefined;
        const runs = JSON.parse((yield* execSensor("gh", [
          "run", "list", "-R", slug, "--workflow", IMAGE_BUILD_WORKFLOW, "--limit", "30", "--json", "status",
        ]))) as { status?: unknown }[];
        if (!Array.isArray(runs)) return undefined;
        return runs.some((r) => typeof r.status === "string" && IMAGE_BUILD_ACTIVE_STATUSES.includes(r.status));
      } catch {
        return undefined; // no CLI / no auth / no network — never a licence to dispatch
      }
    })()),
    dispatchImageBuild: () => drive((function* (): DeploySteps<void> {
      const slug = githubSlugOf((yield* gitSensor(["remote", "get-url", "origin"])));
      if (!slug) throw new Error("origin is not a github.com remote");
      (yield* execSensor("gh", ["workflow", "run", IMAGE_BUILD_WORKFLOW, "-R", slug, "--ref", "main"]));
    })()),
    imageRecycleManual: () => existsSync(deployImageManualPath(o.stateRoot)),
    lastFailedAtMs: () => {
      try {
        const at = Date.parse((JSON.parse(readFileSync(deployFailedAlertPath(o.stateRoot), "utf8")) as { at?: string }).at ?? "");
        return Number.isFinite(at) ? at : undefined;
      } catch {
        return undefined; // no failure recorded (or unreadable) — no back-off applies
      }
    },
    // The rollback anchor, from the same live ledger as `runningHead` (not `installHead()`; see runDeployCycle).
    lastGoodBootSha: (excludeSha) => readLastGoodBootSha(ledgerPath, excludeSha),
    dirtyFiles: () =>
      git(["status", "--porcelain"])
        .split("\n")
        .map((l) => l.slice(3).trim())
        .filter(Boolean),
    incomingFiles: (from, to) =>
      git(["diff", "--name-only", `${from}..${to}`]).split("\n").map((l) => l.trim()).filter(Boolean),
    pendingChanges: (from, to) => {
      if (sameCommit(from, to)) return [];
      const shas = git(["rev-list", "--reverse", `${from}..${to}`]).split("\n").map((l) => l.trim()).filter(Boolean);
      return shas.map((sha) => ({
        sha,
        subject: git(["log", "-1", "--format=%s", sha]).trim(),
        files: git(["diff-tree", "--no-commit-id", "--name-only", "-r", sha])
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean),
      }));
    },
    restartPressureState: () => {
      try {
        return parseDeployRestartPressureState(readFileSync(deployRestartPressurePath(o.stateRoot), "utf8"));
      } catch {
        /* Missing or corrupt pressure state means no score has been durably observed. */
        return { total: 0, scoredShas: [] };
      }
    },
    setRestartPressureState: (state) => {
      writeAtomic(deployRestartPressurePath(o.stateRoot), JSON.stringify(state, null, 2));
    },
    restartScoreThreshold: () => DEPLOY_RESTART_SCORE_THRESHOLD,
    restartRateCeilingMs: () => DEPLOY_RESTART_RATE_CEILING_MS,
    pullFf: () => {
      git(["merge", "--ff-only", "origin/main"]);
    },
    resetHard: (ref) => {
      observeSelectedRegistry(selectedObserver, "deploy-rollback", lifecycleTarget, () => git(["reset", "--hard", ref]), true);
    },
    probeIdle: () => {
      // ALL THREE READS tell a true zero from a read that did not happen ({@link IdleProbe.unreadable}); 0 on
      // all three is what {@link daemonIsIdle} calls quiet.
      const unreadable: string[] = [];
      let workers = 0;
      // W1-T6260: deploy-run runs ON THE HOST, so the launcher's named container scopes the count to this
      // instance. Unnamed ⇒ single-instance pgrep.
      const container = process.env.RMD_RESOURCE_POLICY_CONTAINER;
      if (container) {
        let counted: number | undefined;
        try {
          counted = countContainerWorkers(exec("docker", ["top", container, "-eo", "pid,ppid,args"]));
        } catch {
          // Deliberate: container down or docker unreachable is UNKNOWN (unreadable below), never zero.
          counted = undefined;
        }
        if (counted === undefined) unreadable.push("workers");
        workers = counted ?? 0;
      } else {
        try {
          workers = exec("pgrep", ["-f", WORKER_PROCESS_PATTERN]).split("\n").filter(Boolean).length;
        } catch (err) {
          if (!pgrepFailureMeansZero(err)) unreadable.push("workers");
          workers = 0; // pgrep exits 1 when there are no matches
        }
      }
      const countLocks = (dir: string, signal: string): number => {
        try {
          return readdirSync(dir).filter((n) => n.endsWith(".lock")).length;
        } catch (err) {
          if (!lockReadFailureMeansZero(err)) unreadable.push(signal);
          return 0;
        }
      };
      const inflightLocks = countLocks(join(o.stateRoot, "state", "inflight"), "inflightLocks");
      const worktreeLocks = countLocks(join(o.stateRoot, "worktrees"), "worktreeLocks");
      // Key set only when true, so the probe's shape is unchanged otherwise.
      const boot = readBootSettling(ledgerPath, clock());
      if (boot.unreadable) unreadable.push("bootSettling");
      return {
        workers,
        inflightLocks,
        worktreeLocks,
        unreadable,
        ...(boot.settling ? { bootSettling: true } : {}),
      };
    },
    kickstartConsole: () => {
      if (selectedPacket !== undefined) throw new InstanceRegistryRuntimeError("launcher_unsupported");
      // The SAME mechanism as the daemon kickstart, only the label differs (same gui/<uid> domain).
      observeSelectedRegistry(selectedObserver, "deploy-restart", lifecycleTarget,
        () => exec("launchctl", ["kickstart", "-k", `gui/${o.uid}/${o.serveLabel}`]), true);
    },
    // Mirrors `consolePid`: a job loaded but not running reports no PID, the corpse state.
    daemonAlive: () => {
      try {
        const out = exec("launchctl", ["list", o.daemonLabel]);
        const m = out.match(/"PID"\s*=\s*(\d+)/);
        return m ? Number(m[1]) > 0 : false;
      } catch {
        return undefined; // not loaded / query failed — NOT observed, never asserted as dead
      }
    },
    // No try/catch: `stopDetail` cannot throw, and an unreachable catch fails diff-coverage. The trigger
    // still treats `undefined` as PRESENT.
    stopPresent: () => stopDetail(o.stateRoot) !== undefined,
    consolePid: () => {
      try {
        const out = exec("launchctl", ["list", o.serveLabel]);
        const m = out.match(/"PID"\s*=\s*(\d+)/);
        return m ? Number(m[1]) : undefined;
      } catch {
        return undefined; // not loaded / not running — reported as null in the ledger
      }
    },
    waitConsoleUp: () => {
      // A LISTENING SOCKET, not an authenticated request: the deployer holds no service token. The serve job's
      // ThrottleInterval is 60s, so a slow relaunch is reported, never rolled back.
      for (let i = 0; i < CONSOLE_UP_ATTEMPTS; i++) {
        try {
          exec("lsof", ["-nP", `-iTCP:${o.servePort}`, "-sTCP:LISTEN"]);
          return true; // exit 0 => something is listening
        } catch {
          /* nothing listening yet */
        }
        sleep(CONSOLE_UP_DELAY_MS);
      }
      return false;
    },
    alertConsoleOnly: (message) => {
      // The operator-visible alert WITHOUT deployLastFailedPath — see the dep's doc for why
      // poisoning the failed-HEAD marker on a console fault would freeze the pipeline.
      writeAtomic(
        deployFailedAlertPath(o.stateRoot),
        JSON.stringify({ message, scope: "console", at: new Date().toISOString() }, null, 2),
      );
    },
    kickstart: kickstartDaemon,
    restartBackends: () => [launchctlBackend, recycleContainerBackend],
    waitBootHealth: (sinceMs, toHead) => {
      let waited = 0;
      let boots = 0;
      let seen: BootProgressStep[] = [];
      let held: true | undefined;
      let control: string | undefined;
      // W1-T5722: a boot in progress with no boot yet earns the backstop; else the ordinary window.
      const limit = (): number =>
        boots === 0 && seen.length > 0 ? Math.max(windowMs, BOOT_IN_PROGRESS_WINDOW_MS) : windowMs;
      // W1-T18399: while the new container runs, no boot yet is a slow start. A stopped, restarted or unreadable
      // container gets no more time.
      let container: StartedContainer | undefined;
      const stillStarting = (): boolean => {
        if (boots > 0 || waited >= CONTAINER_STARTING_WINDOW_MS) return false;
        try {
          container = startedContainerFrom(
            exec("docker", ["inspect", imageShaContainer, "--format", '{"State":{{json .State}},"RestartCount":{{json .RestartCount}}}']), sinceMs);
        } catch (err) {
          container = "unknown";
          log("deploy.started_container_unread", { error: err instanceof Error ? err.message : String(err) });
        }
        return container === "starting";
      };
      while (waited < limit() || stillStarting()) {
        sleep(pollMs);
        waited += pollMs;
        ({ boots, seen, held, control } = readBootProgressAfter(ledgerPath, sinceMs, toHead));
        // Watch the whole window for a restart storm; one boot is confirmed only when it ends with boots === 1.
      }
      return { bootObserved: boots >= 1, crashCount: Math.max(0, boots - 1), rowsSeen: seen,
        ...(held ? { held, control } : {}), ...(container === undefined ? {} : { container }) };
    },
    alert: (message, failedHead, kind) => {
      // `kind` is persisted so the next poll's skip line states the real cause (a dirty-tree stall was once
      // read as a health-check failure).
      writeAtomic(
        deployFailedAlertPath(o.stateRoot),
        JSON.stringify({ message, failedHead, kind, at: new Date().toISOString() }, null, 2),
      );
      writeAtomic(deployLastFailedPath(o.stateRoot), failedHead);
    },
    clearMarker: () => {
      try {
        unlinkSync(deployMarkerPath(o.stateRoot));
      } catch {
        /* already gone */
      }
    },
    refusalInstance: () => recycleInstance,
    drainRefusal: () => {
      try {
        const r = JSON.parse(readFileSync(deployDrainRefusalPath(o.stateRoot), "utf8")) as Partial<DrainRefusalRecord>;
        if (typeof r.atMs !== "number" || typeof r.toHead !== "string" || !Array.isArray(r.blockers)) return undefined;
        return r as DrainRefusalRecord;
      } catch {
        return undefined; // absent or unreadable: no blocker list, so the hour's back-off applies
      }
    },
    setDrainRefusal: (record) => {
      if (record === undefined) {
        try {
          unlinkSync(deployDrainRefusalPath(o.stateRoot));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            log("deploy.failure_retraction_failed", { marker: "DEPLOY_DRAIN_REFUSAL", error: String(error) });
          }
        }
        return;
      }
      writeAtomic(deployDrainRefusalPath(o.stateRoot), JSON.stringify(record, null, 2));
    },
    fitDeferral: readFitDeferral,
    setFitDeferral: (record) => {
      if (record === undefined) {
        try {
          unlinkSync(fitDeferralPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            log("deploy.failure_retraction_failed", { marker: "DEPLOY_FIT_DEFERRAL", error: String(error) });
          }
        }
        return;
      }
      writeAtomic(fitDeferralPath, JSON.stringify(record));
    },
    blockerSettled: (blocker) => {
      try {
        if (blocker.kind === "lock") {
          const holder = blocker.taskId ? readLockHolder(inflightDir, blocker.taskId) : null;
          if (!holder) return true; // the lock is gone
          if (blocker.runId !== undefined && holder.run_id !== blocker.runId) return true; // a later run of the task
          return readRunSettlement(readLedgerText()).settled.has(holder.run_id);
        }
        // A lane-less worker: its pid is gone, or the pid now belongs to a younger process than the blocker was.
        const out = exec("docker", [
          "exec", "-e", `rmd_blocker_pid=${Math.trunc(blocker.pid ?? 0)}`, imageShaContainer,
          "sh", "-c", 'ps -o etimes= -p "$rmd_blocker_pid" 2>/dev/null; echo done',
        ]);
        const etimes = Number(out.split("\n")[0]!.trim());
        return !Number.isFinite(etimes) || out.split("\n")[0]!.trim() === "" || etimes < blocker.ageS;
      } catch {
        return undefined; // docker or the ledger could not be read — not proof of settling
      }
    },
    refusalStreak: () => {
      try {
        const parsed = JSON.parse(readFileSync(deployRefusalStreakPath(o.stateRoot), "utf8")) as Partial<RefusalStreak>;
        if (typeof parsed.key !== "string" || typeof parsed.count !== "number") return undefined;
        return parsed as RefusalStreak;
      } catch {
        return undefined; // absent or unreadable reads as no streak — the count restarts, never invents one
      }
    },
    setRefusalStreak: (streak) => {
      if (streak === undefined) {
        try {
          unlinkSync(deployRefusalStreakPath(o.stateRoot));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            log("deploy.failure_retraction_failed", { marker: "DEPLOY_REFUSAL_STREAK", error: String(error) });
            return false;
          }
        }
        return;
      }
      writeAtomic(deployRefusalStreakPath(o.stateRoot), JSON.stringify(streak, null, 2));
    },
    ...(o.escalateRefusal ? { escalateRefusal: o.escalateRefusal } : {}),
    ...(o.closeRefusalIssue ? { closeRefusalIssue: o.closeRefusalIssue } : {}),
    ...(o.withdrawRefusal ? { withdrawRefusal: o.withdrawRefusal } : {}),
    clearFailure: (observedCurrentHead) => {
      for (const [marker, path] of [
        ["DEPLOY_FAILED", deployFailedAlertPath(o.stateRoot)],
        ["DEPLOY_LAST_FAILED", deployLastFailedPath(o.stateRoot)],
      ] as const) {
        try {
          const raw = observedCurrentHead === undefined ? undefined : readFileSync(path, "utf8");
          let failedHead = raw?.trim();
          if (marker === "DEPLOY_FAILED" && raw !== undefined) {
            try {
              failedHead = (JSON.parse(raw) as { failedHead?: string } | null)?.failedHead;
            } catch (error) {
              log("deploy.failure_marker_unreadable", { marker, error: String(error) });
              failedHead = undefined;
            }
          }
          unlinkSync(path);
          if (observedCurrentHead !== undefined) {
            log("deploy.failure_retracted", { marker, failed_head: failedHead ?? null, observed_current_head: observedCurrentHead });
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            log("deploy.failure_retraction_failed", { marker, error: String(error) });
          }
        }
      }
    },
    // W1-T341's ceiling clock, persisted across fresh `deploy-run` processes. A missing or unparseable record
    // is no deferral tracked, which evaluateIdleGate treats as fresh, never as elapsed.
    deferredSince: () => {
      try {
        const raw = readFileSync(deployIdleDeferredSincePath(o.stateRoot), "utf8").trim();
        const ms = Number(raw);
        return Number.isFinite(ms) ? ms : undefined;
      } catch {
        return undefined;
      }
    },
    setDeferredSince: (ms) => {
      writeAtomic(deployIdleDeferredSincePath(o.stateRoot), String(ms));
    },
    clearDeferredSince: () => {
      try {
        unlinkSync(deployIdleDeferredSincePath(o.stateRoot));
      } catch {
        /* already gone */
      }
    },
  };
}
