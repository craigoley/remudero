/**
 * lib/host-memory-admission.ts — the ENFORCE mode of the host memory budget (W1-T7094's verdict, acted on).
 *
 * Under `sweep.hostMemoryBudget.mode: "enforce"` a start first asks {@link awaitMemoryAdmission}, which reads the SAME
 * snapshot the shadow verdict reads (host-memory-shadow.ts) and, when the start would not fit, waits. The shipped mode is
 * "shadow", which returns at once and changes nothing; promoting to "enforce" is an operator ruling.
 *
 * TIERED, never a hard stop:
 *   - fits: admitted at once.
 *   - uncertain (only the widened margin tipped it): one back-off step for a fresher reading, then admitted and named.
 *   - shortfall (measured headroom, swap-in, PSI or the container ceiling): waits with exponential back-off while this
 *     instance or another still runs reserved work that can free memory. With NOTHING live to wait for, a projected
 *     shortfall may admit one named progress start. Observed host pressure or a sighted container ceiling NEVER takes
 *     that escape: defer callers stay due; wait callers remain cancellable by their caller's existing deadline.
 * PRIORITY: waiting starts in one process are evaluated one at a time, highest class weight times aged wait first
 *   (host-memory-priority.ts `rankDemand`), so an older build eventually outranks a newer review and nothing starves.
 *   A start that leaves the line wakes those behind it (W1-T18116), so the next is evaluated at once and not when its own
 *   back-off ends. The one that left is already counted: its reservation was read back from the ledger before it left.
 *   A busy admission lock is another process's one evaluation, so it is tried again within {@link LOCK_RETRY}.
 * FAIL-OPEN AND NAMED: an error admits the start and writes memory_budget.enforce_error; it never holds work hostage.
 *
 * PER CLASS (operator 2026-10-14): `sweep.hostMemoryBudget.classModes` overrides `mode` for one worker class, so garden
 * children enforce while builds, fixes and reviews stay in shadow until W1-T8472 lands. A caller that runs again on its
 * own schedule (a garden pass) asks `onShortfall: "defer"`: where an enforced start would wait out a shortfall, it is
 * instead DEFERRED, named in one memory_budget.enforce_defer row, and the caller's next pass asks again. Nothing is
 * dropped: the deferred pass records no pacing, so it stays due.
 * AGED RUNG (W1-T9761): a "defer" caller's wait is its DEFERRAL STREAK, kept here per instance and caller key, so a
 * re-ask is ranked from the streak's start rather than from zero. Once the streak is at least the caller's own pass
 * cadence, it ranks first among this process's open streaks, no other aged child runs, and the shortfall is projected
 * rather than measured (not memory-available, not a sighted container ceiling), it is admitted on the "aged" tier.
 * A RESTART SEED (the caller's dueSinceMs) joins the streak only at this process's first observed deferral: it keeps a
 * restart from resetting the wait, but alone it never admits a first ask, and the aged row reports the queueing wait
 * this process observed (waited_ms) apart from the age the seed carried in (seeded_ms).
 * PAST THE LINE (W1-T19233): a garden this process already deferred, whose streak is at least its own cadence old, is not
 * refused on rank unread. It takes the same evaluation and is admitted on "fits" alone, one such garden at a time until
 * its child ends. Every other answer is the rank refusal it had before.
 * OWN-TAIL RUNG (W1-T10069): a shortfall whose one tail allowance is the start's own, with every other claim decayed and
 * no earlier own-tail start still inside its time-to-peak, is admitted on "own-tail" when its typical peak clears the
 * reserve. psi, swap-in, memory-available and a sighted container ceiling still refuse. A wait is ledgered at its first
 * attempt and whenever its reasons change, and the admit row splits the waiting time by reason.
 * W1-T10085: "psi" is named past the LEARNED full avg10 bound, and every admitted start, on any tier, is marked admitted
 * in the PSI record under the admission lock, so the bound learns from the starts it let through.
 * STARVATION RUNG (OPERATOR RULING 2026-10-19): a worker class held {@link MEMORY_ADMISSION_STARVATION_MS} or more while
 * its work is queued is admitted ONE start at a time past its SOFT reasons ({@link STARVATION_SOFT_REASONS}); measured
 * headroom ("memory-available"), the container's ceiling and any reason not classified soft still hold. Each admission
 * writes memory_budget.starvation_admit, and the streak raises one host alert. The clock is the class's oldest waiter or
 * deferral streak (its restart seed included), carried across a daemon restart by the held record beside the ledger
 * ({@link MEMORY_ADMISSION_HELD_FILE}) while it was refreshed within {@link MEMORY_ADMISSION_HELD_GAP_MS}. OBSERVED
 * 10-19: every review start held 12:27:52Z-15:20Z on swap-in and psi, a queue of 6-11, across two daemon boots.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";

import { fixedClock } from "./clock.js";

import { daemonOwnedProcess, openLearnedReservation, readValidationClassEstimate, treeMembers, type LearnedReservation, type ValidationClassEstimate } from "./host-memory-learning.js";
import { DEFAULT_WALK_LIMITS, defaultListProcesses, MEMORY_ADMISSION_LOCK_BUSY, ownedMemoryRunBinding, withMemoryAdmissionLock, type HostMemoryReading, type ProcessListing, type WorkerClass } from "./host-memory-ledger.js";
import { MERGE_DISTANCE_PRIORITY_PROPOSAL, MERGE_DISTANCE_SHADOW_STEP, rankDemand, type HostMemoryPriorityPolicy } from "./host-memory-priority.js";
import {
  defaultShadowMemoryPorts,
  evaluateShadowMemory,
  gatherShadowInputs,
  hostMemoryBudgetModeFor,
  markPsiStartAdmitted,
  markStrictPsiStartAdmitted,
  swapInRowFields,
  type ShadowInputs,
  type ShadowMemoryPorts,
  type ShadowReason,
  type ShadowVerdict,
  type StrictPsiStartMark,
} from "./host-memory-shadow.js";
import { LEDGER_FILENAME } from "./ledger-path.js";

export const ENFORCE_WAIT_STEP = "memory_budget.enforce_wait";
export const ENFORCE_QUEUE_STEP = "memory_budget.enforce_queue";
export const ENFORCE_ADMIT_STEP = "memory_budget.enforce_admit";
export const ENFORCE_ERROR_STEP = "memory_budget.enforce_error";
/** A start that asked to be deferred rather than wait was deferred to its caller's next pass. */
export const ENFORCE_DEFER_STEP = "memory_budget.enforce_defer";
/** A starving class's one start, admitted past its soft reasons. */
export const STARVATION_ADMIT_STEP = "memory_budget.starvation_admit";

/** OPERATOR RULING 2026-10-19: how long a class may be held, while its work is queued, before the starvation rung. */
export const MEMORY_ADMISSION_STARVATION_MS = 60 * 60_000;
/** PROPOSAL (an operator decision): the longest silence a held streak survives, so a daemon restart (10-19: daemon.start
 *  to boot_gate.opened in 7-11 min) keeps its clock while a class that stopped asking starts a new one. */
export const MEMORY_ADMISSION_HELD_GAP_MS = 20 * 60_000;
/** W1-T18464: how long a class must have had no start but the starvation rung's before its streak is alerted. The streak's
 *  clock is its OLDEST waiter's, so it runs on while younger starts of the class get through. */
export const MEMORY_ADMISSION_ALERT_QUIET_MS = MEMORY_ADMISSION_STARVATION_MS;
/** Per class, since when its starts have been held, beside the ledger: the starvation clock's restart seed. */
export const MEMORY_ADMISSION_HELD_FILE = "memory-admission-held.json";

/** Kernel RAM headroom already includes live RSS. Swapped-out pages still need room to return. */
export function fixSwapMib(residentMib: number, rssMib: number | undefined): number {
  return rssMib === undefined ? 0 : Math.max(0, residentMib - rssMib);
}

function chargeLiveFixSwap(inputs: ShadowInputs): ShadowInputs {
  if (!("mib" in inputs.memAvailable)) return inputs;
  let swapMib = 0;
  for (const entry of inputs.entries) {
    if (entry.workerClass === "fix" && !entry.occupancyReleased && "mib" in entry.resident) {
      swapMib += fixSwapMib(entry.resident.mib, entry.resident.rssMib);
    }
  }
  return swapMib === 0 ? inputs : { ...inputs, memAvailable: { mib: inputs.memAvailable.mib - swapMib } };
}

/** W1-T15116: charge each live review only for the part of its learned peak not already present in memory.current.
 * Residents are keyed by the review process pid, so unrelated review-class trees cannot reduce this charge. A review
 * without its own readable tree keeps its full learned peak charged. A review inside the daemon is given as the list of
 * processes it started (W1-T18465): what they hold together is what it has already used. `measured` counts the reviews whose own RSS was
 * read, and `measuredMib` is that RSS: already inside memory.current, so it is never charged a second time. */
export function reviewAdmissionCharge(
  reviewPids: readonly (number | readonly number[] | undefined)[],
  estimateMib: number,
  residents: readonly { pid: number; mib: number }[] | undefined,
): { chargeMib: number; measured: number; measuredMib: number } {
  const byPid = new Map((residents ?? []).map((resident) => [resident.pid, resident.mib]));
  const out = { chargeMib: 0, measured: 0, measuredMib: 0 };
  for (const pids of reviewPids) {
    const read = [pids ?? []].flat().flatMap((pid) => byPid.get(pid) ?? []);
    const resident = read.length === 0 ? undefined : read.reduce((sum, mib) => sum + mib, 0);
    if (resident !== undefined) {
      out.measured += 1;
      out.measuredMib += resident;
    }
    out.chargeMib += Math.max(0, estimateMib - (resident ?? 0));
  }
  return out;
}

export interface ReviewTreeResidentPorts {
  listProcesses: () => ProcessListing;
  readFile: (path: string) => string;
}

/** W1-T15712: a review's process as recorded at launch. A pid alone never identifies it (ADR 0007 section 4). */
export interface ReviewTreeRoot {
  pid: number;
  startTicks?: string;
}

