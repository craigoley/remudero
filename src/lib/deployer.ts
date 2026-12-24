import { execFileRouted } from "./spawn-helper.js";
/**
 * lib/deployer.ts — the OUT-OF-PROCESS deploy supervisor's decision core.
 *
 * The daemon dispatches every task IN-PROCESS and cannot cleanly self-restart, so a
 * separate launchd job runs this supervisor instead: it fast-forwards the daemon's own
 * checkout and kickstarts it — the same manual redeploy, automated, the daemon itself
 * never modified.
 *
 * INVARIANT — HUMAN-GATED BY DEFAULT, EXCEPT A PUBLISHED IMAGE: deploy only when an operator
 * marker is set (`rmd deploy`) AND the install is behind origin/main; auto-deploy-on-every-merge is
 * an explicit opt-in ({@link TriggerInputs.autoMode}). The watchdog tick recycles image drift itself
 * once the new image is published (operator ruling 2026-09-22; state/DEPLOY_IMAGE_MANUAL opts out).
 * INVARIANT — IDLE-GATED RESTART: the pull is safe anytime; the kickstart — the dangerous
 * half, since an in-process restart mid-task SIGKILLs the worker — runs only at a
 * verified idle gap, re-checked immediately before it fires.
 * INVARIANT — HEALTH-CHECK + ROLLBACK: a bad merge degrades to "last-good daemon running
 * + alert", never a restart storm. After kickstart, an unhealthy boot rolls the checkout
 * back to a known-good sha and alerts.
 * INVARIANT — THE RESTART SEAM ADAPTS TO ITS HOST (W1-T3200): the kickstart step selects a
 * {@link RestartBackend} by PROBED capability, never a hard-coded platform string — launchctl on
 * a host that has it, `deploy/recycle-container.sh` on a host that only has docker + the
 * checkout. A host with neither refuses loudly and reports it; see {@link selectRestartBackend}.
 *
 * Every side effect (git, launchctl/recycle-container, process probes, clock, fs) is injected
 * via {@link DeployDeps}, so the whole sequence is unit-testable without a live daemon; the real
 * restart is additionally gated behind `dryRun`.
 */
// Why: the full design rationale and every measured incident this module was built to
// fix — docs/forensics/deployer.md#file-header

import { resolveRepoLayout } from "./repo-layout.js";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { writeAtomic } from "./fs-race-safe.js";
import { isAbsolute, join } from "node:path";
import { stopDetail } from "./fleet-control.js";
import { appendLedger } from "./ledger.js";
import { createHash } from "node:crypto";
import { fixedClock } from "./clock.js";
import { InstanceRegistryRuntimeError, runtimeInstanceRegistryPrivateFile, runtimeInstanceRegistryText,
  runtimeInstanceRegistryInstanceName, assertInstanceRegistryRuntimeCurrent, trustedInstanceRegistryLaunchPacket } from "./instance-registry-selection.js";
import { createSelectedRegistryObserver, observeSelectedRegistry, selectedRegistryObserverInContext,
  selectedRegistryLaunchArgs, type SelectedRegistryConsumerOptions } from "./selected-registry-consumers.js";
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
  /** Auto-mode restart pressure, when the deployer has scored the pending mounted-code changes.
   *  Omitted preserves the pre-accumulator behavior for callers that have not wired the scorer. */
  autoRestartPressure?: { restart: boolean; reason: string; total: number; threshold: number };
  /** The install's current HEAD sha. */
  installHead: string;
  /** origin/main's sha after a fetch. */
  originMain: string;
  /** In auto mode only: the last HEAD whose deploy FAILED — never auto-retried (a manual marker
   * always retries; the operator asked explicitly). */
  lastFailedHead?: string;
  /** Why that head failed, so the skip line states the real cause instead of assuming a
   *  health-check (a dirty-tree stall once misread as one — docs/forensics/deployer.md#triggerinputslastfailedkind).
   *  Undefined for records written before this field shipped. */
  lastFailedKind?: DeployFailureKind;
  /** Actual daemon liveness; `undefined` = not observed. Only an explicit `false` can trigger
   *  the liveness restart below — a caller that cannot probe degrades to today's behaviour. */
  daemonAlive?: boolean;
  /** Is a STOP marker set? `undefined` reads as PRESENT (fail-safe) — see
   *  {@link decideDeployTrigger}. A halted fleet must never restart into its own refusal. */
  stopPresent?: boolean;
  /** The sha the DAEMON PROCESS actually booted on, captured at ITS boot — never re-read from
   *  the checkout at comparison time, which always matches (see {@link decideDeployTrigger}).
   *  `undefined` for a daemon that booted before this field shipped. */
  runningHead?: string;
  /** W1-T3240: how many BAKED-PATH commits the running IMAGE predates — see
   *  {@link bakedPathCommitsBehind}. THE FOURTH QUANTITY. `installHead`, `originMain` and
   *  `runningHead` are all read off the bind-mounted checkout, so all three can agree while the
   *  image is months old; on 2026-09-09 they did, and the `core.bare` repair that had merged,
   *  built and published that morning was not running.
   *
   *  `undefined` is UNKNOWN, never zero — the image sha is unreadable exactly when the container
   *  is down, which is the crash-loop case this whole class of fix exists for. Unknown leaves
   *  every decision byte-identical to before this field existed. */
  imageBakedCommitsBehind?: number;
  /** W1-T3245: read as the watchdog's RECYCLE question — image drift only, mount staleness ignored
   *  because the daemon's own freshness restart already owns it. Absent ⇒ today's full reading. */
  imageDriftOnly?: boolean;
  /** W1-T4267: expected-versus-live Docker limits read by the watchdog tick. Undefined is
   *  UNKNOWN (an unreadable inspect or policy), never drift. */
  resourcePolicyDrift?: ResourcePolicyDrift[];
  mountPlanDrift?: MountPlanDrift[]; // W1-T6110: scratch binds read by the tick; undefined is UNKNOWN
  /** Is the image built for the newest image-input commit published? `undefined` is UNKNOWN,
   *  which never recycles automatically — a recycle before the build lands would pull the old one. */
  imagePublished?: boolean;
  /** The newest commit on origin/main touching {@link IMAGE_BAKED_PATHS}, named in the reason. */
  newestBakedSha?: string;
  /** state/DEPLOY_IMAGE_MANUAL present: the operator put image recycles back behind `rmd deploy`. */
  imageRecycleManual?: boolean;
  /** When the last recorded deploy failure happened; an automatic image recycle waits an hour after one. */
  lastFailedAtMs?: number;
  /** The decision's clock, for the failure back-off above. */
  nowMs?: number;
  /** W1-T8138: the last failure was a drain refusal, with the blockers a tick has not seen settle. When set,
   *  the recycle's hold is "a named blocker is unsettled", not the hour's back-off. */
  drainRefusal?: DrainRefusalState;
}

export interface ResourcePolicyDrift {
  /** MemoryHigh is cgroup memory.high in bytes, carried as the HostConfig annotation
   *  {@link MEMORY_HIGH_ANNOTATION} (Docker has no memory.high flag; see deploy/resource-policy.sh). */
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

/** The line readResourcePolicyDrift adds after the docker flags when deploy/memory-high-tuner.sh has
 *  learned a memory.high for the container: the policy's own value in bytes, the tuner's floor. */
export const LEARNED_MEMORY_HIGH_FLOOR = "learned-memory-high-floor=";

/** W1-T18693: the line readResourcePolicyDrift adds for serve: the memory.high its cgroup holds now, in bytes. */
export const LIVE_MEMORY_HIGH = "live-memory-high=";

/** W1-T4267: the policy's `docker run` flags (one per line) against `docker inspect`'s HostConfig
 *  JSON. A flag the policy omits expects Docker's own 0; unparseable JSON or a non-numeric field is
 *  UNKNOWN (`undefined`), never drift.
 *
 *  memory.high is the one limit with a second owner. Once deploy/memory-high-tuner.sh has learned a
 *  value (a {@link LEARNED_MEMORY_HIGH_FLOOR} line), it sets the live memory.high at runtime and the
 *  annotation is only the value the container STARTED from. Any annotation at or above the policy's
 *  floor is then current: comparing it with the learned value would recycle the container back to
 *  policy after every tuner step, the two fighting forever. Below the floor (or absent) is still drift.
 *
 *  W1-T18693: an annotation cannot be changed on a running container, so once a policy that grew was applied to the live
 *  cgroup, an annotation below it is current as long as the {@link LIVE_MEMORY_HIGH} line reads at or above the policy. */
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
  // memory.high: Docker reports no annotations as null (a container created before the budget) —
  // that is a real 0, drift against a policy that sets one. A value in another shape is UNKNOWN.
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

/** W1-T4267: evaluate `role`'s policy through the sourced deploy/resource-policy.sh the launchers
 *  apply, and compare it with `container`'s live HostConfig. Any failure is UNKNOWN (`undefined`). */
export function readResourcePolicyDrift(
  exec: (cmd: string, args: string[]) => string,
  installPath: string,
  role: "serve" | "build",
  container: string,
  stateRoot?: string, // config.root: where the tuner records a learned memory.high (state/memory-high-tuned-*.json)
): ResourcePolicyDrift[] | undefined {
  try {
    const expectedArgs = exec("bash", [
      "-c",
      'STATE_DIR="$4"; source "$1" || exit 2; if [ "$2" = serve ]; then resource_policy_serve_args; a=("${RESOURCE_POLICY_SERVE_ARGS[@]}"); ' +
        'else resource_policy_build_args "$3"; a=("${RESOURCE_POLICY_BUILD_ARGS[@]}"); fi; printf "%s\\n" "${a[@]}"; ' +
        `if [ -n "\${RP_HIGH_LEARNED:-}" ] && [ -n "\${RP_HIGH_POLICY:-}" ]; then printf '${LEARNED_MEMORY_HIGH_FLOOR}%s\\n' "$((RP_HIGH_POLICY * 1024 * 1024))"; fi; ` +
        `if [ "$2" = serve ] && live="$(resource_policy_live_high "$3")"; then printf '${LIVE_MEMORY_HIGH}%s\\n' "$live"; fi`,
      "resource-policy",
      join(installPath, "deploy", "resource-policy.sh"),
      role,
      container, // the build policy is THIS container's share of the host budget, not a shared ceiling
      stateRoot ?? "",
    ]);
    return resourcePolicyDriftFrom(expectedArgs, exec("docker", ["inspect", container, "--format", "{{json .HostConfig}}"]));
  } catch {
    return undefined; // no policy file, no bash, or no such container — never a recycle trigger
  }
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
    const plan = exec("bash", [
      "-c",
      '(source "$1" || exit 2; scratch_plan "$2" "$3" || exit 3; ' +
        // W1-T13278: a green serve (a blue-green swap's replacement) owns the -green /tmp, so its plan is green's.
        "case \"$3\" in *-serve) [ \"$(docker inspect --format '{{index .Config.Labels \"rmd.serve.color\"}}' \"$3\" 2>/dev/null)\" != green ] || " +
        "scratch_serve_colour -green ;; esac; " +
        'for d in "${SCRATCH_DIRS[@]}"; do [ "$d" = "$(scratch_test_slot_dir)" ] && continue; p="$d"; ' +
        'while [ ! -e "$p" ]; do p="$(dirname "$p")"; done; { [ -d "$p" ] && [ -w "$p" ]; } || exit 4; done; ' +
        "printf '%s\\n' \"$SCRATCH_BINDS\" | while IFS=\"$(printf '\\t')\" read -r s t; do " +
        "[ -n \"$s\" ] && printf 'bind\\t%s\\t%s\\n' \"$s\" \"$t\"; done; " +
        'i=0; while [ "$i" -lt "${#SCRATCH_ARGS[@]}" ]; do [ "${SCRATCH_ARGS[$i]}" = -e ] && ' +
        "printf 'env\\t%s\\n' \"${SCRATCH_ARGS[$((i + 1))]}\"; i=$((i + 2)); done); " +
        'if [ "$3" = remudero-serve ] && [ -f "$4" ]; then bash "$4" --fleet-auth-plan || exit 5; fi; exit 0',
      "scratch-mounts",
      join(installPath, "deploy", "scratch-mounts.sh"),
      stateDir,
      container,
      join(installPath, "deploy", "serve-container.sh"),
    ]);
    return mountPlanDriftFrom(
      plan,
      exec("docker", ["inspect", container, "--format", '{"Mounts":{{json .Mounts}},"Env":{{json .Config.Env}}}']),
    );
  } catch {
    return undefined; // no plan file, scratch off or unusable, no bash, or no such container
  }
}

