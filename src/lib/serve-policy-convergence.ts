/**
 * Serve's resource-policy convergence — the W1-T4267 drift check for the build daemons, extended to
 * `remudero-serve`. Docker applies `--memory`/`--cpu-shares`/`--memory-reservation` only when a
 * container is CREATED, so on 2026-10-02 #8569 raised serve's limit 5120 → 7680 MiB and its
 * reservation 3072 → 5120 MiB, and serve kept the old ones until an operator ran
 * `./deploy/serve-container.sh --replace` by hand. The core watchdog tick (`rmd deploy-run
 * --image-drift-only`) now asks the same question for serve and converges through that launcher.
 *
 * Serve is the operator's console, so the replace is held by: STOP or PAUSE (set or unknown), an
 * hour's back-off after a failed replace, a supervisor handoff that has not finished (it is mid-swap
 * between generations), and a serve that is not healthy now. After a replace the live limits and
 * the container are read again; a failure records the back-off and opens a needs-human issue.
 * W1-T6125: binds also apply only at create, so W1-T6110's mount-plan reading drifts serve the same
 * way, under the same holds; an UNKNOWN reading (no plan, scratch off, no inspect) is never drift.
 * W1-T8311: those holds never read the HOST. The launcher stops and removes the old console, so the
 * automatic replace passes it the host memory budget's thresholds and the launcher re-checks fresh
 * host pressure before its first destructive step. Its named refusal (a returned ServeReplaceHold) is a
 * HOLD: the old container stays, and no failure, back-off or escalation is recorded.
 * W1-T9487: W1-T9094 stopped the build daemon recycling for serve-only image inputs, so the daemon's
 * image stopped being serve's measure: serve is judged against the newest PUBLISHED image for its own
 * inputs, read from its `/etc/rmd-build-sha`; only when that cannot be read does the daemon's decide.
 * W1-T18693: a memory limit that only GREW is applied to the running container instead ({@link servePolicyGrowth}). On
 * 2026-12-24 a policy 273 MiB larger replaced serve at 14:27Z, four minutes after an out-of-memory kill: a second cold start.
 * W1-T9509: the handoff hold read the live ledger.ndjson alone, so a rotation (17:00:22Z on 2026-10-14) left
 * it no handoff row and the next tick replaced serve; it now reads the live file and the newest rotations.
 * W1-T11143: serve's container was replaced 23 times in the week to 2026-10-27 for image drift on its baked runtime source
 * alone, each replace a console outage. Drift in BAKED_RUNTIME_SOURCE_PATHS and nothing else is now asked of the running
 * supervisor as a handoff (a file it polls, answered by a `serve.handoff_ask_acked` row); the container is replaced as before
 * for any other drift, a supervisor that does not acknowledge, a handoff that fails, or one not done by its deadline.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fixedClock } from "./clock.js";
import {
  IMAGE_BUILD_SHA_PATH,
  IMAGE_RECYCLE_FAILURE_BACKOFF_MS,
  bakedPathCommitsBehind,
  daemonInstanceRegistryPath,
  daemonInstanceRows,
  deployLedgerPath,
  githubSlugOf,
  imageShaContainerFor,
  isPrimaryDeployment,
  instanceForStateRoot,
  readMountPlanDrift,
  playwrightCoreVersionCommitsBehind,
  readResourcePolicyDrift,
  workerSdkCommitsBehind,
  type DeployDeps,
  type MountPlanDrift,
  type RealDeployOpts,
  type ResourcePolicyDrift,
} from "./deployer.js";
import { InstanceRegistryRuntimeError, runtimeInstanceRegistryPrivateFile, runtimeInstanceRegistryText,
  runtimeInstanceRegistryInstanceName, trustedInstanceRegistryLaunchPacket } from "./instance-registry-selection.js";
import { escalationTaskId, ghIssueGateway, issueGatewayUnfiled, NEEDS_HUMAN_LABEL, tryEscalate, type Escalation, type IssueGateway } from "./escalate.js";
import { isPaused } from "./fleet-control.js";
import { writeAtomic } from "./fs-race-safe.js";
import { loadHostMemoryBudgetPolicy, type HostMemoryBudgetPolicy } from "./host-memory-shadow.js";
import { ledgerLivePath, readLedgerUnionRawLinesSync, realLedgerFs, type LedgerGrepFsDeps } from "./ledger-union.js";
import { createSelectedRegistryObserver, observeSelectedRegistrySync, selectedRegistryLaunchEnv, selectedRegistryObserverInContext } from "./selected-registry-consumers.js";

export const SERVE_POLICY_CONTAINER = "remudero-serve";
export const SERVE_POLICY_FAILED_FILE = "SERVE_POLICY_FAILED";
/** W1-T14591: how long a planned instance stays unmounted before it counts as drift: one watchdog cycle. */
export const SERVE_INSTANCE_MOUNT_SETTLE_MS = 5 * 60_000;
/** W1-T14591: state/<this>.json holds { name: firstSeenAtMs } for each planned instance serve does not mount. */
export const SERVE_UNMOUNTED_INSTANCES_FILE = "SERVE_UNMOUNTED_INSTANCES";
/** W1-T17725: state/<this>.json holds { at }, the last time a serve that matches its policy left no page open. */
export const SERVE_POLICY_PAGES_CHECKED_FILE = "SERVE_POLICY_PAGES_CHECKED";
/** How long that check stands while no failure is on record. A page can outlive its record: the alert can be posted after the
 *  repair, and before W1-T17725 a successful replace dropped the record and left the page open. */
export const SERVE_POLICY_PAGES_RECHECK_MS = 24 * 60 * 60_000;
/** The task id of the page a failed serve replace opens; the page is found again by it. */
const SERVE_POLICY_TASK_ID = "SERVE-POLICY";
/** W1-T14591: instances-view.ts's SERVE_MOUNT_ACTION, pinned equal by test; importing it would grow the largest module cycle. */
const SERVE_MOUNT_ACTION = "deploy/serve-container.sh --replace";

/** W1-T14591: the instances `serve-container.sh --instance-mount-plan` lists whose destination is not in serve's
 *  Mounts; undefined (unknown) when the Mounts cannot be read. */
export function unmountedInstancesFrom(planText: string, readMounts: () => string): string[] | undefined {
  const planned = planText.split("\n").map((line) => line.split("\t")).filter(([kind, name, dest]) => kind === "instance" && name && dest);
  if (planned.length === 0) return [];
  let mounts: unknown;
  try {
    mounts = JSON.parse(readMounts());
  } catch {
    return undefined; // no inspect or not JSON: unknown, never drift
  }
  if (!Array.isArray(mounts)) return undefined;
  const destinations = new Set(mounts.map((m) => (m as { Destination?: unknown } | null)?.Destination));
  return planned.filter(([, , dest]) => !destinations.has(dest)).map(([, name]) => name!);
}

/** W1-T14591: keep each unmounted name's first-seen time (a new one is now), drop every other name, and count
 *  only the names unmounted for at least {@link SERVE_INSTANCE_MOUNT_SETTLE_MS}. */
export function settleUnmountedInstances(record: Record<string, unknown>, unmounted: readonly string[], nowMs: number): { record: Record<string, number>; counted: string[] } {
  const next: Record<string, number> = {};
  for (const name of unmounted) {
    const seen = record[name];
    next[name] = typeof seen === "number" && Number.isFinite(seen) ? seen : nowMs;
  }
  return { record: next, counted: unmounted.filter((name) => nowMs - next[name]! >= SERVE_INSTANCE_MOUNT_SETTLE_MS) };
}

/** Supervisor rows that open a handoff, and rows after which none is in flight. W1-T9504: a deferral (W1-T8311's
 *  `deferUpgrade`) forks no standby, holds no lock and keeps the active generation, so nothing is mid-swap after it;
 *  counting it open held the replace for as long as a handoff that never fits kept deferring (2026-10-14).
 *  W1-T13534: an ask a pending spacing wait absorbs writes `serve.handoff_spacing_absorbed` after its own
 *  `serve.handoff_requested`; it forks nothing either. On 2026-11-17/18 two absorbed asks (00:10Z, 00:25Z) left the
 *  hold open for the whole 3.45 h wait, so the image replace waited behind a handoff that was never in flight. */