/**
 * W1-T15116: each launched review child's live tree RSS, read from the pid its launch returned (run-child.ts
 * spawnReview): the child and every descendant in the /proc listing, VmRSS summed. A root is read only while the
 * listing's start for its pid equals the recorded one (W1-T15712). A pid not yet in the listing, a reused one, or one
 * with no recorded start is absent from the result, so its review keeps its learned peak charged. A member that cannot
 * be read adds nothing, which can only understate RSS and so overstate the charge. `undefined` only when /proc could
 * not be listed at all.
 */
export function readReviewTreeResidents(roots: readonly ReviewTreeRoot[], overrides: Partial<ReviewTreeResidentPorts> = {}):
  { pid: number; mib: number }[] | undefined {
  const recorded = new Map(roots.flatMap(({ pid, startTicks }) => startTicks === undefined ? [] : [[pid, startTicks] as const]));
  if (recorded.size === 0) return [];
  const listProcesses = overrides.listProcesses ?? (() => defaultListProcesses(DEFAULT_WALK_LIMITS));
  const readFile = overrides.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  let listing: ProcessListing;
  try {
    listing = listProcesses();
  } catch (error) {
    void error; // No listing: no review's RSS is visible, so every review keeps its learned peak charged.
    return undefined;
  }
  const rows = new Map(listing.rows.map((row) => [row.pid, row]));
  const out: { pid: number; mib: number }[] = [];
  for (const [pid, start] of recorded) {
    if (rows.get(pid)?.start !== start) continue;
    let kb = 0;
    for (const member of treeMembers([{ pid, start }], listing)) {
      try {
        kb += Number(/^VmRSS:\s+(\d+)/m.exec(readFile(`/proc/${member}/status`))?.[1] ?? 0);
      } catch (error) {
        void error; // Exited between the listing and this read, or unreadable: counting nothing only raises the charge.
      }
    }
    out.push({ pid, mib: kb / 1024 });
  }
  return out;
}

/**
 * The reasons the starvation rung may admit past, each by the verdict's own semantics:
 *   - "swap-in": a host swap-in RATE, not a shortfall; 10-19 it was chronic (~2,290 pages/s averaged over 281 h).
 *   - "psi": a stall signal past a threshold, not a shortfall; 10-19 full avg10 > 2 came with 76-80% of all verdicts.
 *   - "uncertainty": only the widened margin tipped it; the uncertain tier already admits after one re-read.
 *   - "unrealized-reservations": a PROJECTION of live trees' typical growth plus one tail; the aged and own-tail rungs
 *     already admit past it.
 * HARD, never overridden: "memory-available" (MemAvailable less the daemons' typical growth and any cold-start reserve
 * below hostReserveMib, MEASURED), "container-ceiling" (the container's projection past memory.high, or at its ceiling
 * now), and every reason not listed here, so a reason added later holds until it is classified.
 */
export const STARVATION_SOFT_REASONS: ReadonlySet<ShadowReason> = new Set<ShadowReason>(["swap-in", "psi", "uncertainty", "unrealized-reservations"]);

/** PROPOSALS for the back-off schedule: the first re-read after 5 s, doubling to one re-read a minute. */
export const ADMISSION_BACKOFF = { baseMs: 5_000, maxMs: 60_000, jitter: 0.2 } as const;

export type AdmissionTier = "fits" | "uncertain" | "shortfall";

/** Why the aged rung did not admit a deferred start; each defer row names one. */
export type AgedBlock = "no-cadence" | "younger-than-cadence" | "unobserved-seed" | "outranked" | "aged-child-running"
  | "memory-available" | "container-sighted" | "swap-in" | "psi";

/** Why the starvation rung did not admit a shortfall. */
export type StarvationBlock = "younger-than-starvation" | "hard-reason" | "starvation-start-running";

/** Why the own-tail rung did not admit a shortfall: a refusing reason, or the rung's own condition that failed. */
export type OwnTailBlock = Exclude<ShadowReason, "unrealized-reservations"> | "container-sighted" | "joint-claim"
  | "tail-not-the-start's" | "own-tail-start-running" | "other-claim-undecayed" | "typical-short";

/** Which tier a verdict is in. Pure. */
export function admissionTier(verdict: Pick<ShadowVerdict, "wouldAdmit" | "reasons">): AdmissionTier {
  if (verdict.wouldAdmit) return "fits";
  return verdict.reasons.every((reason) => reason === "uncertainty") ? "uncertain" : "shortfall";
}

/**
 * Why a reservation ledger is not complete enough for a strict validation start, one `ledger-incomplete:` detail per
 * cause, each entry named by id: the refusal row then says which reservation (and whether it is uncertain, its walk
 * incomplete, or its walk never recorded) held the start, not only that one did. Empty when the ledger is complete.
 */
export function ledgerIncompleteCauses(ledger: HostMemoryReading | undefined): string[] {
  if (!ledger) return ["ledger-incomplete:unread"];
  if (ledger.state !== "present") return [`ledger-incomplete:state-${ledger.state}`];
  const causes: string[] = [];
  if (ledger.scope !== "host") causes.push(`ledger-incomplete:scope-${ledger.scope}`);
  for (const key of ["uncertain", "incompleteWalk", "localScope", "unreadable"] as const) {
    if (ledger.counts[key] !== 0) causes.push(`ledger-incomplete:count-${key}=${ledger.counts[key]}`);
  }
  for (const entry of ledger.entries) {
    // An uncertain entry with no hold reason is a foreign reservation whose verification expired (readingOf's
    // UNVERIFIED_AFTER_MS), the same wording the uncertain-entry widening uses.
    if (entry.status === "uncertain") {
      causes.push(`ledger-incomplete:entry ${entry.id} uncertain ${entry.holdReason ?? "unverified"}` +
        (entry.holdCause ? ` (${entry.holdCause.reason} at ${entry.holdCause.at})` : ""));
    }
    else if (entry.walkComplete === false) causes.push(`ledger-incomplete:entry ${entry.id} walk-incomplete`);
    else if (entry.walkComplete !== true) causes.push(`ledger-incomplete:entry ${entry.id} walk-unrecorded`);
  }
  return causes;
}

/** The strict window issues a second sample cures, and the readings that are unmeasured only because of them. */
const STRICT_WINDOW_ISSUES: ReadonlySet<string> = new Set(["strict-observation-stale", "strict-observation-crossing-stale"]);
const STRICT_WINDOW_DERIVED: ReadonlySet<string> = new Set(["host-swap-unavailable", "container-pressure-incomplete", "swap-in-unmeasured"]);
/** A budget-unavailable refusal whose every detail is the missing pressure window (and what follows from it). */
function remeasurable(failure: ValidationFailure): boolean {
  return failure.reason === "budget-unavailable" && failure.details.some(d => STRICT_WINDOW_ISSUES.has(d)) &&
    failure.details.every(d => STRICT_WINDOW_ISSUES.has(d) || STRICT_WINDOW_DERIVED.has(d));
}

/** The k-th wait: base * 2^k, at most max, spread by +/- jitter so waiting instances do not re-read in lockstep. Pure. */
export function backoffMs(attempt: number, random: number, schedule: { baseMs: number; maxMs: number; jitter: number } = ADMISSION_BACKOFF): number {
  const raw = Math.min(schedule.maxMs, schedule.baseMs * 2 ** Math.max(0, attempt));
  return Math.round(raw * (1 + schedule.jitter * (2 * random - 1)));
}

/** True when some live reservation, here or in another container, still holds work whose end can free memory. Pure. */
export function reservedWorkRunning(inputs: Pick<ShadowInputs, "entries">): boolean {
  return inputs.entries.some((entry) => !entry.occupancyReleased && entry.status !== "uncertain");
}

/** An observed pressure reason cannot become capacity merely because no reservation can be waited out.
 * Projected container claims are deliberately excluded: the existing minimum-progress escape still applies. */
function observedMemoryShortfall(verdict: Pick<ShadowVerdict, "reasons" | "numbers">):
  "memory-available" | "container-sighted" | "swap-in" | "psi" | undefined {
  // Keep the aged rung's existing measured-headroom/ceiling precedence when several reasons coexist.
  if (verdict.reasons.includes("memory-available")) return "memory-available";
  if (verdict.reasons.includes("container-ceiling") && verdict.numbers.containerSighted) return "container-sighted";
  if (verdict.reasons.includes("swap-in")) return "swap-in";
  if (verdict.reasons.includes("psi")) return "psi";
  return undefined;
}

export interface AdmissionRequest {
  workerClass: WorkerClass;
  signal?: AbortSignal;
  sinceMs?: number;
  /** The state root, or how to read it: resolved only under "enforce", so the shipped mode pays nothing for it. */
  root: string | (() => string);
  runId?: string;
  taskId?: string;
  /** A caller with an existing reservation seam supplies it here; the same handle goes to its spawn. */
  reserve?: () => LearnedReservation | undefined;
  /** What an enforced start does about a shortfall it could wait out: "wait" (default) backs off in place; "defer"
   *  returns `deferred` at once, for a caller whose next scheduled pass asks again. */
  onShortfall?: "wait" | "defer";
  /** A "defer" caller's own pass cadence, and when it was last due if this process has not asked before (a restart).
   *  The due time seeds the streak at this process's first observed deferral, never a first ask's admission. */
  deferral?: { cadenceMs: number; cadenceBasis: "measured" | "carried" | "scheduled"; samples?: number; dueSinceMs?: number };
  /** W1-T15397: the lane that asks (run-child-reservation.ts and spawnWorker pass it), so the distance-to-merge shadow row
   *  and every queue, wait and admit row name which advisory lane held a place. Decides nothing. */
  lane?: string;
  /** W1-T17259: wait in the queue under this class's weight. The reservation, estimate and mode stay `workerClass`'s. */
  rankAs?: WorkerClass;
}

