/** Private, metadata-only receipts. The enclosing ledger row owns run/assignment IDs; this
 * envelope deliberately contains neither IDs nor content, and grants no publication rights. */
import { importedModuleOf, type ImportedModuleEvidence } from "./prevention-source-evidence.js";
import { loadConfig } from "./config.js";
import { deriveTaskClass } from "./task-class.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { appendLedger } from "./ledger.js";
import { redactProofOutput } from "./proofExecutor.js";
import { parseTasksFromYaml } from "./plan.js";
import { isTaskShardName } from "./task-shard-name.js";
import { ledgerPathFor } from "./ledger-path.js";
import { isTestRunner } from "./live-write-guard.js";
import { fixedClock, systemClock } from "./clock.js";
import { HOST_LOCK_SILENT_STEP, hostLockSilence, isHostWrittenLock, readInflightLock, sweepStaleInflightLocks, type InflightLockInfo,
  type InflightSweepResult } from "./inflight-lock.js";
import { readLedgerUnionRecordsSync } from "./ledger-union.js";
import type { Config } from "./config.js";
import { workerClassOfLane } from "./host-memory-learning.js";
import { spawnWorker, workerEvidenceFields, workerLedgerFields, type SpawnWorkerArgs, type WorkerResult, type WorkerSelectionAssignment } from "./worker.js";
import { OPENWEIGHT_TEMPERATURE, observeServedModelsPerCall, observedServedModelOf, returnedServedModelOf, thrownInCallServedModelOf, unscopedObservedServedModelOf } from "./worker-provider.js";
import type { ExperimentIntentionToTreat } from "./routing-experiments.js";

export const BENCHMARK_RUN_VERSION = "benchmark-run-v1" as const;

type Evidence<T> = { state: "observed"; value: T } | { state: "unavailable"; reason: string };
type Outcome = { state: "observed"; value: true } | { state: "failed"; value: false } | { state: "unavailable"; reason: string };

const unavailable = (reason: string): { state: "unavailable"; reason: string } => ({ state: "unavailable", reason });

const REVISION_FIELDS = ["harnessRevision", "promptRevision", "toolRevision", "scorerRevision", "environmentRevision"] as const;
const PIN_UNAVAILABLE_REASONS = new Set([
  "executing-module-outside-repository", "executing-source-not-clean", "executing-commit-invalid",
  "executing-module-revision-unavailable", "git-command-unavailable",
  "manifest-not-pinned", "artifact-not-resolved", "prompt-template-not-declared",
]);
export type BenchmarkRevisionField = typeof REVISION_FIELDS[number];
export type BenchmarkRevisionPin = { source: "executing-module-git" | "image-build-stamp" | "resolved-artifact" | "trial-manifest"; revision: string };
export type BenchmarkStackEvidence = Partial<Record<BenchmarkRevisionField,
  BenchmarkRevisionPin | readonly BenchmarkRevisionPin[] | { state: "unavailable"; reason: string }>>;

type BenchmarkRuntimeObservation = { receipt: unknown; startedAt: number; finishedAt: number };

export const WORKER_HARNESS_CONTRACT_VERSION = "worker-harness-contract-v1" as const;
const RUNTIME_CONTEXT_FIELDS = ["executableRevision", "adapterRevision", "policyDigest", "settingsDigest", "environmentDigest"] as const;
export const BENCHMARK_RUNTIME_FIELDS = [...RUNTIME_CONTEXT_FIELDS, "enforcementDigest"] as const;
export type BenchmarkRuntimeField = typeof BENCHMARK_RUNTIME_FIELDS[number];
export type BenchmarkRuntimeContext = Record<BenchmarkRuntimeField, string> & {
  version: typeof WORKER_HARNESS_CONTRACT_VERSION;
  provider: string;
  effort: string;
};

export const BENCHMARK_RUNTIME_EXCLUSIONS = [
  "runtime-evidence-missing", "runtime-evidence-invalid", "runtime-evidence-not-observed", "runtime-evidence-wrong-run",
  "runtime-evidence-stale", "runtime-conformance-unresolved", "runtime-conformance-context-mismatch",
] as const;
export type BenchmarkRuntimeExclusion = typeof BENCHMARK_RUNTIME_EXCLUSIONS[number];
const runtimeUnavailable = (reason: BenchmarkRuntimeExclusion) => ({ state: "unavailable" as const, reason });

export function benchmarkRuntimeFingerprint(field: BenchmarkRuntimeField, value: unknown): string | null {
  if (typeof value !== "string") return null;
  const pattern = field === "executableRevision" || field === "adapterRevision" ? /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i : /^[0-9a-f]{64}$/i;
  return pattern.test(value) ? value.toLowerCase() : null;
}

function runtimeRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** A trusted worker boundary supplies the receipt and timestamps from the call consuming it. */
function runtimeEvidence(runId: string, evidence: BenchmarkRuntimeObservation | undefined) {
  if (evidence?.receipt === undefined) return runtimeUnavailable("runtime-evidence-missing");
  const receipt = runtimeRecord(evidence.receipt);
  if (receipt?.version !== WORKER_HARNESS_CONTRACT_VERSION) return runtimeUnavailable("runtime-evidence-invalid");
  if (receipt.evidenceClass !== "observed-installed-runtime") return runtimeUnavailable("runtime-evidence-not-observed");
  if (typeof receipt.runId !== "string" || !runId || receipt.runId !== runId) return runtimeUnavailable("runtime-evidence-wrong-run");
  const time = typeof receipt.observedAt === "string" ? Date.parse(receipt.observedAt) : NaN;
  if (!Number.isFinite(time) || fixedClock(time).iso() !== receipt.observedAt)
    return runtimeUnavailable("runtime-evidence-invalid");
  if (!(evidence.startedAt <= time && time <= evidence.finishedAt) || !Number.isFinite(evidence.startedAt) || !Number.isFinite(evidence.finishedAt))
    return runtimeUnavailable("runtime-evidence-stale");

  const { provider, effort } = receipt;
  if (typeof provider !== "string" || !TASK_SHAPE_TOKEN_RE.test(provider) || typeof effort !== "string" || !TASK_SHAPE_TOKEN_RE.test(effort))
    return runtimeUnavailable("runtime-evidence-invalid");
  const rawContext = runtimeRecord(receipt.context);
  const context = {} as Pick<BenchmarkRuntimeContext, typeof RUNTIME_CONTEXT_FIELDS[number]>;
  for (const field of RUNTIME_CONTEXT_FIELDS) {
    const fingerprint = benchmarkRuntimeFingerprint(field, rawContext?.[field]);
    if (fingerprint === null) return runtimeUnavailable("runtime-evidence-invalid");
    context[field] = fingerprint;
  }
  const conformance = runtimeRecord(receipt.conformance);
  const enforcementDigest = benchmarkRuntimeFingerprint("enforcementDigest", conformance?.enforcementDigest);
  if (conformance?.evidenceClass !== "observed-installed-runtime" || conformance.state !== "conformant" || enforcementDigest === null)
    return runtimeUnavailable("runtime-conformance-unresolved");
  // The contract hashes the ordered, lowercase fingerprints with the provider and effort.
  const contextDigest = createHash("sha256").update(JSON.stringify([provider, effort, ...RUNTIME_CONTEXT_FIELDS.map((field) => context[field])])).digest("hex");
  if (conformance.contextDigest !== contextDigest) return runtimeUnavailable("runtime-conformance-context-mismatch");
  const value: BenchmarkRuntimeContext = { version: WORKER_HARNESS_CONTRACT_VERSION, provider, effort, ...context, enforcementDigest };
  return { state: "observed" as const, value };
}

function pinEvidence(field: BenchmarkRevisionField, input: BenchmarkStackEvidence[BenchmarkRevisionField]): Evidence<string> {
  if (input === undefined) return unavailable("not-pinned-by-harness");
  if (input === null || typeof input !== "object") return unavailable("pin-evidence-invalid");
  if ("state" in input) return unavailable(PIN_UNAVAILABLE_REASONS.has(input.reason) ? input.reason : "pin-unavailable");
  const pins = Array.isArray(input) ? input : [input];
  if (pins.length === 0) return unavailable("pin-evidence-empty");
  const revisions = new Set<string>();
  for (const pin of pins) {
    if (!pin || typeof pin !== "object" || !("source" in pin) || !("revision" in pin)) return unavailable("pin-evidence-invalid");
    if ((pin.source === "executing-module-git" || pin.source === "image-build-stamp") !== (field === "harnessRevision")
      && pin.source !== "trial-manifest") return unavailable("pin-source-invalid-for-field");
    if (!["executing-module-git", "image-build-stamp", "resolved-artifact", "trial-manifest"].includes(pin.source))
      return unavailable("pin-source-invalid");
    if (typeof pin.revision !== "string" || !/^[0-9a-f]{40}$|^[0-9a-f]{64}$/i.test(pin.revision))
      return unavailable("pin-revision-not-immutable-id");
    revisions.add(pin.revision.toLowerCase());
  }
  return revisions.size === 1 ? { state: "observed", value: [...revisions][0]! } : unavailable("conflicting-pins");
}

/** Attest the module the current process loaded, independent of cwd or an operator checkout.
 * Call once at module load: a later fast-forward cannot change the identity of code in memory.
 * A dirty source tree or an untracked module has no defensible commit identity. */
export function executingHarnessRevision(moduleFile: string,
  git: (cwd: string, args: string[]) => string = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }),
): BenchmarkStackEvidence["harnessRevision"] {
  try {
    const root = git(dirname(moduleFile), ["rev-parse", "--show-toplevel"]).trim();
    const path = relative(root, moduleFile);
    if (!path || path.startsWith("..") || isAbsolute(path)) return unavailable("executing-module-outside-repository");
    git(root, ["ls-files", "--error-unmatch", "--", path]);
    if (git(root, ["status", "--porcelain", "--", "src", "bin", "package.json", "package-lock.json"]).trim())
      return unavailable("executing-source-not-clean");
    const revision = git(root, ["rev-parse", "HEAD"]).trim();
    return /^[0-9a-f]{40}$/i.test(revision)
      ? { source: "executing-module-git", revision } : unavailable("executing-commit-invalid");
  } catch (error) {
    const reason = error instanceof Error && "code" in error && error.code === "ENOENT"
      ? "git-command-unavailable" : "executing-module-revision-unavailable";
    return { state: "unavailable", reason };
  }
}

