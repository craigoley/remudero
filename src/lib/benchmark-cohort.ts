import { threadName } from "./thread-names.js";
import { createHash, randomUUID, type Hash } from "node:crypto";
import { closeSync, createReadStream, existsSync, fstatSync, ftruncateSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, SHARE_ENV, workerData, type Worker } from "node:worker_threads";
import { startWorker } from "./child-entry-argv.js";
import { systemClock, type Clock } from "./clock.js";
import { fingerprintLedgerLine, ledgerLivePath, ledgerRotationEntries, openLedgerUnion } from "./ledger-union.js";
import { joinVerifiedTaskOutcomes, type BenchmarkVerifiedOutcome, type VerifiedAssignment } from "./benchmark-verified-outcome.js";
import { deriveModelDrift, MODEL_DRIFT_VERSION, unavailableModelDrift, type ModelDriftReport,
  type ModelExposure } from "./model-drift.js";
import type { TaskCaseFile } from "./task-case-file.js";
import { notionalSpendUsd } from "./spend-rows.js";
import { readSelfForecastRecord, scoreSelfForecasts, SELF_FORECAST_CALIBRATION_VERSION,
  unavailableSelfForecastCalibration, type SelfForecastCalibration, type SelfForecastPair } from "./self-forecast.js";

export const BENCHMARK_COHORT_VERSION = "benchmark-cohort-v1" as const;

type Form = "gzip" | "plain" | "live";
type EvidenceRow = { fingerprint: string; bytes: number; row: Record<string, unknown> };
/** W1-T4636: the row projection a source was scanned under. A live source scanned before
 * `implement.done` was retained lacks those rows, so it is rescanned whole, never appended to.
 * W1-T14571: a source scanned before a call row kept `provider` and `notional_cost_usd` read every Codex call as free,
 * so any source under an older projection, archive or live, is rescanned whole on the next pass.
 * W1-T14988: a source scanned before an assignment kept its `lane` read every call as a build call, so it is too. */
const SOURCE_PROJECTION = "build-lane-v1" as const;
type SourceRecord = {
  name: string;
  form: Form;
  size: number;
  mtimeMs: number;
  sha256: string;
  rows: EvidenceRow[];
  projection?: typeof SOURCE_PROJECTION;
};
type SourceFault = { name: string; form: Form; size: number; mtimeMs: number; reason: string;
  audited?: boolean; sha256?: string; malformedRows?: number;
  minTimestamp?: string | null; maxTimestamp?: string | null };
type Checkpoint = {
  version: typeof BENCHMARK_COHORT_VERSION;
  sources: SourceRecord[];
  sourceFaults?: SourceFault[];
  baselineSources?: SourceRecord[];
  lastGood?: BenchmarkCohortSnapshot;
};
type SegmentReference = Omit<SourceRecord, "rows"> & {
  segment: string; segmentBytes: number; segmentSha256: string; rowCount: number;
};
type SegmentState = { reference: SegmentReference; hash: Hash };
type CheckpointIO = { checkpointReadBytes: number; checkpointWrittenBytes: number };
const sourceSegments = new WeakMap<SourceRecord, SegmentState>();

export interface BenchmarkCohort {
  dimensions: { day: string | null; taskClass: string | null; provider: string | null; model: string | null; harnessRevision: string | null };
  assignments: number;
  joinedAttempts: number;
  joinedTerminals: number;
  workerCallSuccess: number;
  workerCallFailure: number;
  servedModelObserved: number;
  apiCostUsd: number;
  subscriptionNotionalUsd: number;
  /** W1-T13867: the verified outcome of the task behind each call in this cohort, from the same case-file join and
   * cutoff as `verifiedTaskOutcome`, or that join's named unavailable reason. Recomputed on every snapshot. */
  verifiedOutcome: CohortVerifiedOutcome | typeof NO_VERIFICATION_JOIN;
}

/** W1-T13867: one cohort's share of the W1-T4608 join, over its worker calls: an assignment that reached no worker
 * call is not a call and is not counted. assignments = completed + endedWithoutCompletion + censored + unavailable,
 * and `reasons` names every counted call not completed, as in BenchmarkVerifiedOutcome. */
export interface CohortVerifiedOutcome {
  assignments: number;
  completed: number;
  endedWithoutCompletion: number;
  censored: number;
  unavailable: number;
  reasons: Record<string, number>;
  /** W1-T14988: this cohort's attempted calls from a lane that builds nothing (a judge, a draft, a review), by lane.
   * They have no build to complete, so the join counts none of them; present only when there is one. */
  nonBuildCalls?: Record<string, number>;
  /** W1-T19436: what the counted build calls cost. */
  cost: CohortBuildCost;
}

/** W1-T19436: the cost of a cohort's build calls alone, beside their outcomes. A cohort's own `apiCostUsd` and
 * `subscriptionNotionalUsd` cover every call, reviews and judges included, so dividing them by build completions overstates
 * what a finished task costs. `pricedCalls` and `pricedCompleted` say how many counted calls, and how many completed ones,
 * carry a price, so a reader can divide a cost by the completions it paid for. */
export interface CohortBuildCost {
  apiCostUsd: number;
  subscriptionNotionalUsd: number;
  pricedCalls: number;
  pricedCompleted: number;
}

const noOutcomes = (): CohortVerifiedOutcome => ({ assignments: 0, completed: 0, endedWithoutCompletion: 0, censored: 0,
  unavailable: 0, reasons: {}, cost: { apiCostUsd: 0, subscriptionNotionalUsd: 0, pricedCalls: 0, pricedCompleted: 0 } });

/** W1-T14988: the lane whose calls build a task. A call row with no lane predates lane stamping and stays a build call
 * (none was observed on the host ledger, 286 files, 2026-11-26). */
const BUILD_LANE = "run-task";

const NO_VERIFICATION_JOIN = "unavailable-no-github-verification-join" as const;

export interface CohortFieldCoverage {
  denominator: number;
  observed: number;
  noAttempt: number;
  notRecorded: number;
}

/** W1-T4618: the task-shape covariates (`benchmark_run.work.shape`, benchmark-run.ts) the cohort
 * stratifies by. Every assignment lands in exactly one value per dimension; a missing block or
 * covariate is the explicit value `unavailable:<reason>`, never dropped from the denominator. */
export const TASK_SHAPE_DIMENSIONS = ["declaredFiles", "topLevelAreas", "acceptanceCriteria", "proofDialects",
  "dependsOnDepth", "attemptNumber", "priorStrikes", "lane", "repo", "recon", "reconSizeEstimate"] as const;
export type TaskShapeDimension = typeof TASK_SHAPE_DIMENSIONS[number];
export const TASK_SHAPE_STRATA_VERSION = "task-shape-strata-v1" as const;

export interface TaskShapeStratum {
  dimension: TaskShapeDimension;
  value: string;
  model: string | null;
  assignments: number;
  joinedAttempts: number;
  workerCallSuccess: number;
  workerCallFailure: number;
}

export interface TaskShapeStrata {
  version: typeof TASK_SHAPE_STRATA_VERSION;
  strata: TaskShapeStratum[];
  coverage: Record<TaskShapeDimension, { denominator: number; observed: number; unavailable: number }>;
}

type CoverageField = "taskClass" | "selectedModel" | "harnessRevision" | "workerCall" | "servedModel" | "billingMode" | "cost";

export interface BenchmarkCohortSnapshot {
  version: typeof BENCHMARK_COHORT_VERSION;
  state: "observed" | "observed-partial" | "unavailable";
  reason?: string;
  asOf: string | null;
  lastGoodAt?: string;
  sourceLineage: { name: string; form: Form; sha256: string; bytes: number }[];
  /** Faulty source bytes remain immutable; these metadata are not publication approval. */
  quarantine?: { sources: { name: string; form: Form; mtimeMs: number; sha256: string | null; malformedRows: number;
    minTimestamp: string | null; maxTimestamp: string | null; reason: string }[];
    excludedAssignments: number; unjoinableCleanRows: number };
  /** The live file can grow after this audited, newline-terminated byte prefix. */
  liveWatermark?: { prefixBytes: number; tailPendingBytes: number };
  sourceRows: { assignments: number; attempts: number; terminals: number; unmatchedAttempts: number;
    unmatchedTerminals: number; invalidAssignmentRows: number; attemptRowsWithoutAssignmentId: number;
    terminalRowsWithoutAssignmentId: number; conflictingAssignments: number; duplicateRows: number };
  cohorts: BenchmarkCohort[];
  /** W1-T19435: present on every snapshot derived from ledger rows. */
  costBasis?: typeof COHORT_COST_BASIS;
  coverage: Record<CoverageField, CohortFieldCoverage>;
  verifiedTaskOutcome: "unavailable-no-github-verification-join" | BenchmarkVerifiedOutcome;
  modelDrift: ModelDriftReport;
  /** W1-T4636: each implement self-forecast scored against its assignment's verified outcome. */
  selfForecastCalibration: SelfForecastCalibration;
  taskShape: TaskShapeStrata;
  experimentEffect: "unavailable-no-randomized-allocation";
  pressure: {
    sourceBytes: number; auditedSourceBytes: number; derivedBytes: number; snapshotGrowthBytes: number | null;
    sourceToDerivedRatio: number | null; evidenceBytesByDay: { day: string; bytes: number }[];
    eventsPerAssignment: number | null; eventsPerRun: number | null; runsWithId: number;
    dimensionCardinality: number; rebuiltPartitions: number; rebuildMs: number;
  };
}

export interface BenchmarkCohortPassResult {
  state: "partial" | "complete" | "quarantined" | "unavailable";
  snapshot: BenchmarkCohortSnapshot;
  scannedSources: number;
  pendingSources: number;
  tailPendingBytes?: number;
  checkpointBytes?: number;
  checkpointReadBytes?: number;
  checkpointWrittenBytes?: number;
  dueBecause?: string;
  passMs?: number;
  /** W1-T14539: whether this pass joined the daily case-file snapshot, or why it did not. */
  caseFileJoin?: CaseFileJoin;
}

/** W1-T14539: "joined", or the named reason a pass that reads the state snapshot ran without it. */
export type CaseFileJoin = "joined" | "absent" | "unreadable" | "invalid" | "empty" | "as-of-spread";

/** W1-T14601: the join's freshness bound (joinVerifiedTaskOutcomes in benchmark-verified-outcome.ts). A state snapshot
 * whose files lie farther apart than this cannot be judged at one time without some of them reading stale. */
const CASE_FILE_FRESHNESS_MS = 15 * 60_000;

type ManifestEntry = { name: string; path: string; form: Form; size: number; mtimeMs: number };

function validSources(value: unknown): value is SourceRecord[] {
  return Array.isArray(value) && value.every((source) => source && typeof source.name === "string"
    && ["gzip", "plain", "live"].includes(source.form) && Number.isSafeInteger(source.size) && source.size >= 0
    && typeof source.mtimeMs === "number" && Number.isFinite(source.mtimeMs)
    && typeof source.sha256 === "string" && /^[a-f0-9]{64}$/.test(source.sha256)
    && Array.isArray(source.rows) && source.rows.every((entry: EvidenceRow) => entry
      && typeof entry.fingerprint === "string" && /^[a-f0-9]{64}$/.test(entry.fingerprint)
      && Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 && object(entry.row)));
}

function validFaults(value: unknown): value is SourceFault[] {
  return Array.isArray(value) && value.every((fault) => fault && typeof fault.name === "string"
    && ["gzip", "plain", "live"].includes(fault.form) && Number.isSafeInteger(fault.size) && fault.size >= 0
    && typeof fault.mtimeMs === "number" && Number.isFinite(fault.mtimeMs)
    && typeof fault.reason === "string" && fault.reason.length > 0
    && (fault.audited === undefined || fault.audited === true)
    && (fault.sha256 === undefined || /^[a-f0-9]{64}$/.test(fault.sha256))
    && (fault.malformedRows === undefined || Number.isSafeInteger(fault.malformedRows) && fault.malformedRows >= 0)
    && [fault.minTimestamp, fault.maxTimestamp].every((ts) => ts === undefined || ts === null
      || canonicalTimestamp(ts))
    && (fault.minTimestamp == null) === (fault.maxTimestamp == null)
    && (fault.maxTimestamp == null || typeof fault.sha256 === "string" && fault.minTimestamp <= fault.maxTimestamp));
}

