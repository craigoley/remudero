import { join } from "node:path";
import { readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { systemClock, type Clock } from "./clock.js";
import { writeAtomic, writeAtomicAsync } from "./fs-race-safe.js";
import { incrementalLedgerDigestVersion, ledgerRotationDigests, realLedgerFs, rotationStatKey } from "./ledger-union.js";
import { readGardenerOrigin, type GardenerOrigin } from "./worker-containment.js";

export interface GardenLedgerReadStats {
  ledger_bytes_read: number;
  ledger_rotations_parsed: number;
}

/** A garden child uses the same durable rotation digests as the incremental union. Its union call still
 * owns window selection, torn-line reporting and refusal. */
export function gardenLedgerDigests(
  stateDir: string,
  { holder, reducerVersion, steps }: { holder: string; reducerVersion: string; steps: readonly string[] },
) {
  let bytes = 0;
  const fs = {
    ...realLedgerFs,
    readFileSync(path: string): Buffer {
      const content = realLedgerFs.readFileSync(path);
      bytes += content.length;
      return content;
    },
  };
  const wanted = new Set(steps);
  const digests = ledgerRotationDigests(stateDir, rows => rows.filter(row => typeof row.step === "string" && wanted.has(row.step)), {
    holder, reducerVersion: incrementalLedgerDigestVersion(reducerVersion, steps),
    statKey: path => rotationStatKey(fs.statSync(path), true),
  }, fs);
  const stats = (): GardenLedgerReadStats => ({ ledger_bytes_read: bytes, ledger_rotations_parsed: digests.counts().parsed });
  return {
    fs, rotationRecords: digests.rotationRecords,
    /** The read's counters, also reported to this pass's garden.lifecycle row ({@link reportGardenLedgerRead}). */
    done: (): GardenLedgerReadStats => {
      const read = stats();
      reportGardenLedgerRead(stateDir, read);
      return read;
    },
  };
}

/** W1-T13973: where a garden child leaves what its pass read. The daemon's runtime writer folds it into the pass's
 *  garden.lifecycle row, which every pass writes: a garden's own scorecard is skipped when its fingerprint is
 *  unchanged, after the ledger was already read. */
export function gardenLedgerReadPath(stateDir: string, name: string): string {
  return join(stateDir, "cache", "garden-ledger-read", `${name}.json`);
}

function readGardenLedgerReadReport(path: string): (GardenLedgerReadStats & { passId: string }) | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // deliberate: no report (a garden that read no ledger) and an unreadable one both leave the row without counters.
    return undefined;
  }
  if (!object(raw) || typeof raw.passId !== "string" || !count(raw.ledger_bytes_read) || !count(raw.ledger_rotations_parsed)) return undefined;
  return { passId: raw.passId, ledger_bytes_read: raw.ledger_bytes_read, ledger_rotations_parsed: raw.ledger_rotations_parsed };
}

/** Adds one ledger read to the report of the pass this child runs. Outside a garden child there is no pass to report to. */
export function reportGardenLedgerRead(stateDir: string, read: GardenLedgerReadStats,
  origin: GardenerOrigin | undefined = readGardenerOrigin()): void {
  if (origin?.state !== "linked") return;
  const path = gardenLedgerReadPath(stateDir, origin.name);
  const prior = readGardenLedgerReadReport(path);
  const same = prior?.passId === origin.passId;
  const report = {
    passId: origin.passId,
    ledger_bytes_read: read.ledger_bytes_read + (same ? prior.ledger_bytes_read : 0),
    ledger_rotations_parsed: read.ledger_rotations_parsed + (same ? prior.ledger_rotations_parsed : 0),
  };
  try {
    writeAtomic(path, JSON.stringify(report) + "\n");
  } catch {
    // deliberate: telemetry only; an unwritten report leaves the lifecycle row without counters and never fails the pass.
  }
}

/** The finished pass's ledger read. A report left by an earlier pass is not this one's, and the next pass's
 *  first read replaces it, so nothing is deleted here. */
function gardenPassLedgerRead(stateDir: string, event: GardenerRuntimeEvent): GardenLedgerReadStats | undefined {
  if (event.passId === null || !["completed", "failed", "cancelled"].includes(event.phase)) return undefined;
  const report = readGardenLedgerReadReport(gardenLedgerReadPath(stateDir, event.name));
  if (report === undefined || report.passId !== event.passId) return undefined;
  return { ledger_bytes_read: report.ledger_bytes_read, ledger_rotations_parsed: report.ledger_rotations_parsed };
}