export type AdmissionOutcome =
  | { kind: "abandoned"; reason: "admission-abandoned"; waitedMs: number; attempts: number }
  | { kind: "not-enforced"; why: string }
  | { kind: "deferred"; reasons: ShadowVerdict["reasons"]; basis?: "rank" }
  | { kind: "admitted"; tier: AdmissionTier | "nothing-to-wait-for" | "aged" | "own-tail" | "starvation"; waitedMs: number; attempts: number; reservation?: LearnedReservation;
    /** On the aged tier and past the line: call when the admitted child ends, so the next such start may run. */
    endAged?: () => void }
  | { kind: "error"; reason: string; reservation?: LearnedReservation; reservationAttempted?: true };

export interface AdmissionPorts extends ShadowMemoryPorts {
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  random: () => number;
  /** Only the daemon and the processes it starts share the ledger the budget reads; anything else is never held. */
  enforceHere: () => boolean;
  withLock: <T>(action: () => T) => T;
  openReservation: (input: { workerClass: WorkerClass; root: string }) => LearnedReservation | undefined;
  /** Raises the starvation streak's one host alert: the sink run-task installs (the escalation spool the daemon
   *  drains, host-escalation-spool.ts `spoolingStarvationAlert`). */
  alert: (root: string, alert: StarvationAlert) => void;
  clearAlert: (root: string, identity: Pick<StarvationAlert, "taskId" | "summary">, comment: string) => void;
}

/** The starvation streak's host alert, shaped as an escalation (escalate.ts `Escalation`) without importing it, so the
 *  admission stays out of the escalation module's import graph. */
export interface StarvationAlert {
  class: "BLOCKED";
  taskId: string;
  runId: string;
  summary: string;
  detail: string;
  options: Array<{ label: string; detail: string; effect?: "none" }>;
  recommendation: string;
  consequence: string;
}

let installedAlert: AdmissionPorts["alert"] | undefined;
let installedClearAlert: AdmissionPorts["clearAlert"] | undefined;

/** run-task.ts installs the host-alert sinks once per process. */
export function installStarvationAlertSink(sink: AdmissionPorts["alert"] | undefined, clear?: AdmissionPorts["clearAlert"]): void {
  installedAlert = sink;
  installedClearAlert = clear;
}

export type ValidationWorkerClass = Extract<WorkerClass, "test" | "check-proof" | "push-gate">;
export type ValidationAdmissionRequest = Omit<AdmissionRequest, "workerClass" | "onShortfall" | "deferral" | "reserve"> & { workerClass: ValidationWorkerClass };
export interface ValidationAdmissionPorts extends AdmissionPorts {
  validationEstimate: (workerClass: ValidationWorkerClass) => ValidationClassEstimate;
  ownedBinding: (id: string, root: string) => ReturnType<typeof ownedMemoryRunBinding>;
}
type ValidationPsiMark = StrictPsiStartMark | { kind: "not-attempted" };
export type ValidationAdmissionOutcome =
  | { kind: "ready"; tier: "fits"; reservation: LearnedReservation; waitedMs: number; attempts: number;
      basis: "legacy-compatible-tree-peaks"; samples: number; psiMark: Extract<StrictPsiStartMark, { kind: "recorded" }> }
  | { kind: "not-started"; reason: "budget-unavailable" | "unsafe-without-live-work" | "admission-error" | "abandoned";
      details: string[]; waitedMs: number; attempts: number; cleanup: "none" | "release-requested" | "held-unknown"; psiMark: ValidationPsiMark }
  | Extract<AdmissionOutcome, { kind: "not-enforced" }>;

type ValidationPorts = Pick<ValidationAdmissionPorts, "validationEstimate" | "ownedBinding">;
type ValidationFailure = Pick<Extract<ValidationAdmissionOutcome, { kind: "not-started" }>, "reason" | "details">;
interface AdmissionEvaluation {
  inputs: ShadowInputs; verdict: ShadowVerdict; tier: AdmissionTier;
  admitAs?: Extract<AdmissionOutcome, { kind: "admitted" }>["tier"];
  agedBlock?: AgedBlock; ownTail?: OwnTailRung;
  validationFailure?: ValidationFailure; validationBasis?: ValidationClassEstimate;
  starvation?: StarvationState;
  clearAlertStatus?: string;
  /** The class's longest-held start, past the starvation bound, when another was admitted on any tier but starvation. */
  starved?: Waiter;
}
/** The starvation rung's reading in one evaluation: why it did not admit, the class's clock, and the alert's fate. */
interface StarvationState { block?: StarvationBlock; sinceMs: number; seeded: boolean; alert?: string }
/** Strict evidence is emitted by the maintained reader from actual tagged history, never reconstructed here. */
function validationSnapshot(request: AdmissionRequest, root: string, ports: AdmissionPorts, validation: ValidationPorts,
  policy: ReturnType<AdmissionPorts["policy"]>): {
    inputs: ShadowInputs; issues: string[]; basis: ValidationClassEstimate;
  } {
  const issues: string[] = [];
  const basis = validation.validationEstimate(request.workerClass as ValidationWorkerClass);
  let ledger: HostMemoryReading | undefined;
  const inputs = gatherShadowInputs({ ...request, root, ...(basis.kind === "measured" ? {
    estimateMib: basis.estimateMib, estimateSource: { kind: "measured" as const, samples: basis.samples },
  } : {}) }, { ...ports,
    readLedger: r => { ledger = ports.readLedger(r); return ledger; },
    typical: cls => cls === request.workerClass && basis.kind === "measured" ? basis.typicalMib : ports.typical(cls),
  }, policy, { strictEvidence: true });
  const evidence = inputs.strictEvidence;
  if (!evidence) issues.push("strict-observation-unavailable");
  else if (evidence.kind === "unavailable") issues.push(...evidence.reasons);
  const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  const ledgerCauses = ledgerIncompleteCauses(ledger);
  if (ledgerCauses.length > 0) issues.push("ledger-incomplete", ...ledgerCauses);
  if (basis.kind !== "measured") issues.push(basis.reason);
  else if (!finite(basis.estimateMib) || basis.estimateMib === 0 || !finite(basis.typicalMib) ||
      basis.typicalMib > basis.estimateMib || !Number.isSafeInteger(basis.samples) || basis.samples <= 0 ||
      inputs.start.estimateSource?.kind !== "measured" || inputs.start.estimateSource.samples !== basis.samples) issues.push("class-basis-incomplete");
  if (!("mib" in inputs.memAvailable) || !finite(inputs.memAvailable.mib)) issues.push("host-memory-unavailable");
  if (!("pagesPerSec" in inputs.swapIn) || !finite(inputs.swapIn.pagesPerSec)) issues.push("host-swap-unavailable");
  if ("unread" in inputs.psi || !finite(inputs.psi.someAvg10) || !finite(inputs.psi.someAvg60) ||
      !finite(inputs.psi.fullAvg10) || !finite(inputs.psi.fullAvg60)) issues.push("host-pressure-incomplete");
  if ("unread" in inputs.container || !finite(inputs.container.currentMib) || inputs.container.highMib === undefined ||
      (inputs.container.maxMib !== null && !finite(inputs.container.maxMib)) ||
      (inputs.container.highMib !== null && !finite(inputs.container.highMib)) || !finite(inputs.container.reclaimableMib)) issues.push("container-memory-incomplete");
  const pressure = inputs.containerPressure;
  if (!pressure || "unread" in pressure || "unread" in pressure.psi || !finite(pressure.psi.someAvg10) ||
      !finite(pressure.psi.fullAvg10) || "unmeasured" in pressure.swapIn || !finite(pressure.swapIn.pagesPerSec) ||
      !finite(pressure.ceilingCrossings)) issues.push("container-pressure-incomplete");
  if (inputs.serve.scenario === "unknown") issues.push("serve-scenario-unknown");
  if (inputs.daemonGrowth.length === 0 || inputs.daemonGrowth.some(g => g.samples < policy.daemonGrowthMinSamples ||
      !finite(g.growthMib) || !finite(g.typicalMib) || !g.basis || !g.currentBasis || g.currentBasis === "the latest sample")) issues.push("daemon-allowance-incomplete");
  return { inputs, issues, basis };
}

/** W1-T18116: the wait before a busy admission lock is tried again. The holder keeps it for one evaluation, not for a
 *  memory shortfall, so this neither doubles nor advances the back-off. The spread keeps the daemons out of lockstep. */
export const LOCK_RETRY = { baseMs: 600, maxMs: 600, jitter: 0.5 } as const;
/** The least time the starts behind an errored one stay back. Its caller claims memory after it gets the outcome, in the
 *  same run of this process's event loop, so no timer here can fire before that claim, however late it lands. */
export const UNCLAIMED_LEAVE_MS = 1_000;

interface Waiter {
  instance: string;
  workerClass: WorkerClass;
  /** Set while this start sleeps behind another one: ends that sleep, and says how long to stay back. */
  wake?: (stayBackMs: number) => void;
  waitingSinceMs: number;
  /** W1-T18464: the run this start is for, so a row can name the one that is starving. */
  runId?: string;
  /** W1-T15397: reported on the distance-to-merge shadow row only. */
  lane?: string;
  rankAs?: WorkerClass;
}

const waiting: Waiter[] = [];

/** One open deferral streak: the waiter it ranks as (its start, a restart seed included), when this process first
 *  asked in it, and how many deferrals it holds. */
interface Streak extends Waiter {
  runId: string;
  askedSinceMs: number;
  deferrals: number;
}

const streaks = new Map<string, Streak>();
/** The key of the one aged start of this process still running, if any. */
let agedRunning: string | undefined;
/** W1-T19233: the key of the one garden of this process that started past the line and still runs, if any. */
let pastLineRunning: string | undefined;
/** Per state root, the reservation of this process's latest own-tail start, until it is past its time-to-peak. */
const ownTailRunning = new Map<string, string>();
/** Per (state root, class), the reservation of this process's latest starvation start, while it runs. */
const starvationRunning = new Map<string, string>();
/** Per (state root, class), the held-since of the streak this process raised its alert for. */
const starvationAlerted = new Map<string, number>();
/** W1-T18464: per (state root, class), when this process last admitted a start of it, on any tier but starvation,
 *  while a hold of the class was known. */