function validLastGood(value: unknown, sources: SourceRecord[], faults: SourceFault[],
  transitionPending: boolean): value is BenchmarkCohortSnapshot {
  const snapshot = object(value);
  return snapshot?.version === BENCHMARK_COHORT_VERSION && snapshot.costBasis === COHORT_COST_BASIS
    && (snapshot.state === "observed" || snapshot.state === "observed-partial")
    && (transitionPending || (faults.length === 0 ? snapshot.state === "observed" : snapshot.state === "observed-partial"))
    && typeof snapshot.asOf === "string" && Array.isArray(snapshot.cohorts)
    && Array.isArray(snapshot.sourceLineage)
    && JSON.stringify(snapshot.sourceLineage.map((item: { name: string; sha256: string }) => [item.name, item.sha256]))
      === JSON.stringify(sources.map((source) => [source.name, source.sha256]))
    && (snapshot.state === "observed" ? snapshot.quarantine === undefined
      : Array.isArray(object(snapshot.quarantine)?.sources))
    && (transitionPending || faults.length === 0 || JSON.stringify(object(snapshot.quarantine)?.sources)
      === JSON.stringify(faults.map((fault) => ({ name: fault.name, form: fault.form, mtimeMs: fault.mtimeMs,
        sha256: fault.sha256 ?? null, malformedRows: fault.malformedRows ?? 0,
        minTimestamp: fault.minTimestamp ?? null, maxTimestamp: fault.maxTimestamp ?? null,
        reason: fault.reason }))))
    && object(snapshot.sourceRows) !== undefined && object(snapshot.coverage) !== undefined
    && object(snapshot.pressure) !== undefined && object(snapshot.modelDrift)?.version === MODEL_DRIFT_VERSION
    && object(snapshot.taskShape)?.version === TASK_SHAPE_STRATA_VERSION
    && object(snapshot.selfForecastCalibration)?.version === SELF_FORECAST_CALIBRATION_VERSION;
}

function manifest(stateDir: string): ManifestEntry[] {
  const rotations = ledgerRotationEntries(readdirSync(stateDir), stateDir);
  const live = ledgerLivePath(stateDir);
  return [...rotations, ...(existsSync(live) ? [{ path: live, form: "live" as const }] : [])]
    .map((entry) => {
      const stat = statSync(entry.path);
      return { name: basename(entry.path), path: entry.path, form: entry.form, size: stat.size, mtimeMs: stat.mtimeMs };
    });
}

function checkpointPath(stateDir: string): string {
  return join(stateDir, "benchmark-cohort-index.json");
}

/** `seen.identity` becomes the identity of the index this read returns: the file it read, or the one its migration
 * published. A later rewrite publishes only while that index is still the one on disk. */
function readCheckpoint(stateDir: string, io: CheckpointIO, seen: { identity: string | null }): Checkpoint {
  const legacy = join(stateDir, "benchmark-cohort-v1.json");
  const destination = checkpointPath(stateDir);
  let path = destination;
  let parsed: { version?: string; sources?: unknown; baselineSources?: unknown; sourceFaults?: unknown; lastGood?: unknown };
  try {
    // Open, never test-then-open: the descriptor read is the file whose identity is recorded.
    let fd: number;
    try { fd = openSync(destination, "r"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
      path = legacy;
      fd = openSync(legacy, "r");
    }
    let encoded: Buffer;
    try {
      if (path === destination) seen.identity = identityOf(fstatSync(fd, { bigint: true }));
      encoded = readFileSync(fd);
    } finally { closeSync(fd); }
    io.checkpointReadBytes += encoded.length;
    parsed = object(JSON.parse(encoded.toString())) ?? {};
  } catch (error) {
    // Missing or damaged metadata requires replay; no cached healthy snapshot survives it.
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException | null)?.code)
      return { version: BENCHMARK_COHORT_VERSION, sources: [] };
    throw error;
  }
  if (path === legacy) {
    if (parsed.version === BENCHMARK_COHORT_VERSION && validSources(parsed.sources)
      && (parsed.baselineSources === undefined || validSources(parsed.baselineSources))
      && (parsed.sourceFaults === undefined || validFaults(parsed.sourceFaults))) {
      const lastGoodSources = parsed.baselineSources ?? parsed.sources;
      const checkpoint: Checkpoint = { version: BENCHMARK_COHORT_VERSION, sources: parsed.sources,
        ...(parsed.sourceFaults ? { sourceFaults: parsed.sourceFaults } : {}),
        ...(parsed.baselineSources ? { baselineSources: parsed.baselineSources } : {}),
        ...(validLastGood(parsed.lastGood, lastGoodSources, parsed.sourceFaults ?? [], parsed.baselineSources !== undefined)
          ? { lastGood: parsed.lastGood } : {}) };
      writeCheckpoint(stateDir, checkpoint, io);
      seen.identity = publishedIdentities.get(io) ?? null;
      unlinkSync(legacy);
      return checkpoint;
    }
    return { version: BENCHMARK_COHORT_VERSION, sources: [] };
  }
  const validReferences = (value: unknown): value is SegmentReference[] => Array.isArray(value)
    && value.every((ref) => ref && !Object.hasOwn(ref, "rows") && validSources([{ ...ref, rows: [] }])
      && typeof ref.segment === "string" && /^benchmark-cohort-segment-[a-zA-Z0-9.-]+\.ndjson$/.test(ref.segment)
      && Number.isSafeInteger(ref.segmentBytes) && ref.segmentBytes >= 0
      && Number.isSafeInteger(ref.rowCount) && ref.rowCount >= 0
      && typeof ref.segmentSha256 === "string" && /^[a-f0-9]{64}$/.test(ref.segmentSha256));
  if (parsed.version !== "benchmark-cohort-segments-v2" || !validReferences(parsed.sources)
    || parsed.baselineSources !== undefined && !validReferences(parsed.baselineSources)
    || parsed.sourceFaults !== undefined && !validFaults(parsed.sourceFaults))
    return { version: BENCHMARK_COHORT_VERSION, sources: [] };
  const loaded = new Map<string, SourceRecord | null>();
  const load = (ref: SegmentReference): SourceRecord | undefined => {
    const key = JSON.stringify(ref);
    if (loaded.has(key)) return loaded.get(key) ?? undefined;
    try {
      const fd = openSync(join(stateDir, ref.segment), "r");
      let encoded: Buffer;
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size < ref.segmentBytes || ref.form !== "live" && stat.size !== ref.segmentBytes)
          throw new Error("checkpoint-segment-invalid-length");
        encoded = Buffer.alloc(ref.segmentBytes);
        let offset = 0;
        while (offset < encoded.length) {
          const n = readSync(fd, encoded, offset, encoded.length - offset, offset);
          io.checkpointReadBytes += n;
          if (n === 0) throw new Error("checkpoint-segment-torn");
          offset += n;
        }
      } finally { closeSync(fd); }
      const hash = createHash("sha256").update(encoded);
      if (hash.copy().digest("hex") !== ref.segmentSha256) throw new Error("checkpoint-segment-sha-mismatch");
      const text = encoded.toString();
      if (text.length > 0 && !text.endsWith("\n")) throw new Error("checkpoint-segment-torn");
      const rows = text.length > 0 ? text.slice(0, -1).split("\n").map((line) => JSON.parse(line)) : [];
      const { segment: _segment, segmentBytes: _bytes, segmentSha256: _hash, rowCount: _count, ...metadata } = ref;
      const source = { ...metadata, rows };
      if (rows.length !== ref.rowCount || !validSources([source])) throw new Error("checkpoint-segment-invalid-rows");
      sourceSegments.set(source, { reference: ref, hash });
      loaded.set(key, source);
      return source;
    } catch (error) {
      // A failed segment is omitted from known sources, forcing its existing ledger rescan path.
      if (!(error instanceof Error)) throw error;
      loaded.set(key, null);
      return undefined;
    }
  };
  const sources = parsed.sources.flatMap((ref) => { const source = load(ref); return source ? [source] : []; });
  const baselineSources = parsed.baselineSources?.flatMap((ref) => { const source = load(ref); return source ? [source] : []; });
  if (baselineSources && baselineSources.length !== parsed.baselineSources!.length)
    return { version: BENCHMARK_COHORT_VERSION, sources: [] };
  const lineage = (parsed.baselineSources ?? parsed.sources).map((ref) => ({ ...ref, rows: [] }));
  if (existsSync(legacy)) unlinkSync(legacy);
  return { version: BENCHMARK_COHORT_VERSION, sources,
    ...(parsed.sourceFaults ? { sourceFaults: parsed.sourceFaults } : {}),
    ...(baselineSources ? { baselineSources } : {}),
    ...(validLastGood(parsed.lastGood, lineage, parsed.sourceFaults ?? [], baselineSources !== undefined)
      ? { lastGood: parsed.lastGood } : {}) };
}

/** A file's identity. A publish renames a new file into place, so every publish changes it; a rename keeps the inode
 * and the mtime, so the identity of a temporary file is the identity of the index it becomes. */
function identityOf(stat: { ino: bigint; size: bigint; mtimeNs: bigint }): string {
  return `${stat.ino}:${stat.size}:${stat.mtimeNs}`;
}

/** The published index's identity, or null when none exists. */
function indexIdentity(stateDir: string): string | null {
  const stat = statSync(checkpointPath(stateDir), { bigint: true, throwIfNoEntry: false });
  return stat ? identityOf(stat) : null;
}

/** The identity of the index each pass's writes last published, keyed by that pass's IO tally. */
const publishedIdentities = new WeakMap<CheckpointIO, string>();
const INDEX_LOCK_STALE_MS = 5_000;

/** Every publication (identity check, rename, segment retirement) runs under one lock file, so to every other writer a
 * rewrite's identity check and its rename are one step. A writer that meets a held lock never blocks the pass: it
 * publishes nothing, and the next pass redoes its work from the index on disk. A lock older than INDEX_LOCK_STALE_MS,
 * which only a writer that died holding it leaves, is broken. */