const HANDOFF_OPEN_STEPS = ["serve.handoff_requested", "serve.handoff_shed"];
const HANDOFF_CLOSED_STEPS = [
  "serve.handoff_deferred",
  "serve.handoff_spacing_absorbed",
  "serve.handoff_done",
  "serve.handoff_aborted",
  "serve.handoff_skipped",
  "serve.handoff_failed",
  "serve.handoff_legacy_exit",
  "serve.supervisor_start",
  "serve.supervisor_ready",
];

/**
 * W1-T13623: the shortest gap between a serve restart and an automatic replace for image drift ALONE: the supervisor's
 * own handoff spacing base (serve-supervisor.ts SERVE_HANDOFF_SPACING_BASE_MS, pinned equal by test). OBSERVED
 * 2026-11-18: with every new image swapping serve, serve restarted at 06:00:41Z, 06:06:29Z and 06:22:02Z, each a cold
 * fold of the ledger (1.02 cores for serve), while the in-process handoff spacing held self-syncs to about 09:14Z. A held
 * replace takes the newest image when it runs, so every image built meanwhile rides one restart.
 */
export const SERVE_IMAGE_REPLACE_SPACING_MS = 2 * 60 * 60_000;
/** W1-T13623: the rows a serve restart writes: a cold or blue-green boot, a generation handoff, a container swap. */
export const SERVE_RESTART_STEPS = ["serve.supervisor_ready", "serve.cold_start_ready", "serve.handoff_done", "serve.recycle_swapped"];

/** The newest restart row's time in `lines`, or null when none carries a readable ts. */
export function newestServeRestartMs(lines: readonly string[]): number | null {
  let newest: number | null = null;
  for (const line of lines) {
    const step = /"step":"(serve\.[a-z_]+)"/.exec(line)?.[1];
    if (step === undefined || !SERVE_RESTART_STEPS.includes(step)) continue;
    const at = Date.parse(String((JSON.parse(line) as { ts?: unknown }).ts));
    if (!Number.isNaN(at) && (newest === null || at > newest)) newest = at;
  }
  return newest;
}

/**
 * W1-T13623: when serve last restarted, from the restart rows of the live ledger and the rotations cut within the spacing
 * of the newest. Null is a complete read with no restart in it; undefined (an unread source or a read that throws) is
 * unknown, which holds an image-only replace as an unknown handoff does.
 */
export function serveLastRestartMsFromLedger(stateDir: string, fsDeps: LedgerGrepFsDeps = realLedgerFs): number | null | undefined {
  try {
    const union = readLedgerUnionRawLinesSync(stateDir, {
      step: SERVE_RESTART_STEPS,
      rotationWindowMs: SERVE_IMAGE_REPLACE_SPACING_MS,
      minRotations: 1,
      refuseIncomplete: true,
    }, fsDeps);
    return union.ok ? newestServeRestartMs(union.rawLines) : undefined;
  } catch {
    return undefined; // an unreadable ledger leaves the last restart unknown, which holds an image-only replace
  }
}

/** W1-T18462: the rows each deploy tick writes while serve's image drifts: a hold, or a replace it asked for. */
const SERVE_IMAGE_SWAP_STEPS = ["deploy.serve_policy_held", "deploy.serve_policy_replace", "deploy.serve_policy_handoff"];

/**
 * W1-T18462: when the image swap away from `actual` (the build serve runs now) was first seen: the oldest row naming that
 * build as its `imageDrift.actual`. A code handoff counts as a restart and is spaced by the same 2 h, so each one started
 * the swap's wait again; this time bounds the wait. The rotations read reach back the spacing plus one rotation's span.
 * Null is a complete read with no such row; undefined is an unread ledger, which leaves the restart spacing deciding.
 */
export function serveImageSwapFirstSeenMsFromLedger(stateDir: string, actual: string, fsDeps: LedgerGrepFsDeps = realLedgerFs): number | null | undefined {
  try {
    const union = readLedgerUnionRawLinesSync(stateDir, {
      step: SERVE_IMAGE_SWAP_STEPS,
      rotationWindowMs: SERVE_IMAGE_REPLACE_SPACING_MS + SERVE_HANDOFF_ROTATION_WINDOW_MS,
      minRotations: 1,
      refuseIncomplete: true,
    }, fsDeps);
    if (!union.ok) return undefined;
    let oldest: number | null = null;
    for (const line of union.rawLines) {
      const row = JSON.parse(line) as { ts?: unknown; imageDrift?: { actual?: unknown } };
      if (row.imageDrift?.actual !== actual) continue;
      const at = Date.parse(String(row.ts));
      if (!Number.isNaN(at) && (oldest === null || at < oldest)) oldest = at;
    }
    return oldest;
  } catch {
    return undefined; // an unreadable ledger gives no due time, so the swap waits out the restart spacing
  }
}

/** deploy/serve-container.sh's exit when fresh host pressure or a daemon container's swap holds the replace; nothing was changed. */
export const SERVE_REPLACE_HELD_EXIT = 75;
/** W1-T19316: that script's name for a hold because another daemon's container was absent at one of its readings. */
const INSTANCE_SWAP_HOLD = "instance_swap";

/** The environment that makes the launcher admit the replace on fresh host pressure, from the budget's existing values. */
export function serveReplaceAdmissionEnv(policy: HostMemoryBudgetPolicy): string[] {
  return [
    "RMD_SERVE_REPLACE_ADMISSION=required",
    `RMD_SERVE_ADMIT_HOST_RESERVE_MIB=${policy.hostReserveMib}`,
    `RMD_SERVE_ADMIT_SWAPIN_MAX=${policy.swapInPagesPerSecMax}`,
    `RMD_SERVE_ADMIT_PSI_SOME_AVG10_MAX=${policy.psiSomeAvg10Max}`,
    `RMD_SERVE_ADMIT_PSI_FULL_AVG10_MAX=${policy.psiFullAvg10Max}`,
    // the measured serve cold-start peak: what the new console needs once the old one is stopped
    `RMD_SERVE_ADMIT_CANDIDATE_MIB=${policy.serveColdStartReserveMib}`,
  ];
}

/** `basis: "serve-inputs"` (W1-T9487): expected is the newest image-input commit, actual serve's build
 *  sha. Without it, both are image ids and expected is the daemon's (W1-T6245). */
export type ServeImageDrift = {
  expected: string;
  actual: string;
  basis?: "serve-inputs";
  /** W1-T11143: the only drift is in BAKED_RUNTIME_SOURCE_PATHS, which a supervisor handoff can take. */
  sourceOnly?: true;
  /** W1-T11143: with `sourceOnly`, why no image holds the newest source yet; a replace waits for it, a handoff does not. */
  waiting?: string;
} | { kind: "unknown"; reason: string };

/** W1-T9487 — serve's build sha and how many of its own image-input commits origin/main has beyond it. */
export interface ServeImageInputs {
  buildSha: string;
  behind: number;
  /** W1-T11143: every commit behind is in baked runtime source: no Dockerfile, dependency or other image input moved. */
  sourceOnly?: boolean;
  /** W1-T11143: origin/main now, the tree a handoff is asked to take; present with `sourceOnly`. */
  headSha?: string;
}

/** W1-T11143: where a source-only drift stands as a handoff: to be asked, asked and not finished, or not to be asked at all. */
export type ServeSourceHandoffMode = { mode: "ask" } | { mode: "pending"; sinceMs: number } | { mode: "replace"; why: string };

/** W1-T11143: the state of the last handoff this host asked of serve's supervisor, for the image it runs. */
export type ServeSourceHandoffState =
  | { kind: "none" }
  | { kind: "pending"; sinceMs: number }
  | { kind: "done"; sha: string }
  | { kind: "failed"; reason: string };

/** The supervisor's answer to an ask (`serve.handoff_ask_acked`); `acked: false` carries why the host replaces instead. */
export type ServeSourceHandoffAck = { acked: true } | { acked: false; reason: string };

/**
 * W1-T11143: how long an acknowledged handoff may take before serve is replaced instead: the supervisor's own longest spacing
 * wait (SERVE_HANDOFF_SPACING_MAX_MS, 4 h; pinned equal by test) plus its standby boot bound. A handoff still deferred then is
 * past the spacing the supervisor measured for itself.
 */