const classLastStarted = new Map<string, number>();
/** W1-T18464: per (state root, class), whether the record already held a hold when this process first looked, and no start
 *  has got through since. */
const holdCarried = new Map<string, boolean>();

export function resetMemoryAdmissionStateForTests(): void {
  waiting.length = 0;
  streaks.clear();
  agedRunning = undefined;
  pastLineRunning = undefined;
  ownTailRunning.clear();
  starvationRunning.clear();
  starvationAlerted.clear();
  classLastStarted.clear();
  holdCarried.clear();
}

/** Deferral streaks open in this process, for diagnostics and tests. */
export function openDeferralStreaks(): ReadonlyArray<Readonly<Streak>> {
  return [...streaks.values()];
}

/** A caller that no longer asks (its pass is not due) ends its streak, in every instance. */
export function endDeferralStreak(runId: string): void {
  for (const [key, streak] of streaks) if (streak.runId === runId) streaks.delete(key);
}

/** W1-T19233: whether an outranked garden may be evaluated past the line. `open` is the streak held when it asked, so a
 *  restart seed alone, which joins a streak only at its first deferral, never is. */
function overdueInLine(open: Streak | undefined, deferral: AdmissionRequest["deferral"], now: number): boolean {
  return open !== undefined && deferral !== undefined && now - open.waitingSinceMs >= deferral.cadenceMs;
}

/** Whether the aged rung admits this deferred start, or why not. Pure but for the streaks it ranks against. */
function agedRungBlock(key: string, self: Waiter, deferral: AdmissionRequest["deferral"], verdict: ShadowVerdict,
  ranking: HostMemoryPriorityPolicy, now: number, seededSinceMs: number | undefined): AgedBlock | undefined {
  if (deferral === undefined) return "no-cadence";
  if (now - self.waitingSinceMs < deferral.cadenceMs) {
    return seededSinceMs !== undefined && now - seededSinceMs >= deferral.cadenceMs ? "unobserved-seed" : "younger-than-cadence";
  }
  const others = [...streaks].filter(([other]) => other !== key).map(([, streak]) => streak as Waiter);
  if (rankDemand([...others, self], ranking, now)[0] !== self) return "outranked";
  if (agedRunning !== undefined) return "aged-child-running";
  return observedMemoryShortfall(verdict);
}

interface OwnTailRung {
  block?: OwnTailBlock;
  startTypicalMib: number;
  startTailMib: number;
  otherClaimsChargedMib: number;
  /** MemAvailable less the daemons' typical growth, the cold-start reserve, every typical claim, every validating tree's
   *  tail (W1-T14155), the room kept for a waiting merge check and the margin. */
  typicalHeadroomMib: number | null;
}

/** Whether the own-tail rung admits this shortfall, or why not. Pure but for this process's own-tail start. */
function ownTailRung(root: string, inputs: ShadowInputs, verdict: ShadowVerdict, policy: { hostReserveMib: number }): OwnTailRung {
  const n = verdict.numbers;
  const startTypicalMib = Math.min(inputs.start.typicalMib ?? inputs.start.estimateMib, inputs.start.estimateMib);
  const typicalHeadroomMib = n.memAvailableMib === null ? null
    : n.memAvailableMib - n.daemonGrowthTypicalMib - n.coldStartReserveMib - n.hostTypicalMib - n.validatingTailsMib
      - (n.staticWorkWaitingMib ?? 0) - n.marginMib;
  const rung: OwnTailRung = { startTypicalMib, startTailMib: n.hostTailMib,
    otherClaimsChargedMib: Math.max(0, n.hostTypicalMib - startTypicalMib), typicalHeadroomMib };
  const blocked = (block: OwnTailBlock): OwnTailRung => ({ ...rung, block });
  if (inputs.jointClaim) return blocked("joint-claim");
  for (const reason of verdict.reasons) {
    if (reason === "container-ceiling") { if (n.containerSighted) return blocked("container-sighted"); }
    else if (reason !== "unrealized-reservations") return blocked(reason);
  }
  if (!verdict.reasons.includes("unrealized-reservations")) return blocked("container-ceiling");
  if (n.hostTailOwner !== "start") return blocked("tail-not-the-start's");
  const live = inputs.entries.filter(entry => entry.occupancyReleased !== true && entry.id !== inputs.start.reservationId);
  const previous = ownTailRunning.get(root);
  if (previous !== undefined) {
    const entry = live.find(candidate => candidate.id === previous);
    const survival = entry?.survival;
    if (entry !== undefined && (survival === undefined || "unmeasured" in survival || survival.factor > 0)) return blocked("own-tail-start-running");
    ownTailRunning.delete(root);
  }
  // Undecayed (factor 1 or unmeasured): younger than every measured time to peak, so its growth is all ahead of it.
  if (live.some(entry => entry.survival === undefined || "unmeasured" in entry.survival || entry.survival.factor >= 1)) {
    return blocked("other-claim-undecayed");
  }
  if (typicalHeadroomMib === null || typicalHeadroomMib < policy.hostReserveMib) return blocked("typical-short");
  return rung;
}

/** One class's held streak as the record beside the ledger keeps it. */
export interface HeldRecord {
  since?: number;
  /** The last time a process of this instance saw the class held: a restart continues the streak only near it. */
  last?: number;
  /** The streak's one host alert was raised. */
  alerted?: true;
  /** The recovery comment awaiting withdrawal, kept even when the hold clock ends. */
  pendingClear?: string;
  /** The reservation of the streak's latest starvation start, so a restarted process still admits one at a time. */
  starvation?: string;
  /** W1-T18464: when a start of the class last got through during a hold, so a restart alerts no sooner. */
  started?: number;
}
type HeldStore = Partial<Record<WorkerClass, HeldRecord>>;

/** The held record, or why it could not be read: an unread record is never replaced, only created (see writeHeld). */
function readHeld(ports: Pick<AdmissionPorts, "readFile">, root: string): { store: HeldStore; unread?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(ports.readFile(join(root, "state", MEMORY_ADMISSION_HELD_FILE)));
  } catch (error) {
    // Absent or unreadable: no record, and `unread` says which, so a failed read never replaces a record (writeHeld).
    return { store: {}, unread: error instanceof SyntaxError ? "unparseable" : reasonOf(error) };
  }
  const store: HeldStore = {};
  if (typeof parsed !== "object" || parsed === null) return { store };
  for (const [workerClass, raw] of Object.entries(parsed as Record<string, unknown>)) {
    const r = raw as Partial<HeldRecord> | null;
    if (!r) continue;
    const hasClock = Number.isFinite(r.since) && Number.isFinite(r.last);
    const pendingClear = r.alerted === true && typeof r.pendingClear === "string" ? r.pendingClear : undefined;
    const started = Number.isFinite(r.started) ? { started: r.started } : undefined;
    if (!hasClock && pendingClear === undefined && started === undefined) continue;
    store[workerClass as WorkerClass] = { ...(hasClock ? { since: r.since, last: r.last } : {}),
      ...(r.alerted === true ? { alerted: true } : {}), ...(pendingClear === undefined ? {} : { pendingClear }),
      ...(typeof r.starvation === "string" ? { starvation: r.starvation } : {}), ...started };
  }
  return { store };
}

/** Never throws: an unwritable record only costs a restart its clock. */
function writeHeld(ports: Pick<AdmissionPorts, "writeFile">, root: string, store: HeldStore, unread: string | undefined): void {
  try {
    const path = join(root, "state", MEMORY_ADMISSION_HELD_FILE);
    if (unread !== undefined && unread !== "unparseable") ports.writeFile(path, `${JSON.stringify(store)}\n`, { exclusive: true });
    else ports.writeFile(path, `${JSON.stringify(store)}\n`);
  } catch (error) {
    void error; // Unwritable or left in place: this process's own waiters and streaks still keep the clock.
  }
}

/** Since when `workerClass` has been held on `root`: its oldest waiter or deferral streak here, or the held record's
 *  streak when that was refreshed within the gap (a restart). Pure but for this process's waiters and streaks. */
function classHeldSince(root: string, workerClass: WorkerClass, record: HeldRecord | undefined, now: number): { sinceMs: number; seeded: boolean } {
  const own = [...waiting, ...streaks.values()].filter(w => w.instance === root && w.workerClass === workerClass)
    .reduce((min, w) => Math.min(min, w.waitingSinceMs), now);
  if (record?.since !== undefined && record.last !== undefined &&
      now - record.last <= MEMORY_ADMISSION_HELD_GAP_MS && record.since < own) {
    return { sinceMs: record.since, seeded: true };
  }
  return { sinceMs: own, seeded: false };
}

/** The class's queued work in this process: starts waiting now and deferral streaks still open, the asker's excluded. */
function classQueue(root: string, workerClass: WorkerClass, key: string): { waiting: number; deferred: number } {
  const ofClass = (w: Waiter): boolean => w.instance === root && w.workerClass === workerClass;
  return { waiting: waiting.filter(ofClass).length, deferred: [...streaks].filter(([k, w]) => k !== key && ofClass(w)).length };
}

/** W1-T18464: the class's longest-held other start here, waiting or deferred, or undefined when none is. */
function oldestHeld(root: string, workerClass: WorkerClass, key: string, self: Waiter): Waiter | undefined {
  return [...waiting.filter(w => w !== self), ...[...streaks].filter(([k]) => k !== key).map(([, streak]) => streak)]
    .filter(w => w.instance === root && w.workerClass === workerClass)
    .reduce<Waiter | undefined>((oldest, w) => oldest === undefined || w.waitingSinceMs < oldest.waitingSinceMs ? w : oldest, undefined);
}

/** A held start as a row names it. */
function heldRow(held: Waiter, now: number): Record<string, unknown> {
  return { run_id: held.runId ?? null, held_since: fixedClock(held.waitingSinceMs).iso(), held_ms: now - held.waitingSinceMs };
}