function withIndexLock<T>(stateDir: string, publish: () => T): T | undefined {
  const lock = `${checkpointPath(stateDir)}.lock`;
  let fd: number | undefined;
  while (fd === undefined) {
    try { fd = openSync(lock, "wx"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw error;
      const held = statSync(lock, { throwIfNoEntry: false });
      if (held !== undefined && systemClock.now() - held.mtimeMs > INDEX_LOCK_STALE_MS) { unlinkSync(lock); continue; }
      return undefined;
    }
  }
  const mine = fstatSync(fd).ino;
  try { return publish(); } finally {
    // Release only this writer's own lock, never one another writer took after breaking a stale one.
    if (statSync(lock, { throwIfNoEntry: false })?.ino === mine) unlinkSync(lock);
    closeSync(fd);
  }
}

/** With `expected`, this is a rewrite of the index this pass read, not a rebuild: it publishes only while that index
 * is still the one on disk, and retires no segment, since another pass may have published the index that names it.
 * Returns the bytes the published index holds, or undefined when this write published nothing. */
function writeCheckpoint(stateDir: string, checkpoint: Checkpoint, io: CheckpointIO,
  expected?: { identity: string | null }): number | undefined {
  const sealedSegments = new Map<string, SegmentState>();
  const save = (source: SourceRecord): SegmentReference => {
    // V1 JSON gives the baseline and current copies of immutable evidence different identities.
    const sealedKey = source.form === "live" ? undefined
      : JSON.stringify([source.name, source.form, source.sha256, source.projection]);
    const prior = sourceSegments.get(source) ?? (sealedKey ? sealedSegments.get(sealedKey) : undefined);
    const { rows, ...metadata } = source;
    const delta = rows.slice(prior?.reference.rowCount ?? 0).map((row) => JSON.stringify(row) + "\n").join("");
    const segment = prior?.reference.segment
      ?? `benchmark-cohort-segment-${source.name}-${source.sha256}-${randomUUID()}.ndjson`;
    const path = join(stateDir, segment);
    const hash = prior?.hash.copy() ?? createHash("sha256");
    if (prior && delta.length > 0) {
      // An append interrupted before index publication is outside the committed prefix.
      const fd = openSync(path, "r+");
      try {
        if (fstatSync(fd).size < prior.reference.segmentBytes) throw new Error("checkpoint-segment-torn");
        ftruncateSync(fd, prior.reference.segmentBytes);
        const bytes = Buffer.from(delta);
        let offset = 0;
        while (offset < bytes.length) {
          const written = writeSync(fd, bytes, offset, bytes.length - offset, prior.reference.segmentBytes + offset);
          if (written === 0) throw new Error("checkpoint-segment-write-stalled");
          offset += written;
        }
      } finally { closeSync(fd); }
    } else if (!prior) writeFileSync(path, delta, { flag: "wx" });
    io.checkpointWrittenBytes += Buffer.byteLength(delta);
    hash.update(delta);
    const reference = { ...metadata, segment, segmentBytes: (prior?.reference.segmentBytes ?? 0) + Buffer.byteLength(delta),
      segmentSha256: hash.copy().digest("hex"), rowCount: rows.length };
    const state = { reference, hash };
    sourceSegments.set(source, state);
    if (sealedKey) sealedSegments.set(sealedKey, state);
    return reference;
  };
  // Baselines can refer to an earlier prefix of the same live segment during partial replay.
  const baselineSources = checkpoint.baselineSources?.map(save);
  const sources = checkpoint.sources.map(save);
  const encoded = JSON.stringify({ ...checkpoint, version: "benchmark-cohort-segments-v2", sources, baselineSources });
  const destination = checkpointPath(stateDir);
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  const retained = new Set([...sources, ...baselineSources ?? []].map((source) => source.segment));
  try {
    writeFileSync(temporary, encoded);
    const published = withIndexLock(stateDir, () => {
      // A newer index from another pass wins: this pass's rewrite of an older one is dropped, never published over it.
      if (expected && indexIdentity(stateDir) !== expected.identity) return false;
      const identity = identityOf(statSync(temporary, { bigint: true }));
      io.checkpointWrittenBytes += Buffer.byteLength(encoded);
      renameSync(temporary, destination);
      publishedIdentities.set(io, identity);
      // A rewrite names exactly the segments it read and retires none.
      if (!expected) for (const entry of readdirSync(stateDir, { withFileTypes: true })) {
        if (entry.isFile() && /^benchmark-cohort-segment-[a-zA-Z0-9.-]+\.ndjson$/.test(entry.name) && !retained.has(entry.name))
          unlinkSync(join(stateDir, entry.name));
      }
      // Measured under the lock, before another writer can retire a segment this index names.
      return Buffer.byteLength(encoded) + [...retained].reduce((sum, segment) => sum + statSync(join(stateDir, segment)).size, 0);
    });
    return published === false ? undefined : published;
  } finally { if (existsSync(temporary)) unlinkSync(temporary); }
}

async function sourceHashes(path: string, prefixBytes?: number, throughBytes?: number): Promise<{ full: string; prefix?: string }> {
  const full = createHash("sha256");
  const prefix = prefixBytes === undefined ? undefined : createHash("sha256");
  let seen = 0;
  for await (const chunk of throughBytes === 0 ? [] : createReadStream(path,
    throughBytes === undefined ? undefined : { end: throughBytes - 1 })) {
    const bytes = chunk as Buffer;
    full.update(bytes);
    if (prefix) prefix.update(bytes.subarray(0, Math.max(0, Math.min(bytes.length, prefixBytes! - seen))));
    seen += bytes.length;
  }
  return { full: full.digest("hex"), ...(prefix ? { prefix: prefix.digest("hex") } : {}) };
}

const sourceAuditFault = Symbol("source-audit-fault");
type SourceAuditFault = Error & { [sourceAuditFault]: true; evidence: Pick<SourceFault,
  "sha256" | "malformedRows" | "minTimestamp" | "maxTimestamp"> };
function sourceAuditError(message: string, evidence: SourceAuditFault["evidence"]): SourceAuditFault {
  return Object.assign(new Error(message), { [sourceAuditFault]: true as const, evidence });
}
function isSourceAuditFault(error: unknown): error is SourceAuditFault {
  return error instanceof Error && sourceAuditFault in error;
}

/** Find a durable newline boundary at or before the manifest's byte watermark. A writer may be
 * appending while we scan; the unfinished line belongs to the next pass, never this denominator. */
function completeLivePrefix(path: string, size: number): number {
  if (size === 0) return 0;
  const fd = openSync(path, "r");
  const chunk = Buffer.allocUnsafe(64 * 1024);
  try {
    let end = size;
    while (end > 0) {
      const start = Math.max(0, end - chunk.length);
      const bytes = readSync(fd, chunk, 0, end - start, start);
      if (bytes !== end - start) throw new Error("ledger-live-truncated-before-watermark");
      const newline = chunk.subarray(0, bytes).lastIndexOf(0x0a);
      if (newline >= 0) return start + newline + 1;
      end = start;
    }
    return 0;
  } finally { closeSync(fd); }
}

function relevant(row: Record<string, unknown>): boolean {
  return row.step === "worker.assignment" || row.step === "worker.attempt" || row.step === "verdict"
    || row.step === "implement.done";
}

function projectRow(row: Record<string, unknown>): Record<string, unknown> {
  if (row.step === "worker.assignment") {
    const assignment = object(row.worker_assignment);
    const selected = object(assignment?.selected);
    const requested = object(assignment?.requested);
    const receipt = object(row.benchmark_run);
    const work = object(receipt?.work);
    const stack = object(receipt?.stack);
    return {
      ts: row.ts, host: row.host, task_id: row.task_id, run_id: row.run_id, step: row.step,
      ...(typeof row.lane === "string" ? { lane: row.lane } : {}),
      worker_assignment: { id: assignment?.id, requested: { model: requested?.model },
        selected: { provider: selected?.provider, model: selected?.model } },
      benchmark_run: { work: { taskClass: work?.taskClass, ...(work?.shape !== undefined ? { shape: projectTaskShape(work.shape) } : {}) },
        stack: { harnessRevision: stack?.harnessRevision } },
    };
  }
  if (row.step === "implement.done") {
    // The checkpoint keeps only the canonical forecast shape; a damaged record is marked, not copied.
    const forecast = row.self_forecast === undefined ? undefined
      : readSelfForecastRecord(row.self_forecast) ?? { state: "record-invalid" };
    return { ts: row.ts, run_id: row.run_id, step: row.step, selection_assignment_id: row.selection_assignment_id,
      self_forecast: forecast };
  }
  return {
    ts: row.ts, run_id: row.run_id, step: row.step, selection_assignment_id: row.selection_assignment_id,
    success: row.success, served_model: row.served_model, billing_mode: row.billing_mode,
    total_cost_usd: row.total_cost_usd, provider: row.provider, notional_cost_usd: row.notional_cost_usd,
    evidence_action: row.evidence_action,
  };
}

async function scanSource(entry: ManifestEntry, precedingRotation: string | undefined, prior?: SourceRecord,
  onLiveWatermark?: () => void): Promise<SourceRecord> {
  const prefixBytes = entry.form === "live" ? completeLivePrefix(entry.path, entry.size) : entry.size;
  if (entry.form === "live") onLiveWatermark?.();
  const hashes = await sourceHashes(entry.path, entry.form === "live" ? prior?.size : undefined,
    entry.form === "live" ? prefixBytes : undefined);
  const appendOnly = entry.form === "live" && prior !== undefined && prefixBytes >= prior.size
    && hashes.prefix === prior.sha256 && prior.projection === SOURCE_PROJECTION;
  const rows: EvidenceRow[] = appendOnly ? [...prior.rows] : [];
  let malformedReason: string | undefined;
  let malformedRows = 0;
  let boundedTime = true;
  let minTimestamp: string | undefined;
  let maxTimestamp: string | undefined;
  const observeTimestamp = (value: unknown): void => {
    if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
      || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
      boundedTime = false;
      return;
    }
    if (minTimestamp === undefined || value < minTimestamp) minTimestamp = value;
    if (maxTimestamp === undefined || value > maxTimestamp) maxTimestamp = value;
  };
  let unread = 0;
  const sourceOptions = entry.form === "live"
    ? { afterRotation: precedingRotation, includeLive: true, ...(appendOnly ? { liveStartOffset: prior!.size } : {}) }
    : { afterRotation: precedingRotation, throughRotation: entry.name, includeLive: false };
  const sourceIO = entry.form === "live" ? {
    readdirSync, existsSync,
    createReadStream: (path: string, options?: { start?: number }) => createReadStream(path,
      path === entry.path ? { ...options, end: prefixBytes - 1 } : options),
  } : undefined;
  const noNewLiveLine = entry.form === "live" && (prefixBytes === 0
    || (appendOnly && prefixBytes === prior!.size));
  for await (const _row of noNewLiveLine ? [] : openLedgerUnion(dirname(entry.path), {
    ...sourceOptions,
    dedupe: false,
    onAcceptedRecord: (row, raw) => {
      observeTimestamp(row.ts);
      if (relevant(row)) rows.push({ fingerprint: fingerprintLedgerLine(raw), bytes: Buffer.byteLength(raw), row: projectRow(row) });
    },
    onMalformedRow: (finding) => {
      malformedRows += 1;
      observeTimestamp(finding.timestamp);
      malformedReason = finding.kind === "live-torn-tail" ? "ledger-live-torn-tail" : "ledger-source-malformed";
    },
    onUnreadArchive: () => { unread += 1; },
    onUnreadLive: () => { unread += 1; },
  }, sourceIO)) {
    void _row;
  }
  const after = statSync(entry.path);
  const stable = entry.form === "live"
    ? after.size >= prefixBytes && (await sourceHashes(entry.path, undefined, prefixBytes)).full === hashes.full
    : after.size === entry.size && after.mtimeMs === entry.mtimeMs
      && (await sourceHashes(entry.path)).full === hashes.full;
  if (unread > 0 || malformedReason || !stable) {
    const boundedFault = entry.form !== "live" && unread === 0 && stable && boundedTime
      && malformedReason === "ledger-source-malformed";
    throw sourceAuditError(unread > 0 ? entry.form === "live" ? "ledger-live-unreadable" : "ledger-source-unreadable"
      : malformedReason ?? "ledger-source-changed-during-scan", {
      sha256: stable ? hashes.full : undefined, malformedRows,
      minTimestamp: boundedFault && minTimestamp ? minTimestamp : null,
      maxTimestamp: boundedFault && maxTimestamp ? maxTimestamp : null,
    });
  }
  const source: SourceRecord = { name: entry.name, form: entry.form, size: prefixBytes, mtimeMs: entry.mtimeMs,
    sha256: hashes.full, rows, projection: SOURCE_PROJECTION };
  const segment = appendOnly || entry.form !== "live" && prior?.sha256 === hashes.full
    && prior.projection === SOURCE_PROJECTION ? sourceSegments.get(prior!) : undefined;
  if (segment) sourceSegments.set(source, segment);
  return source;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function observedString(value: unknown): string | null {
  const evidence = object(value);
  return evidence?.state === "observed" && typeof evidence.value === "string" && evidence.value.length > 0
    ? evidence.value : null;
}

/** A stratum value the snapshot may carry; anything else is `unavailable:value-not-bounded`. */
export const TASK_SHAPE_STRATUM_VALUE_RE = /^[A-Za-z0-9+._:()-]{1,160}$/;

/** One covariate's stratum: a bucket, a token, a `+`-joined enum set, or `unavailable:<reason>`. */
export function taskShapeStratumValue(evidence: unknown): string {
  const item = object(evidence);
  const observed = object(item?.value);
  const value = !item ? "unavailable:not-recorded-at-assignment"
    : item.state === "unavailable" ? `unavailable:${typeof item.reason === "string" ? item.reason : "reason-missing"}`
      : item.state !== "observed" ? "unavailable:shape-evidence-invalid"
        : typeof item.value === "string" ? item.value
          : Array.isArray(item.value) ? (item.value.length === 0 ? "(none)" : item.value.join("+"))
            : typeof observed?.bucket === "string" ? observed.bucket : "unavailable:shape-evidence-invalid";
  return TASK_SHAPE_STRATUM_VALUE_RE.test(value) ? value : "unavailable:value-not-bounded";
}

/** The checkpoint keeps only each covariate's stratum value, never the block's counts or lists. */
function projectTaskShape(shape: unknown): Record<string, string> {
  const block = object(shape);
  const known = block?.version === "task-shape-v1";
  return Object.fromEntries(TASK_SHAPE_DIMENSIONS.map((dimension) => [dimension,
    known ? taskShapeStratumValue(block[dimension]) : `unavailable:${block ? "task-shape-version-unknown" : "task-shape-invalid"}`]));
}

function taskShapeValues(row: Record<string, unknown>): Record<TaskShapeDimension, string> {
  const shape = object(object(object(row.benchmark_run)?.work)?.shape);
  return Object.fromEntries(TASK_SHAPE_DIMENSIONS.map((dimension) => [dimension,
    typeof shape?.[dimension] === "string" ? shape[dimension] : "unavailable:not-recorded-at-assignment"])) as Record<TaskShapeDimension, string>;
}

function blankTaskShape(denominator: number): TaskShapeStrata {
  return { version: TASK_SHAPE_STRATA_VERSION, strata: [], coverage: Object.fromEntries(TASK_SHAPE_DIMENSIONS.map((dimension) =>
    [dimension, { denominator, observed: 0, unavailable: 0 }])) as TaskShapeStrata["coverage"] };
}

function finiteCost(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** INVARIANT codex-is-never-free (W1-T14571): a call's comparison cost is its notional price, so a Codex call reads its
 * `notional_cost_usd`, never the billed 0 in `total_cost_usd`, and a Codex call with no notional figure is unpriced.
 * W1-T19435: a `worker.attempt` row names no provider, so the row's own `notional_cost_usd` is read first, as model-trial.ts
 * reads it; a provider test alone found every such Codex call unpriced. */
function callCost(call: Record<string, unknown> | undefined): number | null {
  return call ? finiteCost(call.notional_cost_usd) ?? finiteCost(notionalSpendUsd(call)) : null;
}

/** W1-T19435: how a stored snapshot's cohort rows priced their calls. A row whose sources did not change is carried from the
 * last snapshot, so a snapshot under another basis is dropped and every row is priced again; no ledger file is rescanned. */
export const COHORT_COST_BASIS = "notional-first-v1" as const;

/** W1-T13867: a snapshot carried past a pass that made no join of its own names the unavailable reason, rows and
 * total alike; an earlier pass's join was made at that pass's cutoff and is never reported as a later one's. */
function withoutJoin(snapshot: BenchmarkCohortSnapshot): BenchmarkCohortSnapshot {
  return { ...snapshot, cohorts: snapshot.cohorts.map((cohort) => ({ ...cohort, verifiedOutcome: NO_VERIFICATION_JOIN })),
    verifiedTaskOutcome: NO_VERIFICATION_JOIN };
}

/** A pass that stops before joining persists its carried snapshot without the earlier join it held. */
function dropJoin(checkpoint: Checkpoint): void {
  if (checkpoint.lastGood) checkpoint.lastGood = withoutJoin(checkpoint.lastGood);
}

function hasJoin(snapshot: BenchmarkCohortSnapshot | undefined): boolean {
  return snapshot !== undefined && (typeof snapshot.verifiedTaskOutcome !== "string"
    || snapshot.cohorts.some((cohort) => typeof cohort.verifiedOutcome !== "string"));
}

function emptySnapshot(reason: string, lastGood?: BenchmarkCohortSnapshot): BenchmarkCohortSnapshot {
  return lastGood ? { ...withoutJoin(lastGood), state: "unavailable", reason, lastGoodAt: lastGood.asOf ?? undefined } : {
    version: BENCHMARK_COHORT_VERSION, state: "unavailable", reason, asOf: null,
    sourceLineage: [], sourceRows: { assignments: 0, attempts: 0, terminals: 0,
      unmatchedAttempts: 0, unmatchedTerminals: 0, invalidAssignmentRows: 0,
      attemptRowsWithoutAssignmentId: 0, terminalRowsWithoutAssignmentId: 0,
      conflictingAssignments: 0, duplicateRows: 0 },
    cohorts: [], coverage: blankCoverage(0),
    verifiedTaskOutcome: "unavailable-no-github-verification-join", modelDrift: unavailableModelDrift(reason),
    selfForecastCalibration: unavailableSelfForecastCalibration(reason, null),
    taskShape: blankTaskShape(0), experimentEffect: "unavailable-no-randomized-allocation",
    pressure: { sourceBytes: 0, auditedSourceBytes: 0, derivedBytes: 0, snapshotGrowthBytes: null,
      sourceToDerivedRatio: null, evidenceBytesByDay: [], eventsPerAssignment: null, eventsPerRun: null,
      runsWithId: 0, dimensionCardinality: 0, rebuiltPartitions: 0, rebuildMs: 0 },
  };
}

function blankCoverage(denominator: number): Record<CoverageField, CohortFieldCoverage> {
  const field = (): CohortFieldCoverage => ({ denominator, observed: 0, noAttempt: 0, notRecorded: 0 });
  return {
    taskClass: field(), selectedModel: field(), harnessRevision: field(), workerCall: field(),
    servedModel: field(), billingMode: field(), cost: field(),
  };
}

function indexEvidence(sources: SourceRecord[]): {
  assignments: Map<string, Record<string, unknown>>;
  attempts: Map<string, Record<string, unknown>>;
  terminals: Map<string, Record<string, unknown>>;
  invalidAssignmentRows: number;
  attemptRowsWithoutAssignmentId: number;
  terminalRowsWithoutAssignmentId: number;
  conflictingAssignments: number;
  duplicateRows: number;
} {
  const fingerprints = new Set<string>();
  const assignments = new Map<string, Record<string, unknown>>();
  const attempts = new Map<string, Record<string, unknown>>();
  const terminals = new Map<string, Record<string, unknown>>();
  let duplicateRows = 0;
  let invalidAssignmentRows = 0;
  let attemptRowsWithoutAssignmentId = 0;
  let terminalRowsWithoutAssignmentId = 0;
  let conflictingAssignments = 0;
  for (const source of sources) for (const evidence of source.rows) {
    if (fingerprints.has(evidence.fingerprint)) { duplicateRows += 1; continue; }
    fingerprints.add(evidence.fingerprint);
    const row = evidence.row;
    if (row.step === "worker.assignment") {
      const id = object(row.worker_assignment)?.id;
      if (typeof id === "string" && id) {
        const prior = assignments.get(id);
        if (prior && JSON.stringify(prior) !== JSON.stringify(row)) conflictingAssignments += 1;
        assignments.set(id, row);
      } else invalidAssignmentRows += 1;
    } else if (row.step === "worker.attempt") {
      if (typeof row.selection_assignment_id === "string" && row.selection_assignment_id.length > 0) {
        if (row.evidence_action === "retract") attempts.delete(row.selection_assignment_id);
        else attempts.set(row.selection_assignment_id, row);
      } else attemptRowsWithoutAssignmentId += 1;
    } else if (row.step === "verdict") {
      if (typeof row.selection_assignment_id === "string" && row.selection_assignment_id.length > 0) {
        if (row.evidence_action === "retract") terminals.delete(row.selection_assignment_id);
        else terminals.set(row.selection_assignment_id, row);
      } else terminalRowsWithoutAssignmentId += 1;
    }
  }
  return { assignments, attempts, terminals, invalidAssignmentRows, attemptRowsWithoutAssignmentId,
    terminalRowsWithoutAssignmentId, conflictingAssignments, duplicateRows };
}

function dimensionsOf(row: Record<string, unknown>): BenchmarkCohort["dimensions"] {
  const assignment = object(row.worker_assignment);
  const selected = object(assignment?.selected);
  const receipt = object(row.benchmark_run);
  const work = object(receipt?.work);
  const stack = object(receipt?.stack);
  return {
    day: typeof row.ts === "string" && Number.isFinite(Date.parse(row.ts)) ? row.ts.slice(0, 10) : null,
    taskClass: observedString(work?.taskClass),
    provider: typeof selected?.provider === "string" ? selected.provider : null,
    model: typeof selected?.model === "string" ? selected.model : null,
    harnessRevision: observedString(stack?.harnessRevision),
  };
}

function affectedKeys(baseline: SourceRecord[], current: SourceRecord[]): Set<string> {
  const old = new Map(baseline.map((source) => [source.name, source]));
  const next = new Map(current.map((source) => [source.name, source]));
  const changedIds = new Set<string>();
  for (const name of new Set([...old.keys(), ...next.keys()])) {
    const before = old.get(name);
    const after = next.get(name);
    if (before?.sha256 === after?.sha256 && before?.form === after?.form) continue;
    for (const source of [before, after]) for (const evidence of source?.rows ?? []) {
      const row = evidence.row;
      const id = row.step === "worker.assignment" ? object(row.worker_assignment)?.id : row.selection_assignment_id;
      if (typeof id === "string") changedIds.add(id);
    }
  }
  const before = indexEvidence(baseline);
  const after = indexEvidence(current);
  const keys = new Set<string>();
  for (const id of changedIds) {
    if (JSON.stringify(before.assignments.get(id)) === JSON.stringify(after.assignments.get(id))
      && JSON.stringify(before.attempts.get(id)) === JSON.stringify(after.attempts.get(id))
      && JSON.stringify(before.terminals.get(id)) === JSON.stringify(after.terminals.get(id))) continue;
    for (const row of [before.assignments.get(id), after.assignments.get(id)]) {
      if (row) keys.add(JSON.stringify(dimensionsOf(row)));
    }
  }
  return keys;
}

function eligibleAssignmentIds(index: ReturnType<typeof indexEvidence>,
  faults: ReadonlyArray<Pick<SourceFault, "maxTimestamp" | "mtimeMs">>): Set<string> {
  const maxima = faults.map((fault) => fault.maxTimestamp);
  const cutoff = faults.length > 0 && maxima.every((value) => typeof value === "string")
    ? faults.reduce<string>((max, fault) => {
      const bound = new Date(fault.mtimeMs).toISOString();
      return [max, fault.maxTimestamp!, bound].sort().at(-1)!;
    }, "") : null;
  const eligible = new Set<string>();
  for (const [id, assignment] of index.assignments) {
    if (faults.length === 0) { eligible.add(id); continue; }
    const ts = assignment.ts;
    // UUIDv4 is minted at assignment time. A prior bounded source cannot hold a receipt for a
    // future random ID; unknown/legacy IDs and the fault's own UTC day are conservatively excluded.
    if (!cutoff || !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(id)
      || !canonicalTimestamp(ts) || ts.slice(0, 10) <= cutoff.slice(0, 10)) continue;
    const joined = [index.attempts.get(id), index.terminals.get(id)].filter((row) => row !== undefined);
    if (joined.some((row) => !canonicalTimestamp(row.ts) || row.ts <= cutoff)) continue;
    eligible.add(id);
  }
  return eligible;
}

type CohortAssignment = VerifiedAssignment & { cohortKey: string; lane: string | null; billedUsd: number | null;
  exposure: Omit<ModelExposure, "verified" | "cost"> };

function cohortAssignments(sources: SourceRecord[], faults: SourceFault[]): CohortAssignment[] {
  const index = indexEvidence(sources);
  const eligible = eligibleAssignmentIds(index, faults);
  const assignments: CohortAssignment[] = [];
  for (const [id, row] of index.assignments) {
    if (!eligible.has(id)) continue;
    const terminal = index.terminals.get(id);
    const attempt = index.attempts.get(id);
    const call = attempt ?? terminal;
    const sameRunCall = call?.run_id === row.run_id ? call : undefined;
    const dimensions = dimensionsOf(row);
    const billingMode = sameRunCall?.billing_mode;
    const servedModel = typeof sameRunCall?.served_model === "string" && sameRunCall.served_model ? sameRunCall.served_model : null;
    const requested = object(object(row.worker_assignment)?.requested)?.model;
    assignments.push({ assignmentId: id, cohortKey: JSON.stringify(dimensions),
      lane: typeof row.lane === "string" && row.lane ? row.lane : null,
      taskId: typeof row.task_id === "string" ? row.task_id : null,
      runId: typeof row.run_id === "string" ? row.run_id : null,
      assignedAt: typeof row.ts === "string" ? row.ts : null,
      taskClass: dimensions.taskClass, selectedModel: dimensions.model, servedModel,
      billingMode: billingMode === "api" || billingMode === "subscription" ? billingMode : null,
      costUsd: callCost(sameRunCall), billedUsd: finiteCost(sameRunCall?.total_cost_usd), attempted: !!sameRunCall,
      exposure: { at: canonicalTimestamp(row.ts) ? row.ts : null,
        fleet: typeof row.host === "string" && row.host ? row.host : null,
        harnessRevision: dimensions.harnessRevision, taskClass: dimensions.taskClass,
        requestedModel: typeof requested === "string" && requested ? requested : null,
        selectedModel: dimensions.model, servedModel,
        servedAt: canonicalTimestamp(sameRunCall?.ts) ? sameRunCall.ts : null } });
  }
  return assignments;
}

function caseFilesByTask(caseFiles: readonly TaskCaseFile[]): Map<unknown, TaskCaseFile[]> {
  const byTask = new Map<unknown, TaskCaseFile[]>();
  for (const file of caseFiles) byTask.set(file?.taskId, [...(byTask.get(file?.taskId) ?? []), file]);
  return byTask;
}

/** One assignment's own W1-T4608 disposition, joined alone against its task's case files: completed,
 * closed-unmerged-unadjudicated (a resolved non-completion), or unavailable with its reason — an open
 * PR is censored, never a failure. Drift and forecast calibration both read exactly this. */
function verifiedDisposition(assignment: CohortAssignment, byTask: Map<unknown, TaskCaseFile[]>,
  cutoff: string): ModelExposure["verified"] {
  const { coverage } = joinVerifiedTaskOutcomes([assignment], byTask.get(assignment.taskId) ?? [], cutoff);
  return coverage.completed > 0 ? { state: "resolved", completed: true }
    : coverage.reasons["closed-unmerged-unadjudicated"] ? { state: "resolved", completed: false }
      : { state: "unavailable", reason: coverage.censored > 0 ? "censored-open-at-cutoff" : Object.keys(coverage.reasons)[0]! };
}

/** Each assignment's own W1-T4608 disposition, joined one at a time against its task's case files so
 * the drift detector reads exactly the verification the cohort overlay reads, never a worker call. */
function driftExposures(assignments: CohortAssignment[], caseFiles: readonly TaskCaseFile[] | undefined,
  cutoff: string): ModelExposure[] {
  const byTask = caseFilesByTask(caseFiles ?? []);
  return assignments.map((assignment) => {
    const verified: ModelExposure["verified"] = caseFiles ? verifiedDisposition(assignment, byTask, cutoff)
      : { state: "unavailable", reason: "no-verified-outcome-join" };
    const cost: ModelExposure["cost"] = !assignment.attempted ? { state: "unavailable", reason: "no-attempt" }
      : assignment.costUsd === null || assignment.billingMode === null ? { state: "unavailable", reason: "cost-not-recorded" }
        : { state: "observed", billingMode: assignment.billingMode, usd: assignment.costUsd };
    return { ...assignment.exposure, verified, cost };
  });
}

/** Reliability bins for the calibration curve: tenths of probability. */
const SELF_FORECAST_CALIBRATION_BINS = 10;

/** W1-T4636: pair each `implement.done` self-forecast with its `selection_assignment_id`'s cohort
 * assignment (selected model, task class) and that assignment's verified outcome, then score them.
 * A present, absent or invalid forecast is fed to the scorer as-is — counted, never imputed as 0.5 —
 * and an outcome that is censored or unavailable is fed as null, so it is counted but never scored. */
function selfForecastCalibration(sources: SourceRecord[], assignments: CohortAssignment[],
  caseFiles: readonly TaskCaseFile[] | undefined, cutoff: string): SelfForecastCalibration {
  if (!caseFiles) return unavailableSelfForecastCalibration("no-verified-outcome-join", cutoff);
  const byId = new Map(assignments.map((assignment) => [assignment.assignmentId, assignment]));
  const byTask = caseFilesByTask(caseFiles);
  const tally = (bucket: Record<string, number>, reason: string): void => { bucket[reason] = (bucket[reason] ?? 0) + 1; };
  const unpaired: Record<string, number> = {};
  const fingerprints = new Set<string>();
  const implementRows = new Map<string, Record<string, unknown>>();
  for (const source of sources) for (const evidence of source.rows) {
    if (evidence.row.step !== "implement.done" || fingerprints.has(evidence.fingerprint)) continue;
    fingerprints.add(evidence.fingerprint);
    const id = evidence.row.selection_assignment_id;
    if (typeof id === "string" && id.length > 0) implementRows.set(id, evidence.row);
    else tally(unpaired, "implement-row-without-assignment-id");
  }
  const forecasts = { present: 0, absent: 0, invalid: 0 };
  const outcomes = { completed: 0, notCompleted: 0, excluded: {} as Record<string, number> };
  const pairs: SelfForecastPair[] = [];
  for (const [id, row] of implementRows) {
    const assignment = byId.get(id);
    const forecast = readSelfForecastRecord(row.self_forecast);
    if (assignment === undefined) { tally(unpaired, "assignment-not-in-cohort"); continue; }
    if (forecast === null) { tally(unpaired, row.self_forecast === undefined ? "forecast-not-recorded" : "forecast-record-invalid"); continue; }
    forecasts[forecast.state] += 1;
    const verified = verifiedDisposition(assignment, byTask, cutoff);
    if (verified.state === "unavailable") tally(outcomes.excluded, verified.reason);
    else if (verified.completed) outcomes.completed += 1;
    else outcomes.notCompleted += 1;
    pairs.push({ model: assignment.selectedModel, taskClass: assignment.taskClass, forecast,
      verifiedOutcome: verified.state === "unavailable" ? null : verified.completed ? 1 : 0 });
  }
  const score = scoreSelfForecasts(pairs, { bins: SELF_FORECAST_CALIBRATION_BINS });
  return { version: SELF_FORECAST_CALIBRATION_VERSION, state: score.state,
    reason: score.state === "observed" ? null : "no-scored-pair", asOf: cutoff,
    claim: "descriptive-not-causal", routingInput: "never",
    coverage: { paired: pairs.length, forecasts, outcomes, unpaired }, score };
}

/** W1-T13867: give every cohort row its BUILD calls' verified outcomes (W1-T14988), joined one assignment at a time
 * against its task's case files at `cutoff`; every other call is counted by lane in `nonBuildCalls`. Without case files
 * every row names the join's unavailable reason, never a guessed outcome. */
function withCohortOutcomes(cohorts: readonly Omit<BenchmarkCohort, "verifiedOutcome">[], assignments: CohortAssignment[],
  caseFiles: readonly TaskCaseFile[] | undefined, cutoff: string): BenchmarkCohort[] {
  if (!caseFiles) return cohorts.map((cohort) => ({ ...cohort, verifiedOutcome: NO_VERIFICATION_JOIN }));
  const byTask = caseFilesByTask(caseFiles);
  const tallies = new Map<string, CohortVerifiedOutcome>();
  for (const assignment of assignments) {
    // An assignment that never reached a worker call is not a call, so no row counts it.
    if (!assignment.attempted) continue;
    const tally = tallies.get(assignment.cohortKey) ?? noOutcomes();
    tallies.set(assignment.cohortKey, tally);
    // W1-T14988: a judge, draft or review call has no build to complete; it is counted by lane, never joined.
    if (assignment.lane !== null && assignment.lane !== BUILD_LANE) {
      const calls = tally.nonBuildCalls ??= {};
      calls[assignment.lane] = (calls[assignment.lane] ?? 0) + 1;
      continue;
    }
    const { coverage } = joinVerifiedTaskOutcomes([assignment], byTask.get(assignment.taskId) ?? [], cutoff);
    tally.assignments += coverage.assignments;
    tally.completed += coverage.completed;
    tally.endedWithoutCompletion += coverage.endedWithoutCompletion;
    tally.censored += coverage.censored;
    tally.unavailable += coverage.unavailable;
    // The same rule the cohort's own totals use: billed money for an api call, the comparison price for a subscription call.
    const price = assignment.billingMode === "api" ? assignment.billedUsd
      : assignment.billingMode === "subscription" ? assignment.costUsd : null;
    if (price !== null) {
      tally.cost[assignment.billingMode === "api" ? "apiCostUsd" : "subscriptionNotionalUsd"] += price;
      tally.cost.pricedCalls += 1;
      tally.cost.pricedCompleted += coverage.completed;
    }
    for (const [reason, count] of Object.entries(coverage.reasons)) tally.reasons[reason] = (tally.reasons[reason] ?? 0) + count;
    // The join censors only a call whose PR is open at the cutoff; the row names that reason too.
    if (coverage.censored > 0) tally.reasons["open-at-cutoff"] = (tally.reasons["open-at-cutoff"] ?? 0) + coverage.censored;
  }
  return cohorts.map((cohort) => ({ ...cohort, verifiedOutcome: tallies.get(JSON.stringify(cohort.dimensions))
    ?? noOutcomes() }));
}

function withVerifiedOutcome(snapshot: BenchmarkCohortSnapshot, sources: SourceRecord[], faults: SourceFault[],
  caseFiles: readonly TaskCaseFile[] | undefined, cutoff: string): BenchmarkCohortSnapshot {
  // W1-T13867: a cached pass reports what a fresh pass with the same case files and cutoff reports, rows and totals
  // alike (buildSnapshot computes these same fields the same way). Without case files it names the unavailable
  // reason: an earlier pass's join was made at that pass's cutoff, and is never reported as this one's.
  const assignments = cohortAssignments(sources, faults);
  return { ...snapshot, cohorts: withCohortOutcomes(snapshot.cohorts, assignments, caseFiles, cutoff),
    verifiedTaskOutcome: caseFiles ? joinVerifiedTaskOutcomes(assignments, caseFiles, cutoff) : NO_VERIFICATION_JOIN,
    modelDrift: deriveModelDrift(driftExposures(assignments, caseFiles, cutoff), cutoff),
    selfForecastCalibration: selfForecastCalibration(sources, assignments, caseFiles, cutoff) };
}

function canonicalTimestamp(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

/** A source repair can release clean rows previously excluded by a fault, even if those clean
 * source hashes did not change. Such partitions are dirty despite no changed assignment bytes. */
function eligibilityChangeKeys(baseline: SourceRecord[], current: SourceRecord[],
  beforeFaults: ReadonlyArray<Pick<SourceFault, "maxTimestamp" | "mtimeMs">>,
  afterFaults: ReadonlyArray<Pick<SourceFault, "maxTimestamp" | "mtimeMs">>): Set<string> {
  const before = indexEvidence(baseline);
  const after = indexEvidence(current);
  const beforeEligible = eligibleAssignmentIds(before, beforeFaults);
  const afterEligible = eligibleAssignmentIds(after, afterFaults);
  const keys = new Set<string>();
  for (const id of new Set([...before.assignments.keys(), ...after.assignments.keys()])) {
    if (beforeEligible.has(id) === afterEligible.has(id)) continue;
    for (const row of [before.assignments.get(id), after.assignments.get(id)]) {
      if (row) keys.add(JSON.stringify(dimensionsOf(row)));
    }
  }
  return keys;
}

function deriveSnapshot(
  sources: SourceRecord[], asOf: string, auditedSourceBytes: number, prior?: BenchmarkCohortSnapshot,
  dirtyKeys?: Set<string>, liveWatermark?: { prefixBytes: number; tailPendingBytes: number },
  faults: SourceFault[] = [], caseFiles?: readonly TaskCaseFile[], verificationCutoff: string = asOf,
): BenchmarkCohortSnapshot {
  const started = systemClock.now();
  const { assignments, attempts, terminals, invalidAssignmentRows, attemptRowsWithoutAssignmentId,
    terminalRowsWithoutAssignmentId, conflictingAssignments, duplicateRows } = indexEvidence(sources);
  const eligible = eligibleAssignmentIds({ assignments, attempts, terminals, invalidAssignmentRows,
    attemptRowsWithoutAssignmentId, terminalRowsWithoutAssignmentId, conflictingAssignments, duplicateRows }, faults);
  const fingerprints = new Set<string>();
  const evidenceBytesByDay = new Map<string, number>();
  const runs = new Map<string, number>();
  for (const source of sources) for (const evidence of source.rows) {
    if (fingerprints.has(evidence.fingerprint)) continue;
    fingerprints.add(evidence.fingerprint);
    const day = typeof evidence.row.ts === "string" && Number.isFinite(Date.parse(evidence.row.ts))
      ? evidence.row.ts.slice(0, 10) : "unavailable";
    evidenceBytesByDay.set(day, (evidenceBytesByDay.get(day) ?? 0) + evidence.bytes);
    const runId = evidence.row.run_id;
    if (typeof runId === "string" && runId.length > 0) runs.set(runId, (runs.get(runId) ?? 0) + 1);
  }
  const groups = new Map<string, Omit<BenchmarkCohort, "verifiedOutcome">>();
  if (prior && dirtyKeys) for (const cohort of prior.cohorts) {
    const key = JSON.stringify(cohort.dimensions);
    if (!dirtyKeys.has(key)) groups.set(key, cohort);
  }
  const coverage = blankCoverage(eligible.size);
  const taskShape = blankTaskShape(eligible.size);
  const strata = new Map<string, TaskShapeStratum>();
  for (const [id, row] of assignments) {
    if (!eligible.has(id)) continue;
    const dimensions = dimensionsOf(row);
    const shapeCall = attempts.get(id) ?? terminals.get(id);
    for (const [dimension, value] of Object.entries(taskShapeValues(row)) as [TaskShapeDimension, string][]) {
      taskShape.coverage[dimension][value.startsWith("unavailable:") ? "unavailable" : "observed"] += 1;
      const stratumKey = JSON.stringify([dimension, value, dimensions.model]);
      const stratum = strata.get(stratumKey) ?? { dimension, value, model: dimensions.model, assignments: 0,
        joinedAttempts: 0, workerCallSuccess: 0, workerCallFailure: 0 };
      stratum.assignments += 1;
      if (attempts.has(id)) stratum.joinedAttempts += 1;
      if (shapeCall?.success === true) stratum.workerCallSuccess += 1;
      if (shapeCall?.success === false) stratum.workerCallFailure += 1;
      strata.set(stratumKey, stratum);
    }
    for (const [field, observed] of [
      ["taskClass", dimensions.taskClass !== null],
      ["selectedModel", dimensions.model !== null],
      ["harnessRevision", dimensions.harnessRevision !== null],
    ] as const) {
      if (observed) coverage[field].observed += 1;
      else coverage[field].notRecorded += 1;
    }
    const key = JSON.stringify(dimensions);
    const attempt = attempts.get(id);
    const terminal = terminals.get(id);
    const call = attempt ?? terminal;
    if (prior && dirtyKeys && !dirtyKeys.has(key)) {
      for (const [field, observed] of [
        ["workerCall", typeof call?.success === "boolean"],
        ["servedModel", typeof call?.served_model === "string" && call.served_model.length > 0],
        ["billingMode", call?.billing_mode === "api" || call?.billing_mode === "subscription"],
        ["cost", callCost(call) !== null],
      ] as const) {
        if (!call) coverage[field].noAttempt += 1;
        else if (observed) coverage[field].observed += 1;
        else coverage[field].notRecorded += 1;
      }
      continue;
    }
    const group = groups.get(key) ?? {
      dimensions, assignments: 0, joinedAttempts: 0, joinedTerminals: 0, workerCallSuccess: 0, workerCallFailure: 0,
      servedModelObserved: 0, apiCostUsd: 0, subscriptionNotionalUsd: 0,
    };
    group.assignments += 1;
    if (attempt) group.joinedAttempts += 1;
    if (terminal) group.joinedTerminals += 1;
    if (call) {
      if (call.success === true) group.workerCallSuccess += 1;
      if (call.success === false) group.workerCallFailure += 1;
      if (typeof call.served_model === "string" && call.served_model.length > 0) group.servedModelObserved += 1;
      // An api figure is billed money, so it never takes a notional value.
      const billed = finiteCost(call.total_cost_usd);
      const notional = callCost(call);
      if (billed !== null && call.billing_mode === "api") group.apiCostUsd += billed;
      if (notional !== null && call.billing_mode === "subscription") group.subscriptionNotionalUsd += notional;
      for (const [field, observed] of [
        ["workerCall", typeof call.success === "boolean"],
        ["servedModel", typeof call.served_model === "string" && call.served_model.length > 0],
        ["billingMode", call.billing_mode === "api" || call.billing_mode === "subscription"],
        ["cost", notional !== null],
      ] as const) {
        if (observed) coverage[field].observed += 1;
        else coverage[field].notRecorded += 1;
      }
    } else {
      for (const field of ["workerCall", "servedModel", "billingMode", "cost"] as const) coverage[field].noAttempt += 1;
    }
    groups.set(key, group);
  }
  const cohorts = [...groups.values()].sort((a, b) => JSON.stringify(a.dimensions).localeCompare(JSON.stringify(b.dimensions)));
  const joined = cohortAssignments(sources, faults);
  const snapshot: BenchmarkCohortSnapshot = {
    version: BENCHMARK_COHORT_VERSION, state: faults.length > 0 ? "observed-partial" : "observed", asOf,
    sourceLineage: sources.map(({ name, form, sha256, size }) => ({ name, form, sha256, bytes: size })),
    ...(faults.length > 0 ? { quarantine: {
      sources: faults.map(({ name, form, mtimeMs, sha256, malformedRows, minTimestamp, maxTimestamp, reason }) => ({
        name, form, mtimeMs, sha256: sha256 ?? null, malformedRows: malformedRows ?? 0,
        minTimestamp: minTimestamp ?? null, maxTimestamp: maxTimestamp ?? null, reason,
      })),
      excludedAssignments: assignments.size - eligible.size,
      unjoinableCleanRows: [...attempts.keys(), ...terminals.keys()].filter((id) => !eligible.has(id)).length,
    } } : {}),
    ...(liveWatermark ? { liveWatermark } : {}),
    sourceRows: { assignments: assignments.size, attempts: attempts.size, terminals: terminals.size,
      unmatchedAttempts: [...attempts.keys()].filter((id) => !assignments.has(id)).length,
      unmatchedTerminals: [...terminals.keys()].filter((id) => !assignments.has(id)).length,
      invalidAssignmentRows, attemptRowsWithoutAssignmentId, terminalRowsWithoutAssignmentId,
      conflictingAssignments, duplicateRows },
    cohorts: withCohortOutcomes(cohorts, joined, caseFiles, verificationCutoff),
    costBasis: COHORT_COST_BASIS,
    coverage,
    verifiedTaskOutcome: caseFiles ? joinVerifiedTaskOutcomes(joined, caseFiles, verificationCutoff) : "unavailable-no-github-verification-join",
    modelDrift: deriveModelDrift(driftExposures(joined, caseFiles, verificationCutoff), verificationCutoff),
    selfForecastCalibration: selfForecastCalibration(sources, joined, caseFiles, verificationCutoff),
    taskShape: { ...taskShape, strata: [...strata.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, stratum]) => stratum) },
    experimentEffect: "unavailable-no-randomized-allocation",
    pressure: { sourceBytes: sources.reduce((sum, source) => sum + source.size, 0), auditedSourceBytes,
      derivedBytes: 0, snapshotGrowthBytes: prior ? 0 : null, sourceToDerivedRatio: null,
      evidenceBytesByDay: [...evidenceBytesByDay].sort(([a], [b]) => a.localeCompare(b)).map(([day, bytes]) => ({ day, bytes })),
      eventsPerAssignment: assignments.size > 0 ? (assignments.size + attempts.size + terminals.size) / assignments.size : null,
      eventsPerRun: runs.size > 0 ? [...runs.values()].reduce((sum, count) => sum + count, 0) / runs.size : null,
      runsWithId: runs.size, dimensionCardinality: cohorts.length,
      rebuiltPartitions: prior && dirtyKeys ? dirtyKeys.size : cohorts.length,
      rebuildMs: systemClock.now() - started },
  };
  snapshot.pressure.derivedBytes = Buffer.byteLength(JSON.stringify(snapshot));
  snapshot.pressure.snapshotGrowthBytes = prior ? snapshot.pressure.derivedBytes - prior.pressure.derivedBytes : null;
  snapshot.pressure.sourceToDerivedRatio = snapshot.pressure.derivedBytes > 0
    ? snapshot.pressure.sourceBytes / snapshot.pressure.derivedBytes : null;
  snapshot.pressure.derivedBytes = Buffer.byteLength(JSON.stringify(snapshot));
  return snapshot;
}

/** W1-T14727: every changed source in one pass by default (no count decides how many); `maxSources` is a test
 * seam only. A failed projection never changes daemon work. */
export async function runBenchmarkCohortPass(
  stateDir: string,
  opts: { maxSources?: number; nowIso?: string; onLiveWatermark?: () => void;
    onBeforeLivePrefixVerify?: () => void; onBeforeLiveCacheVerify?: () => void; caseFiles?: TaskCaseFile[];
    caseFilesFromState?: boolean; verificationCutoff?: string } = {},
): Promise<BenchmarkCohortPassResult> {
  const io: CheckpointIO = { checkpointReadBytes: 0, checkpointWrittenBytes: 0 };
  // W1-T14539: every writer joins the same daily snapshot, so no pass erases a join another pass made.
  const state = opts.caseFiles === undefined && opts.caseFilesFromState ? readStateCaseFiles(stateDir) : undefined;
  const caseFiles = opts.caseFiles ?? (state && "files" in state ? state.files : undefined);
  // W1-T14601: a state snapshot is judged at the time it describes, not at this pass's time; an explicit
  // caseFiles argument keeps the pass time.
  const verificationCutoff = opts.caseFiles === undefined && state && "files" in state ? state.cutoff : undefined;
  const result = await cohortPass(stateDir, { ...opts, caseFiles, verificationCutoff }, io);
  return { ...result, ...io, ...(state ? { caseFileJoin: "files" in state ? "joined" as const : state.reason } : {}) };
}

/** W1-T14539: the case-file snapshot the daily Field Trials refresh writes beside the ledger. */
export function stateCaseFileSnapshotPath(stateDir: string): string {
  return join(stateDir, "field-trials", "case-files-latest.json");
}

/** Reads a `task-case-file-v1` snapshot of any size (W1-T14602); throws ENOENT/EACCES/EPERM or a named TypeError. */
export function loadCaseFileSnapshot(caseFilePath: string, beforeRead?: () => void): TaskCaseFile[] {
  const fd = openSync(caseFilePath, "r");
  let text: string;
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw new TypeError("case-file-snapshot-not-a-file");
    beforeRead?.();
    const bytes = Buffer.allocUnsafe(before.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const read = readSync(fd, bytes, used, bytes.length - used, null);
      if (read === 0) break;
      used += read;
    }
    const after = fstatSync(fd);
    if (used !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      throw new TypeError("case-file-snapshot-changed-during-read");
    }
    text = bytes.subarray(0, used).toString("utf8");
  } finally { closeSync(fd); }
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed) || parsed.some((file) => {
    const value = object(file);
    return value === undefined || value.version !== "task-case-file-v1"
      || typeof value.taskId !== "string" || typeof value.asOf !== "string";
  })) {
    throw new TypeError("case-file-snapshot-invalid");
  }
  return parsed as TaskCaseFile[];
}