/** An automatic image recycle does not follow a recorded deploy failure sooner than this. */
export const IMAGE_RECYCLE_FAILURE_BACKOFF_MS = 60 * 60_000;

// ── A REFUSED RECYCLE RETRIES WHEN ITS BLOCKERS SETTLE, AND WAITS AS LONG AS ITS LANES NEED (W1-T8138) ──
// The fixed hour above was a clock: a drain refusal re-tried on it whether or not the lane that caused it
// was still running, and the script's drain waited the same time for a fleet of 2-minute runs as for one
// 90-minute run. Both bounds below are READ FROM DATA — the refusal's own blocker list, the ledger's rows,
// the observed `implement.done` run lengths — and a case with no history says so (`no_history_fallback`).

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

/** Parse the script's `recycle-blockers-json:` line out of a refusal message. `undefined` = the refusal is
 *  not a drain refusal (no such line, unparseable, or an empty list), so today's back-off applies to it. */
export function parseDrainBlockers(message: string): DrainBlocker[] | undefined {
  const line = /^\s*recycle-blockers-json:\s*(\[.*\])\s*$/m.exec(message)?.[1];
  if (line === undefined) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (err) {
    // A torn or hand-edited line names no blockers: the refusal is then NOT a drain refusal (the hour's
    // back-off applies), which is the conservative direction — never a retry on evidence we could not read.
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

/** The automatic recycle's hold after a recorded failure: a drain refusal holds while a named blocker is
 *  still unsettled and releases the moment none is; every other failure keeps the hour's back-off. */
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

/** W1-T18169: the fewest measured fix rounds a fix lane is predicted from. Under it the {@link DRAIN_WAIT_QUANTILE} of
 *  the sample is only its longest round, so the lane keeps the prediction from builds. */
export const FIX_ROUND_MIN_SAMPLES = Math.ceil(1 / (1 - DRAIN_WAIT_QUANTILE));

/** One in-flight lane as the supervisor reads it. */
export interface DrainWaitLane {
  runId: string;
  taskId?: string;
  ageS: number;
  /** The quiet-worker watchdog's verdict on this lane (`worker.recycle_yield` decision): `ended` = it ended its
   *  round, `end_failed` = it tried and the round did not end. Absent = never judged. */
  judged?: "ended" | "end_failed";
}

export interface DrainWaitLaneRead {
  run_id: string;
  task_id?: string;
  age_s: number;
  judged?: "ended" | "end_failed";
  remaining_s: number;
  /** `ended`: not waited for. `conditioned_quantile`: the high quantile of runs at least this old, less its age.
   *  `beyond_history`: older than every observed run, so nothing observed bounds it — the fallback applies. */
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

/** W1-T18169: a fix round holds its branch under its own claim id (sweep.ts `fixRoundClaimId`), which ends in the PR
 *  number and the time of the claim in ms. */
const FIX_CLAIM_RUN_ID = /:fix-claim:\d+:(\d+)$/;

/** Is this lane held by a fix round? */
export function fixRoundClaimLane(lane: Pick<DrainWaitLane, "runId">): boolean {
  return FIX_CLAIM_RUN_ID.test(lane.runId);
}

/** W1-T18169: how long each fix round whose worker ran held its lane, in ms: from its claim to its `fix.done` row.
 *  A lane's age counts from the claim too. */
export function readFixRoundDurationsMs(rows: ReadonlyArray<Record<string, unknown>>): number[] {
  const out: number[] = [];
  for (const row of rows) {
    if (row.step !== "fix.done" || typeof row.worker_duration_ms !== "number" || typeof row.branch_claim_run_id !== "string") continue;
    const ms = Date.parse(String(row.ts)) - Number(FIX_CLAIM_RUN_ID.exec(row.branch_claim_run_id)?.[1]);
    if (Number.isFinite(ms) && ms > 0) out.push(ms);
  }
  return out;
}

/** The drain wait the in-flight lanes need: over all lanes, the largest of each lane's expected remainder,
 *  where a lane's remainder is the {@link DRAIN_WAIT_QUANTILE} of the observed run lengths that were at least
 *  as old as the lane, less its age. A lane that ended its round is not waited for; one whose end failed is
 *  waited for like any other. No lane in flight reads as one that dispatches now (age 0).
 *  W1-T18169: a fix round's lane is read against `fixRoundsMs` once it holds {@link FIX_ROUND_MIN_SAMPLES} rounds. */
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

/** W1-T8138: a task's in-flight lock holder (`state/inflight/<task>.lock`), or null when absent or unshaped.
 *  Read locally rather than through inflight-lock.ts: this file is deploy logic and must not import run logic. */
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

/** W1-T12247: the seconds a recycle needs outside its wait when the ledger shows no recycle that replaced its
 *  container. The largest value on the core instance in the 7 days to 2026-11-11 was 759 s. */
const RECYCLE_REST_FALLBACK_S = 760;

/** W1-T12247: the largest time, in seconds, that a recycle which replaced its container spent outside its wait:
 *  from its `recycle.invoked` row to its `recycle.ended` row, less `waited_s`. `undefined` = no such recycle. */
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

/** W1-T12247: does a recycle fit the time that the watchdog tick still allows its deploy step? It fits when its
 *  wait plus the time it needs outside the wait is no longer than the time left. With no end of the step (a run
 *  by hand, an older launcher, an unreadable value) the limit is unknown and the recycle runs as before. */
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

/** W1-T12294: how long a recycle may wait for a tick at which it fits: the longest observed run plus the time
 *  outside the wait. With no run history, the script's fallback wait stands in for the longest run. */
function fitDeferralBound(durationsMs: readonly number[], restS: number): {
  bound_s: number;
  bound_source: "observed" | "no_history_fallback";
} {
  if (durationsMs.length === 0) return { bound_s: DRAIN_WAIT_FALLBACK_S + restS, bound_source: "no_history_fallback" };
  return { bound_s: Math.ceil(Math.max(...durationsMs) / 1000) + restS, bound_source: "observed" };
}

/** W1-T12294: a recycle that does not fit its deploy step waits for a tick at which it fits; it is not a refusal.
 *  The throw is a plain Error; this map marks it, so only this file can make a deferral. */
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

/** W1-T8138: which runs the ledger shows as finished or yielded, and what the quiet-worker watchdog judged.
 *  Settled = a `verdict` row, a `run.freshness_handoff` row, or an acted `worker.recycle_yield` row.
 *  Judged `end_failed` = a `worker.recycle_yield` whose round end failed (and no settling row followed). */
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
  /** Set ONLY on the `up-to-date` skip, from data rather than re-derived from `reason` text.
   *  `true` iff the checkout matches origin/main AND liveness was OBSERVED alive — a request
   *  satisfied by that state is safe to consume. Unobserved liveness leaves this `undefined`,
   *  so a dead-or-stopped daemon's marker is never silently discarded; see runDeployCycle's
   *  skip branch. */
  satisfied?: boolean;
  /** W1-T3694 — present when the WATCHDOG TICK (`imageDriftOnly`) observed a stale-running
   *  daemon (its boot sha behind the checkout) and, per W1-T3245's separation of actors,
   *  deliberately did not restart on it. Named here as DATA — not only folded into `reason`'s
   *  prose — so a caller (the ledger row, a future status row) can render it as a standing
   *  blocker naming both shas without re-parsing text. */
  blocker?: StaleRunningDaemonBlocker;
  /** W1-T6249 — set ONLY on the tick's AUTOMATIC recycles (a published image, or create-time drift),
   *  as data so runDeployCycle can hand a busy one to a self-draining backend without parsing text. */
  recycle?: "image" | "create-drift";
}

/** W1-T3694's own blocker shape — see {@link Decision.blocker}. */
export interface StaleRunningDaemonBlocker {
  kind: "stale_running_daemon";
  /** The sha the DAEMON PROCESS actually booted on — {@link TriggerInputs.runningHead}. */
  runningHead: string;
  /** origin/main's sha at comparison time — the checkout is already current with this; only the
   *  daemon process is not. */
  originMain: string;
  /** Why the tick did not act — names W1-T3245 so a reader is not left to guess. */
  note: string;
}

/** Same commit, tolerating a short-vs-full sha on either side — a format mismatch would read
 *  as STALE and restart the daemon every cycle, so the comparison is explicitly
 *  prefix-tolerant rather than left to luck. */
export function sameCommit(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 7 && long.startsWith(short);
}

/** The BAKED paths — the only files whose change can make a running image stale. Everything else
 *  under `src/`, `test/`, `plan/` and `scripts/` reaches the fleet through the bind mount the
 *  instant it merges, so counting ANY commit here would fire on tens of mounted-source merges a
 *  day and train an operator to ignore the signal. Mirrors `acr-build.yml`'s own `paths:` filter,
 *  which is what decides whether a new image is even built. */
export { IMAGE_BAKED_PATHS };

/** W1-T3732 — the instance registry's BASENAME. Its directory comes from
 *  `resolveRepoLayout(root).stateDir`, never an inline state-directory literal: `repo-layout.test.ts`
 *  ratchets how many non-test src files assume the house layout inline, and one more would be one
 *  more place a repo that overrides its layout silently reads the wrong file.
 *  `recycle-container.sh` resolves the SAME path from its own `${SCRIPT_DIR%/deploy}`, so the
 *  script and its only automated caller cannot disagree about which registry is in force. */
export const DAEMON_INSTANCE_REGISTRY_BASENAME = "daemon-instances.yaml";

/** The registry on a given deploy checkout, resolved through the house layout. */
export function daemonInstanceRegistryPath(installPath: string): string {
  return join(resolveRepoLayout(installPath).stateDir, DAEMON_INSTANCE_REGISTRY_BASENAME);
}

/**
 * W1-T3732 — each declared instance mapped to the `state_dir` the registry records for it.
 *
 * DELIBERATELY NOT A YAML PARSER. It reads the two lines it needs out of the `instances:` block —
 * the instance name and its `state_dir` — exactly as `recycle-container.sh`'s own
 * `read_instance_registry` does with shell. A general parser would accept shapes the script
 * refuses, and the two must agree about what is declared or the supervisor names an instance the
 * script then rejects. Anything it cannot read is simply absent from the map: the caller treats an
 * empty map and an unreadable file identically (see {@link instanceForStateRoot}).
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
  /**
   * W1-T4527 — present when the row declares `primary:`; true only for `primary: true` on a row that
   * is not `retired: true` (a retired row's `primary` is ignored).
   */
  primary?: boolean;
}

/** W1-T3733 — every declared instance's `state_dir`, `container_name`, `image` and `primary`, from one
 *  pass. See {@link daemonInstanceStateDirs} for why this is not a YAML parser. */
export function daemonInstanceRows(text: string): Map<string, DaemonInstanceRow> {
  /** Every field seen per instance, ACCUMULATED REGARDLESS OF ORDER: the live registry writes
   *  `container_name` BEFORE `state_dir`, and an earlier draft dropped the container whenever it
   *  arrived first — a field-order dependency is exactly the silent widening a hand-rolled reader
   *  invites. */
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
    // Any further top-level key ends the block — never read a sibling section's fields as an
    // instance's, which is how a hand-rolled reader silently widens.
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
  // A row that never named a `state_dir` is an instance this deployment can never match, so it is
  // dropped rather than carried with an empty directory that could compare equal to something.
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
 * W1-T3732 — the instance whose recorded `state_dir` IS this deployment's state root.
 *
 * MATCHED ON THE STATE DIRECTORY, NOT THE CONTAINER NAME, and that is the whole safety argument:
 * W1-T3596 exists because the unscoped default recycled core against a state directory that was
 * not core's own. Two instances can be renamed onto one container; they cannot share one state
 * mount. `undefined` on no match AND on an ambiguous one — the caller then invokes the script
 * exactly as it does today, and the registry's refusal stands unchanged.
 */
/**
 * W1-T3733 — the container whose `/etc/rmd-build-sha` this deployment's image drift must be read
 * from. MEASURED 2026-09-17: `IMAGE_SHA_CONTAINER` was the literal `remudero-daemon` at its only
 * call site, so the site and console recycle ticks read CORE's image, saw its 0 baked-path commits
 * behind, and declined — while their own images sat 24 hours and one baked-path commit stale.
 *
 * Resolved through the SAME state-root match `--instance` uses, so one lookup answers both and
 * they cannot disagree about which daemon is being deployed. No match, no recorded
 * `container_name`, or an unreadable registry all fall back to {@link IMAGE_SHA_CONTAINER} — the
 * literal this replaces — so the core deployment is byte-for-byte unchanged and no fault can point
 * the read at nothing.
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
 * W1-T4527 — whether THIS deployment's instance is the registry's primary (the one that decides a
 * release), resolved through {@link instanceForStateRoot} — the same state-root match every other
 * per-instance lookup uses.
 *
 * `undefined` for an unreadable registry, no match, or an ambiguous one: the caller treats that as
 * "behave as today", never as "not primary". A matched instance that declares no `primary:` is `false`.
 */
export function isPrimaryDeployment(registryText: string, stateRoot: string): boolean | undefined {
  const name = instanceForStateRoot(registryText, stateRoot);
  if (name === undefined) return undefined;
  const row = daemonInstanceRows(registryText).get(name);
  return row === undefined ? undefined : row.primary === true;
}

/** Where the image writes its own build sha. The SAME file `scripts/fleet-heartbeat.sh` reads to
 *  publish `image_build_sha` (W1-T496) — one path, so the beat and the deploy trigger can never
 *  disagree about which image is running. */
export const IMAGE_BUILD_SHA_PATH = "/etc/rmd-build-sha";

/** The daemon container the image sha is read out of, matching the heartbeat's own default. */
export const IMAGE_SHA_CONTAINER = "remudero-daemon";

/**
 * W1-T3240 — how many BAKED-PATH commits `origin/main` has that the running image does not.
 *
 * `> 0` means a merged change to a file that only reaches the fleet through an image rebuild is
 * published and not running. MEASURED 2026-09-09: exactly 1, and it was the `core.bare` repair
 * for that morning's 7h32m outage.
 *
 * RETURNS `undefined` FOR UNKNOWN, AND THE CALLER MUST NOT COERCE THAT TO ZERO. The image sha is
 * read via `docker exec <container> cat /etc/rmd-build-sha`, which fails precisely when the
 * container is down — the case this exists for. Unknown must leave the decision unchanged rather
 * than read as "current" (the silence being fixed) or "stale" (a restart storm against a host
 * that may be fine). `scripts/fleet-heartbeat.sh` already models this, recording an
 * `IMAGE_BUILD_SHA_SOURCE` naming why a read failed instead of blanking the field.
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
 * W1-T9094 — {@link bakedPathCommitsBehind} for `role`, ledgering `deploy.image_drift_scoped` whenever
 * the role's count differs from the full list's: the evidence for each recycle the scoping withheld.
 * `files` names the withheld baked paths those commits touched.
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
 * W1-T4061 — the ROOT lockfile, deliberately NOT in {@link IMAGE_BAKED_PATHS}: it changed 12
 * times in the 30 days to 2026-09-22, almost all unrelated dependency bumps, so watching the
 * whole file the way IMAGE_BAKED_PATHS does would rebuild and recycle about a dozen times a
 * month for nothing. Only a change to the pinned playwright-core version — the exact field
 * `deploy/Dockerfile` resolves PW_VERSION from (its REQ 15) — is real image drift.
 */
export const ROOT_LOCKFILE_PATH = "package-lock.json";

/** W1-T10366: the recipe can fall back to full npm ci, so no dev/optional package is omitted.
 * Keep every parsed lock/manifest field conservatively; only object order and whitespace are
 * immaterial. Missing, old-format, malformed and incomplete inputs remain UNKNOWN. */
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

/** First-parent push boundaries match the workflow's before/head pairs, including merge commits.
 * Never skip an unreadable newer input and misname an older commit as the current build input. */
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

/** The npm-lockfile key `deploy/Dockerfile` itself reads to pick the image's Chromium build, so
 *  the workflow guard and this drift check can never disagree about which field is authoritative. */
const PLAYWRIGHT_CORE_LOCKFILE_KEY = "node_modules/playwright-core";

/** Pulls the pinned playwright-core version out of a `package-lock.json`'s TEXT. Returns
 *  undefined for anything that does not parse as JSON or does not carry the key — never throws,
 *  so a caller can fail closed ("can't tell" -> "no drift") instead of crashing the trigger. */
export function extractPlaywrightCoreVersion(lockfileText: string): string | undefined {
  try {
    const parsed = JSON.parse(lockfileText) as { packages?: Record<string, { version?: string }> };
    return parsed.packages?.[PLAYWRIGHT_CORE_LOCKFILE_KEY]?.version;
  } catch {
    return undefined; // not parseable JSON — unreadable, never a false "no version present"
  }
}

/**
 * True IFF the pinned playwright-core version differs between two `package-lock.json` texts —
 * the one change in that file W1-T4061 exists to catch. An unparseable or version-less lockfile
 * on EITHER side answers false: fail-closed against building on noise, the same "unknown never
 * reads as stale" rule {@link bakedPathCommitsBehind} keeps for the image sha it takes.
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
 * W1-T4061 — how many playwright-core VERSION commits the image is behind, read off
 * {@link ROOT_LOCKFILE_PATH} rather than {@link IMAGE_BAKED_PATHS}. Compares the pinned version
 * at the running image's build sha against the version at `origin/main`: a version CHANGE counts
 * as one drift commit, an unrelated edit to the same file (a dependency bump the Playwright
 * pin never moved) counts as zero — so the recycle tick fires for a Playwright bump and for
 * nothing else in that file (the task's own falsifier).
 *
 * UNKNOWN (undefined) when either side cannot be read, never coerced to zero — the same contract
 * {@link bakedPathCommitsBehind} keeps.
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

/** W1-T5367 — the npm-lockfile key acr-build.yml's image guard reads (W1-T5018) for the worker
 *  SDK the image's `/app` install bakes, so the guard and this drift check name the same field. */
const WORKER_SDK_LOCKFILE_KEY = "node_modules/@anthropic-ai/claude-agent-sdk";

/**
 * W1-T5367 — the worker SDK's resolved pin out of a `package-lock.json`'s TEXT, as the workflow
 * guard serialises it: `JSON.stringify([version, integrity])`. THREE outcomes, because a removed
 * entry is a change and an unreadable file is not: the pin string when the entry is present,
 * `null` when the lockfile parses but carries no such entry, and `undefined` when it does not
 * parse (UNKNOWN). Never throws.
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
 * W1-T5367 — true IFF the worker SDK's version+integrity differs between two `package-lock.json`
 * texts, counting an added or removed entry as a change exactly as acr-build.yml's guard does. An
 * unparseable or missing side answers false: the same fail-closed rule as
 * {@link playwrightCoreVersionChanged}.
 */
export function workerSdkChanged(oldLockfileText: string | undefined, newLockfileText: string | undefined): boolean {
  const oldPin = oldLockfileText === undefined ? undefined : extractWorkerSdkPin(oldLockfileText);
  const newPin = newLockfileText === undefined ? undefined : extractWorkerSdkPin(newLockfileText);
  if (oldPin === undefined || newPin === undefined) return false;
  return oldPin !== newPin;
}

/**
 * W1-T5367 — how many worker-SDK pin commits the image is behind, the sibling of
 * {@link playwrightCoreVersionCommitsBehind}: 1 when the pin at the image's build sha differs
 * from `origin/main`'s, 0 for unrelated lockfile churn, and UNKNOWN (undefined) when either side
 * cannot be read or parsed — never coerced to zero.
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
 * W1-T4061 — the newest `origin/main` commit that actually MOVED the pinned playwright-core
 * version, walking {@link ROOT_LOCKFILE_PATH}'s own history newest-first rather than reading the
 * newest commit that merely TOUCHED the file (which is very often an unrelated bump that never
 * changed the pin, and would misname itself as "the" image input). Mirrors the walk
 * `acr-build.yml`'s own guard step does over the same two fields, so the sha this reports is
 * exactly the sha that workflow tags when it decides to build.
 */
export function newestPlaywrightVersionChangeSha(
  runGit: (args: readonly string[]) => string,
): string | undefined {
  return newestLockfileChangeSha(runGit, (before, after) =>
    before === undefined ? extractPlaywrightCoreVersion(after) !== undefined : playwrightCoreVersionChanged(before, after),
  );
}

/** The newest-first walk over {@link ROOT_LOCKFILE_PATH}'s history both readings above share:
 *  returns the first commit whose (parent, own) lockfile pair `moved` accepts. `before` is
 *  undefined for the commit that first added the file. */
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
 * Deploy IFF a trigger is present AND the fleet is not already running the checkout's code.
 * Either of two independent reasons suffices: BEHIND (fast-forward + restart) or RUNNING STALE
 * (checkout current, daemon not on it yet — restart only). Comparing the checkout alone used to
 * miss the second case and left a stale daemon running silently, indefinitely (2026-08-01). An
 * UNKNOWN running sha reads as STALE (fail-eager): costs at most one extra restart and
 * self-corrects once that restart records a sha.
 */
// Why: docs/forensics/deployer.md#decidedeploytrigger
export function decideDeployTrigger(i: TriggerInputs): Decision {
  const behind = !sameCommit(i.installHead, i.originMain);
  const runningStale = !sameCommit(i.runningHead, i.installHead);
  // W1-T3240: the fourth quantity. `behind` and `runningStale` are BOTH read off the bind-mounted
  // checkout, so both can read healthy — correctly — while the running image is months old. UNKNOWN
  // (`undefined`) is deliberately NOT stale: an unreadable image sha means the container is down,
  // which is the crash-loop case, and restarting on it would be a storm.
  const imageStale = (i.imageBakedCommitsBehind ?? 0) > 0;
  const resourcePolicyDrift = i.resourcePolicyDrift ?? [];
  // W1-T3245 — TWO DECISIONS, NOT ONE SCORE. `imageDriftOnly` is the WATCHDOG TICK's reading: it
  // asks whether a RECYCLE is due and is deliberately blind to mount-side staleness, because that
  // is a different event with a different cost and it is ALREADY HANDLED — the daemon's own
  // freshness check exits 75 and the entrypoint re-fetches, tens of times a day, in seconds.
  // Having the tick also act on `behind`/`runningStale` would put a second actor on the daemon's
  // own job and race it. The operator's `rmd deploy` keeps today's full reading.
  // W1-T4200: a PRESENT operator marker is that same operator's request, and the launcher passes
  // `--image-drift-only` on every tick — so under the blind reading below the marker was never read
  // and `rmd deploy` wrote a request only a hand-run deploy-run could act on. A marker widens the
  // tick to the full reading (the guards after the decision are the same ones an unmarked full
  // deploy has); no marker leaves the tick blind, exactly as before.
  const tickBlind = i.imageDriftOnly === true && !i.markerPresent;
  const restartReasons = tickBlind ? false : behind || runningStale;
  // W1-T3694 — THE TICK'S OWN BLOCKER. `restartReasons` above DISCARDS `runningStale` whenever
  // `imageDriftOnly` is true; that discard is correct (W1-T3245) but must not be reported as
  // "up-to-date" below, which is what let a stale-running daemon read healthy for over an hour on
  // 2026-09-16. `undefined` `runningHead` still reads STALE (fail-eager, per this function's own
  // header) but there is no sha to name in a blocker, so that case is left to the reason text alone.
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
  // W1-T3245: in the tick's reading the REASON must name the image too. `behind` can be true while
  // the tick is deliberately ignoring it, and reporting "install behind origin/main" for a recycle
  // sends the reader to the checkout — which is exactly the misattribution W1-T3240 fixed.
  const why = tickBlind
    ? `running image predates ${i.imageBakedCommitsBehind} baked-path commit(s) — a merged change to ` +
      `${IMAGE_BAKED_PATHS.join(" or ")} is published and not running (mount staleness is the daemon's own restart)`
    : behind
    ? "install behind origin/main"
    : runningStale
      ? "daemon running stale code (install is current)"
      : `running image predates ${i.imageBakedCommitsBehind} baked-path commit(s) — a merged change to ` +
        `${IMAGE_BAKED_PATHS.join(" or ")} is published and not running (install and daemon are current)`;

  // Liveness is checked BEFORE the sha short-circuit: a dead daemon's last boot sha still
  // equals the checkout, so that branch alone would report "running it" over a corpse. Restarts
  // on liveness only when no STOP marker is set — unknown counts as SET (fail-safe), since
  // relaunching into a live STOP refusal is a storm this repo has already paid for twice.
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
    // W1-T3694: the tick computed `runningStale` and is deliberately ignoring it (W1-T3245) —
    // that is NOT "up-to-date", it is a daemon known to be running old code. Name it, and never
    // consume an operator's request over a fleet that is not actually current.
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
    // Claim the daemon is running it only when liveness was actually OBSERVED — an unmeasured
    // quantity is never reported "up-to-date" (W1-T3694): that word is reserved for the one case
    // both the checkout AND the daemon's liveness were actually confirmed.
    return {
      deploy: false,
      reason:
        i.daemonAlive === true
          ? "up-to-date (install HEAD == origin/main, daemon alive and running it)"
          : "daemon liveness not observed (install HEAD == origin/main) — cannot confirm the " +
            "running code is actually current",
      // Only `daemonAlive === true` counts as OBSERVED — `false`/`undefined` both mean "not
      // observed" (see the reason wording above) and must not consume a request out from under a
      // fleet that might not even be running.
      satisfied: i.daemonAlive === true ? true : undefined,
    };
  }
  // W1-T6282 — A PUBLISHED IMAGE PENDING ON THE TICK IS AN IMAGE RECYCLE on every path that deploys it,
  // not only the default fleet's: core runs DEPLOY_AUTO, so its 2026-10-07T21:17:25Z decision carried no
  // `recycle` and runDeployCycle idle-gated it on boot-settling instead of handing it to the drain.
  const pendingImage = i.imageDriftOnly === true && imageStale && i.imagePublished === true
    ? ({ recycle: "image" } as const)
    : {};
  if (i.markerPresent) return { deploy: true, reason: `operator marker present + ${why}`, ...pendingImage };
  // IMAGE DRIFT RECYCLES ITSELF (operator ruling 2026-09-22: restarts that big changes need happen
  // automatically). Mounted source already goes live through the daemon's own freshness restart, so
  // the human gate below was holding back only the rarest and most necessary recycle. Still
  // bounded: the watchdog tick only, the new image PUBLISHED, STOP respected (above), an hour's
  // back-off after a failure, the idle gate and health check in runDeployCycle, and an opt-out.
  // DEPLOY_AUTO keeps its own older path below; this is the default fleet's.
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
  // W1-T4589: when image drift is the only staleness, auto mode waits for the build exactly like the
  // default fleet above; recycling before publication restarts onto the old :latest image.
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
  /** Which of the three probe reads FAILED, named — never folded into the counts above.
   *  This repo's law: "a read failure degrades to UNKNOWN, never to zero" (`buildShellRoute`);
   *  a probe that cannot see the daemon must not report it quiet. Optional — absent means every
   *  read succeeded, so an existing {@link IdleProbe} literal is unaffected. */
  unreadable?: readonly string[];
  /** W1-T5764 — booted recently, no `sweep.pass` since. Optional: absent means not settling. */
  bootSettling?: boolean;
}

/**
 * The idle gap the manual deploy used: no worker mid-flight, no in-flight task. The
 * persistent drain loop staying alive is EXPECTED (the kickstart restarts it) — what
 * we must never interrupt is a WORKER or a claimed task.
 */
export function daemonIsIdle(p: IdleProbe): boolean {
  // UNKNOWN is not idle: deferring is bounded by DEPLOY_IDLE_DEFER_CEILING_MS, so an
  // unreadable signal can never wedge the fleet — the alternative, an in-place restart, costs a
  // SIGKILLed worker.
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

/** Does this `pgrep` failure mean a TRUE zero (exit 1, no processes matched) rather than a read
 *  that produced no answer — the binary ABSENT (ENOENT/127) or one of pgrep's own fatal exits
 *  (2 = syntax, 3 = fatal)? Those must never be counted as zero workers. */
export function pgrepFailureMeansZero(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { status?: unknown }).status === 1;
}

/** The worker command lines probeIdle counts — host `pgrep -f` and the container read alike. */
const WORKER_PROCESS_PATTERN = "claude --output-format|codex exec";

/** W1-T6260 — workers in ONE container's `docker top <c> -eo pid,ppid,args` table, each counted
 *  once: a match whose parent also matches (codex's musl binary under its node wrapper) is the
 *  same worker. `undefined` when no process row was read — a running container always has one. */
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

/** Does this `readdirSync` failure mean the directory genuinely holds no locks? ENOENT does — a
 *  directory never created holds none. EACCES, ENOTDIR, EIO and EMFILE do not: the directory may
 *  be full of locks nobody could count. */
export function lockReadFailureMeansZero(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === "ENOENT";
}

/**
 * W1-T341 — the ceiling on how long the idle gate may defer a deploy. `daemonIsIdle` conjoins
 * GLOBAL fleet counters, so a common quiet window can become arbitrarily rare under enough
 * concurrent lanes; this bounds the wait rather than leaving it unbounded, at 30 minutes —
 * comfortably above a typical single-lane run. A forced deploy SIGKILLs whatever is still
 * running, survivable only because daemon.ts's crash-recovery pass re-dispatches any orphaned
 * run on every boot; this ceiling is correct only BECAUSE that path already exists.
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
  /** ms since this deferral began; 0 when nothing is tracked yet (a fresh deferral, or a
   *  caller that never wired persistence — see {@link DeployDeps.deferredSince}). */
  waitedMs: number;
}