export const SERVE_SOURCE_HANDOFF_DEADLINE_MS = 4 * 60 * 60_000 + 330_000;
/** How long the host waits for the supervisor to answer an ask, and how often it looks. An old supervisor never answers. */
export const SERVE_SOURCE_HANDOFF_ACK_WAIT_MS = 15_000;
export const SERVE_SOURCE_HANDOFF_ACK_POLL_MS = 1_000;
/** The file in the supervisor's generations directory that carries an ask; serve-supervisor.ts's HANDOFF_ASK_FILE, pinned equal by test. */
export const SERVE_HANDOFF_ASK_FILE = "handoff.ask";
/** state/<this>.json holds the ask the supervisor acknowledged: { id, buildSha, sha, at }, and `done: true` once its handoff is seen
 *  finished: the ledger is read back only as far as the deadline, so a later pass may no longer find the row that said so. */
export const SERVE_SOURCE_HANDOFF_FILE = "SERVE_SOURCE_HANDOFF";

/** The supervisor's rows that answer an ask and end a handoff, named once: the judge and the ledger read below both use them. */
const ASK_ACKED_STEP = "serve.handoff_ask_acked";
const HANDOFF_DONE_STEP = "serve.handoff_done";
const HANDOFF_ABORTED_STEP = "serve.handoff_aborted";
const HANDOFF_FAILED_STEP = "serve.handoff_failed";
const HANDOFF_SKIPPED_STEP = "serve.handoff_skipped";

interface SourceHandoffRecord {
  id: string;
  buildSha: string;
  sha: string;
  askedAtMs: number;
  done?: true;
}

type LedgerRow = { ts: number; step: string; [field: string]: unknown };

/**
 * W1-T11143: where an acknowledged handoff stands, from the supervisor's rows after the ask, in ts order. The first row that
 * ends a handoff decides: `serve.handoff_done` onto a tree holding the asked sha (`contains`) is done; an abort, a failure or a
 * skip of a build that failed before is failed. Anything else is pending until the deadline, after which the handoff is failed:
 * serve has waited out its spacing and is replaced. An unread ledger (`rows` undefined) gives no end, so the deadline decides.
 */
export function judgeServeSourceHandoff(record: SourceHandoffRecord | undefined, buildSha: string, rows: readonly LedgerRow[] | undefined,
  nowMs: number, contains: (sha: string) => boolean): ServeSourceHandoffState {
  if (record === undefined || record.buildSha !== buildSha) return { kind: "none" };
  if (record.done === true) return { kind: "done", sha: record.sha };
  const after = (rows ?? []).filter((r) => r.ts >= record.askedAtMs).sort((a, b) => a.ts - b.ts);
  for (const r of after) {
    if (r.step === HANDOFF_DONE_STEP && typeof r.toSha === "string" && contains(r.toSha)) return { kind: "done", sha: record.sha };
    if (r.step === HANDOFF_SKIPPED_STEP && r.reason === "already_serving" && typeof r.sha === "string" && contains(r.sha)) return { kind: "done", sha: record.sha };
    if (r.step === HANDOFF_ABORTED_STEP || r.step === HANDOFF_FAILED_STEP || (r.step === HANDOFF_SKIPPED_STEP && r.reason === "failed_before")) {
      return { kind: "failed", reason: `the handoff ended in ${r.step}${typeof r.criterion === "string" ? ` (${r.criterion})` : ""}` };
    }
  }
  const sinceMs = nowMs - record.askedAtMs;
  if (sinceMs > SERVE_SOURCE_HANDOFF_DEADLINE_MS) {
    return { kind: "failed", reason: `the handoff was not done ${Math.round(sinceMs / 60_000)} min after its ask, past the supervisor's own spacing` };
  }
  return { kind: "pending", sinceMs };
}

export interface ServePolicyInputs {
  drift: ResourcePolicyDrift[] | undefined;
  mountDrift?: MountPlanDrift[] | undefined;
  imageDrift?: ServeImageDrift;
  unmountedInstances?: string[] | undefined;
  stopPresent: boolean | undefined;
  pausePresent: boolean | undefined;
  handoffInProgress: boolean | undefined;
  healthy: boolean | undefined;
  lastFailedAtMs: number | undefined;
  /** W1-T13623: when serve last restarted; null when the ledger holds none, undefined when unknown. Absent, never read. */
  lastRestartAtMs?: number | null | undefined;
  /** W1-T18462: when this image swap was first seen; null when no row names it, undefined when unknown. Absent, never read. */
  imageSwapFirstSeenAtMs?: number | null | undefined;
  /** W1-T11143: how a source-only image drift is delivered. Absent, every image drift is a container replace, as before. */
  sourceHandoff?: ServeSourceHandoffMode;
  nowMs: number;
  dryRun?: boolean;
}

export interface ServePolicyOutcome {
  replaced: boolean;
  reason: string;
  /** W1-T11143: how serve took the change: the supervisor's handoff, or a new container. Absent when nothing was done. */
  deliveredBy?: "handoff" | "replace";
  drift?: ResourcePolicyDrift[];
  mountDrift?: MountPlanDrift[];
  imageDrift?: ServeImageDrift;
  unmountedInstances?: string[];
}

export function describeDrift(drift: ResourcePolicyDrift[]): string {
  return drift.map(({ field, expected, actual }) => `${field} expected=${expected} actual=${actual}`).join(", ");
}

export function describeMountDrift(drift: MountPlanDrift[]): string {
  return drift.map(({ target, expected, actual }) => `${target} expected=${expected} actual=${actual ?? "absent"}`).join(", ");
}

/** W1-T18693: whether every drift is a memory limit that grew from one already set, which a running container can take.
 *  A limit that shrinks, appears or goes away, and any other field, still needs a new container. Docker refuses a memory
 *  limit above the stored memory-swap, so those two grow together or not at all. */
export function servePolicyGrowth(drift: ResourcePolicyDrift[] | undefined): boolean {
  if (drift === undefined || drift.length === 0) return false;
  const fields = new Set(drift.map(({ field }) => field));
  return fields.has("Memory") === fields.has("MemorySwap") && drift.every(({ field, expected, actual }) =>
    (field === "Memory" || field === "MemorySwap" || field === "MemoryHigh") && actual > 0 && expected > actual);
}

/** Each KNOWN drift, named; an unknown or empty reading contributes nothing. */
function driftDetails(drift: ResourcePolicyDrift[] | undefined, mountDrift: MountPlanDrift[] | undefined, imageDrift?: ServeImageDrift,
  unmountedInstances?: string[]): string[] {
  return [
    ...(drift?.length ? [`serve resource policy drift (${describeDrift(drift)})`] : []),
    ...(mountDrift?.length ? [`serve mount plan drift (${describeMountDrift(mountDrift)})`] : []),
    ...(imageDrift && "expected" in imageDrift ? [`serve image drift (expected=${imageDrift.expected} actual=${imageDrift.actual})`] : []),
    ...(unmountedInstances?.length ? [`serve instance mount missing (${unmountedInstances.join(", ")}; the action is ${SERVE_MOUNT_ACTION})`] : []),
  ];
}

/** Whether the newest handoff row in `ledgerText` opened one that no later row closed. */
export function serveHandoffOpen(ledgerText: string): boolean {
  let open = false;
  for (const line of ledgerText.split("\n")) {
    const step = /"step":"(serve\.[a-z_]+)"/.exec(line)?.[1];
    if (step === undefined) continue;
    if (HANDOFF_OPEN_STEPS.includes(step)) open = true;
    else if (HANDOFF_CLOSED_STEPS.includes(step)) open = false;
  }
  return open;
}

/** W1-T9509 — how far before the NEWEST rotation's cut the handoff hold still opens rotations. The newest one is
 *  always read, so a handoff opened before any one rotation stays visible; rotations ran every ~1.5-2 h on
 *  2026-10-14, so this is one or two files, and a size-forced burst of rotations is bounded by 2 h of writes. */
export const SERVE_HANDOFF_ROTATION_WINDOW_MS = 2 * 60 * 60 * 1000;

/** Each row in `lines` in ts order; a row with no readable ts keeps the place of the row before it. */
function inTsOrder(lines: readonly string[]): string[] {
  let at = Number.NEGATIVE_INFINITY;
  const keyed = lines.map((line) => {
    const ts = Date.parse(String((JSON.parse(line) as { ts?: unknown }).ts));
    if (!Number.isNaN(ts)) at = ts;
    return { line, at };
  });
  return keyed.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).map((r) => r.line);
}