/** The state snapshot, or the reason the pass runs without it. A bad snapshot never fails the pass. */
export function readStateCaseFiles(stateDir: string):
  { files: TaskCaseFile[]; cutoff: string } | { reason: Exclude<CaseFileJoin, "joined"> } {
  let files: TaskCaseFile[];
  try {
    files = loadCaseFileSnapshot(stateCaseFileSnapshotPath(stateDir));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return { reason: "absent" };
    if (code === "EACCES" || code === "EPERM" || code === "EISDIR"
      || (error instanceof TypeError && (error.message === "case-file-snapshot-not-a-file"
        || error.message === "case-file-snapshot-changed-during-read"))) return { reason: "unreadable" };
    return { reason: "invalid" };
  }
  const cutoff = snapshotCutoff(files);
  return typeof cutoff === "string" ? { files, cutoff } : cutoff;
}

/** W1-T14601: the time a snapshot describes, its latest asOf, when every file lies within the join's freshness
 * bound of it; otherwise the reason no single time can judge the snapshot. */
function snapshotCutoff(files: readonly TaskCaseFile[]): string | { reason: "empty" | "as-of-spread" } {
  if (files.length === 0) return { reason: "empty" };
  let latest = -Infinity; let earliest = Infinity; let latestIso = "";
  for (const file of files) {
    const at = canonicalTimestamp(file.asOf) ? Date.parse(file.asOf) : NaN;
    if (!Number.isFinite(at)) return { reason: "as-of-spread" };
    if (at > latest) { latest = at; latestIso = file.asOf; }
    if (at < earliest) earliest = at;
  }
  return latest - earliest > CASE_FILE_FRESHNESS_MS ? { reason: "as-of-spread" } : latestIso;
}