const nonDispatchWorkerStack: BenchmarkStackEvidence = {
  harnessRevision: executingHarnessRevision(fileURLToPath(import.meta.url)),
};

/** The code identity captured at module load, unaffected by later checkout movement. */
export function loadedHarnessRevision(): BenchmarkStackEvidence["harnessRevision"] {
  return nonDispatchWorkerStack.harnessRevision;
}

export function compareBenchmarkStacks(
  left: ReturnType<typeof benchmarkRunAssignmentReceipt>, right: ReturnType<typeof benchmarkRunAssignmentReceipt>,
) {
  const fields = ["provider", "selectedModel", "selectedEffort", ...REVISION_FIELDS] as const;
  const different: string[] = [];
  const missing: string[] = [];
  for (const field of fields) {
    const a = left.stack[field];
    const b = right.stack[field];
    if (a.state !== "observed" || b.state !== "observed") missing.push(field);
    else if (a.value !== b.value) different.push(field);
  }
  return different.length > 0 ? { state: "different-stack" as const, different, missing }
    : missing.length > 0 ? { state: "unavailable" as const, different, missing }
      : { state: "comparable" as const, different, missing };
}

function observedString(value: unknown, reason: string): Evidence<string> {
  return typeof value === "string" && value.trim().length > 0
    ? { state: "observed", value } : unavailable(reason);
}

function observedNonnegative(value: unknown, reason: string): Evidence<number> {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? { state: "observed", value } : unavailable(reason);
}

/** W1-T4618: THE TASK-SHAPE COVARIATE BLOCK. Difficulty is the dominant confounder of every per-model
 * comparison, and an assignment carried only taskClass and risk. This block is built at assignment from
 * data already in hand — counts and small enums, never free text, never a path below its top-level area.
 * A covariate that cannot be computed is `unavailable` with a reason: never 0, never omitted.
 * Buckets: declared files and acceptance criteria 0 / 1 / 2-3 / 4-7 / 8+; depends_on depth 0 / 1 / 2 / 3+;
 * attempt number 1 / 2 / 3+; prior strikes 0 / 1 / 2+. Attempt and strike counts read the LIVE ledger
 * only (`basis: "live-ledger"`), so rotation makes them lower bounds. No recon report carries a size
 * estimate, so `reconSizeEstimate` is a counted coverage gap whose reason says why. */
export const TASK_SHAPE_VERSION = "task-shape-v1" as const;

/** BACKSTOP (W1-T4618): the most top-level areas one block names; the tail folds into `other`, so a
 *  repo-wide task cannot mint an unbounded stratum. */
export const TASK_SHAPE_AREAS_MAX = 6;

/** BACKSTOP (W1-T4618): the longest depends_on chain walked before depth is recorded unavailable. */
export const TASK_SHAPE_DEPENDS_DEPTH_MAX = 64;

/** An area, lane or repo name the block may carry verbatim; anything else is not a bounded token. */
export const TASK_SHAPE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

/** The executable proof dialects; a proof with none of these prefixes is prose. */
export const PROOF_DIALECT_PREFIX_RE = /^(unit test|grep|demonstration):/i;

function cappedBucket(n: number, cap: number): string {
  return n >= cap ? `${cap}+` : String(n);
}

export function taskShapeCountBucket(n: number): TaskShapeCountBucket {
  return n <= 0 ? "0" : n === 1 ? "1" : n <= 3 ? "2-3" : n <= 7 ? "4-7" : "8+";
}

export type TaskShapeCountBucket = "0" | "1" | "2-3" | "4-7" | "8+";
export type TaskShapeProofDialect = "unit-test" | "grep" | "demonstration" | "prose" | "absent";
export type TaskShapeRecon = "ran" | "reused" | "degraded" | "masked";
export interface TaskShapeTask {
  id?: string;
  repo?: string;
  risk?: string;
  files?: readonly string[];
  acceptance?: readonly { proof?: string }[];
  depends_on?: readonly string[];
}
export interface TaskShapeInput {
  task?: TaskShapeTask;
  /** The plan's records, for depends_on depth; absent ⇒ depth is unavailable. */
  tasks?: readonly { id: string; depends_on?: readonly string[] }[];
  ledgerRows?: ReadonlyArray<Record<string, unknown>>;
  ledgerUnavailableReason?: string;
  /** True when this run's own `run.start` is already in `ledgerRows` (the fix rung), false at dispatch. */
  runStartWritten?: boolean;
  lane?: string;
  reconUnavailableReason?: string;
}