/** {@link daemonIsIdle} with a ceiling: `proceed: true` once idle, or once `waitedMs` reaches
 *  `ceilingMs` (`forced: true`). `deferredSinceMs === undefined` — including an unwired
 *  {@link DeployDeps.deferredSince} — reads as a fresh deferral (`waitedMs = 0`), so an
 *  unwired caller degrades to today's unbounded wait, never a surprise forced deploy. */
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
 * ONE WAY THIS HOST MIGHT RESTART THE DAEMON — launchd's `launchctl kickstart -k` on macOS,
 * `deploy/recycle-container.sh` on the container fleet, or any future mechanism. Declared so
 * {@link selectRestartBackend} can pick between them WITHOUT ever reading `process.platform`
 * (W1-T3200 design (i)): what a host CAN DO decides, not what it calls itself.
 */
export interface RestartBackend {
  /** Stable, human-legible name for logs/alerts (e.g. "launchctl", "recycle-container"). */
  name: string;
  /** Is this backend usable on THIS host, right now? MUST NOT throw — an unusable backend
   *  probes false, it does not except; a throwing probe would wrongly abort selection over
   *  every backend declared after it. */
  probe: () => boolean;
  /** What a restart via this backend would do, in words. Dry-run calls this — NEVER `restart()`
   *  — on every registered backend, so dry-run means "describe, change nothing" identically
   *  whichever backend would have been selected live (design (v)). */
  describe: () => string;
  /** Perform the real restart. A script's own refusal (workers past the wait, a failed pull, an
   *  image-id mismatch) THROWS; the caller reports it verbatim and never retries past it,
   *  suppresses it, or falls back to a different backend or a bare `docker restart`
   *  (design (iii)). `bootedImage` starts that local image instead of the newest published one. */
  restart: (bootedImage?: string) => void;
  /** Keep the image the healthy daemon now runs, so that a later rollback can start it. Never throws. */
  keepBootedImage?: () => void;
  /** The image a rollback starts, or why there is none. Omitted where the checkout alone is the code (launchd). */
  rollbackImage?: () => { image: string } | { image?: undefined; reason: string };
  /** W1-T6249 — the backend PAUSES dispatch and waits (bounded) for in-flight work itself, refusing
   *  if it outlasts that wait. A busy automatic recycle is handed to it rather than idle-gated. */
  drainsItself?: boolean;
}