async function cohortPass(stateDir: string, opts: NonNullable<Parameters<typeof runBenchmarkCohortPass>[1]>,
  io: CheckpointIO): Promise<BenchmarkCohortPassResult> {
  const maxSources = opts.maxSources;
  if (maxSources !== undefined && (!Number.isInteger(maxSources) || maxSources < 1)) {
    throw new TypeError("maxSources must be a positive integer");
  }
  const readIdentity: { identity: string | null } = { identity: null };
  const checkpoint = readCheckpoint(stateDir, io, readIdentity);
  // A pass that stops before joining leaves no earlier join on disk; the rewrite yields to a newer index.
  const unjoinOnDisk = (): number | undefined => hasJoin(checkpoint.lastGood)
    ? writeCheckpoint(stateDir, { ...checkpoint, lastGood: withoutJoin(checkpoint.lastGood!) }, io, readIdentity) : undefined;
  const bytesOf = (checkpointBytes: number | undefined) => checkpointBytes === undefined ? {} : { checkpointBytes };
  let current: ManifestEntry[];
  try { current = manifest(stateDir); }
  catch {
    // An unreadable ledger directory is not an observed empty cohort; preserve the last good snapshot.
    return { state: "unavailable", snapshot: emptySnapshot("ledger-source-unreadable", checkpoint.lastGood), scannedSources: 0, pendingSources: 0 };
  }
  if (current.length === 0) return { state: "unavailable", snapshot: emptySnapshot("ledger-source-missing", checkpoint.lastGood),
    scannedSources: 0, pendingSources: 0, ...bytesOf(unjoinOnDisk()) };
  const known = new Map(checkpoint.sources.map((source) => [source.name, source]));
  const faults = new Map((checkpoint.sourceFaults ?? []).map((fault) => [fault.name, fault]));
  const changed = current.filter((entry) => {
    const prior = known.get(entry.name);
    if (prior) return prior.size !== entry.size || prior.mtimeMs !== entry.mtimeMs || prior.form !== entry.form
      || prior.projection !== SOURCE_PROJECTION;
    const fault = faults.get(entry.name);
    return !fault || !fault.audited || fault.size !== entry.size || fault.mtimeMs !== entry.mtimeMs || fault.form !== entry.form;
  });
  const cachedLive = current.find((entry) => entry.form === "live" && !changed.includes(entry));
  const cachedPrefix = cachedLive ? known.get(cachedLive.name) : undefined;
  if (cachedLive && cachedPrefix) {
    // Equal size/mtime is not proof of equal bytes, even while recovering a
    // refused rewrite. Verify only the previously audited live prefix before
    // reusing its projection; immutable archives are not rescanned here.
    try {
      opts.onBeforeLiveCacheVerify?.();
      if ((await sourceHashes(cachedLive.path, undefined, cachedPrefix.size)).full !== cachedPrefix.sha256)
        changed.push(cachedLive);
      // A zero-byte prefix performs no stream read; verify its source still
      // exists and is a file instead of turning missing evidence into zero.
      if (!statSync(cachedLive.path).isFile()) throw new Error("ledger-live-not-a-file");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      const reason = code === "ENOENT" ? "ledger-live-missing-before-scan"
        : code === "EACCES" || code === "EPERM" ? "ledger-live-denied-before-scan"
        : error instanceof Error && error.message === "ledger-live-not-a-file" ? "ledger-live-invalid-before-scan"
        : "ledger-live-unreadable-before-scan";
      return { state: "unavailable", snapshot: emptySnapshot(reason, checkpoint.lastGood),
        scannedSources: 0, pendingSources: 1, ...bytesOf(unjoinOnDisk()) };
    }
  }
  if (changed.length === 0 && checkpoint.lastGood && !checkpoint.baselineSources
    && checkpoint.sources.length + faults.size === current.length) {
    const cached = faults.size > 0 && checkpoint.lastGood.cohorts.length === 0
      ? { ...checkpoint.lastGood, state: "unavailable" as const } : checkpoint.lastGood;
    const snapshot = withVerifiedOutcome(cached, checkpoint.sources, [...faults.values()], opts.caseFiles,
      opts.verificationCutoff ?? opts.nowIso ?? systemClock.iso());
    // W1-T13867: the index left on disk holds the rows this pass reports, as a fresh pass's would.
    const overlay = { cohorts: snapshot.cohorts, verifiedTaskOutcome: snapshot.verifiedTaskOutcome,
      modelDrift: snapshot.modelDrift, selfForecastCalibration: snapshot.selfForecastCalibration };
    const lastGood = checkpoint.lastGood;
    // Only a change in the rows or the totals is written, so a repeated pass at a later cutoff stays a read.
    const checkpointBytes = JSON.stringify([overlay.cohorts, overlay.verifiedTaskOutcome])
      === JSON.stringify([lastGood.cohorts, lastGood.verifiedTaskOutcome]) ? undefined
      : writeCheckpoint(stateDir, { ...checkpoint, lastGood: { ...lastGood, ...overlay } }, io, readIdentity);
    return { state: faults.size === 0 ? "complete" : lastGood.cohorts.length > 0 ? "quarantined" : "unavailable",
      snapshot, scannedSources: 0, pendingSources: 0, ...bytesOf(checkpointBytes) };
  }
  if (!checkpoint.baselineSources && checkpoint.sources.length > 0
    && (checkpoint.lastGood || checkpoint.sources.some((source) => !current.some((entry) => entry.name === source.name)))) {
    checkpoint.baselineSources = checkpoint.sources;
  }
  let scannedSources = 0;
  let auditedSourceBytes = 0;
  const scannedNames = new Set<string>();
  for (const entry of maxSources === undefined ? changed : changed.slice(0, maxSources)) {
    const rotations = current.filter((candidate) => candidate.form !== "live");
    const index = rotations.findIndex((candidate) => candidate.name === entry.name);
    const precedingRotation = entry.form === "live" ? rotations.at(-1)?.name : rotations[index - 1]?.name;
    try {
      known.set(entry.name, await scanSource(entry, precedingRotation, known.get(entry.name), opts.onLiveWatermark));
      scannedNames.add(entry.name);
      faults.delete(entry.name);
      scannedSources += 1;
      auditedSourceBytes += entry.size;
    } catch (error) {
      known.delete(entry.name);
      const evidence = isSourceAuditFault(error) ? error.evidence : undefined;
      faults.set(entry.name, { name: entry.name, form: entry.form, size: entry.size,
        mtimeMs: entry.mtimeMs, reason: String((error as Error)?.message ?? error), audited: true,
        ...(evidence ?? {}) });
    }
  }
  checkpoint.sources = current.flatMap((entry) => { const source = known.get(entry.name); return source ? [source] : []; });
  checkpoint.sourceFaults = current.flatMap((entry) => { const fault = faults.get(entry.name); return fault ? [fault] : []; });
  const pendingSources = current.filter((entry) => {
    const source = known.get(entry.name);
    if (source) return entry.form === "live" && scannedNames.has(entry.name) ? false
      : source.size !== entry.size || source.mtimeMs !== entry.mtimeMs || source.form !== entry.form;
    const fault = faults.get(entry.name);
    return !fault || !fault.audited || fault.size !== entry.size || fault.mtimeMs !== entry.mtimeMs || fault.form !== entry.form;
  }).length;
  if (pendingSources > 0) {
    dropJoin(checkpoint);
    const checkpointBytes = writeCheckpoint(stateDir, checkpoint, io);
    return { state: "partial", snapshot: emptySnapshot("scan-incomplete", checkpoint.lastGood), scannedSources, pendingSources, checkpointBytes };
  }
  const live = checkpoint.sources.find((source) => source.form === "live");
  const liveManifest = current.find((entry) => entry.form === "live");
  let tailPendingBytes = 0;
  if (live && liveManifest) {
    try {
      opts.onBeforeLivePrefixVerify?.();
      const size = statSync(liveManifest.path).size;
      if (size < live.size || (await sourceHashes(liveManifest.path, undefined, live.size)).full !== live.sha256)
        throw new Error("ledger-live-changed-after-scan");
      tailPendingBytes = size - live.size;
    } catch (error) {
      const reason = error instanceof Error && error.message === "ledger-live-changed-after-scan"
        ? "ledger-live-changed-after-scan" : "ledger-live-unreadable-after-scan";
      dropJoin(checkpoint);
      const checkpointBytes = writeCheckpoint(stateDir, checkpoint, io);
      return { state: "partial", snapshot: emptySnapshot(reason, checkpoint.lastGood),
        scannedSources, pendingSources: 1, checkpointBytes };
    }
  }
  if (checkpoint.baselineSources) {
    const successorFingerprints = new Set(checkpoint.sources.flatMap((source) => source.rows.map((row) => row.fingerprint)));
    if (checkpoint.sourceFaults.length === 0
      && checkpoint.baselineSources.some((source) => source.rows.some((row) => !successorFingerprints.has(row.fingerprint)))) {
      dropJoin(checkpoint);
      const checkpointBytes = writeCheckpoint(stateDir, checkpoint, io);
      return { state: "unavailable", snapshot: emptySnapshot("retired-source-evidence-not-reconciled", checkpoint.lastGood),
        scannedSources, pendingSources: 0, checkpointBytes };
    }
  }
  const dirtyKeys = checkpoint.baselineSources ? affectedKeys(checkpoint.baselineSources, checkpoint.sources) : undefined;
  if (dirtyKeys && checkpoint.lastGood?.quarantine) {
    for (const key of eligibilityChangeKeys(checkpoint.baselineSources!, checkpoint.sources,
      checkpoint.lastGood.quarantine.sources, checkpoint.sourceFaults)) dirtyKeys.add(key);
  }
  const prior = checkpoint.sourceFaults.length > 0 && checkpoint.lastGood !== undefined
    && checkpoint.lastGood.quarantine === undefined
    ? undefined : checkpoint.lastGood;
  const passAsOf = opts.nowIso ?? systemClock.iso();
  const snapshot = deriveSnapshot(checkpoint.sources, passAsOf, auditedSourceBytes,
    prior, prior ? dirtyKeys : undefined, live ? { prefixBytes: live.size, tailPendingBytes } : undefined,
    checkpoint.sourceFaults, opts.caseFiles, opts.verificationCutoff ?? passAsOf);
  if (checkpoint.sourceFaults.length > 0 && snapshot.cohorts.length === 0) {
    snapshot.reason = checkpoint.sourceFaults[0].reason;
    if (checkpoint.lastGood?.asOf) snapshot.lastGoodAt = checkpoint.lastGood.asOf;
  }
  if (snapshot.sourceRows.conflictingAssignments > 0) {
    dropJoin(checkpoint);
    const checkpointBytes = writeCheckpoint(stateDir, checkpoint, io);
    return { state: "unavailable", snapshot: emptySnapshot("conflicting-assignment-ids", checkpoint.lastGood),
      scannedSources, pendingSources: 0, checkpointBytes };
  }
  checkpoint.lastGood = snapshot.state === "observed-partial" && snapshot.cohorts.length === 0
    ? { ...snapshot } : snapshot;
  if (checkpoint.sourceFaults.length > 0 && snapshot.cohorts.length === 0) snapshot.state = "unavailable";
  delete checkpoint.baselineSources;
  const checkpointBytes = writeCheckpoint(stateDir, checkpoint, io);
  return { state: checkpoint.sourceFaults.length === 0 ? "complete"
    : snapshot.cohorts.length > 0 ? "quarantined" : "unavailable",
    snapshot, scannedSources, pendingSources: 0, tailPendingBytes, checkpointBytes };
}