export function topLevelArea(path: string): string {
  const trimmed = path.trim().replace(/^\.\//, "");
  const slash = trimmed.indexOf("/");
  if (slash < 0) return "root";
  const head = trimmed.slice(0, slash);
  return TASK_SHAPE_TOKEN_RE.test(head) ? head : "other";
}

export function proofDialect(proof: unknown): TaskShapeProofDialect {
  const trimmed = typeof proof === "string" ? proof.trim() : "";
  if (!trimmed) return "absent";
  const prefix = PROOF_DIALECT_PREFIX_RE.exec(trimmed)?.[1]?.toLowerCase();
  return prefix === "unit test" ? "unit-test" : prefix === "grep" ? "grep"
    : prefix === "demonstration" ? "demonstration" : "prose";
}

function dependsOnDepth(task: TaskShapeTask, tasks: TaskShapeInput["tasks"]): Evidence<{ depth: number; bucket: string }> {
  if (!tasks) return unavailable("plan-not-in-hand");
  if (!Array.isArray(task.depends_on)) return unavailable("depends-on-not-declared");
  let byId: Map<string, readonly string[]>;
  const memo = new Map<string, number>();
  const visiting = new Set<string>([task.id ?? ""]);
  const walk = (deps: readonly string[], level: number): number => {
    if (level > TASK_SHAPE_DEPENDS_DEPTH_MAX) throw new RangeError("depends-on-depth-bound");
    let deepest = 0;
    for (const id of deps) {
      if (visiting.has(id)) throw new RangeError("depends-on-cycle");
      let depth = memo.get(id);
      if (depth === undefined) {
        visiting.add(id);
        depth = 1 + walk(byId.get(id) ?? [], level + 1);
        visiting.delete(id);
        memo.set(id, depth);
      }
      deepest = Math.max(deepest, depth);
    }
    return deepest;
  };
  try {
    byId = new Map(tasks.map((t) => [t.id, t.depends_on ?? []]));
    const depth = walk(task.depends_on, 1);
    return { state: "observed", value: { depth, bucket: cappedBucket(depth, 3) } };
  } catch (error) {
    const reason = error instanceof RangeError ? error.message : "depends-on-walk-failed";
    return unavailable(reason);
  }
}

function tokenEvidence(value: unknown, missing: string, invalid: string): Evidence<string> {
  if (typeof value !== "string" || value.length === 0) return unavailable(missing);
  return TASK_SHAPE_TOKEN_RE.test(value) ? { state: "observed", value } : unavailable(invalid);
}

/** The bounded covariate block (see {@link TASK_SHAPE_VERSION}). `missing` names why every covariate
 *  whose source was not supplied at all is unavailable — a lane with no task record says so here. */
export function taskShapeCovariates(input: TaskShapeInput, missing = "task-not-in-hand") {
  const task = input.task;
  const files = task?.files;
  const acceptance = task?.acceptance;
  const taskId = typeof task?.id === "string" && task.id.length > 0 ? task.id : undefined;
  let starts = 0;
  let strikes = 0;
  for (const row of input.ledgerRows ?? []) {
    if (taskId === undefined || row.task_id !== taskId) continue;
    if (row.step === "run.start") starts += 1;
    else if (row.step === "fix.dispatch") strikes += 1;
  }
  const ledgerMissing = taskId === undefined ? missing : input.ledgerUnavailableReason ?? "ledger-not-in-hand";
  const attempt = input.runStartWritten ? starts : starts + 1;
  const areas = [...new Set((files ?? []).map(topLevelArea))].sort();
  const boundedAreas = areas.length > TASK_SHAPE_AREAS_MAX
    ? [...new Set([...areas.slice(0, TASK_SHAPE_AREAS_MAX - 1), "other"])].sort() : areas;
  const reconReason = input.reconUnavailableReason ?? missing;
  const counted = (count: number) => ({ count, bucket: taskShapeCountBucket(count) });
  return {
    version: TASK_SHAPE_VERSION,
    declaredFiles: !task ? unavailable(missing) : !Array.isArray(files) ? unavailable("files-not-declared")
      : { state: "observed" as const, value: counted(files.length) },
    topLevelAreas: !task ? unavailable(missing) : !Array.isArray(files) ? unavailable("files-not-declared")
      : { state: "observed" as const, value: boundedAreas },
    acceptanceCriteria: !task ? unavailable(missing) : !Array.isArray(acceptance) ? unavailable("acceptance-not-declared")
      : { state: "observed" as const, value: counted(acceptance.length) },
    proofDialects: !task ? unavailable(missing) : !Array.isArray(acceptance) ? unavailable("acceptance-not-declared")
      : { state: "observed" as const, value: [...new Set(acceptance.map((c) => proofDialect(c?.proof)))].sort() },
    dependsOnDepth: !task ? unavailable(missing) : dependsOnDepth(task, input.tasks),
    attemptNumber: !input.ledgerRows || taskId === undefined ? unavailable(ledgerMissing)
      : attempt < 1 ? unavailable("run-start-not-in-live-ledger")
        : { state: "observed" as const, value: { count: attempt, bucket: cappedBucket(attempt, 3), basis: "live-ledger" as const } },
    priorStrikes: !input.ledgerRows || taskId === undefined ? unavailable(ledgerMissing)
      : { state: "observed" as const, value: { count: strikes, bucket: cappedBucket(strikes, 2), basis: "live-ledger" as const } },
    lane: tokenEvidence(input.lane, missing, "lane-not-a-token"),
    repo: !task ? unavailable(missing) : tokenEvidence(task.repo, "repo-not-declared", "repo-not-a-token"),
    recon: unavailable(reconReason) as Evidence<TaskShapeRecon>,
    reconSizeEstimate: unavailable(reconReason),
  };
}

export type TaskShapeCovariates = ReturnType<typeof taskShapeCovariates>;

function isTaskShape(value: unknown): value is TaskShapeCovariates {
  return value !== null && typeof value === "object" && (value as { version?: unknown }).version === TASK_SHAPE_VERSION;
}

/** The task's own rows from the live ledger, or the reason they cannot be counted. A torn line that names
 *  the task could be one of its run.starts, so it makes the counts unavailable rather than low. */
function taskLedgerRows(ledgerPath: string, taskId: string): { rows?: Record<string, unknown>[]; reason?: string } {
  if (!existsSync(ledgerPath)) return { rows: [] };
  const needle = JSON.stringify(taskId);
  const rows: Record<string, unknown>[] = [];
  for (const line of readFileSync(ledgerPath, "utf8").split("\n")) {
    if (!line.includes(needle)) continue;
    try {
      rows.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      const reason = "torn-ledger-line-names-task";
      return { reason };
    }
  }
  return { rows };
}

/** The block a dispatching lane records: reads the live ledger itself for attempt and strike counts,
 *  and never throws — a failure is a block of named gaps, not a blocked dispatch. */
export function dispatchTaskShape(input: Omit<TaskShapeInput, "ledgerRows" | "ledgerUnavailableReason"> & { ledgerPath?: string }): TaskShapeCovariates {
  let ledger: { rows?: Record<string, unknown>[]; reason?: string } = { reason: "ledger-not-in-hand" };
  try {
    if (input.ledgerPath !== undefined && input.task?.id) ledger = taskLedgerRows(input.ledgerPath, input.task.id);
  } catch {
    const reason = "ledger-unreadable";
    ledger = { reason };
  }
  try {
    return taskShapeCovariates({ ...input, ledgerRows: ledger.rows, ledgerUnavailableReason: ledger.reason });
  } catch {
    const reason = "task-shape-build-failed";
    return taskShapeCovariates({ lane: input.lane }, reason);
  }
}

/** The fix rung's block: its task record is in hand and its dispatch's run.start is already ledgered. */
export function fixLaneBenchmarkWork(task: TaskShapeTask, ledgerPath: string): BenchmarkWorkInput {
  return { taskClass: deriveTaskClass({ files: task.files ? [...task.files] : undefined }), risk: task.risk,
    shape: dispatchTaskShape({ task, ledgerPath, lane: "fix", runStartWritten: true,
    reconUnavailableReason: "fix-lane-does-not-observe-recon" }) };
}

const RECON_STEP_STATES: Readonly<Record<string, TaskShapeRecon>> = {
  "recon.done": "ran", "recon.reused": "reused", "recon.degraded": "degraded", "recon.masked": "masked",
};
const RECON_SIZE_GAPS: Readonly<Record<TaskShapeRecon, string>> = {
  ran: "recon-report-has-no-size-estimate", reused: "recon-report-has-no-size-estimate",
  degraded: "recon-degraded-no-report", masked: "recon-masked",
};

/** `pipeline` names the lane a non-dispatch assignment ran in, and `noTaskReason` why its work has no task's class or risk. */
export interface BenchmarkWorkInput { taskClass?: string; risk?: string; shape?: TaskShapeCovariates; pipeline?: string; noTaskReason?: string }

/** W1-T12152: the task facts a non-dispatch assignment records, or the named reason it records none. */
export type BenchmarkTaskWork = Pick<BenchmarkWorkInput, "taskClass" | "risk" | "noTaskReason">;

/** W1-T12152: the class and risk a task record declares, the same pair a build assignment's run.start records. */
export function taskRecordBenchmarkWork(task: { files?: readonly string[]; risk?: string }): BenchmarkTaskWork {
  return { taskClass: deriveTaskClass({ files: task.files ? [...task.files] : undefined }),
    ...(typeof task.risk === "string" ? { risk: task.risk } : {}) };
}

/** What an assignment receipt knows about the work so far: `run.start` sets class, risk and shape, and
 *  each recon step marks the shape's recon state for the assignments that follow it. */
export function observeBenchmarkWork(work: BenchmarkWorkInput, step: string, extra: Record<string, unknown>): BenchmarkWorkInput {
  if (step === "run.start") {
    return {
      ...(typeof extra.task_class === "string" ? { taskClass: extra.task_class } : {}),
      ...(typeof extra.risk === "string" ? { risk: extra.risk } : {}),
      ...(isTaskShape(extra.task_shape) ? { shape: extra.task_shape } : {}),
    };
  }
  const recon = Object.hasOwn(RECON_STEP_STATES, step) ? RECON_STEP_STATES[step] : undefined;
  if (!recon || !work.shape) return work;
  return { ...work, shape: { ...work.shape, recon: { state: "observed", value: recon },
    reconSizeEstimate: unavailable(RECON_SIZE_GAPS[recon]) } };
}

/** A non-dispatch lane has a lane name and no task record: every other covariate is a named gap, except the class and
 *  risk its caller knows when the worker is assigned (the review lane's, its PR's plan task: W1-T14146, W1-T12152).
 *  The lane is recorded as the pipeline, and work with no task names why its class and risk are absent. */
export function nonDispatchBenchmarkWork(lane: string, known: BenchmarkTaskWork = {}): BenchmarkWorkInput {
  return { ...(known.taskClass ? { taskClass: known.taskClass } : {}), ...(known.risk ? { risk: known.risk } : {}),
    ...(!known.taskClass && !known.risk && known.noTaskReason ? { noTaskReason: known.noTaskReason } : {}),
    pipeline: lane, shape: taskShapeCovariates({ lane }, "non-dispatch-lane-has-no-task-record") };
}

export interface BenchmarkRunAssignmentInput {
  id: string;
  requested: { model: string; effort: string };
  selected: { provider: string; model: string; effort: string };
  routing?: { experiment?: ExperimentIntentionToTreat };
  /** W1-T12152: the revision {@link spawnWorker} computed from the call's declared template and tools. */
  prompt_revision?: BenchmarkStackEvidence["promptRevision"];
}

export function benchmarkRunAssignmentReceipt(
  assignment: BenchmarkRunAssignmentInput,
  work: BenchmarkWorkInput,
  stackEvidence: BenchmarkStackEvidence & { loadedModule?: ImportedModuleEvidence; runtime?: BenchmarkRuntimeObservation } = {},
) {
  const experiment = assignment.routing?.experiment;
  // No inference from checkout HEAD, route, or site-level consent: none of those pins the
  // actual prompt/tools/scorer used by this worker call or grants this instance publication.
  return {
    version: BENCHMARK_RUN_VERSION,
    phase: "assignment" as const,
    loadedModule: importedModuleOf(stackEvidence.loadedModule),
    work: {
      taskClass: observedString(work.taskClass, work.noTaskReason ?? "not-recorded-at-assignment"),
      risk: observedString(work.risk, work.noTaskReason ?? "not-recorded-at-assignment"),
      ...(work.pipeline === undefined ? {} : { pipeline: observedString(work.pipeline, "pipeline-not-named") }),
      shape: isTaskShape(work.shape) ? work.shape
        : taskShapeCovariates({}, work.shape === undefined ? "task-shape-not-supplied-by-caller" : "task-shape-invalid"),
    },
    stack: {
      provider: observedString(assignment.selected.provider, "routing-provider-unavailable"),
      requestedModel: observedString(assignment.requested.model, "requested-model-unavailable"),
      selectedModel: observedString(assignment.selected.model, "selected-model-unavailable"),
      requestedEffort: observedString(assignment.requested.effort, "requested-effort-unavailable"),
      selectedEffort: observedString(assignment.selected.effort, "selected-effort-unavailable"),
      harnessRevision: pinEvidence("harnessRevision", stackEvidence.harnessRevision),
      // A caller's own pin (a trial manifest) wins; else the worker's hash of the call's declared template and tools.
      promptRevision: pinEvidence("promptRevision", stackEvidence.promptRevision ?? assignment.prompt_revision),
      toolRevision: pinEvidence("toolRevision", stackEvidence.toolRevision),
      scorerRevision: pinEvidence("scorerRevision", stackEvidence.scorerRevision),
      environmentRevision: pinEvidence("environmentRevision", stackEvidence.environmentRevision),
      runtime: runtimeEvidence(assignment.id, stackEvidence.runtime),
    },
    rights: { state: "private" as const, reason: "no-local-consent-receipt" },
    allocation: experiment ? {
      method: "randomized" as const, experimentId: experiment.id, arm: experiment.assignedArm,
      servedArm: experiment.servedArm, probability: experiment.assignedProbability, unit: experiment.unit,
    } : { method: "observational" as const, reason: "no-random-allocation-receipt" },
  };
}

/** W1-T4650: the provider's own reason a row names no served model (`workerLedgerFields`'
 *  `served_model_reason`), else the generic one — so "unreportable" reads apart from "unchecked". */
function servedModelUnavailableReason(row: Record<string, unknown>): string {
  const reason = row.served_model_reason;
  return typeof reason === "string" && reason.trim().length > 0 ? reason : "provider-did-not-report-served-model";
}

function callEvidence(row: Record<string, unknown>) {
  const rawTokens = row.tokens && typeof row.tokens === "object" && !Array.isArray(row.tokens)
    ? row.tokens as Record<string, unknown> : undefined;
  const input = observedNonnegative(rawTokens?.input, "worker-tokens-not-reported");
  const output = observedNonnegative(rawTokens?.output, "worker-tokens-not-reported");
  const usageState = row.token_usage_state;
  const completeUsage = usageState === undefined || usageState === "observed";
  const tokenReason = typeof row.tokens_unavailable_reason === "string" && row.tokens_unavailable_reason.length > 0
    ? row.tokens_unavailable_reason : usageState === "partial" ? "worker-token-usage-partial"
    : usageState === "unavailable" ? "worker-token-usage-unavailable"
      : !completeUsage ? "worker-token-usage-invalid" : "worker-tokens-not-reported";
  const tokens: Evidence<{ input: number; output: number }> = completeUsage && input.state === "observed" && output.state === "observed"
    ? { state: "observed", value: { input: input.value, output: output.value } }
    : unavailable(tokenReason);
  const workerCall: Outcome = row.success === true ? { state: "observed", value: true }
    : row.success === false ? { state: "failed", value: false }
      : unavailable("worker-outcome-not-reported");
  const cost = observedNonnegative(row.total_cost_usd, "worker-cost-not-reported");
  const notional = observedNonnegative(Object.hasOwn(row, "notional_cost_usd") ? row.notional_cost_usd
    : row.provider === "codex" ? undefined : row.total_cost_usd, "worker-cost-not-reported");
  const billingMode = row.billing_mode === "api" || row.billing_mode === "subscription"
    ? row.billing_mode : undefined;
  const otherMode = unavailable("different-billing-mode");
  return {
    workerCall,
    servedModel: observedString(row.served_model, servedModelUnavailableReason(row)),
    tokens,
    durationMs: observedNonnegative(row.worker_duration_ms, "worker-duration-not-reported"),
    accounting: {
      source: "worker-result-estimate-not-invoice" as const,
      billingMode: billingMode ? { state: "observed" as const, value: billingMode } : unavailable("billing-mode-not-reported"),
      apiCostUsd: billingMode === "api" ? cost : billingMode ? otherMode : unavailable("billing-mode-not-reported"),
      subscriptionNotionalUsd: billingMode === "subscription" ? notional : billingMode ? otherMode : unavailable("billing-mode-not-reported"),
    },
  };
}

/** W1-T12151: one count on an attempt row — the number the provider reported, or `null` beside `<field>_unreported_reason`.
 *  A count no provider reported is never written as 0. */
function attemptCount<F extends AttemptCountField>(field: F, value: number | undefined,
  gap: string | undefined): Pick<AttemptCounts, F | `${F}_unreported_reason`> {
  const count: Partial<Record<string, number | string | null>> = gap === undefined && value !== undefined
    && Number.isSafeInteger(value) && value >= 0 ? { [field]: value }
    : { [field]: null, [`${field}_unreported_reason`]: gap ?? `${field}-not-reported` };
  return count as Pick<AttemptCounts, F | `${F}_unreported_reason`>;
}

type AttemptCountField = "turns" | "model_steps" | "uncached_input_tokens" | "cached_input_tokens";

/** W1-T12151: the counts an attempt row carries; each is the reported number, or `null` beside its named reason. */
export interface AttemptCounts {
  turns: number | null;
  turns_unreported_reason?: string;
  /** Codex rows only: completed model-output and tool-call items inside the turns. */
  model_steps?: number | null;
  model_steps_unreported_reason?: string;
  uncached_input_tokens: number | null;
  uncached_input_tokens_unreported_reason?: string;
  cached_input_tokens: number | null;
  cached_input_tokens_unreported_reason?: string;
}

/** W1-T12151: every count an attempt row carries, as a named gap, for a row that has no worker result to read one from. */
export function unreportedAttemptCounts(reason: string): AttemptCounts {
  return { ...attemptCount("turns", undefined, reason), ...attemptCount("uncached_input_tokens", undefined, reason),
    ...attemptCount("cached_input_tokens", undefined, reason) };
}

export function benchmarkResourceGapFields(reason: string) {
  return { served_model_unavailable_reason: reason, billing_mode_unavailable_reason: reason,
    cost_unavailable_reason: reason, turns_unreported_reason: reason, model_steps_unreported_reason: reason,
    uncached_input_tokens_unreported_reason: reason, cached_input_tokens_unreported_reason: reason };
}

/** W1-T12151: attempt counts. `tokens` remains unchanged for older readers. */
function attemptCounts(result: WorkerResult, observedEnvelope: boolean, tokensObserved: boolean,
  usageState: string | undefined): AttemptCounts {
  const codex = result as WorkerResult & { modelSteps?: number };
  const absent = result.outputRetention?.completion?.state === "absent";
  const turnGap = !observedEnvelope ? "worker-result-envelope-not-reported"
    : result.provider === "codex" && absent ? "codex-stdout-report-absent" : undefined;
  const tokenGap = !observedEnvelope ? "worker-result-envelope-not-reported"
    : result.provider === "cash" ? "cash-input-token-split-differs-by-deployment-api"
      : usageState === "partial" ? "worker-token-usage-partial"
        : usageState === "unavailable" || !tokensObserved ? "worker-token-usage-unavailable" : undefined;
  const { input, cacheRead } = result.tokens;
  const uncached = result.provider === "codex" ? input - cacheRead : input;
  return {
    ...attemptCount("turns", result.numTurns, turnGap),
    ...(result.provider === "codex"
      ? attemptCount("model_steps", codex.modelSteps, turnGap ?? (codex.modelSteps === undefined ? "codex-model-steps-not-counted" : undefined))
      : {}),
    ...attemptCount("uncached_input_tokens", uncached, tokenGap),
    ...attemptCount("cached_input_tokens", cacheRead, tokenGap),
  };
}

/** Keep the billing derivation at the canonical worker boundary, including cash-provider calls.
 * An empty result envelope carries default usage zeros, not observations. Codex CLI currently
 * supplies zero placeholders when dollars or token usage are not reported. */
export function benchmarkWorkerAttemptResources(result: WorkerResult, lane?: string) {
  const fields = workerLedgerFields(result);
  const observedEnvelope = typeof result.subtype === "string" && result.subtype.length > 0;
  const costEnvelopeObserved = observedEnvelope
    && ((lane !== "sweep-fix" && lane !== "paired-trial") || result.outputRetention?.originalSubtype !== "");
  const codexPlaceholder = result.provider === "codex";
  const costObserved = costEnvelopeObserved && !(codexPlaceholder && result.costUsd === 0);
  const costReason = (lane !== "isolation" && lane !== "sweep-fix" && lane !== "paired-trial") || costObserved ? undefined
    : !costEnvelopeObserved ? "worker-result-envelope-not-reported"
      : codexPlaceholder && result.outputRetention?.completion?.state === "absent" ? "codex-stdout-report-absent"
        : codexPlaceholder && fields.billing_mode === "subscription" ? "subscription-cost-not-reported"
          : "worker-cost-not-reported";
  const tokenEnvelopeObserved = observedEnvelope
    && ((lane !== "review" && lane !== "paired-trial") || result.outputRetention?.originalSubtype !== "");
  // Usage completeness is independent of subtype; the paired worker's parser supplies this state.
  const tokensObserved = lane === "paired-trial" && fields.token_usage_state === "observed"
    || tokenEnvelopeObserved && (fields.token_usage_state === undefined
    ? !(codexPlaceholder && result.tokens.input === 0 && result.tokens.output === 0
      && result.tokens.cacheRead === 0 && result.tokens.cacheCreation === 0)
    : fields.token_usage_state === "observed");
  // Retain only stream states: file reasons and result text are not attempt metadata.
  const retention = fields.output_retention;
  const outputRetention = retention ? Object.fromEntries(
    (["text", "blocks", "stdout", "stderr", "completion"] as const).flatMap((channel) => {
      const state = retention[channel]?.state;
      return state === undefined ? [] : [[channel, { state }]];
    })) : undefined;
  const servedModelSource = (result as { servedModelSource?: unknown }).servedModelSource;
  return {
    // The private ledger row owns attempt identity and the call's one full copy of its evidence (W1-T18003); the
    // public-safe benchmark envelope below holds neither.
    ...workerEvidenceFields(result),
    served_model: fields.served_model,
    // W1-T12151: the source the Codex command wrote that named the served model.
    ...(fields.served_model !== null && result.provider === "codex" && typeof servedModelSource === "string"
      ? { served_model_source: servedModelSource } : {}),
    ...attemptCounts(result, observedEnvelope, tokensObserved, fields.token_usage_state),
    ...(outputRetention === undefined ? {} : { output_retention: outputRetention }),
    // W1-T10877: the sampling pin the cash request carried, from the table openWeightTemperatureField reads.
    ...(result.provider === "cash" && Object.hasOwn(OPENWEIGHT_TEMPERATURE, fields.model)
      ? { sampling_pin: { deployment: fields.model, temperature: OPENWEIGHT_TEMPERATURE[fields.model] ?? null } } : {}),
    ...(result.openWeightCapacityShortfall ? { capacity_shortfall: true } : {}),
    // W1-T10877: every producer (implement/fix via recordBenchmarkWorkerAttempt, dispatch fallbacks, non-dispatch
    // spawns) carries the terminal evidence the snapshot's budget-refusal and per-minute-fit cells read.
    terminal_evidence: nonDispatchTerminalEvidence(result),
    // W1-T10877: the typed class of a returned model failure, so attribution reads reply-<class> without parsing stderr.
    ...(result.openWeightErrorClass ? { error_class: result.openWeightErrorClass } : {}),
    // W1-T10877: a signal-killed call is an infrastructure kill, not attributable; its exit must reach the receipt.
    ...(fields.worker_exit === undefined ? {} : { worker_exit: fields.worker_exit }),
    ...(fields.worker_exit_signal === undefined ? {} : { worker_exit_signal: fields.worker_exit_signal }),

    // W1-T4650: the reason rides beside the null it explains; dropping it left every row generic.
    ...(fields.served_model_reason !== undefined ? { served_model_reason: fields.served_model_reason } : {}),
    worker_duration_ms: fields.worker_duration_ms,
    ...(observedEnvelope || lane === "isolation" ? { billing_mode: fields.billing_mode } : {}),
    ...(tokensObserved ? { tokens: fields.tokens } : {}),
    ...((lane !== "review" && lane !== "paired-trial") || tokensObserved ? {} : {
      tokens_unavailable_reason: !tokenEnvelopeObserved && (lane !== "paired-trial" || fields.token_usage_state === undefined)
        ? "worker-result-envelope-not-reported"
        : fields.token_usage_state === "partial" ? "worker-token-usage-partial"
          : fields.token_usage_state === "unavailable" ? "worker-token-usage-unavailable" : "worker-tokens-not-reported",
    }),
    ...(fields.token_usage_state === undefined ? {} : { token_usage_state: fields.token_usage_state }),
    ...(costObserved ? { total_cost_usd: fields.total_cost_usd } : {}),
    ...(costReason === undefined ? {} : { cost_unavailable_reason: costReason }),
    ...(observedEnvelope && fields.notional_cost_usd !== undefined ? { notional_cost_usd: fields.notional_cost_usd } : {}),
  };
}

/** One worker call, including non-final recon/repair calls. This is not a verified task outcome. */
export function benchmarkRunAttemptReceipt(row: Record<string, unknown>) {
  if (row.step !== "worker.attempt") return undefined;
  return {
    version: BENCHMARK_RUN_VERSION,
    phase: "attempt" as const,
    assignmentJoin: row.assignment_observed === false
      ? unavailable("assignment-not-observed-in-run")
      : typeof row.selection_assignment_id === "string" && row.selection_assignment_id.length > 0
      ? { state: "observed" as const, value: true as const }
      : unavailable("assignment-id-not-reported"),
    ...callEvidence(row),
  };
}

export function benchmarkRunTerminalReceipt(row: Record<string, unknown>, assignmentObserved: boolean) {
  // The task verdict is distinct from each worker-attempt receipt. Legacy consumers retain
  // this phase until the cohort builder can join end-to-end verification separately.
  if (row.step !== "verdict" || !assignmentObserved || typeof row.selection_assignment_id !== "string"
    || row.selection_assignment_id.length === 0) return undefined;
  return { version: BENCHMARK_RUN_VERSION, phase: "terminal" as const, ...callEvidence(row) };
}

/** W1-T4613: set on a spawn's args by a caller that writes that worker's assignment + attempt
 * receipts itself (the fix rung), so a receipt-writing wrapper beneath it stands aside instead of
 * receipting one worker call twice. A symbol survives every wrapper's args spread and never
 * reaches a serialized ledger row. */
export const CALLER_OWNS_BENCHMARK_RECEIPT: unique symbol = Symbol("rmd.callerOwnsBenchmarkReceipt");

export function withCallerOwnedReceipt(args: SpawnWorkerArgs): SpawnWorkerArgs {
  return { ...args, [CALLER_OWNS_BENCHMARK_RECEIPT]: true } as SpawnWorkerArgs;
}

export function callerOwnsBenchmarkReceipt(args: SpawnWorkerArgs): boolean {
  return (args as { [CALLER_OWNS_BENCHMARK_RECEIPT]?: boolean })[CALLER_OWNS_BENCHMARK_RECEIPT] === true;
}

/** W1-T4645: the task and run a judge lane's receipts name. Symbol-keyed like the marker above, so
 *  it rides every args spread to the receipt wrapper and never reaches the router, which seeds its
 *  auction draw on `taskId`/`runId` (`auctionDrawSeed`): naming the run cannot move the provider,
 *  model or effort that serves it. */
export const BENCHMARK_RECEIPT_IDENTITY: unique symbol = Symbol("rmd.benchmarkReceiptIdentity");

type ReceiptIdentity = { taskId: string; runId: string; guardrailLane?: string };

export function withReceiptIdentity(args: SpawnWorkerArgs, identity: ReceiptIdentity): SpawnWorkerArgs {
  return { ...args, [BENCHMARK_RECEIPT_IDENTITY]: { ...identity } } as SpawnWorkerArgs;
}

export function receiptIdentity(args: SpawnWorkerArgs): Partial<ReceiptIdentity> {
  return (args as { [BENCHMARK_RECEIPT_IDENTITY]?: ReceiptIdentity })[BENCHMARK_RECEIPT_IDENTITY] ?? {};
}

/** W1-T14146: the work a non-dispatch caller knows when its worker is assigned — the review lane's, its PR's plan
 *  task's class — for {@link benchmarkNonDispatchSpawn}'s assignment receipt. Symbol-keyed like the identity above,
 *  so it rides the call's args to the receipt wrapper and never reaches the router. */
export const BENCHMARK_RECEIPT_WORK: unique symbol = Symbol("rmd.benchmarkReceiptWork");

export function withReceiptWork(args: SpawnWorkerArgs, work: Pick<BenchmarkWorkInput, "taskClass" | "risk">): SpawnWorkerArgs {
  return { ...args, [BENCHMARK_RECEIPT_WORK]: { ...work } } as SpawnWorkerArgs;
}

/** W1-T12152: reads the record of the task a call names. Absent means no record exists; a throw means it was unreadable. */
export type BenchmarkTaskWorkReader = (taskId: string) => BenchmarkTaskWork | undefined;

/** W1-T12152: the task facts a non-dispatch assignment records. Carried work with a class means the caller resolved the
 *  task, so its record fills the risk; carried work with no class is the caller's own "no class" (an untasked review, a
 *  head task that did not resolve: W1-T14146) and is kept. A call carrying nothing records its named task's class and
 *  risk, or the named reason it has none. */
export function nonDispatchTaskWork(args: SpawnWorkerArgs, readTask?: BenchmarkTaskWorkReader): BenchmarkTaskWork {
  const carried = (args as { [BENCHMARK_RECEIPT_WORK]?: Pick<BenchmarkWorkInput, "taskClass" | "risk"> })[BENCHMARK_RECEIPT_WORK];
  if (carried !== undefined && !carried.taskClass) return carried;
  const { noTaskReason, ...record } = namedTaskWork(args.taskId ?? receiptIdentity(args).taskId, readTask);
  return carried === undefined ? { ...record, ...(noTaskReason ? { noTaskReason } : {}) } : { ...record, ...carried };
}

/** W1-T12152: the class and risk of the task a non-dispatch call names, or the named reason its work has none. */
export function namedTaskWork(taskId: string | undefined, readTask: BenchmarkTaskWorkReader | undefined): BenchmarkTaskWork {
  if (!taskId) return { noTaskReason: "work-has-no-task" };
  if (!readTask) return { noTaskReason: "task-record-not-read-by-lane" };
  try {
    return readTask(taskId) ?? { noTaskReason: "named-task-has-no-record" };
  } catch {
    // An unreadable record is a named gap, never a dropped receipt or a blocked worker.
    const reason = "task-record-unreadable";
    return { noTaskReason: reason };
  }
}

/** W1-T12152: reads the plan record of the task a non-dispatch call names — its shard under `planDir/tasks.d`, else the
 *  monolith, parsed only when its text names the id — for the class and risk its assignment receipt records. */
export function planTaskBenchmarkWork(planDir: string): BenchmarkTaskWorkReader {
  return (taskId) => {
    const shardDir = join(planDir, "tasks.d");
    const shards = existsSync(shardDir)
      ? readdirSync(shardDir).filter((name) => name.endsWith(".yaml") && isTaskShardName(name, taskId)).map((name) => join(shardDir, name)) : [];
    const monolith = join(planDir, "tasks.yaml");
    const texts = shards.map((shard) => ({ path: shard, text: readFileSync(shard, "utf8") }));
    if (texts.length === 0 && existsSync(monolith)) texts.push({ path: monolith, text: readFileSync(monolith, "utf8") });
    for (const { path, text } of texts) {
      if (!text.includes(taskId)) continue;
      const task = parseTasksFromYaml(text, path, undefined, {}, "preserve-external").find((t) => t.id === taskId);
      if (task) return taskRecordBenchmarkWork(task);
    }
    return undefined;
  };
}

/** W1-T12152: the lanes that fix a pull request's task read that task's record even when their caller hands no reader —
 *  the one-shot `rmd sweep` fix rung's default spawn (`benchmarkNonDispatchSpawn("sweep-fix")`) included. */
/** W1-T12152: a lane with the reader of its named task's record, for a caller that reads a plan other than the repository's. */
export interface NonDispatchLane { lane: string; readTask: BenchmarkTaskWorkReader }

/** The plan of the checkout this module runs from (src/lib/ -> the checkout root), read without repo-location's argv cost. */
const harnessPlanDir = (): string => join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), "plan");