/** The outcome of probing a set of {@link RestartBackend}s: which one (if any) is usable, and
 *  why — so an unsupported host can SAY SO on the surface an operator reads (design (ii))
 *  instead of declining invisibly, which is today's actual defect on a launchctl-less host. */
export interface RestartSelection {
  backend?: RestartBackend;
  reason: string;
}

/**
 * Pick the first backend that PROBES available, in declaration order — CAPABILITY decides,
 * never `process.platform` or any other host label (design (i); the falsifier explicitly refuses
 * a platform-string branch). No usable backend is itself a loud, reported outcome (design (ii)),
 * never a silent no-op: the caller logs/alerts `reason` and the cycle reports it as a refusal
 * rather than pretending nothing needed restarting.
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

/** The three ways a deploy can fail and poison the auto-retry — a checkout-state problem the
 *  operator fixes locally, bad code that was rolled back, or a pull that landed with no usable
 *  way to restart onto it — never interchangeable. */
export type DeployFailureKind = "dirty-tree-conflict" | "health-check-rollback" | "restart-refused";

/** Render a recorded failure kind for the skip line. An unrecorded kind is stated as unknown
 *  rather than assumed — assuming is exactly the defect this replaced. */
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
  /** True when local `path` is BYTE-IDENTICAL to the incoming blob. Optional: omitted ⇒ nothing
   *  is ever discardable, the pre-existing abort-on-any-overlap behaviour, so an unwired caller
   *  cannot regress. */
  sameAsIncoming?: (path: string) => boolean;
}

export interface TreeFfResult {
  ok: boolean;
  /** The locally-modified paths the ff would also touch AND whose content differs — a real conflict. */
  conflicting: string[];
  /** Paths that overlap the incoming diff but whose local bytes ALREADY EQUAL what the ff would
   *  write — lossless to discard, since the fast-forward reproduces them exactly. */
  discardable: string[];
}