export const GARDENER_RUNTIME_VERSION = 1;
export const GARDENER_RUNTIME_FILE = "gardener-runtime.json";
/** PRIMARY CONTROL: the 32-entry inventory fits below 64 KiB; no historical payload is admitted. */
export const GARDENER_RUNTIME_MAX_BYTES = 64 * 1024;
export type GardenerPhase = "scheduled" | "queued" | "running" | "completed" | "failed" | "cancelled" | "idle";
export interface GardenerRuntimeEvent {
  name: string;
  phase: GardenerPhase;
  observedAt: string;
  passId: string | null;
  nextDueAt: string | null;
  queueMs: number | null;
  executionMs: number | null;
  exit: number | null;
  reason: "inputs-unchanged" | "process-completed" | "process-failed" | "signal-or-cancelled" | "spawn-failed" | "memory-budget-shortfall" | "admission-rank" | null;
  /** W1-T9975: on a finished pass, how long the garden went from its previous completion to the first ask of this
   *  pass's due period. Admission and pass-pool wait are not in it. Absent when the loop had no earlier completion. */
  dueIntervalMs?: number;
  /** W1-T15616: on a finished pass, the CPU its child reported, in milliseconds: its own and its waited-for descendants'
   *  (null where those could not be read). Absent when the child reported none. The runtime card does not carry them: parseGardenerRuntime forwards only its own fields. */
  cpuMs?: number;
  descendantCpuMs?: number | null;
}
export interface GardenerRuntimeEntry extends GardenerRuntimeEvent {
  enabled: boolean;
  cadenceMs: number;
  scope: "repository" | "host" | "fleet";
  attempts: number;
  completions: number;
  failures: number;
  lastCompletedAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  /** W1-T9975: the garden's measured due-interval median, carried across restarts, and the samples behind it. */
  dueIntervalMedianMs: number | null;
  dueIntervalSamples: number;
}
export interface GardenerRuntimeSnapshot {
  version: 1;
  repository: string;
  daemonRunId: string;
  codeSha: string | null;
  configuredAt: string;
  observedAt: string;
  gardens: GardenerRuntimeEntry[];
}

const phases: readonly unknown[] = ["scheduled", "queued", "running", "completed", "failed", "cancelled", "idle"];
const reasons: readonly unknown[] = [null, "inputs-unchanged", "process-completed", "process-failed", "signal-or-cancelled", "spawn-failed", "memory-budget-shortfall", "admission-rank"];
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const time = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const duration = (value: unknown) => value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);