const LANES_THAT_READ_THEIR_TASK: ReadonlySet<string> = new Set(["sweep-fix"]);

type GuardrailAttempt = { signal: "relint-used" | "judge-retry"; attempt: number };
const guardrailAttemptContext = new AsyncLocalStorage<GuardrailAttempt>();

/** Receipt-only loop position, scoped across async callbacks without changing the routed request. */
export function withGuardrailAttempt<T>(signal: GuardrailAttempt["signal"], attempt: number, run: () => T): T {
  return guardrailAttemptContext.run({ signal, attempt }, run);
}

/** W1-T4616: where a worker-call receipt may be written. MEASURED 2026-09-27: most of the ~105/h
 *  `spawn-threw-before-result` rows came from TEST processes — a suite under `node --test` that
 *  reached a real judge spawn with no explicit config resolved the default config's root, which is
 *  the operator's or daemon's LIVE ledger, and wrote fake failed attempts into production evidence.
 *  Under the test runner, only an explicitly supplied config names an evidence ledger. */
export function benchmarkEvidenceLedgerPath(
  config: Config | undefined, load: () => Config = loadConfig,
): string | undefined {
  if (config) return ledgerPathFor(config);
  return isTestRunner() ? undefined : ledgerPathFor(load());
}

/** PRIMARY CONTROL (W1-T4616): the longest redacted error message a failed-spawn receipt keeps. */
export const SPAWN_FAILURE_MESSAGE_MAX_CHARS = 240;