/**
 * Fast-forward is safe IFF no locally-modified file is ALSO in the incoming diff with different
 * content; a genuinely divergent file aborts, never forced or reset. A file that is locally
 * modified but byte-identical to the incoming blob is discardable, never a conflict — this
 * closes a deadlock where the daemon's own exhaust blocked it from pulling the very commit that
 * contained that exhaust, sticking the install for ~2 hours (2026-08-02 —
 * docs/forensics/deployer.md#treeffsafe).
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

/** BACKSTOP (W1-T5722): once a boot is OBSERVED in progress — a `daemon.paths` or
 *  `daemon.boot_held` row after the restart — the wait for `daemon.boot` extends to at least this.
 *  A 45 s window declared 8 of 15 kickstarts `unhealthy_rollback` at ~46 s, at least 3 of them on
 *  images that then booted (one boot held ~75 s). No progress row at all still fails at 45 s. */
export const BOOT_IN_PROGRESS_WINDOW_MS = 180_000;

/** BACKSTOP (W1-T18399): a container that Docker shows running since the kickstart, never restarted, is still in the work its
 *  entrypoint does before node writes a first row. On 2026-12-23, at a load of 55 on 8 cores, `daemon.boot` came 67 to 134 s
 *  after the old container stopped, and seven daemons that booted were rolled back at 45 s. Over twice the slowest of them. */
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
  /** A `daemon.boot` heartbeat was observed AFTER the kickstart instant. */
  bootObserved: boolean;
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

/** Count `daemon.boot` ledger lines timestamped strictly after `sinceMs`. Extracted standalone
 *  (W1-T244) so a test can assert this reads IDENTICALLY across a ledger rotation — a
 *  false negative here once rolled back a healthy deploy by silently reading zero boots
 *  (docs/forensics/deployer.md#countledgerbootsafter). Absent ledger ⇒ 0. */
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

/** Scan for boot-progress rows ({@link BOOT_PROGRESS_STEPS}) timestamped strictly after `sinceMs`:
 *  the `daemon.boot` count (as {@link countLedgerBootsAfter}) and which of the three steps appeared
 *  at all. Matches the `step` field exactly, so `daemon.boot_held` is never read as a boot. */
export function readBootProgressAfter(ledgerPath: string, sinceMs: number): { boots: number; seen: BootProgressStep[] } {
  let boots = 0;
  const seen = new Set<BootProgressStep>();
  try {
    for (const line of readFileSync(ledgerPath, "utf8").split("\n")) {
      const step = /"step":"(daemon\.(?:paths|boot_held|boot))"/.exec(line)?.[1] as BootProgressStep | undefined;
      const ts = step ? /"ts":"([^"]+)"/.exec(line)?.[1] : undefined;
      if (!step || !ts || !(Date.parse(ts) > sinceMs)) continue;
      seen.add(step);
      if (step === "daemon.boot") boots++;
    }
  } catch {
    /* no ledger yet — nothing observed, the same reading as countLedgerBootsAfter */
  }
  return { boots, seen: BOOT_PROGRESS_STEPS.filter((s) => seen.has(s)) };
}

/** The `head_sha` on the MOST RECENT `daemon.boot` line — the sha the running daemon loaded at
 *  its boot. Scans forward and keeps the last hit (the ledger is append-only). `undefined` when
 *  no boot line carries one (a daemon that booted before this field shipped), which
 *  {@link decideDeployTrigger} treats as stale. */
export function readLatestBootSha(ledgerPath: string): string | undefined {
  let sha: string | undefined;
  try {
    for (const line of readFileSync(ledgerPath, "utf8").split("\n")) {
      if (!line.includes('"daemon.boot"') && !line.includes('"step":"daemon.boot"')) continue;
      const m = line.match(/"head_sha":"([0-9a-fA-F]{7,40})"/);
      if (m) sha = m[1];
    }
  } catch {
    /* no ledger yet — nothing recorded */
  }
  return sha;
}

/**
 * The newest `daemon.boot` `head_sha` that is NOT `excludeSha` — the rollback target for
 * {@link runDeployCycle}. NEVER `installHead()`: self-sync.ts can fast-forward the checkout to
 * a broken head before this cycle runs, which is exactly what left seven consecutive rollbacks
 * resetting a broken head onto itself, 53 minutes down (2026-08-05 —
 * docs/forensics/deployer.md#readlastgoodbootsha). A boot line is the strongest evidence a sha
 * is runnable; `excludeSha` guards the failed sha having written one before dying. `undefined`
 * when nothing qualifies — callers MUST fall back to `installHead()`, never treat that as "roll
 * back to nothing". Reads the LIVE ledger only, so a boot older than the 15-minute
 * health-window retention can age out, degrading to `undefined`, never to a worse target.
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

/** Console-up poll: how many probes, and the gap between them. ~30s total — long enough for a
 *  normal tsx boot, short enough that a 120s supervisor cycle never overlaps itself. */
const CONSOLE_UP_ATTEMPTS = 15;
const CONSOLE_UP_DELAY_MS = 2000;

/** The deploy tick's transient ref-lock retry budget. Keep this separate from the entrypoint's
 * boot budget: the tick is a bounded supervisor attempt, not an indefinite fetch loop. */
const FETCH_LOCK_RETRY_MAX = 3;
const FETCH_LOCK_RETRY_PAUSE_MS = 250;

// ── The orchestrated cycle (all side effects injected) ─────────────────────────

/** W1-T8311: the serve launcher held its replace on a named admission refusal; nothing was changed. */
export interface ServeReplaceHold {
  held: string;
  detail: string;
}

export interface DeployDeps {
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
  /** W1-T3240: how many BAKED-PATH commits the running IMAGE predates, via
   *  {@link bakedPathCommitsBehind} over `/etc/rmd-build-sha`. {@link runningHead} above cannot
   *  substitute for it — that one is read off the bind-mounted checkout and is current whenever
   *  the checkout is. OPTIONAL: omitted leaves the decision byte-identical to before image drift
   *  was consulted, which is what every pre-existing test does. `undefined` from a supplied
   *  reader is UNKNOWN (the container is down — the crash-loop case), never "current". */
  imageBakedCommitsBehind?: () => number | undefined;
  /** W1-T4267: compare policy arguments with Docker HostConfig. Undefined means UNKNOWN. */
  resourcePolicyDrift?: () => ResourcePolicyDrift[] | undefined;
  mountPlanDrift?: () => MountPlanDrift[] | undefined; // W1-T6110; undefined means UNKNOWN
  // ── SERVE POLICY CONVERGENCE (serve-policy-convergence.ts) ── wired for the primary instance only.
  /** remudero-serve's live HostConfig against the serve role's policy; undefined is UNKNOWN. */
  servePolicyDrift?: () => ResourcePolicyDrift[] | undefined;
  /** Is a PAUSE marker set? Omitted or undefined reads as set. */
  pausePresent?: () => boolean | undefined;
  /** Has the supervisor an unfinished handoff (ledger)? undefined reads as in progress. */
  serveHandoffInProgress?: () => boolean | undefined;
  /** Is remudero-serve running and not restarting? */
  serveHealthy?: () => boolean | undefined;
  /** `deploy/serve-container.sh --replace`; throws when the launcher refuses or fails. W1-T8311: a fresh host
   *  pressure refusal before the launcher's first destructive step RETURNS a {@link ServeReplaceHold}: the old
   *  console is untouched, so it is a hold, never a failure. */
  replaceServe?: () => void | ServeReplaceHold;
  /** W1-T18693: raise the running container's limits to `drift`'s expected values; throws when one does not take. */
  growServe?: (drift: ResourcePolicyDrift[]) => void;
  servePolicyLastFailedAtMs?: () => number | undefined;
  recordServePolicyFailure?: (message: string, atMs: number) => void;
  clearServePolicyFailure?: () => void;
  /** The newest origin/main commit touching {@link IMAGE_BAKED_PATHS}. */
  newestBakedSha?: () => string | undefined;
  /** Is an image CONTAINING that commit published (W1-T4809: tagged with it, or built from a
   *  descendant of it)? `undefined` = could not tell. Asked only on drift. */
  imagePublished?: (sha: string) => boolean | undefined;
  /** W1-T4809: is an acr-build run queued or in progress? `undefined` = could not tell, which
   *  never licenses a dispatch. */
  imageBuildInFlight?: () => boolean | undefined;
  /** W1-T4809: dispatch `acr-build.yml` on main. Throws when it could not be dispatched. */
  dispatchImageBuild?: () => void;
  /** state/DEPLOY_IMAGE_MANUAL present. */
  imageRecycleManual?: () => boolean;
  /** When the recorded deploy failure happened, from state/DEPLOY_FAILED. */
  lastFailedAtMs?: () => number | undefined;
  dirtyFiles: () => string[];
  incomingFiles: (from: string, to: string) => string[];
  /** Each merged change whose daemon impact can contribute restart pressure. Optional only for
   *  backwards-compatible tests/callers; realDeployDeps wires it. */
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
  /** The newest sha the daemon is OBSERVED to have booted on, excluding `excludeSha` — the
   *  rollback target (wired to {@link readLastGoodBootSha}). Optional: omitted ⇒ the rollback
   *  falls back to `installHead()`, the previous behaviour, never to no rollback at all. */
  lastGoodBootSha?: (excludeSha: string) => string | undefined;
  probeIdle: () => IdleProbe;
  /** launchctl kickstart -k the daemon job. RETAINED as the fallback backend when
   *  `restartBackends` below is omitted, and for direct callers/tests that already exercise it. */
  kickstart: () => void;
  /** OPTIONAL — the restart backends usable on THIS host, tried in probe order (see
   *  {@link RestartBackend}, {@link selectRestartBackend}; W1-T3200). Omitted ⇒ a single
   *  fallback backend wrapping `kickstart` above, unconditionally "available" — today's
   *  launchctl-only behaviour, unchanged. Scoped to the DAEMON restart only: the console
   *  kickstart below is a separate concern this task leaves untouched. */
  restartBackends?: () => readonly RestartBackend[];
  /** Poll for boot health for the configured window; returns what was observed. */
  waitBootHealth: (sinceMs: number) => HealthInputs;
  /** Record a failure for the operator (state/DEPLOY_FAILED) + the failed HEAD. */
  alert: (message: string, failedHead: string, kind: DeployFailureKind) => void;
  /** Consume the operator marker after a terminal outcome (success or rollback). */
  clearMarker: () => void;
  /** Retract the recorded failure (state/DEPLOY_FAILED + DEPLOY_LAST_FAILED) once a deploy is VERIFIED
   *  healthy. Without it nothing ever unlinked the latch: core, console and site each carried a failure
   *  days older than their newest `deploy.ok` (measured 2026-09-29). Optional for fake-dep callers. */
  clearFailure?: (observedCurrentHead?: string) => void;

  // ── PERSISTING REFUSAL (W1-T6062) ── a backend that refuses every recycle used to leave only
  // state/DEPLOY_FAILED and an hourly `deploy.restart_refused` row (site and console, 2026-10-04 to
  // 10-06). All OPTIONAL: an omitting caller keeps today's single marker and row, nothing more.
  // ── W1-T8138 ── a drain refusal names its blockers, and the retry is driven by their settling. All OPTIONAL:
  // an omitting caller keeps the hour's back-off for every failure.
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
  /** A verified recycle ended a streak whose issue url this host never learned (it was spooled for
   *  the daemon to post): drop the spooled escalation, or spool the close of the one it opened. */
  withdrawRefusal?: (refusal: { instance: string; key: string }, comment: string) => void;
  /** The daemon instance this deployer serves, for naming the escalation. */
  refusalInstance?: () => string | undefined;

  // ── DEFERRAL CEILING (W1-T341) ── each cycle is a fresh launchd one-shot with no in-memory
  // continuity, so the idle-gate wait needs its own persisted clock. All three OPTIONAL: an
  // omitting caller degrades to `waitedMs` always 0 (see {@link evaluateIdleGate}) — today's
  // unbounded wait, never a surprise forced deploy.
  /** When this deploy attempt's deferral began, or `undefined` if none is tracked. */
  deferredSince?: () => number | undefined;
  /** Record the start of a new deferral (only called when none is tracked yet). */
  setDeferredSince?: (ms: number) => void;
  /** Clear the deferral clock once it stops applying (no trigger, a conflict abort, or the
   *  idle gate — genuinely or by ceiling — let the deploy proceed). */
  clearDeferredSince?: () => void;