/** Whether the starvation rung admits this shortfall, or why not. Pure but for this process's starvation start. */
function starvationBlock(classKey: string, inputs: ShadowInputs, verdict: ShadowVerdict, heldMs: number,
  record: HeldRecord | undefined): StarvationBlock | undefined {
  if (heldMs < MEMORY_ADMISSION_STARVATION_MS) return "younger-than-starvation";
  if (verdict.reasons.some(reason => !STARVATION_SOFT_REASONS.has(reason))) return "hard-reason";
  const running = starvationRunning.get(classKey) ?? record?.starvation;
  const entry = running === undefined ? undefined : inputs.entries.find(candidate => candidate.id === running);
  if (entry !== undefined && entry.occupancyReleased !== true) return "starvation-start-running";
  starvationRunning.delete(classKey);
  return undefined;
}

/** The largest resident reserved trees and the container's unreserved memory: what the alert names as holders. */
function holdersOf(verdict: ShadowVerdict): string[] {
  const trees = verdict.claims.filter(claim => claim.residentMib !== null && claim.residentMib > 0)
    .sort((a, b) => b.residentMib! - a.residentMib!).slice(0, 3)
    .map(claim => `${claim.workerClass} tree ${Math.round(claim.residentMib!)} MiB rss+swap`);
  const unreserved = verdict.numbers.unreservedContainerMib;
  return unreserved === null ? trees : [...trees, `container memory no reservation accounts for (daemon, gardens) ${Math.round(unreserved)} MiB`];
}

/** The raise and withdrawal use the same spool key for this worker class. */
function starvationAlertIdentity(workerClass: WorkerClass): Pick<StarvationAlert, "taskId" | "summary"> {
  return {
    taskId: "MEMORY-BUDGET",
    summary: `memory budget: ${workerClass} starts held past ${MEMORY_ADMISSION_STARVATION_MS / 60_000} min on soft reasons`,
  };
}

/** The streak's one host alert. */
export function starvationEscalation(input: { workerClass: WorkerClass; root: string; sinceMs: number; heldMs: number;
  queue: { waiting: number; deferred: number }; reasons: readonly string[]; holders: readonly string[]; swapInBasis: string | null }): StarvationAlert {
  const minutes = Math.round(input.heldMs / 60_000);
  return {
    class: "BLOCKED",
    ...starvationAlertIdentity(input.workerClass),
    runId: `memory-budget-starvation-${input.workerClass}`,
    detail: `Every ${input.workerClass} start on ${input.root} has been held since ${fixedClock(input.sinceMs).iso()} ` +
      `(${minutes} min) with work queued (${input.queue.waiting} waiting, ${input.queue.deferred} deferred). Reasons: ` +
      `${input.reasons.join(", ")}. The starvation rung now admits one ${input.workerClass} start at a time past them; ` +
      `measured headroom and the container ceiling still hold.\n\nSwap-in basis: ${input.swapInBasis ?? "unmeasured"}\n\n` +
      `Largest holders: ${input.holders.length > 0 ? input.holders.join("; ") : "none measured"}.`,
    options: [
      { label: "let the starvation rung run", effect: "none", detail: `one ${input.workerClass} start at a time is admitted past its soft reasons until a start fits` },
      { label: "retune the soft thresholds", detail: "edit sweep.hostMemoryBudget in plan/policy.yaml (swapInPagesPerSecMax, psiFullAvg10Max)" },
    ],
    recommendation: "let the starvation rung run",
    consequence: `${input.workerClass} work is admitted one start at a time while the soft reasons persist`,
  };
}

/** Sleep `ms`, or until a start ahead leaves the line. Returns how long to stay back then, undefined if it slept it out.
 *  The unfinished timer is cancelled, so an ended wait never keeps the process alive. */
async function sleepBehind(waiter: Waiter, ms: number, sleep: AdmissionPorts["sleep"], signal?: AbortSignal): Promise<number | undefined> {
  const timer = new AbortController();
  const cancel = (): void => timer.abort();
  let stayBackMs: number | undefined;
  const woken = new Promise<void>(resolve => {
    waiter.wake = stayBack => { stayBackMs = stayBack; resolve(); };
    timer.signal.addEventListener("abort", () => resolve(), { once: true });
  });
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    if (signal?.aborted !== true) await Promise.race([sleep(ms, timer.signal), woken]);
    return stayBackMs;
  } catch (error) {
    if (timer.signal.aborted) return stayBackMs; // Our own cancellation: the loop reads the caller's signal next.
    throw error;
  } finally {
    waiter.wake = undefined;
    signal?.removeEventListener("abort", cancel);
    timer.abort();
  }
}

/** Starts waiting in this process right now, for diagnostics and tests. */
export function waitingStarts(): ReadonlyArray<Readonly<Waiter>> {
  return [...waiting];
}

/** W1-T18797: who to tell that the work running here has begun to wait for memory. A light pass runs each action inside
 *  one and stops awaiting an action that tells it (W1-T9780). The default back-off tells it, so a start made anywhere
 *  under the action does, a run child's included: until 2026-12-24 only an in-process worker's did. It is told again when
 *  the wait is over, so nothing calls the work that follows a wait. */
export const memoryWaitScope = new AsyncLocalStorage<{ onMemoryWait: () => void; onMemoryWaitOver?: () => void }>();

function defaultAdmissionPorts(): AdmissionPorts {
  return {
    ...defaultShadowMemoryPorts(),
    sleep: (ms, signal) => {
      memoryWaitScope.getStore()?.onMemoryWait();
      return delay(ms, undefined, { signal });
    },
    random: Math.random,
    enforceHere: () => daemonOwnedProcess(),
    withLock: withMemoryAdmissionLock,
    openReservation: openLearnedReservation,
    alert: (root, alert) => {
      if (installedAlert === undefined) throw new Error("no host-alert sink installed in this process");
      installedAlert(root, alert);
    },
    clearAlert: (root, identity, comment) => {
      if (installedClearAlert === undefined) throw new Error("no host-alert clear sink installed in this process");
      installedClearAlert(root, identity, comment);
    },
  };
}

function ownTailRow(rung: OwnTailRung): Record<string, number | null> {
  return { start_typical_mib: rung.startTypicalMib, start_tail_mib: rung.startTailMib,
    other_claims_charged_mib: rung.otherClaimsChargedMib, typical_headroom_mib: rung.typicalHeadroomMib };
}

/** What a wait or defer row says about the starvation rung: why it did not admit, and the class's clock. */
function starvationFields(starvation: { block?: StarvationBlock; sinceMs: number; seeded: boolean } | undefined, now: number): Record<string, unknown> {
  return starvation === undefined ? {} : { starvation_blocked: starvation.block, held_since: fixedClock(starvation.sinceMs).iso(),
    held_ms: now - starvation.sinceMs, seeded_from_record: starvation.seeded };
}

function reasonOf(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? String((error as Error)?.message ?? error).slice(0, 120);
}

/**
 * Wait, under "enforce", until the start fits (see the module doc for the tiers). Returns at once in any other mode.
 * NEVER throws: an error is an admission, named.
 */
export async function awaitMemoryAdmission(
  request: AdmissionRequest,
  overrides: Partial<AdmissionPorts> = {},
): Promise<AdmissionOutcome> {
  const outcome = await admissionLoop(request, { ...defaultAdmissionPorts(), ...overrides });
  memoryWaitScope.getStore()?.onMemoryWaitOver?.();
  return outcome;
}

/** Shared prerequisite ONLY: no launcher uses this entry and no policy mode is promoted here. */
export async function awaitValidationMemoryAdmission(
  request: ValidationAdmissionRequest, overrides: Partial<ValidationAdmissionPorts> = {},
): Promise<ValidationAdmissionOutcome> {
  const ports = { ...defaultAdmissionPorts(), enforceHere: () => process.env.GITHUB_ACTIONS !== "true" && daemonOwnedProcess(),
    validationEstimate: readValidationClassEstimate,
    ownedBinding: (id: string, root: string) => ownedMemoryRunBinding(id, { root }), ...overrides };
  return admissionLoop(request, ports, ports);
}