/** PRIMARY CONTROL (W1-T15168): the most bytes of a failed attempt's stderr its `worker.attempt` row keeps. */
export const FAILED_ATTEMPT_STDERR_TAIL_BYTES = 600;

const STDERR_SECRET_NAME = String.raw`[A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|credential|authorization|cookie)[A-Za-z0-9_.-]*`;
const STDERR_AUTH_SCHEME = String.raw`(?:bearer|basic|token|api-?key|digest|jwt|oauth|negotiate|ntlm)`;
/** Provider CLI stderr shapes the shared redactor misses, applied BEFORE it: base64url keys (`_` included), a
 *  scheme word WITH its credential (so no later rule eats the scheme and strands the credential), an auth
 *  header's WHOLE value, and a secret-named pair whose name or value is (escaped-)quoted or scheme-prefixed. */
const STDERR_REDACTIONS: readonly { pattern: RegExp; replace: (...groups: string[]) => string }[] = [
  { pattern: /(?<![A-Za-z0-9])(?:sk|pk|rk|xai)[-_][A-Za-z0-9_-]{16,}|(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{30,}/g,
    replace: () => "<redacted>" },
  { pattern: new RegExp(String.raw`\b(${STDERR_AUTH_SCHEME})\s+[A-Za-z0-9._~+/=-]{8,}`, "gi"),
    replace: (_m, scheme) => `${scheme} <redacted>` },
  { pattern: /(\\*["'])?\b((?:proxy-)?authorization|(?:set-)?cookie)\1(\s*[:=]\s*)(?![\\"'])[^\r\n]+/gi,
    replace: (_m, q, name, sep) => `${q}${name}${q}${sep}<redacted>` },
  { pattern: new RegExp(String.raw`(\\*["'])?\b(${STDERR_SECRET_NAME})\1(\s*[:=]\s*)` +
      String.raw`(?:(\\*["'])(?:[^\r\n]*?\4|[^\r\n]*)|(?:${STDERR_AUTH_SCHEME}\s+)?[^\s"',;{}\[\]\\]+)`, "gi"),
    replace: (_m, q, name, sep, vq) => `${q}${name}${q}${sep}${vq ? `${vq}<redacted>${vq}` : "<redacted>"}` },
];

/** `stderr` with every recognised secret replaced: the stderr-specific shapes, then the shared secret redactor. */
export function redactAttemptStderr(stderr: string): string {
  const local = STDERR_REDACTIONS.reduce((out, { pattern, replace }) => out.replace(pattern, (...args: unknown[]) =>
    replace(...args.slice(0, -2).map((group) => (typeof group === "string" ? group : "")))), stderr);
  return redactProofOutput(local);
}

/** W1-T15168: the redacted stderr tail a FAILED attempt's receipt keeps, so an early provider exit (for example
 *  Codex `error_exit_1` in a few seconds, with no session file) can be read from the ledger. INVARIANT
 *  no-secret-reaches-the-ledger: the whole stderr passes {@link redactAttemptStderr} (ending in the shared secret
 *  redactor) BEFORE it is cut, so a secret is never sliced into a fragment no pattern matches. A successful
 *  attempt, or one with no stderr, gets no field. */
export function failedAttemptStderrTail(result: Pick<WorkerResult, "subtype" | "stderr"> | undefined): { stderr_tail?: string } {
  // Reading the result never costs the row: a throwing getter yields no tail, never a lost worker.attempt receipt.
  try {
    if (result === undefined || typeof result.subtype !== "string" || result.subtype === "success") return {};
    if (typeof result.stderr !== "string" || result.stderr.trim().length === 0) return {};
    const bytes = Buffer.from(redactAttemptStderr(result.stderr), "utf8");
    const tail = bytes.length > FAILED_ATTEMPT_STDERR_TAIL_BYTES
      ? bytes.subarray(bytes.length - FAILED_ATTEMPT_STDERR_TAIL_BYTES).toString("utf8").replace(/^\uFFFD+/, "")
      : bytes.toString("utf8");
    return { stderr_tail: tail };
  } catch {
    // A throwing getter on the result means no tail is readable; the worker.attempt row still lands without one.
    return {};
  }
}

/** W1-T12151: why a row for a spawn that threw before its result carries no count. */
export const SPAWN_THREW_BEFORE_RESULT = "spawn-threw-before-result";

/** W1-T4616: the cause of a spawn that threw before returning — its class, code and a bounded message
 *  with paths, credentials and long tokens redacted — and whether it failed before any model was
 *  selected, so the attempt is a counted coverage gap rather than a model's failure. */
export function spawnFailureDetail(error: unknown, assignmentObserved: boolean,
  observations?: WeakMap<object, { servedModel: string | null; servedModelReason?: string }>): Record<string, unknown> {
  const errorClass = error instanceof Error ? error.constructor.name || "Error" : typeof error;
  const code = error !== null && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code : undefined;
  const raw = error instanceof Error ? error.message : String(error);
  const message = raw
    .replace(/\b(?:sk|ghp|gho|ghs|ghu|xox[abp])[-_][A-Za-z0-9_-]{6,}/g, "<secret>")
    .replace(/(?:~|\.{1,2})?(?:\/[^\s/:'"`]+){2,}\/?/g, "<path>")
    .replace(/[A-Za-z0-9+_=-]{32,}/g, "<token>")
    .replace(/\s+/g, " ").trim().slice(0, SPAWN_FAILURE_MESSAGE_MAX_CHARS);
  return { pre_selection: !assignmentObserved, error_class: errorClass, ...(code ? { error_code: code } : {}), error_message: message,
    ...thrownServedModelEvidence(error, observations), ...unreportedAttemptCounts(SPAWN_THREW_BEFORE_RESULT) };
}

/** W1-T13868: named when a getter on the thrown error or its `cause` chain throws while its served model is read. */
export const THROWN_SERVED_MODEL_UNREADABLE = "the thrown error's served-model evidence could not be read";

/** Reading evidence never replaces the rejection or drops the row: a throwing getter is named, not propagated. */
function thrownServedModelEvidence(error: unknown,
  observations: WeakMap<object, { servedModel: string | null; servedModelReason?: string }> | undefined): Record<string, string | null> {
  try {
    const thrown = thrownServedModel(error, observations);
    if (Object.keys(thrown).length > 0 || observations === undefined) return thrown;
    // A wrapper's error (the quiet-worker watchdog's round end) replaced a result the worker had returned, or replaced
    // an error the adapter threw after its stream named a model.
    return servedModelEvidence(returnedServedModelOf(observations) ?? thrownInCallServedModelOf(observations));
  } catch { const reason = THROWN_SERVED_MODEL_UNREADABLE; return { served_model: null, served_model_reason: reason }; }
}

/** W1-T13868: the served model (or its named reason) a provider attached to an error thrown after its
 *  response named one (`withObservedServedModel` in worker-provider.ts), on the error or its `cause` chain.
 *  Absent when none carries either. */
function thrownServedModel(error: unknown,
  observations: WeakMap<object, { servedModel: string | null; servedModelReason?: string }> | undefined, depth = 0): Record<string, string | null> {
  if (error === null || typeof error !== "object" || depth > 4) return {};
  // A wrapper such as WorkerAbandonedError keeps the provider's own error as its `cause`.
  // The side table holds the observation even for a frozen error; an own property is the older shape.
  // With a call's own table, that table speaks first; a record made outside every call's scope is the fallback (the
  // fix lane's receipt scope can open after the observation was made). A property is never read there: on a shared
  // error it may be another call's evidence.
  const observed: { servedModel?: unknown; servedModelReason?: unknown } | undefined = observations !== undefined
    ? observedServedModelOf(error, observations) ?? unscopedObservedServedModelOf(error)
    : observedServedModelOf(error) ?? ("servedModel" in error ? error as { servedModel?: unknown; servedModelReason?: unknown } : undefined);
  if (observed === undefined) return thrownServedModel((error as { cause?: unknown }).cause, observations, depth + 1);
  return servedModelEvidence(observed);
}

function servedModelEvidence(observed: { servedModel?: unknown; servedModelReason?: unknown } | undefined): Record<string, string | null> {
  if (observed === undefined) return {};
  const { servedModel, servedModelReason } = observed;
  if (typeof servedModel === "string" && servedModel.trim().length > 0 && servedModel.length <= 128) return { served_model: servedModel };
  return typeof servedModelReason === "string" && servedModelReason.length > 0
    ? { served_model: null, served_model_reason: servedModelReason.slice(0, SPAWN_FAILURE_MESSAGE_MAX_CHARS) } : {};
}

/** W1-T4639: the join half of a `worker.attempt` receipt — the assignment id it answers, or a named
 *  reason the row can carry none: the spawn threw before any assignment was written, or a result came
 *  back with no assignment observed. An attempt row is never silently unjoined. */
export function attemptAssignmentJoin(assignmentId: string | undefined, threw: boolean): Record<string, string> {
  if (assignmentId) return { selection_assignment_id: assignmentId };
  return { selection_assignment_unavailable_reason: threw ? "spawn-threw-before-assignment" : "assignment-not-observed" };
}

/** The dispatch lane's model-fallback observer: one `worker.attempt` row per failed attempt. */
export function dispatchFallbackObserver(
  log: (step: string, fields: Record<string, unknown>) => void,
  caller?: SpawnWorkerArgs["onModelFallbackAttempt"],
): NonNullable<SpawnWorkerArgs["onModelFallbackAttempt"]> {
  return (attempt) => {
    let resources: Record<string, unknown> = {
      served_model_reason: "worker-result-not-reported",
      terminal_evidence: { state: "unavailable", reason: "worker-result-not-reported" },
    };
    try { if (attempt.result) resources = benchmarkWorkerAttemptResources(attempt.result); }
    catch (error) {
      const reason = "worker-result-fields-unavailable";
      resources = { benchmark_run_unavailable_reason: reason, ...benchmarkResourceGapFields(reason) };
      console.error(JSON.stringify({ event: "benchmark.dispatch_fallback_resource_unavailable", reason,
        error_class: error instanceof TypeError ? "TypeError" : error instanceof Error ? "Error" : "non-error" }));
    }
    try { log("worker.attempt", { ...attemptAssignmentJoin(attempt.selectionAssignmentId, false),
      attempted_model: attempt.model, success: false, worker_failure: attempt.reason, ...resources }); }
    catch { console.error(JSON.stringify({ event: "benchmark.dispatch_fallback_attempt_unavailable",
      reason: "ledger-write-failed" })); }
    try { caller?.(attempt); }
    catch { console.error(JSON.stringify({ event: "benchmark.dispatch_fallback_hook_unavailable",
      reason: "caller-hook-failed" })); }
  };
}

/** Terminal status and reported reservation facts survive independently of fallible usage reads.
 * These are neither a transport counter nor a second accounting authority. In particular, a
 * budget refusal or missing price cannot establish whether the provider was invoked. */
function nonDispatchTerminalEvidence(result: WorkerResult | undefined) {
  if (result === undefined) return unavailable("worker-result-not-reported");
  try {
    const flag = (value: unknown) => typeof value === "boolean" ? { state: "observed" as const, value }
      : unavailable(value === undefined ? "terminal-field-not-reported" : "invalid-terminal-field");
    const amount = (value: unknown) => observedNonnegative(value,
      value === undefined ? "terminal-field-not-reported" : "invalid-terminal-field");
    const subtype = result.subtype;
    return { state: "observed" as const,
      resultSubtype: typeof subtype === "string" && /^[a-z0-9_-]{1,80}$/i.test(subtype)
        ? { state: "observed" as const, value: subtype }
        : unavailable(subtype === undefined || subtype === "" ? "terminal-field-not-reported" : "invalid-terminal-field"),
      isError: flag(result.isError), apiError: flag(result.apiError),
      invocation: result.notStarted !== undefined
        ? { state: "observed" as const, value: "not-started" as const, reason: result.notStarted }
        : unavailable("provider-invocation-not-reported"),
      allowanceRefused: flag(result.budgetRefused),
      reservedUsd: amount(result.budgetReservedUsd), settledUsd: amount(result.budgetSettledUsd) };
  } catch { return { state: "unavailable" as const, reason: "worker-terminal-fields-unavailable" }; }
}

/** Capture an auxiliary worker call without turning telemetry into a worker or PR gate. The
 * caller's existing assignment sink remains authoritative when one is supplied. The assignment receipt
 * records the work a call carries ({@link withReceiptWork}) and its named task's record through `readTask`
 * ({@link nonDispatchTaskWork}); work with no task records the lane and the named reason. */
export function benchmarkNonDispatchSpawn(
  laneOrReader: string | NonDispatchLane, raw: typeof spawnWorker = spawnWorker,
): typeof spawnWorker {
  const lane = typeof laneOrReader === "string" ? laneOrReader : laneOrReader.lane;
  const readTask = typeof laneOrReader === "string"
    ? (LANES_THAT_READ_THEIR_TASK.has(lane) ? planTaskBenchmarkWork(harnessPlanDir()) : undefined)
    : laneOrReader.readTask;
  return async (requested) => {
    // The host memory budget reserves (and learns) by class, and the lane names it: a caller's own class still wins.
    const args: SpawnWorkerArgs = { ...requested, workerClass: requested.workerClass ?? workerClassOfLane(lane), memoryLane: lane };
    // W1-T4613: the caller already receipts this worker; a second pair would count it twice.
    if (callerOwnsBenchmarkReceipt(args)) return raw(args);
    let observedAssignmentId: string | undefined;
    const observedAssignmentIds = new Set<string>();
    const terminalAssignmentIds = new Set<string>();
    const terminalResults = new WeakSet<WorkerResult>();
    const named = receiptIdentity(args);
    const guardrailAttempt = guardrailAttemptContext.getStore();
    const write = (step: string, fields: Record<string, unknown>): void => {
      const path = benchmarkEvidenceLedgerPath(args.config);
      if (path === undefined) return;
      const assignmentId = step === "worker.assignment"
        ? (fields.worker_assignment as WorkerSelectionAssignment).id : fields.selection_assignment_id;
      appendLedger(path, {
        run_id: args.runId ?? named.runId ?? `${lane}-${typeof assignmentId === "string" ? assignmentId : "unassigned"}`,
        task_id: args.taskId ?? named.taskId ?? lane.toUpperCase(), step, lane,
        ...(named.guardrailLane === undefined ? {} : { guardrail_lane: named.guardrailLane }), ...fields,
      });
    };
    const recordAttempt = (fields: Record<string, unknown>, result?: WorkerResult): void => {
      try {
        const id = typeof fields.selection_assignment_id === "string" && fields.selection_assignment_id.length > 0
          ? fields.selection_assignment_id : undefined;
        if (id ? terminalAssignmentIds.has(id) : result !== undefined && terminalResults.has(result)) return;
        // W1-T18353: a thrown or result-less paired-trial attempt names why it has no cost; it is never given an amount.
        if ((lane === "isolation" || lane === "sweep-fix" || lane === "paired-trial") && fields.total_cost_usd === undefined && fields.cost_unavailable_reason === undefined) {
          fields = { ...fields, cost_unavailable_reason: "worker-result-not-reported" };
        }
        if ((lane === "review" || lane === "paired-trial") && fields.tokens === undefined && fields.tokens_unavailable_reason === undefined) {
          fields = { ...fields, tokens_unavailable_reason: fields.benchmark_run_unavailable_reason
            ?? fields.worker_failure ?? "worker-result-not-reported" };
        }
        const row = { step: "worker.attempt", ...fields,
          assignment_observed: id !== undefined && observedAssignmentIds.has(id) };
        write("worker.attempt", { ...fields, ...(guardrailAttempt ? { guardrail_attempt: guardrailAttempt } : {}),
          // W1-T15168: a failed attempt keeps its redacted stderr tail; a successful one keeps none.
          ...failedAttemptStderrTail(result), benchmark_run: benchmarkRunAttemptReceipt(row) });
        if (id) terminalAssignmentIds.add(id);
        if (result !== undefined) terminalResults.add(result);
      } catch {
        // A missing sink is coverage debt, never a reason to retry or change the worker result.
        console.error(JSON.stringify({ event: "benchmark.non_dispatch_attempt_unavailable", lane, reason: "ledger-write-failed" }));
      }
    };
    let result: WorkerResult;
    // W1-T13868: this call's own served-model observations, never another call's that threw the same shared error.
    const servedModelObservations = new WeakMap<object, { servedModel: string | null; servedModelReason?: string }>();
    try {
      result = await observeServedModelsPerCall(servedModelObservations, () => raw({ ...args, onSelectionAssignment: (assignment) => {
        observedAssignmentId = undefined;
        try {
          write("worker.assignment", { worker_assignment: assignment,
            benchmark_run: benchmarkRunAssignmentReceipt(assignment, nonDispatchBenchmarkWork(lane, nonDispatchTaskWork(args, readTask)),
              nonDispatchWorkerStack) });
          observedAssignmentIds.add(assignment.id);
          observedAssignmentId = assignment.id;
        } catch {
          console.error(JSON.stringify({ event: "benchmark.non_dispatch_assignment_unavailable", lane, reason: "ledger-write-failed" }));
        }
        // A failed benchmark sink must not skip the caller's existing assignment callback.
        args.onSelectionAssignment?.(assignment);
      }, onModelFallbackAttempt: (attempt) => {
        const terminal = nonDispatchTerminalEvidence(attempt.result);
        let resources: Record<string, unknown> = {};
        try { if (attempt.result) resources = benchmarkWorkerAttemptResources(attempt.result, lane); }
        catch (error) {
          const reason = "worker-result-fields-unavailable";
          resources = { benchmark_run_unavailable_reason: reason, ...benchmarkResourceGapFields(reason) };
          console.error(JSON.stringify({ event: "benchmark.non_dispatch_resource_unavailable", lane, reason,
            error_class: error instanceof TypeError ? "TypeError" : error instanceof Error ? "Error" : "non-error" }));
        }
        recordAttempt({ ...attemptAssignmentJoin(attempt.selectionAssignmentId, false),
          attempted_model: attempt.model, success: false, worker_failure: attempt.reason,
          terminal_evidence: terminal, ...resources }, attempt.result);
        // A successor can fail before emitting an assignment. Never attribute that failure to the departed selection.
        if (observedAssignmentId === attempt.selectionAssignmentId) observedAssignmentId = undefined;
        try { args.onModelFallbackAttempt?.(attempt); }
        catch { console.error(JSON.stringify({ event: "benchmark.non_dispatch_fallback_hook_unavailable", lane })); }
      } }));
    } catch (error) {
      recordAttempt({ ...attemptAssignmentJoin(observedAssignmentId, true),
        success: false, worker_failure: "spawn-threw-before-result",
        ...spawnFailureDetail(error, observedAssignmentId !== undefined, servedModelObservations) });
      throw error;
    }
    const assignmentId = result.selectionAssignmentId ?? observedAssignmentId;
    const observedEnvelope = typeof result.subtype === "string" && result.subtype.length > 0;
    // spawnWorker normalizes terminal status independently of the provider's subtype.
    const returnedOutcome = lane === "paired-trial" ? result.executionEvidence?.execution.terminal : undefined;
    const success = result.isError || result.apiError || result.usageRefusal ? false
      : returnedOutcome === undefined ? observedEnvelope ? true : undefined
      : returnedOutcome.state === "observed" ? returnedOutcome.value === "success" : undefined;
    const terminal = nonDispatchTerminalEvidence(result);
    let resources: Record<string, unknown>;
    try { resources = benchmarkWorkerAttemptResources(result, lane); }
    catch (error) {
      const reason = "worker-result-fields-unavailable";
      resources = { benchmark_run_unavailable_reason: reason, ...benchmarkResourceGapFields(reason) };
      console.error(JSON.stringify({ event: "benchmark.non_dispatch_resource_unavailable", lane, reason,
        error_class: error instanceof TypeError ? "TypeError" : error instanceof Error ? "Error" : "non-error" }));
    }
    recordAttempt({ ...attemptAssignmentJoin(assignmentId, false),
      ...(success === undefined ? {} : { success }), terminal_evidence: terminal, ...resources }, result);
    return result;
  };
}

/** W1-T4644: the failure an orphaned assignment's receipt names — its worker died with its process. */
export const ORPHANED_BY_PROCESS_EXIT = "orphaned-by-process-exit";
const ORPHAN_EVIDENCE_REASON = "worker-process-exited-before-result";

/** The trailing epoch-ms stamp every minted run id carries (`<task>-<ms>`, `review-PR<n>-<ms>`). */
export const RUN_ID_EPOCH_RE = /-(\d{13})$/;

export interface OrphanedRun { runId: string; taskId: string; startedAt?: string; detectedBy: string }

/** The earliest instant the run can have written a row: its run id's stamp or its lock's start. */
export function orphanedRunWindowStart(run: Pick<OrphanedRun, "runId" | "startedAt">): string | undefined {
  const starts: number[] = [];
  const stamp = RUN_ID_EPOCH_RE.exec(run.runId)?.[1];
  if (stamp !== undefined) starts.push(Number(stamp));
  const locked = run.startedAt === undefined ? Number.NaN : Date.parse(run.startedAt);
  if (Number.isFinite(locked)) starts.push(locked);
  return starts.length === 0 ? undefined : fixedClock(Math.min(...starts)).iso();
}

/** The run's `worker.assignment` rows that no `worker.attempt` answers, one per assignment id. */
export function unreceiptedAssignments(rows: ReadonlyArray<Record<string, unknown>>, runId: string): Record<string, unknown>[] {
  const receipted = new Set<string>();
  const assignments = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (row.run_id !== runId) continue;
    if (row.step === "worker.attempt" && typeof row.selection_assignment_id === "string") receipted.add(row.selection_assignment_id);
    const assignment = row.step === "worker.assignment" ? row.worker_assignment as { id?: unknown } | undefined : undefined;
    const id = assignment && typeof assignment === "object" ? assignment.id : undefined;
    if (typeof id === "string" && id.length > 0 && !assignments.has(id)) assignments.set(id, row);
  }
  return [...assignments].filter(([id]) => !receipted.has(id)).map(([, row]) => row);
}

/** The receipt an orphaned assignment gets: a failed call whose resources are named gaps, not zeros. */
export function orphanedAttemptFields(assignmentId: string, detectedBy: string): Record<string, unknown> {
  const gap = unavailable(ORPHAN_EVIDENCE_REASON);
  const fields = { ...attemptAssignmentJoin(assignmentId, false), success: false, worker_failure: ORPHANED_BY_PROCESS_EXIT,
    orphan_detected_by: detectedBy, served_model_unavailable_reason: ORPHAN_EVIDENCE_REASON,
    billing_mode_unavailable_reason: ORPHAN_EVIDENCE_REASON, cost_unavailable_reason: ORPHAN_EVIDENCE_REASON,
    ...unreportedAttemptCounts(ORPHAN_EVIDENCE_REASON) };
  const receipt = benchmarkRunAttemptReceipt({ step: "worker.attempt", ...fields })!;
  return { ...fields, benchmark_run: { ...receipt, servedModel: gap, tokens: gap, durationMs: gap,
    accounting: { source: receipt.accounting.source, billingMode: gap, apiCostUsd: gap, subscriptionNotionalUsd: gap } } };
}

/** W1-T4644: write one receipt per unreceipted assignment of a run found orphaned. Reads only the
 *  run's own window of the ledger union, and writes nothing when that read is partial or torn,
 *  so a receipt it cannot see is never duplicated. Never throws: a receipt is evidence, not reclaim. */
export function receiptOrphanedAssignments(run: OrphanedRun, ledgerPath: string): { written: number; reason?: string } {
  let written = 0;
  try {
    const sinceTs = orphanedRunWindowStart(run);
    if (sinceTs === undefined) return { written, reason: "run-window-unknown" };
    const needle = JSON.stringify(run.runId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const read = readLedgerUnionRecordsSync(dirname(ledgerPath), { sinceTs, pattern: new RegExp(needle),
      step: ["worker.assignment", "worker.attempt"], refuseIncomplete: true });
    if (!read.ok || read.torn > 0) return { written, reason: "run-ledger-window-incomplete" };
    for (const row of unreceiptedAssignments(read.rows, run.runId)) {
      const id = (row.worker_assignment as { id: string }).id;
      appendLedger(ledgerPath, { run_id: run.runId, task_id: typeof row.task_id === "string" ? row.task_id : run.taskId,
        step: "worker.attempt", ...(typeof row.lane === "string" ? { lane: row.lane } : {}), ...orphanedAttemptFields(id, run.detectedBy) });
      written += 1;
    }
    return { written };
  } catch {
    const reason = "orphan-receipt-failed";
    return { written, reason };
  }
}

/** The in-flight lock sweep, receipting each reaped lock's run: its holder died without releasing it. */
export function sweepInflightLocksWithReceipts(inflightDir: string, ledgerPath: string,
  writeHostLockReport: typeof appendLedger = appendLedger,
): InflightSweepResult & { hostLockReport?: { written: number; reason?: string } } {
  const holders = new Map<string, InflightLockInfo>();
  const entries = existsSync(inflightDir) ? readdirSync(inflightDir) : [];
  for (const entry of entries.filter((name) => name.endsWith(".lock"))) {
    const holder = readInflightLock(inflightDir, entry.slice(0, -".lock".length));
    if (holder) holders.set(entry.slice(0, -".lock".length), holder);
  }
  const swept = sweepStaleInflightLocks(inflightDir);
  for (const taskId of swept.reaped) {
    const holder = holders.get(taskId);
    if (holder) receiptOrphanedAssignments({ runId: holder.run_id, taskId, startedAt: holder.startedAt,
      detectedBy: "inflight-lock-sweep" }, ledgerPath);
  }
  const hostLocks = swept.unverifiableForeignHost.flatMap((taskId) => {
    const holder = holders.get(taskId);
    return holder && isHostWrittenLock(holder) && Number.isFinite(Date.parse(holder.startedAt)) ? [{ taskId, holder }] : [];
  });
  if (hostLocks.length > 0) {
    const report = reportSilentHostLocks(hostLocks, ledgerPath, writeHostLockReport);
    if (report.reason) return { ...swept, hostLockReport: report };
  }
  return swept;
}

/** W1-T12316: report, never reclaim. A host-written lock's pid lives in the host's pid table, so the
 *  daemon writes one row per bound of its run's silence and leaves the lock to host-side code. */
function reportSilentHostLocks(locks: Array<{ taskId: string; holder: InflightLockInfo }>, ledgerPath: string,
  writeLedger: typeof appendLedger): { written: number; reason?: string } {
  let written = 0;
  try {
    const sinceTs = fixedClock(Math.min(...locks.map((l) => Date.parse(l.holder.startedAt)))).iso();
    const read = readLedgerUnionRecordsSync(dirname(ledgerPath), { sinceTs });
    if (!read.ok) return { written, reason: "ledger-window-incomplete" };
    const nowMs = systemClock.now();
    for (const { taskId, holder } of locks) {
      const silence = hostLockSilence(holder, read.rows, nowMs);
      if (!silence.silent || silence.boundMs === undefined) continue;
      const reportedMs = read.rows
        .filter((row) => row.step === HOST_LOCK_SILENT_STEP && row.run_id === holder.run_id && row.task_id === taskId)
        .map((row) => Date.parse(String(row.ts)))
        .filter(Number.isFinite);
      if (reportedMs.length > 0 && nowMs - Math.max(...reportedMs) < silence.boundMs) continue;
      writeLedger(ledgerPath, { run_id: holder.run_id, task_id: taskId, step: "daemon.inflight_host_lock_silent", lock_pid: holder.pid,
        lock_host: holder.host, lock_started_at: holder.startedAt, newest_row_ts: silence.newestRowTs, silent_ms: silence.silentMs,
        bound_ms: silence.boundMs, bound_source: silence.boundSource, bound_samples: silence.boundSamples,
        action: "reported only: the lock stays; host-side code tests the pid" });
      written += 1;
    }
    return { written };
  } catch (error) {
    const reason = `host-lock-report-failed: ${String((error as Error)?.message ?? error)}`;
    return { written, reason };
  }
}

/** Owns the one worker-attempt receipt on every dispatch path through the shared spawn wrapper.
 * The call/result/error is authoritative; evidence collection cannot change any of them. */
export function recordBenchmarkWorkerAttempt(
  call: () => Promise<WorkerResult>,
  log: (step: string, fields: Record<string, unknown>) => void,
  selected: () => { id: string } | undefined,
  stopPolling: () => void,
): Promise<WorkerResult> {
  // W1-T13868: this call's own served-model observations. Two calls cancelled by one signal throw ONE error, so
  // an error-keyed record shared by every call would let the second overwrite the first's model.
  const servedModelObservations = new WeakMap<object, { servedModel: string | null; servedModelReason?: string }>();
  const failed = (error: unknown): void => {
    try {
      const assignment = selected();
      log("worker.attempt", {
        ...attemptAssignmentJoin(assignment?.id, true),
        success: false,
        worker_failure: "spawn-threw-before-result",
        ...spawnFailureDetail(error, assignment !== undefined, servedModelObservations),
      });
    } catch { /* preserve the original worker error */ }
  };
  let workerCall: Promise<WorkerResult>;
  try {
    workerCall = observeServedModelsPerCall(servedModelObservations, call);
  } catch (error) {
    failed(error);
    stopPolling();
    throw error;
  }
  return workerCall.then((result) => {
    try {
      const resultId = result.selectionAssignmentId;
      const selection = selected();
      const assignmentId = resultId ?? selection?.id;
      const resultEnvelopeObserved = typeof result.subtype === "string" && result.subtype.length > 0;
      log("worker.attempt", {
        ...attemptAssignmentJoin(assignmentId, false),
        ...(resultId && selection && resultId !== selection.id ? { assignment_observed: false } : {}),
        ...(result.isError || result.apiError || result.usageRefusal
          ? { success: false }
          : resultEnvelopeObserved ? { success: true } : {}),
        ...benchmarkWorkerAttemptResources(result),
      });
    } catch { /* telemetry cannot alter the returned worker result */ }
    return result;
  }, (error: unknown) => {
    failed(error);
    throw error;
  }).finally(stopPolling);
}

/**
 * The routing receipt fields for a terminal `verdict` row — the ONE helper every terminal
 * `verdict` writer in `runTaskBody` spreads. The assignment ID joins the pre-execution policy
 * decision to this terminal receipt; the receipt then names the worker result's served model,
 * token envelope, duration, cost, and worker-level success separately from the run verdict.
 * `routed_model` rides along only when present, the same "absent when unset" discipline
 * {@link workerLedgerFields} already keeps.
 *
 * `r === null` names a PRE-SPAWN refusal (e.g. a containment/isolation preflight failure, or a
 * worker abandoned before its completion envelope arrived) — no worker outcome exists to read a
 * model off, so `model`/`served_model` are written `null` explicitly rather than omitted:
 * absent means "not written"; `null` means "checked, no worker ran" (P48).
 */
export function terminalVerdictFields(r: WorkerResult | null): {
  provider?: WorkerResult["provider"];
  model: string | null;
  served_model: string | null;
  /** W1-T13868: beside a null served model, the provider's own reason, as the worker row carries it. */
  served_model_reason?: string;
  routed_model?: string;
  selection_assignment_id?: string;
  tokens?: WorkerResult["tokens"];
  worker_duration_ms?: number;
  total_cost_usd?: number;
  notional_cost_usd?: number;
  /** W1-T4066: this cost restates the worker row's own, so the spend series must not count it again. */
  spend_role?: "restated";
  success?: boolean;
} {
  if (!r) return { model: null, served_model: null };
  // A successful result envelope can be followed by an SDK iterator error. The existing terminal
  // verdict classifier treats that exact `{ isError: true, subtype: "success", apiError: false }`
  // shape as clean success; routing telemetry must use the same outcome rather than reporting a
  // completed call as a model failure. API errors and usage refusals remain unsuccessful even when
  // their envelope subtype says `success`.
  const success = !r.usageRefusal && (!r.isError || (r.subtype === "success" && !r.apiError));
  return {
    model: r.model,
    served_model: r.servedModel ?? null,
    ...(r.servedModel == null
      ? { served_model_reason: r.servedModelReason ?? "the provider reported no served model for this call" } : {}),
    ...(r.provider ? { provider: r.provider } : {}),
    ...(r.routedModel ? { routed_model: r.routedModel } : {}),
    ...(r.selectionAssignmentId ? { selection_assignment_id: r.selectionAssignmentId } : {}),
    tokens: r.tokens,
    ...(r.workerDurationMs === undefined ? {} : { worker_duration_ms: r.workerDurationMs }),
    total_cost_usd: r.costUsd,
    ...(r.provider === "codex" && r.notionalCostUsd !== undefined ? { notional_cost_usd: r.notionalCostUsd } : {}),
    spend_role: "restated",
    success,
  };
}