/** The median of a list of durations; undefined when it is empty. Pure. */
export function medianMs(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** A due-interval median and the number of intervals behind it. */
export interface DueInterval { medianMs: number; samples: number }

/**
 * W1-T9975: which due interval stands. With two intervals of this process's own, its median stands, joined to the
 * carried one weighted by sample count. Below two, the carried one stands; with neither, a lone own interval is
 * kept for the next boot, and with none there is nothing measured.
 */
export function standingDueInterval(own: DueInterval | undefined, carried: DueInterval | undefined): { interval: DueInterval; basis: "measured" | "carried" } | undefined {
  if (own !== undefined && own.samples >= 2) {
    if (carried === undefined) return { interval: own, basis: "measured" };
    const samples = own.samples + carried.samples;
    return { interval: { medianMs: (own.medianMs * own.samples + carried.medianMs * carried.samples) / samples, samples }, basis: "measured" };
  }
  if (carried !== undefined) return { interval: carried, basis: "carried" };
  return own === undefined ? undefined : { interval: own, basis: "carried" };
}

export function parseGardenerRuntime(raw: unknown): GardenerRuntimeSnapshot {
  if (!object(raw) || raw.version !== GARDENER_RUNTIME_VERSION || typeof raw.repository !== "string" ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw.repository) || typeof raw.daemonRunId !== "string" || !raw.daemonRunId || raw.daemonRunId.length > 128 ||
      !(raw.codeSha === null || (typeof raw.codeSha === "string" && /^[a-f0-9]{40}$/.test(raw.codeSha))) ||
      !time(raw.configuredAt) || !time(raw.observedAt) || !Array.isArray(raw.gardens) || raw.gardens.length < 1 || raw.gardens.length > 32) {
    throw new Error("gardener runtime identity or inventory is malformed");
  }
  const names = new Set<string>();
  const gardens: GardenerRuntimeEntry[] = [];
  for (const entry of raw.gardens) {
    if (!object(entry) || typeof entry.name !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(entry.name) || names.has(entry.name) ||
        typeof entry.enabled !== "boolean" || !count(entry.cadenceMs) || entry.cadenceMs < 1 ||
        typeof entry.scope !== "string" || !["repository", "host", "fleet"].includes(entry.scope) ||
        typeof entry.phase !== "string" || !phases.includes(entry.phase) || !time(entry.observedAt) ||
        !(entry.passId === null || (typeof entry.passId === "string" && entry.passId.length > 0 && entry.passId.length <= 128)) ||
        !(entry.nextDueAt === null || time(entry.nextDueAt)) || !duration(entry.queueMs) || !duration(entry.executionMs) ||
        !(entry.exit === null || (typeof entry.exit === "number" && Number.isInteger(entry.exit))) || !reasons.includes(entry.reason) ||
        !count(entry.attempts) || !count(entry.completions) || !count(entry.failures) || entry.completions > entry.attempts ||
        entry.failures > entry.completions || [entry.lastCompletedAt, entry.lastSuccessAt, entry.lastFailureAt]
          .some((stamp) => stamp !== null && !time(stamp)) ||
        !(entry.dueIntervalSamples === undefined || count(entry.dueIntervalSamples)) ||
        !(entry.dueIntervalMedianMs === undefined || entry.dueIntervalMedianMs === null || duration(entry.dueIntervalMedianMs))) throw new Error("gardener runtime entry is malformed");
    names.add(entry.name);
    // Validation does not authorize forwarding future or private producer fields.
    const g = entry as unknown as GardenerRuntimeEntry;
    // A median without samples, or samples without a median, is not a measurement and is not forwarded.
    const measured = g.dueIntervalMedianMs != null && (g.dueIntervalSamples ?? 0) > 0;
    gardens.push({ name: g.name, enabled: g.enabled, cadenceMs: g.cadenceMs, scope: g.scope,
      phase: g.phase, observedAt: g.observedAt, passId: g.passId, nextDueAt: g.nextDueAt,
      queueMs: g.queueMs, executionMs: g.executionMs, exit: g.exit, reason: g.reason,
      attempts: g.attempts, completions: g.completions, failures: g.failures,
      lastCompletedAt: g.lastCompletedAt, lastSuccessAt: g.lastSuccessAt, lastFailureAt: g.lastFailureAt,
      ...(measured ? { dueIntervalMedianMs: g.dueIntervalMedianMs!, dueIntervalSamples: g.dueIntervalSamples } : { dueIntervalMedianMs: null, dueIntervalSamples: 0 }) });
  }
  return { version: 1, repository: raw.repository, daemonRunId: raw.daemonRunId,
    codeSha: raw.codeSha, configuredAt: raw.configuredAt, observedAt: raw.observedAt, gardens };
}