function admissionLoop(request: AdmissionRequest, ports: AdmissionPorts): Promise<AdmissionOutcome>;
function admissionLoop(request: ValidationAdmissionRequest, ports: AdmissionPorts, validation: ValidationPorts): Promise<ValidationAdmissionOutcome>;
async function admissionLoop(request: AdmissionRequest, ports: AdmissionPorts, validation?: ValidationPorts): Promise<AdmissionOutcome | ValidationAdmissionOutcome> {
  let ledgerPath: string | undefined;
  const base = { run_id: request.runId ?? "memory-budget-enforce", task_id: request.taskId ?? "MEMORY-BUDGET",
    lane: request.lane ?? "unnamed", rank_as: request.rankAs ?? request.workerClass };
  const write = (row: { step: string } & Record<string, unknown>): void => {
    try {
      if (ledgerPath !== undefined) ports.write?.(ledgerPath, { ...base, ...row });
      else ports.stderr(JSON.stringify({ ...base, ...row }));
    } catch (error) {
      if (!validation) ports.stderr(JSON.stringify({ event: row.step, error: reasonOf(error) }));
      else { try { ports.stderr(JSON.stringify({ event: row.step, error: reasonOf(error) })); } catch { /* Refusal survives a failed diagnostic. */ } }
    }
  };
  let waiter: Waiter | undefined;
  let reservation: LearnedReservation | undefined;
  let reservationAttempted = false;
  let streakKey: string | undefined;
  let startedAt: number | undefined;
  let finishQueueObservation: (() => void) | undefined;
  let attempt = 0;
  /** The back-offs slept out in full: what lengthens the next one and lets an uncertain verdict through. */
  let backoffs = 0;
  let lastAt: number | undefined;
  let validationRoot: string | undefined;
  let unclaimed = false;
  const effects: { psiMark: ValidationPsiMark } = { psiMark: { kind: "not-attempted" } };
  const refuse = (failure: ValidationFailure): Extract<ValidationAdmissionOutcome, { kind: "not-started" }> => {
    let cleanup: Extract<ValidationAdmissionOutcome, { kind: "not-started" }>['cleanup'] = "none";
    if (reservation) {
      cleanup = "held-unknown";
      try {
        if (reservation.id && validationRoot && validation?.ownedBinding(reservation.id, validationRoot).state === "fresh") {
          cleanup = "release-requested";
          reservation.releaseOccupancy();
        }
      } catch { /* A failed best-effort request or unknown ownership is never verified release. */ }
    }
    const result = { kind: "not-started" as const, ...failure, waitedMs: startedAt === undefined || lastAt === undefined ? 0 : Math.max(0, lastAt - startedAt), attempts: attempt, cleanup, psiMark: effects.psiMark };
    write({ step: "memory_budget.validation_not_started", worker_class: request.workerClass, admitted: false, ...result });
    return result;
  };
  const abandoned = (): AdmissionOutcome | ValidationAdmissionOutcome => validation ? refuse({ reason: "abandoned", details: ["admission-abandoned"] })
    : { kind: "abandoned", reason: "admission-abandoned", waitedMs: startedAt === undefined ? 0 : Math.max(0, ports.clock.now() - startedAt), attempts: attempt };
  try {
    if (request.signal?.aborted) return abandoned();
    if (validation && !(["test", "check-proof", "push-gate"] as readonly string[]).includes(request.workerClass)) {
      return refuse({ reason: "budget-unavailable", details: ["unsupported-validation-class"] });
    }
    const policy = ports.policy();
    const mode = hostMemoryBudgetModeFor(policy, request.workerClass);
    const defers = !validation && request.onShortfall === "defer";
    if (mode !== "enforce") {
      if (defers) endDeferralStreak(request.runId ?? request.workerClass);
      return { kind: "not-enforced", why: `mode ${mode}` };
    }
    if (!ports.enforceHere()) return { kind: "not-enforced", why: "not a daemon-owned process" };
    const root = typeof request.root === "string" ? request.root : request.root();
    validationRoot = root;
    ledgerPath = join(root, "state", LEDGER_FILENAME);
    const clock = ports.clock;
    startedAt = clock.now();
    lastAt = startedAt;
    const runId = request.runId ?? request.workerClass;
    const key = streakKey = `${root}\u0000${runId}`;
    const classKey = `${root}\u0000${request.workerClass}`;
    const due = request.deferral?.dueSinceMs;
    const open = defers ? streaks.get(key) : undefined;
    // A restart seed waits for this process to observe a deferral: it joins the streak when one opens, below.
    const since = open?.waitingSinceMs ?? Math.min(startedAt, request.sinceMs ?? startedAt);
    const askedSince = open?.askedSinceMs ?? startedAt;
    const seededSince = open === undefined && due !== undefined ? Math.min(startedAt, due) : undefined;
    waiter = { instance: root, workerClass: request.workerClass, waitingSinceMs: since, runId,
      ...(typeof request.lane === "string" && request.lane ? { lane: request.lane } : {}),
      ...(request.rankAs === undefined ? {} : { rankAs: request.rankAs }) };
    waiting.push(waiter);
    const ownRunId = typeof request.runId === "string" && request.runId.trim() ? request.runId : undefined;
    const ownTaskId = typeof request.taskId === "string" && request.taskId.trim() ? request.taskId : undefined;
    const ownClass = request.workerClass;
    const missingIdentity = [...(ownRunId === undefined ? ["run_id"] : []), ...(ownTaskId === undefined ? ["task_id"] : [])];
    let observationId: string | undefined;
    let sampledAt = startedAt;
    const observedPhases = new Set<"queued-behind-rank" | "evaluating-head" | "settled">();
    const observeQueue = (phase: "queued-behind-rank" | "evaluating-head" | "settled", position: number | null,
      size: number | null, ahead: WorkerClass | null): void => {
      if (observedPhases.has(phase)) return;
      observedPhases.add(phase);
      try {
        observationId ??= randomUUID();
        const row = { step: ENFORCE_QUEUE_STEP, run_id: ownRunId ?? "unknown", task_id: ownTaskId ?? "unknown",
          worker_class: ownClass, identity_state: missingIdentity.length === 0 ? "supplied" : "unknown",
          missing_identity: missingIdentity, admission_id: observationId, phase, phase_basis: "first-observation-per-phase",
          worker_assignment: "not-observed", queue_position: position, queue_size: size, ahead_worker_class: ahead,
          wait_start_ms: since, observed_start_ms: startedAt, sampled_at_ms: sampledAt,
          waited_ms: Math.max(0, sampledAt - startedAt!), timing_basis: "existing-admission-sample",
          ...(phase === "settled" ? { cancelled: request.signal?.aborted === true } : {}) };
        if (ports.write === undefined) ports.stderr(JSON.stringify(row));
        else write(row);
      } catch {
        // Deliberate diagnostic loss: even allocation or a failing stderr fallback must not admit, reserve or block.
      }
    };
    finishQueueObservation = () => { if (observationId !== undefined) observeQueue("settled", null, null, null); };
    // W1-T15397 — SHADOW: where the distance-to-merge order would put a different start at the head. Only the waiter at
    // the actual head writes, once per (actual head, would-be head) pair it sees, so one disagreement is one row per
    // process, not one per waiter or per back-off step. A failure here is diagnostic loss and never touches admission.
    const distanceSeen = new Set<string>();
    const observeDistanceRank = (ranked: readonly Waiter[], at: number): void => {
      try {
        const self = waiter;
        if (self === undefined || ranked[0] !== self || ranked.length < 2) return;
        const distanceRanked = rankDemand(waiting, MERGE_DISTANCE_PRIORITY_PROPOSAL, at);
        const wouldHead = distanceRanked[0];
        if (wouldHead === undefined || wouldHead === self) return;
        const pair = `${self.workerClass}\u0000${wouldHead.workerClass}\u0000${wouldHead.waitingSinceMs}`;
        if (distanceSeen.has(pair)) return;
        distanceSeen.add(pair);
        const describe = (w: Waiter) => ({ worker_class: w.workerClass, lane: w.lane ?? null, waited_ms: Math.max(0, at - w.waitingSinceMs) });
        write({ step: MERGE_DISTANCE_SHADOW_STEP, worker_class: self.workerClass, lane: self.lane ?? null,
          queue_size: ranked.length, actual_head: describe(self), would_head: describe(wouldHead),
          would_position_of_actual_head: distanceRanked.indexOf(self) + 1,
          actual_order: ranked.map((w) => w.workerClass), would_order: distanceRanked.map((w) => w.workerClass) });
      } catch {
        // Deliberate diagnostic loss: the shadow order must never admit, hold or reorder a start.
      }
    };
    let noted = false;
    let ledgeredKey: string | undefined;
    let lastKey = "queued";
    const waitedByReason: Record<string, number> = {};
    // The caller owns its retry cadence: an outranked request must not occupy its pass pool.
    // This is an observed rank refusal, not a measured memory shortfall or an admission.
    const refuseOnRank = (ahead: Waiter | undefined, at: number, pastLineBlocked?: string): AdmissionOutcome => {
      const streak = streaks.get(key) ?? { instance: root, workerClass: request.workerClass,
        waitingSinceMs: seededSince ?? since, askedSinceMs: askedSince, runId, deferrals: 0 };
      streak.deferrals += 1;
      streaks.set(key, streak);
      write({ step: ENFORCE_DEFER_STEP, worker_class: request.workerClass, basis: "rank",
        ahead_worker_class: ahead?.workerClass ?? null, attempts: attempt, waited_ms: at - startedAt!,
        deferred_since: fixedClock(streak.waitingSinceMs).iso(), seeded_ms: streak.askedSinceMs - streak.waitingSinceMs,
        deferrals: streak.deferrals, cadence_ms: request.deferral?.cadenceMs ?? null,
        ...(pastLineBlocked === undefined ? {} : { past_line_blocked: pastLineBlocked }) });
      return { kind: "deferred", reasons: [], basis: "rank" };
    };
    for (;;) {
      if (request.signal?.aborted) return abandoned();
      let lockBusy = false;
      /** The start at the head of the line, when this garden is evaluated without being it. */
      let passed: Waiter | undefined;
      const now = clock.now();
      lastAt = now;
      const ranked = rankDemand(waiting, ports.priorityPolicy(), now);
      const head = ranked[0];
      sampledAt = now;
      if (head !== waiter) {
        lastKey = "queued";
        observeQueue("queued-behind-rank", ranked.indexOf(waiter) + 1, ranked.length, head?.workerClass ?? null);
        if (defers && request.workerClass === "garden") {
          const overdue = head !== undefined && overdueInLine(open, request.deferral, now);
          if (!overdue || pastLineRunning !== undefined) return refuseOnRank(head, now, overdue ? "past-line-child-running" : undefined);
          passed = head;
        }
      } else if (observationId !== undefined) observeQueue("evaluating-head", 1, ranked.length, null);
      // Diagnostic sinks may synchronously cancel this strict invocation before evaluation.
      if (validation && request.signal?.aborted) return abandoned();
      if (head === waiter || passed !== undefined) {
        try {
          const { verdict, tier, admitAs, agedBlock, ownTail, validationFailure, validationBasis, starvation, clearAlertStatus, starved } = ports.withLock<AdmissionEvaluation>(() => {
            const strict = validation ? validationSnapshot(request, root, ports, validation, policy) : undefined;
            const validationBasis = strict?.basis;
            let validationFailure: ValidationFailure | undefined;
            const inputs = chargeLiveFixSwap(strict?.inputs ?? gatherShadowInputs({ ...request, root }, ports, policy));
            const verdict = evaluateShadowMemory(inputs, policy);
            const tier = admissionTier(verdict);
            if (strict) {
              const issues = [...strict.issues, ...verdict.uncertainty.filter(u =>
                // The positively measured start is included by the evaluator BEFORE its atomic publication.
                !(u.kind === "start-unrecorded" && u.count === 1 && u.marginMib === 0)).map(u => u.kind)];
              if (policy.claimModel && policy.claimModel !== "legacy-one-tail") issues.push("unsupported-validation-claim-model");
              if (issues.length > 0) validationFailure = { reason: "budget-unavailable", details: [...new Set(issues)] };
              else if (tier !== "fits" && !reservedWorkRunning(inputs)) validationFailure = { reason: "unsafe-without-live-work", details: verdict.reasons };
            }
            const agedBlock = defers && tier === "shortfall" && passed === undefined
              ? agedRungBlock(key, waiter!, request.deferral, verdict, ports.priorityPolicy(), now, seededSince) : undefined;
            const held = readHeld(ports, root);
            const record = held.store[request.workerClass];
            const clock = classHeldSince(root, request.workerClass, record, now);
            let ownTail: OwnTailRung | undefined;
            let starvation: StarvationState | undefined;
            const admitAs: AdmissionTier | "nothing-to-wait-for" | "aged" | "own-tail" | "starvation" | undefined = validation
              ? validationFailure === undefined && tier === "fits" ? "fits" : undefined
              : tier === "fits" ? "fits"
              : passed !== undefined ? undefined
              : tier === "uncertain" && backoffs > 0 ? "uncertain"
                : tier === "shortfall" && !reservedWorkRunning(inputs) && observedMemoryShortfall(verdict) === undefined
                  ? "nothing-to-wait-for"
                  : defers && tier === "shortfall" && agedBlock === undefined ? "aged"
                    : tier === "shortfall" && (ownTail = ownTailRung(root, inputs, verdict, policy)).block === undefined ? "own-tail"
                      : tier === "shortfall" && (starvation = { ...clock,
                        block: starvationBlock(classKey, inputs, verdict, now - clock.sinceMs, record) }).block === undefined ? "starvation"
                        : undefined;
            if (admitAs !== undefined) {
              if (admitAs === "fits" && inputs.ledger.state !== "present") throw new Error(`admission-ledger-${inputs.ledger.state}`);
              reservationAttempted = true;
              reservation = !validation && request.reserve ? request.reserve() : ports.openReservation({ workerClass: request.workerClass, root });
              if (reservation === undefined || reservation.id === undefined) throw new Error("admission-reservation-unavailable");
              if (reservation.published !== true) throw new Error("admission-reservation-unpublished");
              if (reservation.estimateMib !== inputs.start.estimateMib) throw new Error("admission-estimate-changed");
              if (validation && (reservation.estimateSource.kind !== "measured" || validationBasis?.kind !== "measured" ||
                  reservation.estimateSource.samples !== validationBasis.samples)) throw new Error("admission-measurement-changed");
              const visible = ports.readLedger(root);
              if (visible?.state !== "present") throw new Error(`admission-ledger-${visible?.state ?? "unreadable"}`);
              if (!visible.entries.some(entry => entry.id === reservation!.id)) throw new Error("admission-reservation-not-visible");
              if (validation && (visible.scope !== "host" || visible.counts.uncertain !== 0 || visible.counts.incompleteWalk !== 0 ||
                  visible.counts.localScope !== 0 || visible.counts.unreadable !== 0 ||
                  validation.ownedBinding(reservation.id, root).state !== "fresh")) throw new Error("admission-not-fresh-owned");
              if (validation && request.signal?.aborted) validationFailure = { reason: "abandoned", details: ["admission-abandoned"] };
              if (validationFailure) return { inputs, verdict, tier, admitAs: undefined, agedBlock, ownTail, validationFailure, validationBasis };
              if (validation) {
                if (inputs.strictEvidence?.kind !== "paired") validationFailure = { reason: "admission-error", details: ["psi-mark-missing"] };
                else {
                  const mark = markStrictPsiStartAdmitted(ports, root, inputs.strictEvidence.marker);
                  effects.psiMark = mark;
                  if (mark.kind !== "recorded") validationFailure = { reason: "admission-error", details: [`psi-mark-${mark.reason}`] };
                }
                if (request.signal?.aborted) validationFailure = { reason: "abandoned", details: ["admission-abandoned"] };
              } else if (inputs.psiRecordAt !== undefined) markPsiStartAdmitted(ports, root, inputs.psiRecordAt);
            }
            if (admitAs === "starvation") {
              const alreadyAlerted = record?.alerted === true || starvationAlerted.has(classKey);
              const lastStarted = Math.max(classLastStarted.get(classKey) ?? -Infinity, record?.started ?? -Infinity);
              let alert = alreadyAlerted ? "already-raised" : "class-started-lately";
              if (!alreadyAlerted && now - lastStarted >= MEMORY_ADMISSION_ALERT_QUIET_MS) {
                try {
                  ports.alert(root, starvationEscalation({ workerClass: request.workerClass, root, sinceMs: Math.max(clock.sinceMs, lastStarted),
                    heldMs: now - Math.max(clock.sinceMs, lastStarted), queue: classQueue(root, request.workerClass, key), reasons: verdict.reasons,
                    holders: holdersOf(verdict), swapInBasis: verdict.numbers.swapInBasis }));
                  alert = "raised";
                  starvationAlerted.set(classKey, clock.sinceMs);
                } catch (error) {
                  alert = `failed: ${reasonOf(error)}`;
                }
              }
              starvationRunning.set(classKey, reservation!.id!);
              starvation!.alert = alert;
            }
            // The held record: a class held is stamped (its clock and the time it was last seen held), every class still
            // queued here is refreshed with it, and a start admitted on any other tier ends its class's streak.
            const ended = admitAs !== undefined && admitAs !== "starvation";
            const oldest = ended && !validation ? oldestHeld(root, request.workerClass, key, waiter!) : undefined;
            const passedOver = oldest !== undefined && oldest.waitingSinceMs < now ? oldest : undefined;
            // With nothing of the class left waiting its hold is over, so the next one alerts as before. A hold an earlier
            // process recorded an hour ago or more may still have a start this one has not heard from, which asks again with
            // its own old clock.
            if (!holdCarried.has(classKey)) holdCarried.set(classKey, record?.since !== undefined);
            const keepStarted = ended && !validation && (passedOver !== undefined ||
              (holdCarried.get(classKey) === true && record?.since !== undefined && now - record.since >= MEMORY_ADMISSION_STARVATION_MS) ||
              (record?.started !== undefined && now - record.started < MEMORY_ADMISSION_ALERT_QUIET_MS));
            const started = keepStarted ? { started: now } : undefined;
            if (keepStarted) classLastStarted.set(classKey, now);
            if (ended && !validation) holdCarried.set(classKey, false);
            const starved = passedOver !== undefined && now - passedOver.waitingSinceMs >= MEMORY_ADMISSION_STARVATION_MS ? passedOver : undefined;
            const raisedSince = starvationAlerted.get(classKey) ?? (record?.alerted ? record.since : undefined);
            const updateHeldClocks = (tier === "shortfall" && passed === undefined) || (ended && record?.since !== undefined);
            let clearAlertStatus: string | undefined;
            if (!validation && (updateHeldClocks || (ended && (keepStarted || record?.pendingClear !== undefined || raisedSince !== undefined)))) {
              const store = { ...held.store };
              if (ended) {
                if (started !== undefined) store[request.workerClass] = started;
                else delete store[request.workerClass];
                let comment = record?.pendingClear;
                if (comment === undefined && raisedSince !== undefined) {
                  comment = `The memory admission starvation hold for ${request.workerClass} ended when a start was admitted on the ${admitAs} tier ` +
                    `(held_since=${fixedClock(raisedSince).iso()}, held_ms=${now - raisedSince}). Closing automatically.`;
                }
                if (comment !== undefined) {
                  try {
                    ports.clearAlert(root, starvationAlertIdentity(request.workerClass), comment);
                    starvationAlerted.delete(classKey);
                    clearAlertStatus = "cleared";
                  } catch (error) {
                    clearAlertStatus = `clear-failed: ${reasonOf(error)}`;
                    store[request.workerClass] = { alerted: true, pendingClear: comment, ...started };
                  }
                }
              } else {
                store[request.workerClass] = { since: clock.sinceMs, last: now,
                  ...(record?.alerted === true || starvationAlerted.has(classKey) ? { alerted: true as const } : {}),
                  ...(record?.pendingClear === undefined ? {} : { pendingClear: record.pendingClear }),
                  ...(starvationRunning.has(classKey) ? { starvation: starvationRunning.get(classKey)! } : {}),
                  ...(record?.started === undefined ? {} : { started: record.started }) };
              }
              if (updateHeldClocks) {
                for (const other of new Set([...waiting, ...streaks.values()].filter(w => w.instance === root).map(w => w.workerClass))) {
                  if (other === request.workerClass) continue;
                  const otherClock = classHeldSince(root, other, store[other], now);
                  store[other] = { ...store[other], since: otherClock.sinceMs, last: now };
                }
              }
              writeHeld(ports, root, store, held.unread);
            }
            return { inputs, verdict, tier, admitAs, agedBlock, ownTail, validationFailure, validationBasis, starvation, clearAlertStatus, starved };
          });
          // W1-T15397: the shadow row is written only once this step's decision is made, so its append (which can rotate the
          // ledger) never changes the evidence the decision it shadows reads.
          observeDistanceRank(ranked, now);
          if (validation && request.signal?.aborted) return abandoned();
          if (validationFailure && !(backoffs === 0 && remeasurable(validationFailure))) return refuse(validationFailure);
          // Otherwise only the pressure window was missing: this evaluation just recorded the sample it lacked, so it waits
          // one back-off and the same strict check reads a measured window. It waits for evidence; it never admits without it.
          lastKey = verdict.reasons.join("+") || tier;
          if (validation && admitAs !== undefined) {
            const psiMark = effects.psiMark;
            if (admitAs !== "fits" || !reservation || validationBasis?.kind !== "measured" || psiMark.kind !== "recorded") throw new Error("validation-admission-invariant");
            if (noted) write({ step: ENFORCE_ADMIT_STEP, worker_class: request.workerClass, tier: "fits", validation: true,
              waited_ms: now - startedAt, attempts: attempt, reasons: verdict.reasons, waited_ms_by_reason: waitedByReason, ...swapInRowFields(verdict.numbers), numbers: verdict.numbers });
            // Settle diagnostics before the final strict check, not after a computed ready return.
            finishQueueObservation?.();
            if (request.signal?.aborted) return abandoned();
            return { kind: "ready", tier: "fits", reservation, waitedMs: now - startedAt, attempts: attempt,
              basis: validationBasis.basis, samples: validationBasis.samples, psiMark };
          }
          if (admitAs !== undefined) {
            const streak = streaks.get(key);
            if (defers) streaks.delete(key);
            // W1-T18464: a start that got through while another of its class starves pages nobody, so its row names that one.
            const alert = { ...(clearAlertStatus === undefined ? {} : { alert: clearAlertStatus }), ...(starved === undefined ? {} : { starved: heldRow(starved, now) }) };
            if (admitAs === "aged") {
              // The queueing wait this process observed, apart from the age a restart seed carried into the streak.
              const waitedMs = now - askedSince;
              agedRunning = key;
              write({ step: ENFORCE_ADMIT_STEP, worker_class: request.workerClass, tier: "aged", waited_ms: waitedMs,
                seeded_ms: askedSince - since, deferred_since: fixedClock(since).iso(),
                deferrals: streak?.deferrals ?? 0, cadence_ms: request.deferral!.cadenceMs, cadence_basis: request.deferral!.cadenceBasis, cadence_samples: request.deferral!.samples ?? 0,
                reasons: verdict.reasons, overrode: verdict.reasons, attempts: attempt, waited_ms_by_reason: waitedByReason, ...alert,
                ...swapInRowFields(verdict.numbers), numbers: verdict.numbers });
              const endAged = (): void => { if (agedRunning === key) agedRunning = undefined; };
              return { kind: "admitted", tier: admitAs, waitedMs, attempts: attempt, ...(reservation ? { reservation } : {}), endAged };
            }
            if (passed !== undefined) {
              const waitedMs = now - askedSince;
              pastLineRunning = key;
              write({ step: ENFORCE_ADMIT_STEP, worker_class: request.workerClass, tier: "fits", path: "overdue-past-rank",
                passed_worker_class: passed.workerClass, passed_run_id: passed.runId ?? null, passed_waited_ms: now - passed.waitingSinceMs,
                waited_ms: waitedMs, seeded_ms: askedSince - since, deferred_since: fixedClock(since).iso(), deferrals: streak?.deferrals ?? 0,
                cadence_ms: request.deferral!.cadenceMs, attempts: attempt, reasons: verdict.reasons, waited_ms_by_reason: waitedByReason, ...alert,
                ...swapInRowFields(verdict.numbers), numbers: verdict.numbers });
              const endAged = (): void => { if (pastLineRunning === key) pastLineRunning = undefined; };
              return { kind: "admitted", tier: "fits", waitedMs, attempts: attempt, ...(reservation ? { reservation } : {}), endAged };
            }
            const waitedMs = now - startedAt;
            if (admitAs === "starvation") {
              const oldest = oldestHeld(root, request.workerClass, key, waiter!);
              write({ step: STARVATION_ADMIT_STEP, worker_class: request.workerClass, tier: "starvation", waited_ms: waitedMs,
                held_since: fixedClock(starvation!.sinceMs).iso(), held_ms: now - starvation!.sinceMs,
                seeded_from_record: starvation!.seeded, starvation_ms: MEMORY_ADMISSION_STARVATION_MS,
                queue: classQueue(root, request.workerClass, key), reasons: verdict.reasons, overrode: verdict.reasons,
                alert: starvation!.alert, oldest_held: oldest === undefined ? null : heldRow(oldest, now), holders: holdersOf(verdict), attempts: attempt, waited_ms_by_reason: waitedByReason,
                reservation_id: reservation!.id, ...swapInRowFields(verdict.numbers), numbers: verdict.numbers });
              return { kind: "admitted", tier: admitAs, waitedMs, attempts: attempt, ...(reservation ? { reservation } : {}) };
            }
            if (admitAs === "own-tail") ownTailRunning.set(root, reservation!.id!);
            if (noted || admitAs !== "fits" || clearAlertStatus !== undefined || starved !== undefined) {
              write({ step: ENFORCE_ADMIT_STEP, worker_class: request.workerClass, tier: admitAs, waited_ms: waitedMs,
                attempts: attempt, reasons: verdict.reasons, waited_ms_by_reason: waitedByReason, ...alert,
                ...(admitAs === "own-tail" ? { own_tail: ownTailRow(ownTail!) } : {}), ...swapInRowFields(verdict.numbers), numbers: verdict.numbers });
            }
            return { kind: "admitted", tier: admitAs, waitedMs, attempts: attempt, ...(reservation ? { reservation } : {}) };
          }
          if (passed !== undefined) return refuseOnRank(passed, now, verdict.reasons.join("+") || tier);
          if (tier === "shortfall" && defers) {
            const streak = streaks.get(key) ?? { instance: root, workerClass: request.workerClass, waitingSinceMs: seededSince ?? since,
              askedSinceMs: askedSince, runId, deferrals: 0 };
            streak.deferrals += 1;
            streaks.set(key, streak);
            write({ step: ENFORCE_DEFER_STEP, worker_class: request.workerClass, tier, reasons: verdict.reasons,
              uncertainty: verdict.uncertainty, ...swapInRowFields(verdict.numbers), numbers: verdict.numbers, scenario: verdict.scenario, attempts: attempt,
              waited_ms: now - startedAt, deferred_since: fixedClock(streak.waitingSinceMs).iso(),
              seeded_ms: streak.askedSinceMs - streak.waitingSinceMs, deferrals: streak.deferrals,
              cadence_ms: request.deferral?.cadenceMs ?? null, cadence_basis: request.deferral?.cadenceBasis ?? null,
              cadence_samples: request.deferral === undefined ? null : request.deferral.samples ?? 0, aged_blocked: agedBlock,
              ...starvationFields(starvation, now) });
            return { kind: "deferred", reasons: verdict.reasons };
          }
          // The first attempt and every change of reasons are ledgered, so the waiting time splits by cause.
          const waitKey = `${lastKey}|${ownTail?.block ?? ""}|${starvation?.block ?? ""}`;
          if (waitKey !== ledgeredKey) {
            noted = true;
            ledgeredKey = waitKey;
            write({ step: ENFORCE_WAIT_STEP, worker_class: request.workerClass, tier, reasons: verdict.reasons,
              uncertainty: verdict.uncertainty, ...swapInRowFields(verdict.numbers), numbers: verdict.numbers, scenario: verdict.scenario,
              waiting: waiting.length, attempt, waited_ms: now - startedAt,
              ...(validationFailure ? { remeasure: validationFailure.details } : {}),
              ...(ownTail ? { own_tail_blocked: ownTail.block, own_tail: ownTailRow(ownTail) } : {}), ...starvationFields(starvation, now) });
          }
        } catch (error) {
          if (passed !== undefined) {
            // An outranked garden has a safe answer an error can fall back on: the refusal it had before it was evaluated.
            reservation?.releaseOccupancy();
            reservation = undefined;
            return refuseOnRank(passed, now, `error: ${reasonOf(error)}`);
          }
          if ((error as NodeJS.ErrnoException)?.code !== MEMORY_ADMISSION_LOCK_BUSY) throw error;
          if (validation) return refuse({ reason: "budget-unavailable", details: ["admission-lock-held"] });
          lastKey = "admission-lock-held";
          lockBusy = true;
          if (!noted) {
            noted = true;
            write({ step: ENFORCE_WAIT_STEP, worker_class: request.workerClass, tier: "uncertain", reasons: ["admission-lock-held"], waiting: waiting.length });
          }
        }
      }
      const ms = lockBusy ? backoffMs(0, ports.random(), LOCK_RETRY) : backoffMs(backoffs, ports.random());
      if (head !== waiter) {
        attempt += 1;
        const stayBackMs = await sleepBehind(waiter, ms, ports.sleep, request.signal);
        // A wait cut short is no back-off: the look it leads to is as strict as a new start's.
        if (stayBackMs === undefined) backoffs += 1;
        // Staying back is not cut short by another start's leaving, so it waits on a copy no one can wake.
        else if (stayBackMs > 0) await sleepBehind({ ...waiter }, stayBackMs, ports.sleep, request.signal);
        waitedByReason[lastKey] = (waitedByReason[lastKey] ?? 0) + Math.max(0, clock.now() - now);
        continue;
      }
      waitedByReason[lastKey] = (waitedByReason[lastKey] ?? 0) + ms;
      attempt += 1;
      if (!lockBusy) backoffs += 1;
      const signal = request.signal;
      if (!signal) await ports.sleep(ms);
      else {
        let wake!: () => void;
        const cancelled = new Promise<void>(resolve => { wake = resolve; });
        signal.addEventListener("abort", wake, { once: true });
        try {
          if (!signal.aborted) await Promise.race([ports.sleep(ms, signal), cancelled]);
        } finally {
          signal.removeEventListener("abort", wake);
        }
      }
    }
  } catch (error) {
    if (request.signal?.aborted) return abandoned();
    const reason = reasonOf(error);
    if (validation) return refuse({ reason: "admission-error", details: [reason] });
    if (streakKey !== undefined && request.onShortfall === "defer") streaks.delete(streakKey); // fail-open is an admission
    unclaimed = reservation?.published !== true;
    write({ step: ENFORCE_ERROR_STEP, worker_class: request.workerClass, reason, admitted: true });
    return { kind: "error", reason, ...(reservation ? { reservation } : reservationAttempted ? { reservationAttempted: true as const } : {}) };
  } finally {
    if (waiter) waiting.splice(waiting.indexOf(waiter), 1);
    finishQueueObservation?.();
    // Every way out passes here: admitted, deferred, abandoned or errored. Each start woken ranks itself again.
    for (const behind of [...waiting]) behind.wake?.(unclaimed ? UNCLAIMED_LEAVE_MS : 0);
  }
}