export interface BenchmarkCohortCadenceDeps {
  stateDir: () => string;
  clock?: Clock;
  run?: (stateDir: string) => Promise<BenchmarkCohortPassResult>;
}

export interface BenchmarkCohortCadence {
  checkBenchmarkCohort: () => boolean;
  runBenchmarkCohortPass: () => Promise<BenchmarkCohortPassResult>;
}

type BenchmarkCohortInputs = {
  config: string;
  sealed: string;
  live: { ino: number; size: number } | null;
  /** W1-T14539: the case-file snapshot's identity, so a new daily snapshot makes a pass due. */
  caseFiles: string;
};

function benchmarkCohortInputs(stateDir: string): BenchmarkCohortInputs | { error: string } {
  try {
    const live = statSync(ledgerLivePath(stateDir), { throwIfNoEntry: false });
    const rotations = ledgerRotationEntries(readdirSync(stateDir), stateDir).map((entry) => {
      const stat = statSync(entry.path);
      return [basename(entry.path), stat.size, stat.mtimeMs];
    });
    const cases = statSync(stateCaseFileSnapshotPath(stateDir), { throwIfNoEntry: false });
    return { config: JSON.stringify([BENCHMARK_COHORT_VERSION, stateDir]),
      sealed: JSON.stringify(rotations), live: live ? { ino: live.ino, size: live.size } : null,
      caseFiles: JSON.stringify(cases ? [cases.ino, cases.size, cases.mtimeMs] : null) };
  } catch (error) {
    return { error: String((error as Error)?.message ?? error) };
  }
}