/** Read one descriptor, with a hard byte bound; no ledger, model call or GitHub read. */
export async function readGardenerRuntime(stateDir: string): Promise<GardenerRuntimeSnapshot> {
  const handle = await open(join(stateDir, GARDENER_RUNTIME_FILE), "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > GARDENER_RUNTIME_MAX_BYTES) throw new Error("gardener runtime exceeds its read bound");
    const bytes = Buffer.alloc(GARDENER_RUNTIME_MAX_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < bytes.length) {
      const chunk = await handle.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    if (bytesRead > GARDENER_RUNTIME_MAX_BYTES) throw new Error("gardener runtime grew beyond its read bound");
    return parseGardenerRuntime(JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")));
  } finally { await handle.close(); }
}

/** Coalesce only the read projection; the ledger preserves every lifecycle event. One writer owns
 * this daemon generation, so overlapping asynchronous writes cannot regress a completed pass. */
export function createGardenerRuntimeWriter(input: {
  stateDir: string; repository: string; daemonRunId: string; codeSha?: string; clock?: Clock;
  gardens: Array<{ name: string; enabled: boolean; cadenceMs: number; scope: GardenerRuntimeEntry["scope"] }>;
  log: (step: string, extra?: Record<string, unknown>) => void;
  write?: (path: string, text: string) => Promise<void>;
}) {
  const clock = input.clock ?? systemClock;
  const configuredAt = clock.iso();
  // W1-T9975: the previous generation's last completion and due interval carry forward, so one short-lived boot
  // does not erase what the next boot seeds from. An unreadable file carries nothing.
  const prior = new Map<string, GardenerRuntimeEntry>();
  try {
    for (const g of parseGardenerRuntime(JSON.parse(readFileSync(join(input.stateDir, GARDENER_RUNTIME_FILE), "utf8"))).gardens) prior.set(g.name, g);
  } catch {
    // deliberate: no readable runtime file means nothing earlier to carry; every entry starts unmeasured.
  }
  const carried = new Map<string, DueInterval>();
  const ownIntervals = new Map<string, number[]>();
  const snapshot = parseGardenerRuntime({ version: 1, repository: input.repository, daemonRunId: input.daemonRunId,
    codeSha: input.codeSha ?? null, configuredAt, observedAt: configuredAt,
    gardens: input.gardens.map((entry) => ({ ...entry, phase: "scheduled", observedAt: configuredAt,
      passId: null, nextDueAt: null, queueMs: null, executionMs: null, exit: null, reason: null,
      attempts: 0, completions: 0, failures: 0, lastCompletedAt: prior.get(entry.name)?.lastCompletedAt ?? null, lastSuccessAt: null, lastFailureAt: null,
      dueIntervalMedianMs: prior.get(entry.name)?.dueIntervalMedianMs ?? null, dueIntervalSamples: prior.get(entry.name)?.dueIntervalSamples ?? 0 })) });
  for (const g of snapshot.gardens) if (g.dueIntervalMedianMs !== null && g.dueIntervalSamples > 0) carried.set(g.name, { medianMs: g.dueIntervalMedianMs, samples: g.dueIntervalSamples });
  let revision = 1, written = 0, running: Promise<void> | undefined;
  const write = input.write ?? writeAtomicAsync;
  const flush = (): Promise<void> => {
    if (running) return running;
    running = (async () => {
      while (written < revision) {
        const target = revision;
        await write(join(input.stateDir, GARDENER_RUNTIME_FILE), JSON.stringify(parseGardenerRuntime(snapshot)) + "\n");
        written = target;
      }
    })().then(() => {
      running = undefined;
      // A terminal event can arrive between the final drain check and this reaction.
      // Join its write before resolving existing callers, without retrying failures.
      if (written < revision) return flush();
    }, (error: unknown) => { running = undefined; throw error; });
    return running;
  };
  return {
    flush,
    record(event: GardenerRuntimeEvent): void {
      const entry = snapshot.gardens.find((garden) => garden.name === event.name);
      if (!entry || !entry.enabled) throw new Error("gardener event is outside the configured inventory");
      // A cheap unchanged-input observation is not a new pass and must retain its last timings.
      const { dueIntervalMs, ...fields } = event;
      if (event.phase === "idle" && event.reason === "inputs-unchanged") Object.assign(entry, { phase: event.phase, observedAt: event.observedAt,
        nextDueAt: event.nextDueAt, reason: event.reason });
      else Object.assign(entry, fields);
      if (dueIntervalMs !== undefined) {
        const own = ownIntervals.get(event.name) ?? [];
        own.push(dueIntervalMs);
        ownIntervals.set(event.name, own);
        const standing = standingDueInterval({ medianMs: medianMs(own)!, samples: own.length }, carried.get(event.name));
        if (standing) { entry.dueIntervalMedianMs = standing.interval.medianMs; entry.dueIntervalSamples = standing.interval.samples; }
      }
      if (event.phase === "queued") entry.attempts++;
      if (["completed", "failed", "cancelled"].includes(event.phase)) { entry.completions++; entry.lastCompletedAt = event.observedAt; }
      if (event.phase === "completed") entry.lastSuccessAt = event.observedAt;
      if (event.phase === "failed") { entry.failures++; entry.lastFailureAt = event.observedAt; }
      snapshot.observedAt = event.observedAt;
      revision++;
      input.log("garden.lifecycle", { ...event, ...gardenPassLedgerRead(input.stateDir, event),
        repository: input.repository, daemon_run_id: input.daemonRunId });
      void flush().catch(() => input.log("garden.telemetry_failed", { name: event.name, reason: "runtime-write-failed" }));
    },
  };
}