/**
 * Whether a serve handoff is open, read from the handoff rows of the live ledger and the rotations cut within
 * {@link SERVE_HANDOFF_ROTATION_WINDOW_MS} of the newest (at least the newest), in ts order. An unread rotation, an
 * absent or unreadable live file, or a read that throws is unknown — undefined, which holds the replace.
 */
export function serveHandoffInProgressFromLedger(stateDir: string, fsDeps: LedgerGrepFsDeps = realLedgerFs): boolean | undefined {
  const livePath = ledgerLivePath(stateDir);
  let liveRead = false;
  const tracked: LedgerGrepFsDeps = {
    ...fsDeps,
    readFileSync: (path) => {
      const buf = fsDeps.readFileSync(path);
      if (path === livePath) liveRead = true;
      return buf;
    },
  };
  try {
    const union = readLedgerUnionRawLinesSync(stateDir, {
      step: [...HANDOFF_OPEN_STEPS, ...HANDOFF_CLOSED_STEPS],
      rotationWindowMs: SERVE_HANDOFF_ROTATION_WINDOW_MS,
      minRotations: 1,
      refuseIncomplete: true,
    }, tracked);
    // the union skips an unreadable live file silently; here it is unknown, as it was before the union
    if (!union.ok || !liveRead) return undefined;
    return serveHandoffOpen(inTsOrder(union.rawLines).join("\n"));
  } catch {
    return undefined; // a read that throws leaves the handoff state unknown, which holds the replace
  }
}

export function decideServePolicyConvergence(i: ServePolicyInputs): { replace: boolean; reason: string; deliveredBy?: "handoff" | "replace" } {
  const known = driftDetails(i.drift, i.mountDrift, i.imageDrift, i.unmountedInstances);
  if (known.length === 0 && i.imageDrift && "kind" in i.imageDrift) return { replace: false, reason: `serve image unreadable — unknown is never drift (${i.imageDrift.reason})` };
  if (known.length === 0 && i.drift === undefined) return { replace: false, reason: "serve resource policy unreadable — unknown is never drift" };
  if (known.length === 0) return { replace: false, reason: "serve is on its resource policy and mount plan, or the plan is unknown" };
  const imageOnly = known.length === 1 && i.imageDrift !== undefined && "expected" in i.imageDrift;
  // W1-T18462: a swap no row names yet is first seen now; an unread ledger gives no due time.
  const swapSeenMs = imageOnly && "imageSwapFirstSeenAtMs" in i
    ? i.imageSwapFirstSeenAtMs === null ? i.nowMs : i.imageSwapFirstSeenAtMs : undefined;
  const swapDueMs = swapSeenMs === undefined ? undefined : swapSeenMs + SERVE_IMAGE_REPLACE_SPACING_MS;
  // W1-T11143: baked source alone goes to the supervisor as a handoff, which spaces itself; every other drift, or a handoff that
  // cannot be used, is the container replace it was.
  const handoff = imageOnly ? i.sourceHandoff : undefined;
  const viaHandoff = handoff !== undefined && handoff.mode !== "replace";
  const base = swapDueMs === undefined ? known.join("; ")
    : `${known[0]}; this image swap has waited ${Math.round((i.nowMs - swapSeenMs!) / 60_000)} min and is due at ${fixedClock(swapDueMs).iso()} at the latest`;
  const details = handoff?.mode === "replace" ? `${base}; ${handoff.why}` : base;
  if (i.stopPresent !== false) return { replace: false, reason: `${details}, but STOP is set or unknown — no automatic replace` };
  if (i.pausePresent !== false) return { replace: false, reason: `${details}, but PAUSE is set or unknown — no automatic replace` };
  if (i.lastFailedAtMs !== undefined && i.nowMs - i.lastFailedAtMs < IMAGE_RECYCLE_FAILURE_BACKOFF_MS) {
    return { replace: false, reason: `${details}; a serve replace failed under an hour ago — backing off` };
  }
  // W1-T13623: an image is the one drift a later image also fixes, so image drift ALONE waits out the restart spacing.
  // W1-T18462: once the swap itself is that old it is due, whatever restarted since; every other hold still applies.
  if (handoff?.mode === "pending") {
    return { replace: false, reason: `${details}, but the handoff asked ${Math.round(handoff.sinceMs / 60_000)} min ago is not done — the supervisor spaces it, and serve is replaced if it is not done by ${SERVE_SOURCE_HANDOFF_DEADLINE_MS / 60_000} min` };
  }
  if ("lastRestartAtMs" in i && imageOnly && !viaHandoff) {
    if (i.lastRestartAtMs === undefined) return { replace: false, reason: `${details}, but serve's last restart is unreadable — an image-only replace waits for it` };
    const waitMs = i.lastRestartAtMs === null ? 0 : i.lastRestartAtMs + SERVE_IMAGE_REPLACE_SPACING_MS - i.nowMs;
    if (waitMs > 0 && !(swapDueMs !== undefined && i.nowMs >= swapDueMs)) {
      return { replace: false, reason: `${details}, but serve restarted ${Math.round((i.nowMs - i.lastRestartAtMs!) / 60_000)} min ago — an image-only replace waits out the ${SERVE_IMAGE_REPLACE_SPACING_MS / 60_000} min restart spacing (${Math.ceil(waitMs / 60_000)} min left) and then takes the newest image` };
    }
  }
  if (i.handoffInProgress !== false) {
    return { replace: false, reason: `${details}, but a serve handoff is in progress or unreadable — waiting for it to finish` };
  }
  if (i.healthy !== true) return { replace: false, reason: `${details}, but serve is not healthy now — a replace waits for a healthy serve` };
  if (i.dryRun === true) return { replace: false, reason: `${details}; dry run — not replacing` };
  if (viaHandoff) return { replace: true, reason: `automatic serve handoff: ${details}`, deliveredBy: "handoff" };
  return { replace: true, reason: `automatic serve replace: ${details}`, deliveredBy: "replace" };
}

export function servePolicyEscalation(drift: ResourcePolicyDrift[], error: string, mountDrift: MountPlanDrift[] = [], imageDrift?: ServeImageDrift,
  unmountedInstances: string[] = []): Escalation {
  return {
    class: "BLOCKED",
    taskId: SERVE_POLICY_TASK_ID,
    summary: "remudero-serve could not be replaced onto its resource policy, mounts or daemon image",
    detail: [
      `The watchdog tick found remudero-serve drift and its automatic`,
      `\`deploy/serve-container.sh --replace\` failed: ${error}`,
      ``,
      `- drift: ${describeDrift(drift)}`,
      ...(mountDrift.length ? [`- mount drift: ${describeMountDrift(mountDrift)}`] : []),
      ...(imageDrift && "expected" in imageDrift ? [`- image drift: expected=${imageDrift.expected} actual=${imageDrift.actual}`] : []),
      ...(unmountedInstances.length ? [`- unmounted instances: ${unmountedInstances.join(", ")}`] : []),
      `- the tick retries after an hour (state/${SERVE_POLICY_FAILED_FILE} records the failure)`,
    ].join("\n"),
    options: [
      { label: "Replace serve by hand", detail: "Run ./deploy/serve-container.sh --replace on the host and read its refusal." },
      { label: "Revert the policy change", detail: "If the new limits are wrong, revert them in deploy/resource-policy.sh." },
    ],
    recommendation: "Replace serve by hand",
    headDedup: "independent",
    consequence: "Serve keeps running with the observed drift; the tick retries hourly.",
  };
}

/**
 * W1-T9487 — serve's image reading. Serve on every image input of its own is converged, whatever the
 * daemon runs. Behind them, it drifts only once an image containing the newest input is published
 * (the deploy cycle's own `imagePublished`); before that it waits for the build, which is never drift.
 * An unreadable build sha leaves today's daemon comparison deciding.
 */