/** W1-T9912: readers fold live growth themselves. Only sealed/config changes or a departing live
 * prefix need a daemon pass; unfinished work continues at its own speed and failures wait their cost. */
export function benchmarkCohortCadence(deps: BenchmarkCohortCadenceDeps): BenchmarkCohortCadence {
  const clock = deps.clock ?? systemClock;
  const run = deps.run ?? benchmarkCohortDaemonPass;
  let finishedInputs: BenchmarkCohortInputs | undefined;
  let continuation: "partial" | "retry" | undefined;
  let retryAt = Number.NEGATIVE_INFINITY;
  let failureMultiplier = 1;
  function dueBecause(inputs: ReturnType<typeof benchmarkCohortInputs>): string | undefined {
    if (clock.now() < retryAt) return undefined;
    if (continuation) return continuation;
    if ("error" in inputs) return `inputs_unreadable: ${inputs.error}`;
    if (!finishedInputs) return "boot";
    if (inputs.config !== finishedInputs.config) return "config";
    if (inputs.sealed !== finishedInputs.sealed) return "sealed_sources";
    if (inputs.caseFiles !== finishedInputs.caseFiles) return "case_files";
    if (inputs.live?.ino !== finishedInputs.live?.ino) return "live_identity";
    if (inputs.live && finishedInputs.live && inputs.live.size < finishedInputs.live.size) return "live_shrank";
    return undefined;
  }
  return {
    checkBenchmarkCohort: () => dueBecause(benchmarkCohortInputs(deps.stateDir())) !== undefined,
    runBenchmarkCohortPass: async () => {
      const stateDir = deps.stateDir();
      const inputs = benchmarkCohortInputs(stateDir);
      const reason = dueBecause(inputs) ?? "requested";
      const startedAt = clock.now();
      try {
        const result = await run(stateDir);
        const passMs = Math.max(0, clock.now() - startedAt);
        retryAt = Number.NEGATIVE_INFINITY;
        failureMultiplier = 1;
        continuation = result.pendingSources > 0 ? "partial" : undefined;
        if (!continuation) {
          finishedInputs = "error" in inputs ? undefined : inputs;
          if (finishedInputs?.live && result.snapshot.state !== "unavailable" && result.snapshot.liveWatermark)
            finishedInputs.live.size = result.snapshot.liveWatermark.prefixBytes;
        }
        return { ...result, dueBecause: reason, passMs };
      } catch (error) {
        const failedAt = clock.now();
        retryAt = failedAt + Math.max(0, failedAt - startedAt) * failureMultiplier;
        failureMultiplier *= 2;
        continuation = "retry";
        throw error;
      }
    },
  };
}