  // ── CONSOLE RESTART ── `rmd serve` loads its code once via tsx, so the running console
  // keeps executing whatever was on disk when it last started until something restarts it —
  // it once served stale code through two days of merges before an operator noticed
  // (impl-BW/impl-BX — docs/forensics/deployer.md#deploydeps--the-console-restart-fields).
  /** launchctl kickstart -k the CONSOLE job (same mechanism as `kickstart`, serve label). */
  kickstartConsole: () => void;
  /** The console job's current pid, for before/after evidence in the ledger. */
  consolePid: () => number | undefined;
  /** Poll the configured port for a listener; true once the console is serving again. A
   *  socket-listen probe needs no service token (impl-BZ rejected an authenticated check). */
  waitConsoleUp: () => boolean;
  /** Operator-visible alert that does NOT write the failed-HEAD marker — deliberately separate
   *  from {@link DeployDeps.alert}, which also poisons auto-retry. A console that fails to come
   *  back must never freeze the pipeline for a sha the DAEMON deployed healthily. */
  alertConsoleOnly: (message: string) => void;
}

export interface DeployOpts {
  /** When true, run the WHOLE sequence but skip the real kickstart (validation). */
  dryRun?: boolean;
  /** W1-T3245: the watchdog tick's RECYCLE-only reading — see {@link TriggerInputs.imageDriftOnly}. */
  imageDriftOnly?: boolean;
  health?: HealthOpts;
  /** Override {@link DEPLOY_IDLE_DEFER_CEILING_MS} (tests only; production always uses the
   *  named default). */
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
  /** W1-T3694 — carried through unchanged from {@link Decision.blocker} on a skip, so a caller
   *  (the ledger row, `rmd deploy-run`'s own stdout) can render the standing state without
   *  re-parsing `reason`'s prose. */
  blocker?: StaleRunningDaemonBlocker;
}

// ── A RECYCLE THAT KEEPS REFUSING IS ESCALATED (W1-T6062) ──────────────────────────────────────
// Tiered, never one threshold: the first refusal keeps today's marker and `deploy.restart_refused`
// row; a refusal recurring across consecutive ATTEMPTS (same instance, same reason — W1-T8138: an attempt,
// not an hourly window, since a drain refusal now retries when its blockers settle) logs
// `deploy.refusal_persisting`; once it has persisted REFUSAL_ESCALATE_AT attempts it opens ONE
// needs-human issue per instance and reason and updates it while it persists. A VERIFIED recycle
// closes it. FALSIFIER: test/a-recycle-that-keeps-refusing-is-escalated.test.ts.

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

/** Stable key for "the same refusal": digits and whitespace are normalised so a changing worker
 *  count or timestamp inside the message does not read as a different reason. */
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
 *  has persisted long enough. Never throws — an escalation fault must not break the cycle. */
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
 * Restart the console AFTER a deploy is verified healthy — ordering is the whole safety
 * argument: `assessBootHealth` never calls a deploy healthy before `daemon.boot` fires, and
 * that heartbeat only follows a finished install, so `node_modules` can't be mid-install under
 * a running service (a past crash-loop class) and a console can't be left on soon-to-be-rolled-
 * back code. A CONSOLE FAILURE NEVER ROLLS BACK MAIN — the daemon is already healthy on the new
 * code — so the operator gets NOISE instead: a loud alert that skips the failed-HEAD marker
 * (see {@link DeployDeps.alertConsoleOnly}).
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

/** Run ONE supervisor cycle. No-ops unless a trigger fires AND the daemon is idle; restarts
 *  only at a verified idle gap; self-heals a bad deploy via rollback. Never throws on a
 *  routine no-op. */