function readServeImage(deps: Parameters<typeof runServePolicyCycle>[0]): ServeImageDrift | undefined {
  const inputs = deps.serveImageInputs?.();
  if (inputs === undefined) return deps.serveImageDrift?.();
  if (inputs.behind === 0) return undefined;
  const newest = deps.newestBakedSha?.();
  const published = newest === undefined ? undefined : deps.imagePublished?.(newest);
  const sourceOnly = inputs.sourceOnly === true && deps.askServeSourceHandoff !== undefined && inputs.headSha !== undefined;
  if (newest !== undefined && published === true) {
    return { expected: newest, actual: inputs.buildSha, basis: "serve-inputs", ...(sourceOnly ? { sourceOnly: true as const } : {}) };
  }
  const image = newest === undefined
    ? "the newest image input is unknown"
    : `an image containing ${newest.slice(0, 9)} is ${published === false ? "not published yet" : "of unknown publication"}`;
  const waiting = `serve is ${inputs.behind} image-input commit(s) behind origin/main, but ${image} — waiting for the build`;
  // W1-T11143: a handoff needs no image, so source-only drift is drift before one is published; a replace still waits for it.
  if (sourceOnly) return { expected: inputs.headSha!, actual: inputs.buildSha, basis: "serve-inputs", sourceOnly: true, waiting };
  return { kind: "unknown", reason: waiting };
}

/** One serve convergence pass. A no-op unless the primary instance wired the serve seams. `escalate`
 *  rides beside the deployer's seams because deployer.ts cannot import escalate.ts (a cycle). */
export function runServePolicyCycle(
  deps: DeployDeps & {
    escalate?: (e: Escalation) => void;
    /** W1-T17725: close every open SERVE-POLICY page, naming each one as it closes. Throws when they cannot be read or closed. */
    closeServePolicyPages?: (comment: string, onClosed: (url: string) => void) => void;
    servePolicyPagesCheckedAtMs?: () => number | undefined;
    recordServePolicyPagesChecked?: (atMs: number) => void;
    /** Drop that record, so the next pass that can read everything looks for an open page. */
    forgetServePolicyPagesChecked?: () => void;
    serveMountPlanDrift?: () => MountPlanDrift[] | undefined;
    /** W1-T14591: the planned instances serve does not mount, settled unless `raw`; undefined is unknown. */
    serveUnmountedInstances?: (nowMs: number, raw?: boolean) => string[] | undefined;
    serveImageDrift?: () => ServeImageDrift | undefined;
    serveImageInputs?: () => ServeImageInputs | undefined;
    /** W1-T13623: when serve last restarted ({@link serveLastRestartMsFromLedger}); absent, image drift is never spaced. */
    serveLastRestartAtMs?: () => number | null | undefined;
    /** W1-T18462: when the swap away from this build was first seen ({@link serveImageSwapFirstSeenMsFromLedger}). */
    serveImageSwapFirstSeenAtMs?: (actual: string) => number | null | undefined;
    /** W1-T11143: asks the running supervisor to take `targetSha`'s source by a handoff; waits for its answer. Absent, serve is only replaced. */
    askServeSourceHandoff?: (buildSha: string, targetSha: string, nowMs: number) => ServeSourceHandoffAck;
    /** W1-T11143: where the last acknowledged ask for the image built at `buildSha` stands ({@link judgeServeSourceHandoff}). */
    serveSourceHandoffState?: (buildSha: string, nowMs: number) => ServeSourceHandoffState;
  },
  opts: { dryRun?: boolean; imageDriftOnly?: boolean } = {}): ServePolicyOutcome {
  if (opts.imageDriftOnly !== true || !deps.servePolicyDrift || !deps.replaceServe) {
    return { replaced: false, reason: "serve policy is converged only by the primary instance's watchdog tick" };
  }
  let drift = deps.servePolicyDrift();
  // W1-T18693: growing the limits restarts nothing, so it waits for no handoff or spacing, only for STOP, PAUSE and health.
  let growFailure: string | undefined;
  if (servePolicyGrowth(drift) && deps.growServe && opts.dryRun !== true && deps.stopPresent?.() === false
    && deps.pausePresent?.() === false && deps.serveHealthy?.() === true) {
    const grown = drift!;
    try {
      deps.growServe(grown);
      const after = deps.servePolicyDrift();
      if (after === undefined || after.length > 0) throw new Error(`limits read back off the policy (${after ? describeDrift(after) : "unreadable"})`);
      drift = after;
      deps.log("deploy.serve_policy_grown", { reason: `raised on the running container, no replace: ${describeDrift(grown)}`, drift: grown });
    } catch (err) {
      // deliberate: the replace below is the fallback, and its rows carry this reason
      growFailure = err instanceof Error ? err.message : String(err);
    }
  }
  const mountDrift = deps.serveMountPlanDrift?.();
  let imageDrift = readServeImage(deps);
  const nowMs = deps.now();
  // W1-T11143: source-only drift is asked of the supervisor as a handoff unless the last one for this image failed.
  let sourceHandoff: ServeSourceHandoffMode | undefined;
  if (imageDrift && "expected" in imageDrift && imageDrift.sourceOnly === true) {
    const state = deps.serveSourceHandoffState?.(imageDrift.actual, nowMs);
    sourceHandoff = state?.kind === "pending" ? { mode: "pending", sinceMs: state.sinceMs }
      : state?.kind === "failed" ? { mode: "replace", why: `the earlier handoff failed (${state.reason}), so serve is replaced` } : { mode: "ask" };
    // a replace needs the image; an unpublished one is the "waiting for the build" reading it always was
    if (sourceHandoff.mode === "replace" && imageDrift.waiting !== undefined) imageDrift = { kind: "unknown", reason: imageDrift.waiting };
  }
  const unmountedInstances = deps.serveUnmountedInstances?.(nowMs);
  const decided = decideServePolicyConvergence({
    drift,
    mountDrift,
    imageDrift,
    unmountedInstances,
    stopPresent: deps.stopPresent?.(),
    pausePresent: deps.pausePresent?.(),
    handoffInProgress: deps.serveHandoffInProgress?.(),
    healthy: deps.serveHealthy?.(),
    lastFailedAtMs: deps.servePolicyLastFailedAtMs?.(),
    ...(deps.serveLastRestartAtMs ? { lastRestartAtMs: deps.serveLastRestartAtMs() } : {}),
    ...(deps.serveImageSwapFirstSeenAtMs && imageDrift && "expected" in imageDrift
      ? { imageSwapFirstSeenAtMs: deps.serveImageSwapFirstSeenAtMs(imageDrift.actual) } : {}),
    ...(sourceHandoff ? { sourceHandoff } : {}),
    nowMs,
    dryRun: opts.dryRun,
  });
  const decision = growFailure === undefined ? decided
    : { ...decided, reason: `${decided.reason}; raising the limits on the running container failed: ${growFailure}` };
  const counted = unmountedInstances?.length ? unmountedInstances : undefined;
  const rows = { drift: drift ?? [], ...(mountDrift ? { mountDrift } : {}), ...(imageDrift ? { imageDrift } : {}),
    ...(counted ? { unmountedInstances: counted, action: SERVE_MOUNT_ACTION } : {}) };
  const outcome = (replaced: boolean, reason: string): ServePolicyOutcome =>
    ({ replaced, reason, drift, mountDrift, imageDrift, ...(counted ? { unmountedInstances: counted } : {}) });
  /** W1-T17725: close the pages, then drop the recorded failure. The record is kept until the pages are closed: a failed
   *  close is tried again on the next pass. */
  const settleFailure = (evidence: string): void => {
    if (deps.closeServePolicyPages) {
      try {
        deps.closeServePolicyPages(`${evidence}. Closing automatically; a new failure opens its own page.`, (url) =>
          deps.log("escalation.auto_resolved", { task_id: SERVE_POLICY_TASK_ID, issue_url: url, evidence }));
        deps.recordServePolicyPagesChecked?.(nowMs);
      } catch (err) {
        deps.log("escalation.auto_resolve_observation_failed", { task_id: SERVE_POLICY_TASK_ID, issue_url: null,
          reason: err instanceof Error ? err.message : String(err) });
        return;
      }
    }
    deps.clearServePolicyFailure?.();
  };
  /** A failure on record means that a page may be open. Without one, GitHub is asked once a day. */
  const pagesDue = (): boolean => {
    if (deps.servePolicyLastFailedAtMs?.() !== undefined) return true;
    const checkedAtMs = deps.servePolicyPagesCheckedAtMs?.();
    return checkedAtMs === undefined || nowMs - checkedAtMs >= SERVE_POLICY_PAGES_RECHECK_MS;
  };
  // Every reading this host takes must be known before a page closes, since an unreadable one also shows no drift.
  const allRead = drift !== undefined && !(imageDrift && "kind" in imageDrift)
    && (deps.serveMountPlanDrift === undefined || mountDrift !== undefined)
    && (deps.serveUnmountedInstances === undefined || unmountedInstances !== undefined);
  const matches = "matches its resource policy, mount plan and image";
  if (driftDetails(drift, mountDrift, imageDrift, counted).length === 0) {
    // A stopped or paused instance is left as it is, and a serve that isn't running can match its policy and still be at fault.
    const settled = allRead && deps.serveHealthy?.() === true && deps.stopPresent?.() === false && deps.pausePresent?.() === false;
    if (settled && opts.dryRun !== true && pagesDue()) {
      settleFailure(`${SERVE_POLICY_CONTAINER} is healthy and ${matches}`);
    }
    return outcome(false, decision.reason);
  }
  if (!decision.replace) {
    deps.log("deploy.serve_policy_held", { reason: decision.reason, ...rows });
    return outcome(false, decision.reason);
  }
  let reason = decision.reason;
  if (decision.deliveredBy === "handoff" && imageDrift && "expected" in imageDrift) {
    deps.log("deploy.serve_policy_handoff", { reason, delivered_by: "handoff", ...rows });
    let ack: ServeSourceHandoffAck;
    try {
      ack = deps.askServeSourceHandoff!(imageDrift.actual, imageDrift.expected, nowMs);
    } catch (err) {
      // an ask that cannot be made is an ask nothing answered: the container replace below is the fallback, and says why
      ack = { acked: false, reason: `the ask could not be made (${err instanceof Error ? err.message : String(err)})` };
    }
    if (ack.acked) return { ...outcome(false, `${reason}; the supervisor acknowledged the ask and takes the source by handoff`), deliveredBy: "handoff" };
    reason = `${reason}; the supervisor did not take the handoff (${ack.reason}), so serve is replaced`;
    if (imageDrift.waiting !== undefined) {
      const held = `${reason}, but ${imageDrift.waiting}`;
      deps.log("deploy.serve_policy_held", { reason: held, ...rows });
      return outcome(false, held);
    }
  }
  // handoff fallback replace
  deps.log("deploy.serve_policy_replace", { reason, delivered_by: "replace", ...rows });
  let error: string | undefined;
  try {
    const held = deps.replaceServe();
    if (held) {
      // W1-T8311: an admission refusal changed nothing; the next tick asks again with a fresh reading
      const why = held.held === INSTANCE_SWAP_HOLD ? "another daemon's container was being replaced" : "fresh host pressure refused it";
      const heldReason = `${reason}, but ${why} (${held.held}: ${held.detail}) — the old console was kept`;
      deps.log("deploy.serve_policy_held", { reason: heldReason, hold: held.held, ...rows });
      return outcome(false, heldReason);
    }
    // Only a reading known BEFORE the replace is re-checked: an unknown one never caused it.
    const after = drift === undefined ? [] : deps.servePolicyDrift();
    const mountsAfter = mountDrift === undefined ? [] : deps.serveMountPlanDrift?.();
    const imageAfter = imageDrift && "expected" in imageDrift ? readServeImage(deps) : undefined;
    const instancesAfter = counted ? deps.serveUnmountedInstances?.(nowMs, true) : [];
    if (deps.serveHealthy?.() !== true) error = "serve is not running after the replace";
    else if (after === undefined || after.length > 0) error = `limits still off the policy after the replace (${after ? describeDrift(after) : "unreadable"})`;
    else if (mountsAfter === undefined || mountsAfter.length > 0) {
      error = `binds still off the scratch mount plan after the replace (${mountsAfter ? describeMountDrift(mountsAfter) : "unreadable"})`;
    }
    else if (imageAfter) {
      const measure = imageDrift && "basis" in imageDrift ? "behind its newest published input" : "off the daemon";
      error = `image still ${measure} after the replace (${"kind" in imageAfter ? imageAfter.reason : `expected=${imageAfter.expected} actual=${imageAfter.actual}`})`;
    }
    else if (instancesAfter === undefined || instancesAfter.length > 0) {
      error = `instances still not mounted after the replace (${instancesAfter ? instancesAfter.join(", ") : "unreadable"})`;
    }
  } catch (err) {
    // the launcher's refusal is carried to the failure row, the back-off record and the escalation below
    error = err instanceof Error ? err.message : String(err);
  }
  if (error === undefined) {
    deps.log("deploy.serve_policy_replaced", { delivered_by: "replace", ...rows });
    // A replace means that a page may be open, also with no failure on record. Until the pages are closed, no earlier check
    // stands: a failed close, or a reading missing now, is made good by the first pass that can read everything.
    deps.forgetServePolicyPagesChecked?.();
    if (allRead) settleFailure(`${SERVE_POLICY_CONTAINER} was replaced, is healthy and now ${matches}`);
    return { ...outcome(true, reason), deliveredBy: "replace" };
  }
  deps.recordServePolicyFailure?.(error, nowMs);
  deps.log("deploy.serve_policy_failed", { ...rows, error });
  deps.escalate?.(servePolicyEscalation(drift ?? [], error, mountDrift, imageDrift, counted));
  return outcome(false, `serve replace failed: ${error}`);
}