const BENCHMARK_COHORT_WORKER_KIND = "benchmark-cohort-pass-v1" as const;
type CohortWorkerData = { kind: typeof BENCHMARK_COHORT_WORKER_KIND; stateDir: string;
  opts: { maxSources?: number; nowIso?: string; caseFilesFromState?: boolean } };
type CohortWorkerReply = { ok: true; result: BenchmarkCohortPassResult } | { ok: false; error: string };

/** W1-T9845: the daemon's pass runs in a one-shot worker. The checkpoint's read, parse, stringify and write, and
 * the GC of its parsed graph, belong to the worker's isolate; the daemon thread only waits for one message. */
export function runBenchmarkCohortPassOffLoop(
  stateDir: string, opts: CohortWorkerData["opts"] = {},
  start: (data: CohortWorkerData) => Worker = (data) => startWorker(import.meta.url, { name: threadName("benchmarkCohort"), workerData: data, env: SHARE_ENV }),
): Promise<BenchmarkCohortPassResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (finish: () => void): void => { if (!settled) { settled = true; finish(); } };
    let worker: Worker;
    try {
      worker = start({ kind: BENCHMARK_COHORT_WORKER_KIND, stateDir, opts });
    } catch (error) {
      reject(new Error(`benchmark-cohort-worker-start-failed: ${String((error as Error)?.message ?? error)}`));
      return;
    }
    worker.once("message", (reply: CohortWorkerReply) => settle(() => reply.ok ? resolve(reply.result)
      : reject(new Error(`benchmark-cohort-worker-failed: ${reply.error}`))));
    worker.once("error", (error) => settle(() => reject(new Error(`benchmark-cohort-worker-error: ${error.message}`))));
    // An exit with no message is a pass that never reported, never a success.
    worker.once("exit", (code) => settle(() => reject(new Error(`benchmark-cohort-worker-exited-before-reporting: ${code}`))));
  });
}

/** W1-T9845: the pass the daemon hook runs by default, off the daemon loop. */
export const benchmarkCohortDaemonPass = (stateDir: string): Promise<BenchmarkCohortPassResult> =>
  runBenchmarkCohortPassOffLoop(stateDir, { caseFilesFromState: true });

/** Direct, internal maintenance entrypoint: no new public `rmd` verb or model worker. */
export async function runBenchmarkCohortIdlePass(
  stateDir: string, run: typeof runBenchmarkCohortPass = runBenchmarkCohortPass,
): Promise<number> {
  try {
    const result = await run(stateDir, { caseFilesFromState: true });
    console.log(JSON.stringify({ event: "benchmark_cohort.idle_pass", state: result.state,
      case_file_join: result.caseFileJoin ?? null,
      scanned_sources: result.scannedSources, pending_sources: result.pendingSources,
      tail_pending_bytes: result.tailPendingBytes ?? 0, checkpoint_bytes: result.checkpointBytes,
      checkpoint_read_bytes: result.checkpointReadBytes, checkpoint_written_bytes: result.checkpointWrittenBytes,
      reason: result.snapshot.reason ?? null }));
    return 0;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const errorClass = code === "ENOENT" || code === "EACCES" || code === "EPERM" ? code
      : error instanceof TypeError ? "type-error" : error instanceof SyntaxError ? "syntax-error" : "other-error";
    console.error(JSON.stringify({ event: "benchmark_cohort.idle_pass_failed", reason: "projection-failed",
      error_class: errorClass }));
    return 1;
  }
}

/** Analyst-only input: a bounded, explicit snapshot; the daemon never polls GitHub for this. */
export async function runBenchmarkVerifiedOverlayPass(
  stateDir: string, caseFilePath: string, beforeRead?: () => void,
): Promise<number> {
  try {
    const parsed = loadCaseFileSnapshot(caseFilePath, beforeRead);
    const result = await runBenchmarkCohortPass(stateDir, { caseFiles: parsed });
    console.log(JSON.stringify({ event: "benchmark_cohort.verified_overlay", state: result.state,
      verified_task_outcome: result.snapshot.verifiedTaskOutcome,
      // W1-T13867: each cohort row's own outcome counts, so the analyst can score each model by result.
      cohorts: result.snapshot.cohorts.map((cohort) => ({ dimensions: cohort.dimensions, verified_outcome: cohort.verifiedOutcome })) }));
    return 0;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const errorClass = code === "ENOENT" || code === "EACCES" || code === "EPERM" ? code
      : error instanceof TypeError ? "type-error" : error instanceof SyntaxError ? "syntax-error" : "other-error";
    console.error(JSON.stringify({ event: "benchmark_cohort.verified_overlay_failed",
      reason: "snapshot-unavailable", error_class: errorClass }));
    return 1;
  }
}

if (!isMainThread && parentPort && (workerData as Partial<CohortWorkerData> | null)?.kind === BENCHMARK_COHORT_WORKER_KIND) {
  const port = parentPort;
  const data = workerData as CohortWorkerData;
  void runBenchmarkCohortPass(data.stateDir, data.opts).then(
    (result) => port.postMessage({ ok: true, result } satisfies CohortWorkerReply),
    (error: unknown) => port.postMessage({ ok: false, error: String((error as Error)?.message ?? error) } satisfies CohortWorkerReply));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stateDir = process.argv[2];
  if (!stateDir || process.argv.length !== 3 && (process.argv.length !== 5 || process.argv[3] !== "--case-files")) {
    console.error("usage: node --import tsx src/lib/benchmark-cohort.ts <state-dir> [--case-files <snapshot.json>]");
    process.exitCode = 2;
  } else {
    const pass = process.argv[3] === "--case-files"
      ? runBenchmarkVerifiedOverlayPass(stateDir, process.argv[4]) : runBenchmarkCohortIdlePass(stateDir);
    void pass.then((code) => { process.exitCode = code; });
  }
}