export function runDeployCycle(deps: DeployDeps, opts: DeployOpts = {}): DeployResult {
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
  const resourcePolicyDrift = opts.imageDriftOnly === true ? deps.resourcePolicyDrift?.() : undefined;
  const mountPlanDrift = opts.imageDriftOnly === true ? deps.mountPlanDrift?.() : undefined;
  const imageDrift = opts.imageDriftOnly === true && (imageBakedCommitsBehind ?? 0) > 0;
  const newestBakedSha = imageDrift ? deps.newestBakedSha?.() : undefined;
  const imagePublished = newestBakedSha ? deps.imagePublished?.(newestBakedSha) : undefined;
  // W1-T4809: the registry ANSWERED that no image contains the baked change. A push event can be
  // lost (two merges seconds apart), so nothing may be building it — dispatch the build once, and
  // only while no acr-build run is queued or in progress (else every tick would dispatch again).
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
  // W1-T8138: only a refusal whose own record names blockers (and only when something can read their state)
  // leaves the hour's back-off. An unreadable blocker is unsettled — it holds the retry, never releases it.
  const drainRecord = deps.lastFailedKind?.() === "restart-refused" ? deps.drainRefusal?.() : undefined;
  const drainRefusal: DrainRefusalState | undefined =
    drainRecord && drainRecord.blockers.length > 0 && deps.blockerSettled
      ? {
          blockers: drainRecord.blockers,
          unsettled: drainRecord.blockers.filter((b) => deps.blockerSettled!(b, drainRecord) !== true),
        }
      : undefined;
  const decision = decideDeployTrigger({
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
    // PRODUCER AND CONSUMER TOGETHER. A field the decision reads and nothing supplies is the
    // #1066 shape this repo has paid for eleven times; `imageBuildSha` omitted yields `undefined`
    // here, which reads UNKNOWN and changes nothing.
    imageBakedCommitsBehind,
    resourcePolicyDrift,
    mountPlanDrift,
    imageDriftOnly: opts.imageDriftOnly,
    ...(newestBakedSha ? { newestBakedSha, imagePublished } : {}),
    imageRecycleManual: deps.imageRecycleManual?.(),
    lastFailedAtMs: deps.lastFailedAtMs?.(),
    nowMs: deps.now(),
    ...(drainRefusal ? { drainRefusal } : {}),
  });
  if (!decision.deploy) {
    deps.clearDeferredSince?.(); // nothing being deferred — no active deploy attempt
    // W1-T1239: the `up-to-date` skip is the one outcome no later tick revisits, so a request it
    // satisfies must be CONSUMED here or it strands as a level trigger that pre-authorises the
    // next deploy. Gated on `decision.satisfied` — DATA from decideDeployTrigger — rather than
    // re-derived by matching `reason` text.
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
    // W1-T3694: the blocker rides the SAME skip row as `reason` — a stale-running daemon is
    // legible off this one line, naming both shas, rather than requiring a second read.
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
  // Lossless unblock: these overlap the incoming diff but already hold exactly the bytes the ff
  // would write (see treeFfSafe). Logged by name so a silent discard is never mistaken for the
  // force-reset this deliberately is not.
  if (tree.discardable.length > 0 && deps.discardLocal) {
    for (const f of tree.discardable) deps.discardLocal(f);
    deps.log("deploy.discarded_identical", { paths: tree.discardable, count: tree.discardable.length });
  }

  // THE RESTART SEAM (W1-T3200): probed CAPABILITIES decide which backend restarts the daemon,
  // never a hard-coded platform string — a host with launchctl uses it, a host with only the
  // container scripts uses those, and either can be the sole backend a caller registers. Omitted
  // ⇒ a single fallback wrapping `kickstart` below, unconditionally "available" — today's
  // launchctl-only behaviour, unchanged (Rule 25: this supplies a second implementation of the
  // existing seam, not a rewrite of every caller).
  const restartBackends: readonly RestartBackend[] = deps.restartBackends?.() ?? [
    {
      name: "kickstart",
      probe: () => true,
      describe: () => "the injected kickstart() dependency",
      restart: deps.kickstart,
    },
  ];

  // W1-T6249 — A BUSY AUTOMATIC RECYCLE IS HANDED TO A BACKEND THAT DRAINS ITSELF. recycle-container.sh
  // pauses dispatch, then waits (bounded) for in-flight work and refuses past it; this gate only hopes
  // for a gap, which on 2026-10-07 never came. Mount-side restarts and kickstart keep the gate below.
  const drainBackend = decision.recycle !== undefined ? selectRestartBackend(restartBackends).backend : undefined;
  const drainHandoff = drainBackend?.drainsItself === true;
  const handOff = (phase: string, fields: Record<string, unknown>): void => {
    deps.log("deploy.drain_handoff", { phase, recycle: decision.recycle, backend: drainBackend?.name, ...fields });
  };

  // Idle gate, WITH A DEFERRAL CEILING (W1-T341): the pull is safe anytime, but hold if a task
  // is in flight — unless the deferral has outlasted `ceilingMs`, in which case proceed anyway
  // rather than defer indefinitely (see evaluateIdleGate).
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
    // Not a quiet fleet — the ceiling fired. The kickstart below will SIGKILL any in-flight
    // worker; see DEPLOY_IDLE_DEFER_CEILING_MS's doc for why that is survivable.
    deps.log("deploy.idle_ceiling_forced", { phase: "pre-pull", ...gate1Fields });
  }

  deps.pullFf();
  const toHead = deps.installHead();
  deps.log("deploy.pulled", { from: short(fromHead), to: short(toHead) });

  // RE-CHECK idle in the same breath as the kickstart (poll-race mitigation): a task may have
  // dispatched since the pre-pull check. The pull is already on disk but INERT, so aborting
  // here is safe — retry next tick, on the same persisted clock.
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

  // W1-T380: a deferral episode ends ONLY on a cycle that actually restarts, so this branch
  // keeps the persisted clock INTACT — clearing it here once let a forced dry-run reset the
  // clock while the daemon sat stale for over an hour (docs/forensics/deployer.md#rundeploycycle--the-dry-run-deferral-bug).
  if (opts.dryRun) {
    // DRY-RUN SURVIVES ON EVERY BACKEND (design (v)): `describe()` is read from EACH registered
    // backend — `restart()` is called on NONE of them — so a dry run means the same thing
    // whichever backend would have been selected live.
    deps.log("deploy.dry_run", {
      would_kickstart: true,
      to: short(toHead),
      retained_wait_ms: gate2.waitedMs,
      restart_backends: restartBackends.map((b) => ({ name: b.name, available: b.probe(), description: b.describe() })),
    });
    return { deployed: false, reason: "dry-run (pulled; kickstart skipped)", fromHead, toHead };
  }

  // Genuinely idle, or the ceiling carried it — and THIS cycle is restarting, so the episode
  // ends. Kept ABOVE the restart call: a real cycle must clear unconditionally, or the clock
  // never resets and every later tick forces a SIGKILL restart.
  deps.clearDeferredSince?.();

  const selection = selectRestartBackend(restartBackends);
  if (!selection.backend) {
    // NO USABLE BACKEND: refuse LOUDLY (design (ii)) rather than the silent decline this
    // replaces — today, an absent launchctl just never restarts, indistinguishable from "nothing
    // needed restarting". The pull already happened and is inert on disk; the marker is left in
    // place (never consumed) so a later tick — on this host or once a backend becomes usable —
    // retries automatically, exactly like the idle-gate deferrals above.
    deps.log("deploy.no_restart_backend", { to: short(toHead), reason: selection.reason });
    deps.setDrainRefusal?.(undefined);
    deps.alert(`deploy of ${toHead} was pulled but could not be restarted: ${selection.reason}`, toHead, "restart-refused");
    return { deployed: false, reason: `restart-refused: ${selection.reason}`, fromHead, toHead, pulledPendingRestart: true };
  }

  const kickstartAt = deps.now();
  try {
    selection.backend.restart();
  } catch (err) {
    const deferred = err instanceof Error ? deferredFits.get(err) : undefined;
    if (deferred) return deferRecycleForFit(deps, deferred, err as Error, fromHead, toHead);
    // A BACKEND'S OWN REFUSAL IS AUTHORITATIVE AND NEVER SECOND-GUESSED (design (iii)) —
    // recycle-container.sh refusing on workers past its wait, a failed pull, or an image-id
    // mismatch throws exactly like this. Reported verbatim; never retried past, suppressed, or
    // replaced by a different backend or a bare `docker restart`.
    const message = err instanceof Error ? err.message : String(err);
    const drainBlockers = parseDrainBlockers(message);
    deps.log("deploy.restart_refused", {
      to: short(toHead),
      backend: selection.backend.name,
      message,
      ...(drainBlockers ? { blockers: drainBlockers } : {}),
    });
    // W1-T8138: the refusal's blocker list is what the next tick's retry is decided on; a refusal that names
    // none (pull, smoke, health) clears a stale one and keeps the hour's back-off.
    deps.setDrainRefusal?.(drainBlockers ? { atMs: deps.now(), toHead, blockers: drainBlockers } : undefined);
    deps.alert(`deploy of ${toHead} was pulled but ${selection.backend.name} refused the restart: ${message}`, toHead, "restart-refused");
    recordRefusal(deps, { toHead, backend: selection.backend.name, message });
    return { deployed: false, reason: `restart-refused: ${message}`, fromHead, toHead, pulledPendingRestart: true };
  }
  deps.log("deploy.kickstart", { to: short(toHead), backend: selection.backend.name });

  const healthInputs = deps.waitBootHealth(kickstartAt);
  const health = assessBootHealth(healthInputs, opts.health);
  // W1-T5722: the verdict row names which boot-progress rows the window saw.
  const observedRows = healthInputs.rowsSeen ?? [];
  if (health.healthy) {
    deps.clearMarker();
    deps.clearFailure?.(toHead);
    retractRefusal(deps, toHead, lastFailedHead);
    deps.log("deploy.ok", { to: short(toHead), reason: health.reason, observed_rows: observedRows });
    selection.backend.keepBootedImage?.();
    deps.setRestartPressureState?.(
      resetDeployRestartPressure(deps.restartPressureState?.() ?? { total: 0, scoredShas: [] }, deps.now()),
    );
    // Restart the console ONLY here: the daemon is verified healthy, so no path can still roll
    // this sha back (see restartConsole's doc). ONLY where the console is a launchd job: on the
    // container fleet it is its own container, and a launchctl call there threw ENOENT after every
    // healthy recycle (measured 2026-09-22T21:49:58Z, `deploy.ok` then `spawnSync launchctl ENOENT`).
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

  // A restart starts the newest published image, which is the one that just failed. So without another image that
  // booted, a rollback would only stop the daemon a second time: it is left as it is, and the operator is told.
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

  // ROLLBACK — restore a head the daemon is OBSERVED to have booted on. NOT `fromHead`: it can
  // itself already be the bad head (see {@link readLastGoodBootSha}); it is only the fallback.
  const bootedSha = deps.lastGoodBootSha?.(toHead);
  const rollbackTo = bootedSha ?? fromHead;
  deps.log("deploy.unhealthy_rollback", {
    failed: short(toHead),
    reason: health.reason,
    rolling_back_to: short(rollbackTo),
    observed_rows: observedRows,
    ...(healthInputs.container === undefined ? {} : { container: healthInputs.container }),
    // Distinguishes a rollback aimed by observed evidence from one that fell back to the install's
    // own head — the latter is the shape that silently did nothing, so it must be legible in the
    // ledger rather than inferred from two shas happening to match.
    anchor: bootedSha ? "booted" : "install-head",
    ...(booted === undefined ? {} : { image: booted.image }),
  });
  if (booted === undefined) deps.resetHard(rollbackTo);
  // The SAME backend selected above, not the raw `kickstart` field — this host may have no
  // launchctl at all, and the rollback restart must use whichever backend just proved itself
  // usable (design (i)/(iii): capability decided once this cycle, and a script's earlier success
  // is never second-guessed by falling back to a different mechanism here).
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
/** W1-T341: since when THIS deploy attempt has been deferred by the idle gate — the
 *  cross-cycle clock {@link evaluateIdleGate}'s ceiling measures against (each `deploy-run`
 *  cycle is a fresh launchd one-shot, so this cannot live in memory). */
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
  /** OPTIONAL since impl-EP — omitted ⇒ {@link buildDeployLogger} against `ledgerPath`, which writes
   *  to BOTH stdout and the ledger. Supplied only by tests that want to observe the calls. */
  log?: (step: string, data?: Record<string, unknown>) => void;
  /** Health window: total ms to watch the daemon after kickstart (default 45s; a boot observed in
   *  progress extends it to at least {@link BOOT_IN_PROGRESS_WINDOW_MS}, W1-T5722). */
  healthWindowMs?: number;
  /** Poll pace within the window (default 3s). */
  healthPollMs?: number;
  /** Injected blocking sleep (tests fake it; real = a busy-wait-free sleep). */
  sleep?: (ms: number) => void;
  /** W1-T3732 — the daemon instance this deployment is for, passed to `recycle-container.sh` as
   *  `--instance`. OMITTED ⇒ derived from the registry by matching {@link RealDeployOpts.stateRoot}
   *  against each declared `state_dir` ({@link instanceForStateRoot}); still undefined ⇒ the script
   *  is invoked exactly as before this field existed, and refuses exactly as it does today. */
  instance?: string;
  /** W1-T6062 — open or update the one needs-human issue for a persisting refusal; returns its url.
   *  INJECTED, because importing escalate.ts here closes ten import cycles. OMITTED ⇒ the streak is
   *  still counted and logged, but no issue is opened. */
  escalateRefusal?: (refusal: PersistingRefusal) => string | undefined;
  /** W1-T6062 — close that issue with a citation once a recycle is verified healthy. */
  closeRefusalIssue?: (url: string, comment: string) => void;
  /** Withdraw a spooled refusal escalation once a recycle is verified healthy. */
  withdrawRefusal?: (refusal: { instance: string; key: string }, comment: string) => void;
  /** W1-T18169 — the recent `fix.done` rows, archives included, read only while a fix round is in flight.
   *  INJECTED, so the ledger memo stays out of the deploy logic's import closure. OMITTED ⇒ no fix round is measured. */
  readDrainRows?: () => ReadonlyArray<Record<string, unknown>>;
  /** Injected subprocess runner (tests fake it; default = execFileSync, utf8, RAW — callers
   *  trim, since `git status --porcelain`'s leading status column is significant). Throws on
   *  a non-zero exit, like execFileSync — callers catch where that is expected (e.g. `pgrep`
   *  with no matches). */
  execFile?: (cmd: string, args: string[], options?: { env: NodeJS.ProcessEnv }) => string;
}

/** Resolve the deploy supervisor's ledger from the state root it is operating on.
 *
 * The caller's legacy `ledgerPath` is deliberately not consulted here: a supervisor can be
 * launched from a checkout whose default config points at another instance's state. A relative
 * or empty root is a refusal, never permission to fall back to that default; the state directory
 * may be created later by the ledger writer.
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
 * The deploy cycle's logger — stdout AND the ledger (impl-EP). It used to write only to
 * `console.log`, so 107 dirty-tree aborts across 663 rotations left zero ledger rows and the
 * defect survived eleven days and six investigations
 * (docs/forensics/deployer.md#builddeploylogger). Not added to
 * `DECISION_RELEVANT_LEDGER_STEPS`: `deploy.*` is already retained through rotation by
 * ledger.ts's health-window prefix rule, the correct retention for an observability step.
 * Best-effort — a deploy must never fail because its own logging could not write.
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
 * Wire {@link runDeployCycle}'s side effects to the real world: every subprocess through one
 * injectable `execFile`, every file op via node:fs against `stateRoot` — so the whole adapter
 * is unit-testable without a real daemon/git/launchctl. Health after kickstart is judged by
 * watching the ledger for `daemon.boot` heartbeats newer than the kickstart instant: exactly
 * one is a clean boot, several means KeepAlive is restart-storming a broken daemon.
 */
/** W1-T4809: the workflow that builds the image, dispatched when a baked change has no build. */
export const IMAGE_BUILD_WORKFLOW = "acr-build.yml";
/** Run statuses that mean a build is still going to land. */
const IMAGE_BUILD_ACTIVE_STATUSES: readonly string[] = ["queued", "in_progress", "waiting", "pending", "requested"];
/** How many of the newest `image/*` tags are checked for one that contains the baked change. */
const IMAGE_TAG_SCAN_LIMIT = 10;

/**
 * W1-T14360 — each pending commit's own `Remudero-Task:` lines, read from its body (`%b`, never the subject), anchored
 * to a whole line the way every other Remudero reader of the trailer is. Not git's `%(trailers)`: that parses only the
 * LAST paragraph, and a squash merge appends `Co-authored-by:` after the PR body, so it found the task on 39 of the last
 * 400 src/ or scripts/ commits on main where this read finds 381 (measured 2026-11-22).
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
 * Tags each change with the tasks its commit names. Commits never change, so a sha read once is not read again while
 * it stays pending. An unreadable log tags nothing: the minimum lifetime then holds as it would without the trailer.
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
 * W1-T9552: the fleet-state reconciler's deploy facts, awaited once per pass. Each fact is
 * `undefined` when its read fails, exactly as its getter answers. A throw from `newestBakedSha`
 * propagates (no rows can be built); any other throw is kept in `thrown` for replay, so the
 * reconciler still records that row's `reconcile.unreadable`. The reads are the ones the rows ask:
 * `imageBuildInFlight` only for an image the registry says is unpublished.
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


  // ── THE RESTART SEAM'S TWO REAL BACKENDS (W1-T3200) ── selected by PROBED capability, never by
  // `process.platform`: a host with launchctl uses it (today's only path, macOS); a host with only
  // `deploy/recycle-container.sh` on its checkout and a docker client on PATH uses that instead
  // (the fleet's only host, Linux, has no launchctl at all — see this module's file header). See
  // {@link selectRestartBackend} for the probe-in-order selection itself.
  const isBinaryAbsent = (err: unknown): boolean =>
    typeof err === "object" && err !== null && (err as { code?: unknown }).code === "ENOENT";
  const kickstartDaemon = () => {
    if (selectedPacket !== undefined) throw new InstanceRegistryRuntimeError("launcher_unsupported");
    observeSelectedRegistry(selectedObserver, "deploy-restart", lifecycleTarget,
      () => exec("launchctl", ["kickstart", "-k", `gui/${o.uid}/${o.daemonLabel}`]), true);
  };
  const launchctlBackend: RestartBackend = {
    name: "launchctl",
    // Probes the BINARY, not this particular job: `launchctl list` (no label) runs cleanly on any
    // macOS host regardless of whether THIS job happens to be loaded right now, so only ENOENT —
    // the binary genuinely absent, as measured on this task's Linux fleet host — reads as
    // unavailable. Any other failure still means launchctl ran, which is all "usable" asks here.
    probe: () => {
      if (selectedPacket !== undefined) return false;
      try {
        exec("launchctl", ["list"]);
        return true;
      } catch (err) {
        // Anything OTHER than ENOENT still means launchctl RAN (a bad arg, a permission error,
        // whatever it was) — "present but errored" and "present" coincide for this probe's only
        // consumer, which asks nothing finer than usable/not; only genuine absence reads false.
        return !isBinaryAbsent(err);
      }
    },
    describe: () => `launchctl kickstart -k gui/${o.uid}/${o.daemonLabel}`,
    restart: kickstartDaemon,
  };
  const recycleContainerScript = join(o.installPath, "deploy", "recycle-container.sh");
  // W1-T3732: resolved ONCE per deps object, from the registry on the checkout being deployed.
  // An unreadable or absent registry is NOT a match — it leaves `recycleInstance` undefined and the
  // invocation byte-identical to before this task, which is the fail-closed direction: a fault must
  // never select a daemon, and must never restore the unscoped default the registry exists to forbid.
  // W1-T3733: read ONCE, and reused for both the `--instance` flag and the image-sha container.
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
        // An absent or unreadable registry does not name an instance; preserve the script's
        // fail-closed unscoped refusal instead of inferring one from unrelated host state.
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
  /** W1-T18169: every measured fix round. A failed read is no sample, so the lane keeps the prediction from builds and
   *  the derived-wait row names the error. */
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
  // The record of the last image that booted IS a container made from it that never starts: Docker keeps every image
  // a container uses, so no image prune removes it, and the record cannot name an image that is gone. Its label
  // keeps it through deploy/host-update.sh's container prune. While the daemon runs that image it takes no extra disk.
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
    // Usable only when the SCRIPT is on this checkout AND a docker client is on PATH — everything
    // past that is the script's own authority (design (iii)): a daemon it cannot reach, a failed
    // pull, an image-id mismatch all surface as ITS OWN refusal (a thrown, non-zero exit), never
    // second-guessed here.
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
    restart: (bootedImage) => observeSelectedRegistry(selectedObserver, "deploy-recycle", lifecycleTarget, () => {
      if (selectedPacket !== undefined && trustedInstanceRegistryLaunchPacket(selectedInstance) !== selectedPacket) {
        throw new InstanceRegistryRuntimeError("revision_changed");
      }
      // W1-T3732 — NAME THE INSTANCE. `recycle-container.sh` REFUSES an unscoped invocation whenever
      // the registry declares instances (W1-T3596), and this call site passed nothing — so every
      // automated restart on this fleet was a refusal. MEASURED 2026-09-17T13:07:36Z:
      // `deploy.restart_refused`, "Declared: core site console", after the image had already been
      // pulled. An unresolved instance still invokes the script bare, so the refusal stands wherever
      // there is no answer rather than being replaced by a guess.
      const script = [recycleContainerScript, ...(recycleInstance ? ["--instance", recycleInstance] : []),
        ...(bootedImage === undefined ? [] : ["--local-image", bootedImage])];
      const options = { env: { ...process.env, RMD_RECYCLE_CALLER: "deploy-tick" } };
      const runScript = (command: string[]) => {
        if (selectedPacket === undefined) return exec("bash", command, options);
        const packet = selectedPacket.split("\n");
        try {
          return exec("bash", selectedRegistryLaunchArgs(packet[1]!, packet[2]!, packet[3]!, command), options);
        } catch {
          // Child/OS errors can quote private argv; unknown launch failure is never a public diagnostic of those bytes.
          throw new InstanceRegistryRuntimeError("launcher_failed");
        }
      };
      // W1-T8138: the drain wait comes from the lanes in flight, not a constant. With no run history to read
      // (or an operator's own RMD_RECYCLE_WAIT_S) the script keeps its labelled fallback.
      const derived = deriveWaitFromState();
      const useDerived = derived !== undefined && derived.source !== "no_history_fallback";
      // W1-T12247: a recycle that cannot end before the tick ends its deploy step is not started, so it
      // pauses nothing. With no run in flight the script waits for nothing, so no wait is counted.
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
          runScript(["-c", 'export RMD_RECYCLE_WAIT_S="$1"; shift; exec bash "$@"', "recycle-wait", String(handoffWaitS), ...script]);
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
      if (useDerived) {
        // The derived wait is a DEFAULT: a RMD_RECYCLE_WAIT_S already in the supervisor's environment (an
        // operator's explicit choice) wins, decided by the shell so this file reads no environment itself.
        runScript(["-c", 'export RMD_RECYCLE_WAIT_S="${RMD_RECYCLE_WAIT_S:-$1}"; shift; exec bash "$@"', "recycle-wait", String(derived.waitS), ...script]);
        return;
      }
      runScript(script);
    }, true),
  };

  return {
    log,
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
    // Byte-identity via BLOB SHA, compared through the injected `git` helper.
    //
    // Two rejected alternatives, both unsafe here. Comparing decoded strings can false-MATCH on
    // binary content, because invalid UTF-8 collapses to U+FFFD and two different blobs can decode
    // alike — and a false match discards a file that actually differs. `git diff --quiet <ref> --
    // <path>` is worse: it ignores UNTRACKED files entirely, so it reports "no difference" for
    // precisely the alert-intake exhaust this fix exists to handle. Hashing the working file
    // covers tracked and untracked identically, and git's hash is byte-exact.
    //
    // ANY failure (path absent from the ref, unreadable file, git error) answers false, so the
    // conservative abort remains the default and only a positive match can unblock a deploy.
    sameAsIncoming: (path, ref) => {
      try {
        const local = git(["hash-object", "--", path]).trim();
        const incoming = git(["rev-parse", `${ref}:${path}`]).trim();
        return local.length > 0 && local === incoming;
      } catch {
        return false;
      }
    },
    // Tracked ⇒ restore from HEAD (leaves a clean path the ff can advance); untracked ⇒ remove.
    // Never `reset --hard`: this touches ONLY paths already proven byte-identical to the incoming
    // blob, one at a time.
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
    // W1-T3240 — THE PRODUCER, shipped with its consumer. `/etc/rmd-build-sha` is written into
    // the image at build time and is the ONLY sha on this host not read off the bind mount,
    // which is why `runningHead` above cannot stand in for it. Read through `docker exec`,
    // exactly as scripts/fleet-heartbeat.sh already does to publish `image_build_sha` (W1-T496);
    // a failure there means the container is down, and that becomes UNKNOWN, never a restart.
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
      // W1-T4061 — a playwright-core version bump is image drift too, even though it lands only
      // in the root lockfile (never in IMAGE_BAKED_PATHS). UNKNOWN only when BOTH readings are:
      // one known signal must never be swallowed by the other going unreadable.
      const dependencies = (yield* imageDependenciesCommitsBehindSteps(sha, (args) => drive(gitSensor(args))));
      // A known positive survives an independent unknown, but a known zero cannot erase it.
      if ((baked ?? 0) > 0 || (dependencies ?? 0) > 0) return (baked ?? 0) + (dependencies ?? 0);
      return baked === undefined || dependencies === undefined ? undefined : 0;
    })()),
    resourcePolicyDrift: () =>
      // W1-T4267: the launcher names the container and role it owns; the policy is evaluated by the
      // SAME sourced shell file recycle-container.sh applies. Either side unreadable ⇒ UNKNOWN.
      readResourcePolicyDrift(
        exec,
        o.installPath,
        process.env.RMD_RESOURCE_POLICY_ROLE === "serve" ? "serve" : "build",
        process.env.RMD_RESOURCE_POLICY_CONTAINER || imageShaContainer,
        o.stateRoot, // a learned memory.high (deploy/memory-high-tuner.sh) is current, not drift
      ),
    mountPlanDrift: () => // the launcher's own scratch_plan, from the checkout the recycle launches with
      readMountPlanDrift(exec, o.installPath, o.stateRoot, process.env.RMD_RESOURCE_POLICY_CONTAINER || imageShaContainer),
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
    // The build tags each image with the commit that triggered it (acr-build.yml), so a tag for
    // the newest image-input commit exists exactly when that image is published.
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
      // W1-T4809: a build of a DESCENDANT of `sha` also carries the change. Its git tag
      // (`image/<date>-<sha7>`, pushed only after a successful build) names the commit; the
      // registry then confirms that commit's full-sha tag exists.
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
      // ACR's Docker token can expire while the Azure CLI session is still valid. Refresh once,
      // then re-read the SAME tag; neither a failed refresh nor a second auth failure is absence.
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
    // W1-T4809: the two seams that heal a build nobody started. The GitHub CLI reads/dispatches
    // against this checkout's own origin; any failure is UNKNOWN (undefined, or a throw the tick
    // logs), never a "no build running".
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
    // Same ledger, same live-file-only read as `runningHead` directly above — the rollback anchor
    // (see runDeployCycle's rollback branch for why it is not `installHead()`).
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
      // ALL THREE READS DISCRIMINATE a true zero from a read that did not happen; see
      // {@link IdleProbe.unreadable}. Every one of them used to catch into 0, and 0 on all three
      // is precisely what {@link daemonIsIdle} calls quiet.
      const unreadable: string[] = [];
      let workers = 0;
      // W1-T6260: deploy-run runs ON THE HOST, so pgrep sees every instance's workers; the
      // launcher's named container scopes the count to this instance. Unnamed ⇒ single-instance.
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
      // The SAME mechanism as the daemon kickstart below — one way to restart a service,
      // only the label differs. Both labels live in the same gui/<uid> domain.
      observeSelectedRegistry(selectedObserver, "deploy-restart", lifecycleTarget,
        () => exec("launchctl", ["kickstart", "-k", `gui/${o.uid}/${o.serveLabel}`]), true);
    },
    // Mirrors `consolePid` below — same launchctl query, same domain, only the label differs. A
    // job that is loaded but not running reports no PID, which is precisely the corpse state.
    daemonAlive: () => {
      try {
        const out = exec("launchctl", ["list", o.daemonLabel]);
        const m = out.match(/"PID"\s*=\s*(\d+)/);
        return m ? Number(m[1]) > 0 : false;
      } catch {
        return undefined; // not loaded / query failed — NOT observed, never asserted as dead
      }
    },
    // No try/catch: `stopDetail` is existsSync + a swallowing read, so it cannot throw — a
    // defensive catch here would be unreachable code, which diff-coverage correctly refuses. The
    // trigger still treats `undefined` as PRESENT, which covers any caller that omits this dep.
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
      // A LISTENING SOCKET, not an authenticated request: the deployer holds no service token
      // and must not learn one. Bounded poll; the serve job's ThrottleInterval is 60s, so a
      // crash-then-relaunch can legitimately take a while — we report, we do not roll back.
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
    waitBootHealth: (sinceMs) => {
      let waited = 0;
      let boots = 0;
      let seen: BootProgressStep[] = [];
      // W1-T5722: a boot in progress with no boot yet earns the backstop; else the ordinary window.
      const limit = (): number =>
        boots === 0 && seen.length > 0 ? Math.max(windowMs, BOOT_IN_PROGRESS_WINDOW_MS) : windowMs;
      // W1-T18399: no boot by then is a slow start, not a failed one, while the new container runs. A container that stopped or
      // restarted, or that Docker cannot show, gets no more time.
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
        ({ boots, seen } = readBootProgressAfter(ledgerPath, sinceMs));
        // Keep watching for the whole window to catch a restart-storm; a single boot
        // that stays is confirmed only once the window has elapsed with boots === 1.
      }
      return { bootObserved: boots >= 1, crashCount: Math.max(0, boots - 1), rowsSeen: seen, ...(container === undefined ? {} : { container }) };
    },
    alert: (message, failedHead, kind) => {
      // `kind` is persisted so the NEXT poll's skip line can state the real cause. Without it the
      // record and the message that cites it can disagree, which is how a dirty-tree stall spent
      // an investigation being read as a health-check failure.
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
          "exec", imageShaContainer, "sh", "-c", `ps -o etimes= -p ${Math.trunc(blocker.pid ?? 0)} 2>/dev/null; echo done`,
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
    // W1-T341's ceiling clock, persisted because a fresh process cannot remember it between
    // `deploy-run` cycles (see this file's banner). A missing/unparseable record reads as
    // "no deferral tracked" (undefined), which evaluateIdleGate treats as a fresh deferral —
    // never as an already-elapsed one.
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