/** The `at` of a small state record, or undefined when there is none or it can't be read. */
function recordedAtMs(path: string): number | undefined {
  try {
    const at = Date.parse((JSON.parse(readFileSync(path, "utf8")) as { at?: string }).at ?? "");
    return Number.isFinite(at) ? at : undefined;
  } catch {
    return undefined; // no such record, or an unreadable one: each caller says what that means for it
  }
}

function readServeHandoffLedgerUnion(stateDir: string) {
  return readLedgerUnionRawLinesSync(stateDir, {
    step: [ASK_ACKED_STEP, HANDOFF_DONE_STEP, HANDOFF_ABORTED_STEP, HANDOFF_FAILED_STEP, HANDOFF_SKIPPED_STEP],
    rotationWindowMs: SERVE_SOURCE_HANDOFF_DEADLINE_MS,
    minRotations: 1,
    refuseIncomplete: true,
  });
}

/** The real serve seams, or none when this state root is not the registry's primary instance. */
export function realServePolicyDeps(
  o: Pick<RealDeployOpts, "installPath" | "stateRoot" | "instance" | "selectedRegistryObservation">,
  exec: NonNullable<RealDeployOpts["execFile"]> = (cmd, args, options) => execFileSync(cmd, args, { ...options, encoding: "utf8" }),
  issuesFor: (owner: string, repo: string) => IssueGateway = ghIssueGateway,
  budget: () => HostMemoryBudgetPolicy = () => loadHostMemoryBudgetPolicy(),
  sleep: (ms: number) => void = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
): Partial<Parameters<typeof runServePolicyCycle>[0]> {
  o = { ...o };
  const observer = o.selectedRegistryObservation === undefined ? selectedRegistryObserverInContext()
    : createSelectedRegistryObserver(o.selectedRegistryObservation);
  let registryText: string;
  try {
    registryText = readFileSync(daemonInstanceRegistryPath(o.installPath), "utf8");
  } catch {
    return {}; // no registry, no primary to name — serve is left to the operator, as before
  }
  if (isPrimaryDeployment(registryText, o.stateRoot) !== true) return {};
  const instanceName = instanceForStateRoot(registryText, o.stateRoot);
  const selectedFile = runtimeInstanceRegistryPrivateFile();
  const selectedText = runtimeInstanceRegistryText();
  const selectedInstance = selectedText === undefined ? undefined
    : runtimeInstanceRegistryInstanceName() ?? instanceForStateRoot(selectedText, o.stateRoot);
  const selectedRow = selectedText === undefined || selectedInstance === undefined
    ? undefined : daemonInstanceRows(selectedText).get(selectedInstance);
  const normalisedDir = (dir: string): string => dir.replace(/\/+$/, "");
  if ((selectedText !== undefined || selectedFile !== undefined) && (selectedText === undefined || selectedFile === undefined
    || selectedInstance === undefined || selectedRow === undefined || !isAbsolute(selectedRow.stateDir) || !isAbsolute(o.stateRoot)
    || normalisedDir(selectedRow.stateDir) !== normalisedDir(o.stateRoot)
    || (o.instance !== undefined && o.instance !== selectedInstance))) {
    throw new InstanceRegistryRuntimeError("target_missing_or_mismatched");
  }
  const selectedPacket = selectedFile === undefined ? undefined : trustedInstanceRegistryLaunchPacket(selectedInstance);
  const ledgerPath = deployLedgerPath(o.stateRoot);
  const failedPath = join(o.stateRoot, "state", SERVE_POLICY_FAILED_FILE);
  const pagesCheckedPath = join(o.stateRoot, "state", `${SERVE_POLICY_PAGES_CHECKED_FILE}.json`);
  const unmountedPath = join(o.stateRoot, "state", `${SERVE_UNMOUNTED_INSTANCES_FILE}.json`);
  const launcher = join(o.installPath, "deploy", "serve-container.sh");
  const git = (args: readonly string[]): string => exec("git", ["-C", o.installPath, ...args]);
  const handoffPath = join(o.stateRoot, "state", `${SERVE_SOURCE_HANDOFF_FILE}.json`);
  const stateDir = dirname(ledgerPath);
  /** W1-T11143: the supervisor's handoff rows in the live ledger and the rotations a deadline reaches; undefined when unread. */
  const handoffRows = (): LedgerRow[] | undefined => {
    const union = readServeHandoffLedgerUnion(stateDir);
    if (!union.ok) return undefined; // an unread archive shows no end to the handoff, so its deadline decides
    // The step filter parsed each line it kept, so a row cut off mid-write is not among them.
    return union.rawLines.map((line) => {
      const row = JSON.parse(line) as Record<string, unknown>;
      return { ...row, ts: Date.parse(String(row.ts)), step: String(row.step) };
    }).filter((row) => !Number.isNaN(row.ts));
  };
  const handoffRecord = (): SourceHandoffRecord | undefined => {
    try {
      const r = JSON.parse(readFileSync(handoffPath, "utf8")) as { id?: unknown; buildSha?: unknown; sha?: unknown; at?: unknown; done?: unknown };
      const askedAtMs = Date.parse(String(r.at));
      if (typeof r.id !== "string" || typeof r.buildSha !== "string" || typeof r.sha !== "string" || Number.isNaN(askedAtMs)) return undefined;
      return { id: r.id, buildSha: r.buildSha, sha: r.sha, askedAtMs, ...(r.done === true ? { done: true as const } : {}) };
    } catch {
      return undefined; // no record, or an unreadable one: no ask is known, so the next pass asks again
    }
  };
  const writeHandoffRecord = (r: SourceHandoffRecord): void => {
    writeAtomic(handoffPath, JSON.stringify({ id: r.id, buildSha: r.buildSha, sha: r.sha, at: fixedClock(r.askedAtMs).iso(), ...(r.done ? { done: true } : {}) }, null, 2));
  };
  const containsSha = (record: SourceHandoffRecord) => (sha: string): boolean => {
    try {
      git(["merge-base", "--is-ancestor", record.sha, sha]);
      return true;
    } catch {
      return false; // not an ancestor, or not known here: the handoff stays unproven and its deadline decides
    }
  };
  const handoffState = (buildSha: string, nowMs: number): ServeSourceHandoffState => {
    const record = handoffRecord();
    if (record === undefined) return { kind: "none" };
    const state = judgeServeSourceHandoff(record, buildSha, record.done ? undefined : handoffRows(), nowMs, containsSha(record));
    if (state.kind === "done" && !record.done) {
      try {
        writeHandoffRecord({ ...record, done: true });
      } catch {
        /* the handoff's row still says it is done, and the next pass that reads that row writes this again */
      }
    }
    return state;
  };
  return {
    servePolicyDrift: () => readResourcePolicyDrift(exec, o.installPath, "serve", SERVE_POLICY_CONTAINER, o.stateRoot),
    // serve-container.sh plans its binds for the state root `replaceServe` hands it as RMD_STATE_DIR
    serveMountPlanDrift: () => readMountPlanDrift(exec, o.installPath, o.stateRoot, SERVE_POLICY_CONTAINER),
    serveUnmountedInstances: (nowMs, raw = false) => {
      // the selected replace passes --instance, which mounts no instance, so there is nothing to compare
      if (selectedPacket !== undefined || !existsSync(launcher)) return undefined;
      let unmounted: string[] | undefined;
      try {
        const plan = exec("env", [`RMD_STATE_DIR=${o.stateRoot}`, "bash", launcher, "--instance-mount-plan"]);
        unmounted = unmountedInstancesFrom(plan, () => exec("docker", ["inspect", SERVE_POLICY_CONTAINER, "--format", "{{json .Mounts}}"]));
      } catch {
        return undefined; // the launcher refused the plan: unknown, never drift
      }
      if (unmounted === undefined) return undefined;
      let record: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(readFileSync(unmountedPath, "utf8"));
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) record = parsed as Record<string, unknown>;
      } catch {
        record = {}; // no record or an unreadable one: the settle starts again, it is never skipped
      }
      const settled = settleUnmountedInstances(record, unmounted, nowMs);
      try {
        if (Object.keys(settled.record).length === 0) {
          if (existsSync(unmountedPath)) unlinkSync(unmountedPath);
        } else if (JSON.stringify(settled.record) !== JSON.stringify(record)) {
          writeAtomic(unmountedPath, JSON.stringify(settled.record, null, 2));
        }
      } catch {
        /* an unwritten record only delays a count: the next tick sees the name as new again */
      }
      return raw ? unmounted : settled.counted;
    },
    serveImageDrift: () => {
      try {
        const actual = exec("docker", ["inspect", SERVE_POLICY_CONTAINER, "--format", "{{.Image}}"]).trim();
        const expected = exec("docker", ["inspect", imageShaContainerFor(registryText, o.stateRoot), "--format", "{{.Image}}"]).trim();
        if (![actual, expected].every(id => /^sha256:[0-9a-f]{64}$/.test(id))) {
          return { kind: "unknown", reason: "serve or daemon image id unreadable" };
        }
        return actual === expected ? undefined : { actual, expected };
      } catch (err) {
        return { kind: "unknown", reason: err instanceof Error ? err.message : String(err) };
      }
    },
    serveImageInputs: () => {
      let buildSha: string;
      try {
        buildSha = exec("docker", ["exec", SERVE_POLICY_CONTAINER, "cat", IMAGE_BUILD_SHA_PATH]).trim();
      } catch {
        return undefined; // serve down or no docker — the daemon comparison decides, as before
      }
      if (!/^[0-9a-f]{40}$/i.test(buildSha)) return undefined; // built without RMD_BUILD_SHA reads "unknown"
      // serve executes every baked input, and the deploy cycle's lockfile image inputs too
      const baked = bakedPathCommitsBehind(buildSha, git, "serve");
      if (baked === undefined) return undefined;
      const playwright = playwrightCoreVersionCommitsBehind(buildSha, git) ?? 0;
      const sdk = workerSdkCommitsBehind(buildSha, git) ?? 0;
      // W1-T11143: the "build" role's list is every baked input but the supervisor's source, so none behind it, and no lockfile
      // input, leaves baked source as the only drift. An unreadable count is not "none".
      const elsewhere = bakedPathCommitsBehind(buildSha, git, "build");
      let headSha: string | undefined;
      try {
        headSha = git(["rev-parse", "origin/main"]).trim();
      } catch {
        headSha = undefined; // no origin/main to name: the drift is replaced, not handed off
      }
      if (baked === 0 || elsewhere !== 0 || playwright !== 0 || sdk !== 0 || !/^[0-9a-f]{40}$/i.test(headSha ?? "")) {
        return { buildSha, behind: baked + playwright + sdk };
      }
      // an ask the supervisor finished already carries the source up to its sha; only later source commits are drift
      const record = handoffRecord();
      // judged at the ask's own time: a finished handoff shows by its rows, never by a deadline
      const done = record !== undefined && handoffState(buildSha, record.askedAtMs).kind === "done" ? record : undefined;
      const behind = done === undefined ? baked : bakedPathCommitsBehind(done.sha, git, "serve");
      if (behind === undefined) return undefined;
      return { buildSha, behind, sourceOnly: true, headSha: headSha! };
    },
    serveSourceHandoffState: handoffState,
    askServeSourceHandoff: (buildSha, targetSha, nowMs) => {
      const id = `${nowMs}-${targetSha.slice(0, 9)}`;
      const ask = JSON.stringify({ id, targetSha });
      // written whole, then renamed into place, so the supervisor never reads half an ask; an unset directory is no supervisor of ours
      const place = 'd="${RMD_SERVE_GENS_DIR:-}"; [ -n "$d" ] || exit 3; f="$d/$rmd_ask_file"; printf %s "$rmd_ask_json" > "$f.tmp" && mv "$f.tmp" "$f"';
      const askFileEnv = `rmd_ask_file=${SERVE_HANDOFF_ASK_FILE}`;
      exec("docker", ["exec", "-e", askFileEnv, "-e", `rmd_ask_json=${ask}`, SERVE_POLICY_CONTAINER, "sh", "-c", place]);
      let waited = 0;
      for (;;) {
        const answered = handoffRows()?.find((row) => row.step === ASK_ACKED_STEP && row.ask_id === id);
        if (answered !== undefined) {
          if (answered.accepted !== true) return { acked: false, reason: `the supervisor refused it: ${String(answered.reason ?? "no reason given")}` };
          writeHandoffRecord({ id, buildSha, sha: targetSha, askedAtMs: nowMs });
          return { acked: true };
        }
        if (waited >= SERVE_SOURCE_HANDOFF_ACK_WAIT_MS) break;
        sleep(SERVE_SOURCE_HANDOFF_ACK_POLL_MS);
        waited += SERVE_SOURCE_HANDOFF_ACK_POLL_MS;
      }
      try {
        // an ask no supervisor read must not wait there for a later one to find it
        exec("docker", ["exec", "-e", askFileEnv, SERVE_POLICY_CONTAINER, "sh", "-c",
          'f="${RMD_SERVE_GENS_DIR:-/nonexistent}/$rmd_ask_file"; rm -f "$f" "$f.tmp"']);
      } catch {
        /* the supervisor consumes an ask it reads; a leftover one is answered once, and the replace below does not depend on it */
      }
      return { acked: false, reason: `no answer within ${SERVE_SOURCE_HANDOFF_ACK_WAIT_MS / 1000} s — a supervisor from before this ask, or none` };
    },
    pausePresent: () => isPaused(o.stateRoot),
    serveHandoffInProgress: () => serveHandoffInProgressFromLedger(dirname(ledgerPath)),
    serveLastRestartAtMs: () => serveLastRestartMsFromLedger(dirname(ledgerPath)),
    serveImageSwapFirstSeenAtMs: (actual) => serveImageSwapFirstSeenMsFromLedger(dirname(ledgerPath), actual),
    serveHealthy: () => {
      try {
        return exec("docker", ["inspect", SERVE_POLICY_CONTAINER, "--format", "{{.State.Running}} {{.State.Restarting}}"]).trim() === "true false";
      } catch {
        return undefined; // no such container or no docker — not observed healthy
      }
    },
    growServe: (drift) => {
      const want = (field: ResourcePolicyDrift["field"]): string => String(drift.find((d) => d.field === field)?.expected ?? 0);
      exec("env", [
        `rmd_tuner_file=${join(o.installPath, "deploy", "memory-high-tuner.sh")}`, `rmd_policy_container=${SERVE_POLICY_CONTAINER}`,
        `rmd_policy_memory=${want("Memory")}`, `rmd_policy_swap=${want("MemorySwap")}`, `rmd_policy_high=${want("MemoryHigh")}`, "bash", "-c",
        'source "$rmd_tuner_file" && mht_grow_running "$rmd_policy_container" "$rmd_policy_memory" "$rmd_policy_swap" "$rmd_policy_high"',
      ]);
    },
    replaceServe: () => observeSelectedRegistrySync(observer, "serve-policy-replace", {
      instanceName: selectedInstance ?? instanceName, stateRoot: o.stateRoot, containerName: SERVE_POLICY_CONTAINER, namespace: "host",
    }, () => {
      let admission: string[];
      try {
        admission = serveReplaceAdmissionEnv(budget());
      } catch (err) {
        // no thresholds, no launch: a named hold, never an unguarded replace
        return { held: "policy_unread", detail: err instanceof Error ? err.message : String(err) };
      }
      try {
        const script = join(o.installPath, "deploy", "serve-container.sh");
        if (selectedPacket === undefined) {
          // Preserve the legacy invocation exactly when no selected runtime is active.
          exec("env", [`RMD_STATE_DIR=${o.stateRoot}`, ...admission, "bash", script, "--replace"]);
        } else {
          if (trustedInstanceRegistryLaunchPacket(selectedInstance) !== selectedPacket) {
            throw new InstanceRegistryRuntimeError("revision_changed");
          }
          const packet = selectedPacket.split("\n");
          try {
            exec("env", [`RMD_STATE_DIR=${o.stateRoot}`, ...admission, "bash", script, "--replace", "--instance", selectedInstance!], {
              env: { ...process.env, ...selectedRegistryLaunchEnv(packet[1]!, packet[2]!, packet[3]!) },
            });
          } catch (err) {
            if (err instanceof InstanceRegistryRuntimeError) throw err;
            const status = (err as { status?: unknown }).status;
            if (status !== SERVE_REPLACE_HELD_EXIT) throw new InstanceRegistryRuntimeError("launcher_failed");
            const stderr = String((err as { stderr?: unknown }).stderr ?? "");
            const safeStderr = stderr.split(selectedFile!).join("[private registry]").split(packet[2]!).join("[private digest]")
              .split(packet[3]!).join("[private binding]").split(packet[4]!).join("[private identity]");
            const held = /HELD \(([a-z_]+)\) — (.*)/.exec(safeStderr);
            return { held: held?.[1] ?? "held", detail: held?.[2] ?? "the selected serve replacement was held" };
          }
          if (trustedInstanceRegistryLaunchPacket(selectedInstance) !== selectedPacket) {
            throw new InstanceRegistryRuntimeError("revision_changed");
          }
        }
      } catch (err) {
        const status = (err as { status?: unknown }).status;
        if (status !== SERVE_REPLACE_HELD_EXIT) throw err;
        const stderr = String((err as { stderr?: unknown }).stderr ?? "");
        const held = /HELD \(([a-z_]+)\) — (.*)/.exec(stderr);
        return { held: held?.[1] ?? "held", detail: held?.[2] ?? (err instanceof Error ? err.message : String(err)) };
      }
      return undefined;
    }),
    servePolicyLastFailedAtMs: () => recordedAtMs(failedPath), // unreadable reads as none: no back-off applies
    recordServePolicyFailure: (message, atMs) => {
      writeAtomic(failedPath, JSON.stringify({ message, at: fixedClock(atMs).iso() }, null, 2));
    },
    clearServePolicyFailure: () => {
      try {
        unlinkSync(failedPath);
      } catch {
        /* already gone — nothing recorded to retract */
      }
    },
    servePolicyPagesCheckedAtMs: () => recordedAtMs(pagesCheckedPath), // unreadable reads as never: the pages are read again
    recordServePolicyPagesChecked: (atMs) => writeAtomic(pagesCheckedPath, JSON.stringify({ at: fixedClock(atMs).iso() })),
    forgetServePolicyPagesChecked: () => rmSync(pagesCheckedPath, { force: true }),
    closeServePolicyPages: (comment, onClosed) => {
      const slug = githubSlugOf(git(["remote", "get-url", "origin"]).trim());
      if (!slug) return; // `escalate` below opens no page without a GitHub origin
      const [owner, repo] = slug.split("/");
      const issues = issuesFor(owner!, repo!);
      const unfiled = issueGatewayUnfiled(issues); // such a gateway lists nothing, which says nothing about an open page
      if (unfiled !== undefined) throw new Error(unfiled);
      if (!issues.listOpen || !issues.closeWithComment) throw new Error("issue gateway cannot list or close issues");
      const pages = issues.listOpen(NEEDS_HUMAN_LABEL).filter((issue) => escalationTaskId(issue.body) === SERVE_POLICY_TASK_ID);
      for (const page of pages) {
        issues.closeWithComment(page.url, comment);
        onClosed(page.url);
      }
    },
    escalate: (e) => {
      const slug = (() => {
        try {
          return githubSlugOf(git(["remote", "get-url", "origin"]).trim());
        } catch {
          return undefined; // no origin — the failure row and back-off file still record it
        }
      })();
      if (!slug) return;
      const [owner, repo] = slug.split("/");
      void tryEscalate(e, { issues: issuesFor(owner!, repo!), ledgerPath, runId: "DEPLOY-SERVE-POLICY" });
    },
  };
}
