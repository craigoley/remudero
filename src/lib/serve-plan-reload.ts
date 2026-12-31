/**
 * W1-T4481 — serve reloads its plan in place instead of restarting for a plan-only merge.
 *
 * serveCommand read the plan once and kept it in `BoardDeps.plan` for the process's life, so
 * W1-T4463 had to keep plan/ restart-relevant: 57 of 139 merges in 24 h were plan-only, and each
 * restart emptied every in-memory cache. This reads the plan from COMMITTED OBJECTS at the sha the
 * restart diff was taken against and installs it with one assignment.
 */
import { threadName } from "./thread-names.js";
import { execFileLoopBounded } from "./loop-bounded-child.js";
import { createHash } from "node:crypto";
import { serialize, deserialize } from "node:v8";
import { isMainThread, parentPort, threadId, Worker, workerData } from "node:worker_threads";
import { bundledWorkerUrl } from "./child-entry-argv.js";
import { systemClock, type Clock } from "./clock.js";
import { mergeParsedPlanBlobs, mergePlanBlobsQuarantiningDuplicates, parsedPlanBlobs, PlanBlobCache, readBlobsAtRefAsync, type ParsedPlanBlob, type Plan, type QuarantinedTask } from "./plan.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { dirname } from "node:path";
import { planDestinationRepository } from "./plan-destination.js";
import { defaultOpsCatalogApi, readBranchSha, readOpsCatalogSnapshotAsync, type OpsCatalogApi } from "./ops-catalog-source.js";
import type { AcceptanceCriterion, Task } from "./plan.js";
import { isInFlightCatalogMove } from "./status.js";

const HOUSE_LAYOUT = resolveRepoLayout("", () => undefined);
const PLAN_MONOLITH = `${HOUSE_LAYOUT.planDir}/tasks.yaml`;
const PLAN_SHARD_DIR = `${HOUSE_LAYOUT.planDir}/tasks.d/`;

/** The plan/ paths serve re-reads through {@link reloadServePlan}. Every other plan/ path stays
 *  restart-relevant: plan/policy.yaml is read once at boot (githubEventWakePolicy). Add a path here
 *  only after showing serve reads it per request, and name that reader beside the entry. */
export const SERVE_PLAN_RELOADABLE_PATHS: readonly string[] = [PLAN_MONOLITH, PLAN_SHARD_DIR];

export function isReloadablePlanPath(raw: string): boolean {
  const path = raw.trim();
  return SERVE_PLAN_RELOADABLE_PATHS.some((entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry));
}

/** Did the advance change anything {@link reloadServePlan} would pick up? */
export function touchesReloadablePlan(changedPaths: readonly string[] | undefined): boolean {
  return (changedPaths ?? []).some(isReloadablePlanPath);
}

/** BACKSTOP: fires only on a hung git; it bounds one reload attempt. */
export const PLAN_RELOAD_TIMEOUT_MS = 30_000;

/** The plan blobs one read took from git, UTF-8 in ONE SharedArrayBuffer (W1-T5894): posting it to a thread shares the
 *  bytes instead of cloning ~19 MB per receiver, so serve's threads parse the commit main read and never run git.
 *  W1-T18746: with `hashes`, each part is not YAML but the parse of the file with that content hash ({@link packParsedPlan}). */
export type PlanText = { buffer: SharedArrayBuffer; labels: string[]; ends: number[]; hashes?: string[] };

export type PlanRead = { plan: Plan; quarantined: QuarantinedTask[]; gitMs?: number; parseMs?: number; threadId?: number; text?: PlanText };

export function packPlanBlobs(blobs: ReadonlyArray<{ label: string; text: string }>): PlanText {
  const ends: number[] = [];
  let total = 0;
  for (const blob of blobs) ends.push((total += Buffer.byteLength(blob.text, "utf8")));
  const buffer = new SharedArrayBuffer(total);
  const bytes = Buffer.from(buffer);
  blobs.forEach((blob, i) => bytes.write(blob.text, i === 0 ? 0 : ends[i - 1]!, "utf8"));
  return { buffer, labels: blobs.map((blob) => blob.label), ends };
}

export function unpackPlanBlobs(text: PlanText): Array<{ label: string; text: string }> {
  const bytes = Buffer.from(text.buffer);
  return text.labels.map((label, i) => ({ label, text: bytes.toString("utf8", i === 0 ? 0 : text.ends[i - 1]!, text.ends[i]!) }));
}

/**
 * W1-T18746: the parse one read already made, one serialized part per file, for the threads that {@link packPlanBlobs}
 * had parse all of it again. Core's 5,351 files cost each thread about 375 MB and 5 to 20 s right after a serve start,
 * when serve and its view worker are fullest. Serialized, not JSON: a task's undefined fields stay as its parse left them.
 */
export function packParsedPlan(blobs: ReadonlyArray<{ label: string; text: string }>, cache: PlanBlobCache): PlanText {
  const parsed = parsedPlanBlobs(blobs, cache);
  const parts = parsed.map((blob) => serialize(blob));
  const ends: number[] = [];
  let total = 0;
  for (const part of parts) ends.push((total += part.byteLength));
  const buffer = new SharedArrayBuffer(total);
  const bytes = Buffer.from(buffer);
  parts.forEach((part, i) => bytes.set(part, i === 0 ? 0 : ends[i - 1]!));
  return { buffer, labels: blobs.map((blob) => blob.label), ends, hashes: parsed.map((blob) => blob.hash) };
}

/** The plan a pin's shared bytes hold: read back when they carry the parse, parsed when they carry the YAML. */
export function planFromText(text: PlanText, cache: PlanBlobCache): { plan: Plan; quarantined: QuarantinedTask[] } {
  const { hashes, labels, ends } = text;
  if (!hashes) return mergePlanBlobsQuarantiningDuplicates(unpackPlanBlobs(text), cache);
  const bytes = Buffer.from(text.buffer);
  return mergeParsedPlanBlobs(labels.map((label, i) => ({ label, hash: hashes[i]!,
    // Copied out first: the deserializer reads a private buffer, never shared memory.
    read: () => deserialize(Buffer.from(bytes.subarray(i === 0 ? 0 : ends[i - 1]!, ends[i]!))) as ParsedPlanBlob })), cache);
}

const PLAN_RELOAD_WORKER_KIND = "remudero-serve-plan-reload" as const;

function gitAsync(repoDir: string, args: string[], stdin?: string): Promise<string> {
  const command = execFileLoopBounded("git", ["-C", repoDir, ...args], { encoding: "utf8", maxBuffer: 1 << 26, timeout: PLAN_RELOAD_TIMEOUT_MS });
  if (stdin !== undefined) {
    command.child.stdin?.on("error", () => { /* Reason: git ended before it read its input; its exit reports it. */ });
    command.child.stdin?.end(stdin);
  }
  return command.then(({ stdout }) => stdout);
}

/** The plan AT `ref`, from committed objects and never the working tree: the blob for the monolith,
 *  one `ls-tree` naming the shards, ONE `cat-file --batch` reading them by blob id. Async, so serve's event loop never waits on
 *  git. A duplicated id and its dependents are quarantined and returned; every other error throws. */
export async function readServePlanAtRef(repoDir: string, ref: string, clock: Clock = systemClock): Promise<PlanRead> {
  const startedAt = clock.now();
  const blobs = await readServePlanBlobs(repoDir, ref);
  const parsedAt = clock.now();
  const cache = new PlanBlobCache();
  const read = mergePlanBlobsQuarantiningDuplicates(blobs, cache);
  return { ...read, gitMs: parsedAt - startedAt, parseMs: clock.now() - parsedAt, threadId, text: packParsedPlan(blobs, cache) };
}

async function readServePlanBlobs(repoDir: string, ref: string): Promise<Array<{ label: string; text: string }>> {
  const blobs: Array<{ label: string; text: string }> = [
    { label: `${ref}:${PLAN_MONOLITH}`, text: await gitAsync(repoDir, ["show", `${ref}:${PLAN_MONOLITH}`]) },
  ];
  const listing = await gitAsync(repoDir, ["ls-tree", "--name-only", ref, PLAN_SHARD_DIR]);
  const shardPaths = listing
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && (line.endsWith(".yaml") || line.endsWith(".yml")))
    .sort();
  if (shardPaths.length > 0) {
    const texts = await readBlobsAtRefAsync((args, stdin) => gitAsync(repoDir, args, stdin), ref, shardPaths);
    shardPaths.forEach((path, i) => blobs.push({ label: `${ref}:${path}`, text: texts[i]! }));
  }
  return blobs;
}

type ReloadMessage = { ok: true; read: PlanRead } | { ok: false; reason: string };

/** The worker branch's body, named so the parent can cover it: coverage instruments the parent thread only. */
export async function serveOnePlanReload(
  input: { repoDir: string; ref: string },
  port: { postMessage(value: ReloadMessage): void } | null,
): Promise<void> {
  try {
    port?.postMessage({ ok: true, read: await readServePlanAtRef(input.repoDir, input.ref) });
  } catch (err) {
    port?.postMessage({ ok: false, reason: err instanceof Error ? err.message : String(err) });
  }
}

if (!isMainThread && (workerData as { kind?: unknown } | undefined)?.kind === PLAN_RELOAD_WORKER_KIND) void serveOnePlanReload(workerData, parentPort);

const workerFailures = new WeakSet<Error>();

export const isPlanReloadWorkerFailure = (err: unknown): boolean => err instanceof Error && workerFailures.has(err);

function workerFailure(reason: string): Error {
  const failure = new Error(reason);
  workerFailures.add(failure);
  return failure;
}

/** {@link readServePlanAtRef} on a one-shot worker thread: git is async already, and the parse over
 *  every task no longer holds serve's event loop. A worker that answers `ok: false` rejects as a failed
 *  read; one that cannot start or dies first rejects with an error {@link isPlanReloadWorkerFailure} recognises. */
export function readServePlanOffLoop(repoDir: string, ref: string, workerUrl: URL = bundledWorkerUrl(import.meta.url)): Promise<PlanRead> {
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(workerUrl, { name: threadName("planReload"), workerData: { kind: PLAN_RELOAD_WORKER_KIND, repoDir, ref } });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      reject(workerFailure(reason));
      return;
    }
    worker.once("message", (message: ReloadMessage) => {
      void worker.terminate();
      if (message.ok) resolve(message.read);
      else reject(new Error(message.reason));
    });
    worker.once("error", (err) => reject(workerFailure(err.message)));
    worker.once("exit", (code) => reject(workerFailure(`serve plan reload worker exited with code ${code}`)));
  });
}

/** The default read: off the loop, and inline when the worker itself could not do the job. */
async function readServePlanPreferringWorker(repoDir: string, ref: string, options: ServePlanReloadOptions): Promise<PlanRead> {
  try {
    return await (options.offLoop ?? readServePlanOffLoop)(repoDir, ref);
  } catch (err) {
    if (!isPlanReloadWorkerFailure(err)) throw err;
    options.log?.("serve.plan_reload_worker_failed", { ref, reason: (err as Error).message });
    return readServePlanAtRef(repoDir, ref);
  }
}

/**
 * W1-T5639 — the qualified outcome of reading the plan, carried beside the plan itself so a consumer never infers source
 * health from a task count. `loaded` is a successful read (an intentionally empty plan included); `unavailable` is an
 * initial read that has not yet succeeded, and the plan bound beside it is a placeholder, never evidence; `stale` is a
 * dated last-known-good plan whose latest refresh failed. `generation` counts adopted plans and moves only on a successful
 * read, so a failed refresh can never certify a newer one. `identity` names what was read: a short commit/file reference,
 * or a SHA-256 digest of the complete file metadata identity when that identity would grow with the number of shards.
 */
export type PlanSourceOutcome =
  | { state: "loaded"; generation: number; identity: string; observedAt: string }
  | { state: "unavailable"; generation: number; failure: PlanSourceFailure }
  | { state: "stale"; generation: number; identity: string; observedAt: string; failure: PlanSourceFailure };

export interface PlanSourceFailure {
  reason: string;
  failedAt: string;
}

/** What serve's board holds: the plan, and the qualified outcome of the read that produced it. */
export interface PlanSourceHolder {
  plan: Plan;
  planSource?: PlanSourceOutcome;
  /** Existing BoardDeps host binding; absent legacy holders never consult a destination. */
  ledgerPath?: string;
}

export type BoardCatalogSummary =
  | { outcome: "ok"; observedAt: string; taskCount: number }
  | { outcome: "unreadable"; observedAt: string; reason: string };
export type BoardCatalogContext = BoardCatalogSummary & {
  readonly plan?: Plan;
  readonly publicPlan?: Plan;
  /** Ops plan retained only for the legacy task-list projection when composition refuses. */
  readonly opsPlan?: Plan;
  readonly opsIds: ReadonlySet<string>;
};

// Key by both immutable public plan and the explicit host state directory. Spreading BoardDeps
// cannot lose the binding, and two instances sharing a public revision cannot share private data.
const boardCatalogs = new WeakMap<Plan, Map<string, BoardCatalogContext>>();

function catalogContext(summary: BoardCatalogSummary, publicPlan?: Plan, plan = publicPlan,
  opsIds: ReadonlySet<string> = new Set(), opsPlan?: Plan): BoardCatalogContext {
  Object.defineProperties(summary, { plan: { value: plan }, publicPlan: { value: publicPlan }, opsPlan: { value: opsPlan }, opsIds: { value: opsIds } });
  return Object.freeze(summary) as BoardCatalogContext;
}

/** Only these task fields may cross the public read-model boundary (W1-T12211). */
export function publicOpsTaskFields(task: Task): {
  taskId: string; title: string; catalog: "ops"; acceptance: AcceptanceCriterion[];
} {
  return { taskId: task.id, title: task.title, catalog: "ops", acceptance: (task.acceptance ?? []).map(c => ({
    claim: c.claim, proof: c.proof, ...(c.satisfied_by === undefined ? {} : { satisfied_by: c.satisfied_by }),
  })) };
}

/** W1-T13488: the one default catalog api a board read uses when its caller passes none, so its kept reads persist. */
const defaultBoardCatalogApi = defaultOpsCatalogApi();
/** W1-T13488: per api, the last whole catalog read for each repository, revalidated by one ref GET. */
const keptBoardCatalogs = new WeakMap<OpsCatalogApi, Map<string, { branch: string; commit: string; plan: Plan; checkedAtMs: number }>>();

/** Current disk selection and one actual pinned reader observation; never starts a writer/selector. */
export async function readBoardCatalogs(readPublic: () => Plan | undefined, stateDir: string | undefined,
  api?: OpsCatalogApi, clock: Clock = systemClock): Promise<BoardCatalogContext | undefined> {
  const destination = planDestinationRepository(stateDir);
  if (destination.outcome === "off") return undefined;
  let primary: Plan | undefined;
  try { primary = readPublic(); }
  catch (error) {
    // Retain an explicit public-read error, not a healthy empty catalog; error text may hold private bytes.
    void error;
    return catalogContext({ outcome: "unreadable", observedAt: clock.iso(), reason: "public-read-error" });
  }
  const refused = (reason: string): BoardCatalogContext => catalogContext({ outcome: "unreadable", observedAt: clock.iso(), reason }, primary);
  if (primary === undefined) return refused("public-unreadable");
  if (destination.outcome === "unreadable") return refused("destination-unreadable");
  const repository = `${destination.owner}/${destination.repo}`;
  // W1-T13488: serve reloads its plan on every main commit; each reload read the whole ops catalog, a gh child per tree
  // and blob, on its request loop. While the branch still names the kept commit, one ref GET answers the kept plan;
  // a moved branch or a failed ref GET reads it all, as before.
  const reader = api ?? defaultBoardCatalogApi;
  let kept = keptBoardCatalogs.get(reader);
  if (!kept) keptBoardCatalogs.set(reader, kept = new Map());
  const held = kept.get(repository);
  // W1-T13618: each ref GET is a gh child forked from serve's whole process (a 0.7 to 1.2 s request-loop stall on the
  // Azure host); a kept read confirmed within BOARD_CATALOG_REFRESH_MS answers with no GET, the cadence the pool keeps.
  const fresh = held !== undefined && clock.now() - held.checkedAtMs < BOARD_CATALOG_REFRESH_MS;
  const same = fresh || (held ? await readBranchSha(reader, `repos/${repository}`, held.branch).then((sha) => sha === held.commit, () => false) : false);
  if (same && held && !fresh) held.checkedAtMs = clock.now();
  let opsPlan: Plan;
  if (same && held) opsPlan = held.plan;
  else {
    kept.delete(repository);
    // W1-T13970: a blob sha this host's state dir holds is answered from it, whichever api reads.
    const snapshot = await readOpsCatalogSnapshotAsync({ repository }, reader, { stateDir });
    if (snapshot.outcome !== "ok" || snapshot.plan === undefined) return refused(snapshot.outcome === "ok" ? "missing-plan" : snapshot.outcome);
    if (snapshot.binding === undefined) return refused("identity-unavailable");
    opsPlan = snapshot.plan;
    if (snapshot.binding.ref.startsWith("refs/heads/")) kept.set(repository, { branch: snapshot.binding.ref.slice("refs/heads/".length), commit: snapshot.binding.commit, plan: snapshot.plan, checkedAtMs: clock.now() });
  }
  const after = planDestinationRepository(stateDir);
  if (after.outcome !== "named" || after.owner !== destination.owner || after.repo !== destination.repo ||
    after.checkoutDir !== destination.checkoutDir) return refused("destination-changed");
  return composeBoardCatalog(primary, opsPlan, clock.iso());
}

function composeBoardCatalog(primary: Plan, ops: Plan, observedAt: string): BoardCatalogContext {
  const refused = (reason: string): BoardCatalogContext => catalogContext({ outcome: "unreadable", observedAt, reason }, primary,
    undefined, new Set(), ops);
  const opsIds = new Set<string>();
  const inFlight = new Set<string>();
  for (const opsTask of ops.tasks) {
    opsIds.add(opsTask.id);
    const publicTask = primary.byId.get(opsTask.id);
    if (publicTask === undefined) continue;
    if (!isInFlightCatalogMove(publicTask, opsTask)) return refused("duplicate_task_id");
    inFlight.add(opsTask.id);
  }
  const publicTasks = inFlight.size === 0 ? primary.tasks : primary.tasks.filter(task => !inFlight.has(task.id));
  if (publicTasks.some(task => task.depends_on.some(id => opsIds.has(id))) ||
    ops.tasks.some(task => task.depends_on.some(id => !primary.byId.has(id) && !opsIds.has(id)))) return refused("invalid_cross_catalog_dependency");
  const publicView: Plan = inFlight.size === 0 ? primary : { tasks: publicTasks, byId: new Map(publicTasks.map(task => [task.id, task])) };
  const combined: Plan = { tasks: [...publicTasks, ...ops.tasks], byId: new Map([...publicView.byId, ...ops.byId]) };
  return catalogContext({ outcome: "ok", observedAt, taskCount: ops.tasks.length }, publicView, combined, opsIds);
}

/** Whether two contexts hold the same tasks, whenever each was read: only then may a projection made with one serve the other. */
export function sameBoardCatalogTasks(a: BoardCatalogContext | undefined, b: BoardCatalogContext | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.outcome === b.outcome && a.plan === b.plan && a.publicPlan === b.publicPlan && a.opsIds === b.opsIds);
}

/** Private composite for the scoped board only. Legacy task-card/graph readers retain the public plan. */
export function serveBoardCatalogs(holder: PlanSourceHolder): BoardCatalogContext | undefined {
  return holder.ledgerPath === undefined ? undefined : boardCatalogs.get(holder.plan)?.get(dirname(holder.ledgerPath));
}

export function adoptBoardCatalogs(holder: PlanSourceHolder, context: BoardCatalogContext | undefined): void {
  if (holder.ledgerPath === undefined) return;
  const key = dirname(holder.ledgerPath);
  if (context === undefined) { boardCatalogs.get(holder.plan)?.delete(key); return; }
  let hosts = boardCatalogs.get(holder.plan);
  if (hosts === undefined) { hosts = new Map(); boardCatalogs.set(holder.plan, hosts); }
  hosts.set(key, context);
}

/** Existing plan refresh cadence, not a deadline for reading an entire private catalog. */
export const BOARD_CATALOG_REFRESH_MS = 120_000;
/**
 * W1-T17873: a child asks for the next read this long before the one it holds expires, so the answer is there first and
 * no projection runs without a catalog. Two idle board intervals: a thread that projects every 15 s asks in time.
 */
export const BOARD_CATALOG_RENEW_LEAD_MS = 30_000;
export const BOARD_CATALOG_WIRE_VERSION = 1;
export type BoardCatalogRequest = { type: "ops_catalog_read"; version: 1; root: string };
export type BoardCatalogReply = { type: "ops_catalog_snapshot"; version: 1; root: string; selection: string;
  sequence: number; buffer: SharedArrayBuffer; sha256: string };
type CatalogPayload = { observedAt: string; plan?: Plan; reason?: string };

export function isBoardCatalogRequest(message: unknown): message is BoardCatalogRequest {
  const value = message as Partial<BoardCatalogRequest> | null;
  return value?.type === "ops_catalog_read" && value.version === 1 && typeof value.root === "string";
}
export function isBoardCatalogReply(message: unknown): message is BoardCatalogReply {
  const value = message as Partial<BoardCatalogReply> | null;
  return value?.type === "ops_catalog_snapshot" && value.version === 1 && typeof value.root === "string" &&
    typeof value.selection === "string" && Number.isSafeInteger(value.sequence) && value.buffer instanceof SharedArrayBuffer &&
    typeof value.sha256 === "string";
}

function catalogSelection(root: string): string {
  const destination = planDestinationRepository(root);
  return destination.outcome === "off" ? "off" : createHash("sha256").update(JSON.stringify(destination)).digest("hex");
}

interface CatalogPoolEntry {
  clients: Set<(reply: BoardCatalogReply) => void>;
  selection: string;
  sequence: number;
  attemptedAt: number;
  pending?: Promise<void>;
  reply?: BoardCatalogReply;
  /** W1-T13330: the last whole read for this selection, kept while one ref GET says its branch still names the commit. */
  kept?: { selection: string; repository: string; branch: string; commit: string; plan: Plan };
  /** W1-T14877: the running read's liveness; the entry's one api refuses every GET while it is false. */
  active?: () => boolean;
  /** W1-T14877: one api for the entry's life. The source keeps verified blobs per api, so a new api per read missed
   *  them all and re-read and re-hashed every blob file on serve's main thread after each branch move. */
  api?: OpsCatalogApi;
}
// Serve's two independent producers share one parent-owned read. No private Plan enters a public
// worker body or generic log message; this channel is intercepted before either relay.
const catalogPools = new Map<string, CatalogPoolEntry>();
const parentCatalogApi = defaultOpsCatalogApi();

export interface BoardCatalogParentBridge {
  request(message: BoardCatalogRequest): void;
  close(): void;
}
/** Only trusted configured roots may request a read. Closing the last consumer prevents subsequent
 * GETs; an already-running GET retains its existing child timeout and remains owned by this parent. */
export function createBoardCatalogParentBridge(roots: readonly string[], post: (reply: BoardCatalogReply) => void,
  clock: Clock = systemClock): BoardCatalogParentBridge {
  const allowed = new Set(roots), joined = new Set<string>();
  let closed = false;
  const deliver = (reply: BoardCatalogReply): void => { if (!closed) post(reply); };
  const pump = (root: string, entry: CatalogPoolEntry): void => {
    if (entry.pending || entry.clients.size === 0) return;
    const selection = catalogSelection(root);
    if (selection === "off") return;
    if (selection === entry.selection && clock.now() - entry.attemptedAt < BOARD_CATALOG_REFRESH_MS - BOARD_CATALOG_RENEW_LEAD_MS) return;
    // A changed selection never revives an earlier observation, even if it changes back.
    if (entry.kept?.selection !== selection) entry.kept = undefined;
    entry.selection = selection;
    entry.attemptedAt = clock.now();
    entry.reply = undefined;
    const sequence = ++entry.sequence;
    const active = (): boolean => entry.clients.size > 0 && sequence === entry.sequence && catalogSelection(root) === selection;
    entry.pending = (async () => {
      let payload: CatalogPayload;
      const destination = planDestinationRepository(root);
      if (destination.outcome !== "named") payload = { observedAt: clock.iso(), reason: "destination-unreadable" };
      else {
        entry.active = active;
        const api: OpsCatalogApi = entry.api ??= (path) =>
          entry.active?.() ? parentCatalogApi(path) : Promise.reject(new Error("catalog consumer changed"));
        const repository = `${destination.owner}/${destination.repo}`;
        const kept = entry.kept?.repository === repository ? entry.kept : undefined;
        // W1-T13330: while the branch still names the kept commit, one ref GET revalidates the kept catalog instead of
        // re-reading every tree and blob (a gh child each) every BOARD_CATALOG_REFRESH_MS. A moved branch or a failed
        // ref GET rereads it all, exactly as before.
        const same = kept ? await readBranchSha(api, `repos/${repository}`, kept.branch).then((sha) => sha === kept.commit, () => false) : false;
        if (same && kept) payload = { observedAt: clock.iso(), plan: kept.plan };
        else {
          entry.kept = undefined;
          // W1-T13970: the pool's root is the host state dir its selection is read from; its blob cache lives there too.
          const snapshot = await readOpsCatalogSnapshotAsync({ repository }, api, { stateDir: root });
          payload = snapshot.outcome === "ok" && snapshot.plan && snapshot.binding
            ? { observedAt: clock.iso(), plan: snapshot.plan }
            : { observedAt: clock.iso(), reason: snapshot.outcome === "ok" ? "identity-unavailable" : snapshot.outcome };
          if (snapshot.outcome === "ok" && snapshot.plan && snapshot.binding?.ref.startsWith("refs/heads/") && active()) {
            entry.kept = { selection, repository, branch: snapshot.binding.ref.slice("refs/heads/".length), commit: snapshot.binding.commit, plan: snapshot.plan };
          }
        }
      }
      if (!active()) return;
      // The source's Plan handle is deliberately non-enumerable: extract it explicitly, then share
      // one immutable-by-convention byte packet. Receivers copy/hash before decoding, never trust a
      // live shared view. The digest proves byte integrity, not publication permission.
      const bytes = serialize(payload), buffer = new SharedArrayBuffer(bytes.length);
      Buffer.from(buffer).set(bytes);
      const reply: BoardCatalogReply = { type: "ops_catalog_snapshot", version: 1, root, selection, sequence, buffer,
        sha256: createHash("sha256").update(bytes).digest("hex") };
      entry.reply = reply;
      for (const client of entry.clients) client(reply);
    })().finally(() => {
      entry.pending = undefined;
      if (entry.clients.size === 0) catalogPools.delete(root);
      else if (catalogSelection(root) !== entry.selection) pump(root, entry);
    });
  };
  return {
    request(message) {
      if (closed || !allowed.has(message.root)) return;
      const root = message.root;
      let entry = catalogPools.get(root);
      if (!entry) {
        entry = { clients: new Set(), selection: "", sequence: 0, attemptedAt: Number.NEGATIVE_INFINITY };
        catalogPools.set(root, entry);
      }
      // A changed selection invalidates the old operation even if it changes back before its
      // final read. The successor remains serial behind that parent's already-running GET.
      if (entry.pending && entry.selection !== catalogSelection(root)) {
        entry.sequence++;
        entry.selection = "";
        entry.reply = undefined;
      }
      entry.clients.add(deliver);
      joined.add(root);
      if (entry.reply && entry.reply.selection === catalogSelection(root) && clock.now() - entry.attemptedAt < BOARD_CATALOG_REFRESH_MS) deliver(entry.reply);
      pump(root, entry);
    },
    close() {
      closed = true;
      for (const root of joined) {
        const entry = catalogPools.get(root);
        entry?.clients.delete(deliver);
        if (entry && entry.clients.size === 0) {
          entry.sequence++;
          entry.reply = undefined;
          entry.selection = "";
          if (!entry.pending) catalogPools.delete(root);
        }
      }
      joined.clear();
    },
  };
}

export interface BoardCatalogClient {
  current(plan: Plan, root: string): BoardCatalogContext | undefined;
  revision(root: string): string;
  accept(reply: BoardCatalogReply): void;
}
/** A child never shells out for this catalog. Older parents have no advertised capability: an
 * explicitly selected catalog then stays UNKNOWN, while an unconfigured legacy producer is unchanged. */
export function createWorkerBoardCatalogClient(enabled: boolean, post: (request: BoardCatalogRequest) => void,
  clock: Clock = systemClock): BoardCatalogClient {
  type Held = { selection: string; requestedAt: number; expiresAt: number; sequence: number; payload?: CatalogPayload;
    /** The digest of the held payload's plan, and the last context composed from it for each public plan. */
    planDigest?: string; composed: WeakMap<Plan, BoardCatalogContext>; contexts: WeakMap<Plan, BoardCatalogContext> };
  const held = new Map<string, Held>();
  const inspect = (root: string): Held | undefined => {
    const selection = catalogSelection(root);
    if (selection === "off") { held.delete(root); return undefined; }
    let entry = held.get(root);
    if (!entry || entry.selection !== selection) {
      entry = { selection, requestedAt: Number.NEGATIVE_INFINITY, expiresAt: Number.NEGATIVE_INFINITY, sequence: 0,
        composed: new WeakMap(), contexts: new WeakMap() };
      held.set(root, entry);
    }
    const now = clock.now();
    if (enabled && entry.payload !== undefined && now >= entry.expiresAt) {
      // Expired evidence cannot look like a healthy empty catalog while its successor is pending.
      entry.payload = undefined;
      entry.contexts = new WeakMap();
    }
    if (enabled && now - entry.requestedAt >= BOARD_CATALOG_REFRESH_MS - BOARD_CATALOG_RENEW_LEAD_MS) {
      entry.requestedAt = now;
      post({ type: "ops_catalog_read", version: 1, root });
    }
    return entry;
  };
  return {
    current(plan, root) {
      const entry = inspect(root);
      if (!entry) return undefined;
      const prior = entry.contexts.get(plan);
      if (prior) return prior;
      const payload = entry.payload;
      // The same tasks read again: the plan objects stay, so what a consumer derived from them still holds, and only the date moves.
      const composed = payload?.plan ? entry.composed.get(plan) : undefined;
      const context = composed?.outcome === "ok" ? catalogContext({ outcome: "ok", observedAt: payload!.observedAt, taskCount: composed.taskCount },
        composed.publicPlan, composed.plan, composed.opsIds)
        : payload?.plan ? composeBoardCatalog(plan, payload.plan, payload.observedAt)
        : catalogContext({ outcome: "unreadable", observedAt: payload?.observedAt ?? clock.iso(),
          reason: payload?.reason ?? (enabled ? "catalog-pending" : "catalog-bridge-unavailable") }, plan);
      entry.contexts.set(plan, context);
      if (context.outcome === "ok") entry.composed.set(plan, context);
      return context;
    },
    revision(root) {
      const entry = inspect(root);
      return entry ? `${entry.selection}:${entry.sequence}:${entry.payload === undefined ? "pending" : "received"}` : "off";
    },
    accept(reply) {
      const entry = held.get(reply.root);
      if (!enabled || !entry || reply.selection !== entry.selection || catalogSelection(reply.root) !== entry.selection || reply.sequence < entry.sequence) return;
      try {
        const bytes = Buffer.from(Buffer.from(reply.buffer));
        if (createHash("sha256").update(bytes).digest("hex") !== reply.sha256) throw new Error("catalog integrity");
        const payload = deserialize(bytes) as CatalogPayload;
        const age = clock.now() - Date.parse(payload.observedAt);
        if (!Number.isFinite(age) || age < 0 || age >= BOARD_CATALOG_REFRESH_MS || (payload.plan !== undefined &&
          (!Array.isArray(payload.plan.tasks) || !(payload.plan.byId instanceof Map)))) throw new Error("catalog shape");
        const planDigest = payload.plan && createHash("sha256").update(serialize(payload.plan)).digest("hex");
        if (planDigest !== entry.planDigest) entry.composed = new WeakMap();
        entry.planDigest = planDigest;
        entry.payload = payload;
      } catch (error) {
        // Integrity/shape failures discard the private handle and preserve an explicit public-safe
        // failure; exception text and packet contents never enter the public body.
        void error;
        entry.payload = { observedAt: clock.iso(), reason: "catalog-packet-unreadable" };
      }
      // The parent answers a renewal with the read it still holds before the new one: that must not lengthen its life.
      if (reply.sequence !== entry.sequence || entry.expiresAt <= clock.now()) entry.expiresAt = entry.requestedAt + BOARD_CATALOG_REFRESH_MS;
      entry.sequence = reply.sequence;
      entry.contexts = new WeakMap();
    },
  };
}

/** BACKSTOP: the longest failure reason a response carries; a reader needs the cause, not an unbounded error text. */
export const PLAN_SOURCE_REASON_MAX = 240;

/** PRIMARY CONTROL: bound response/log metadata, not plan size. Short references remain readable; large identities are hashed in full. */
export const PLAN_SOURCE_IDENTITY_MAX_BYTES = 1_024;

const boundedReason = (reason: unknown): string => String((reason as Error)?.message ?? reason).slice(0, PLAN_SOURCE_REASON_MAX);

/** The outcome of a plan read that succeeded: the next generation, dated by the clock that read it. */
export function planSourceLoaded(prior: PlanSourceOutcome | undefined, identity: string, clock: Clock = systemClock): Extract<PlanSourceOutcome, { state: "loaded" }> {
  const boundedIdentity = Buffer.byteLength(identity, "utf8") <= PLAN_SOURCE_IDENTITY_MAX_BYTES
    ? identity : `sha256:${createHash("sha256").update(identity, "utf8").digest("hex")}`;
  return { state: "loaded", generation: (prior?.generation ?? 0) + 1, identity: boundedIdentity, observedAt: clock.iso() };
}

/** The outcome of a failed read: a prior good plan stays, dated and named stale; with none, the source is unavailable. */
export function planSourceFailed(prior: PlanSourceOutcome | undefined, reason: unknown, clock: Clock = systemClock): PlanSourceOutcome {
  const failure = { reason: boundedReason(reason), failedAt: clock.iso() };
  if (prior === undefined || prior.state === "unavailable") return { state: "unavailable", generation: prior?.generation ?? 0, failure };
  return { state: "stale", generation: prior.generation, identity: prior.identity, observedAt: prior.observedAt, failure };
}

/**
 * Install a plan the serve process itself read from its working files, and the outcome that qualifies it, in one pair of
 * assignments with no await between them. Used when the initial read failed and the board's own projection thread has
 * since read the same files: serve must follow it rather than stay bound to the placeholder. Returns whether it adopted.
 */
export function adoptPlanSource(
  board: PlanSourceHolder,
  read: () => { plan: Plan; identity: string },
  options: { clock?: Clock; log?: (step: string, extra?: Record<string, unknown>) => void } = {},
): boolean {
  if (board.planSource?.state !== "unavailable") return false;
  const log = options.log ?? (() => {});
  let loaded: { plan: Plan; identity: string };
  try {
    loaded = read();
  } catch (err) {
    // deliberate: the failure is recorded on the outcome itself, which every plan-derived reader reports.
    board.planSource = planSourceFailed(board.planSource, err, options.clock);
    return false;
  }
  board.plan = loaded.plan;
  board.planSource = planSourceLoaded(board.planSource, loaded.identity, options.clock);
  log("serve.plan_source_adopted", { generation: board.planSource.generation, identity: board.planSource.identity, tasks: loaded.plan.tasks.length });
  return true;
}

/** Seams for a hermetic test. */
export interface ServePlanReloadOptions {
  opsCatalogApi?: OpsCatalogApi;
  read?: (repoDir: string, ref: string) => Promise<PlanRead>;
  offLoop?: (repoDir: string, ref: string) => Promise<PlanRead>;
  clock?: Clock;
  log?: (step: string, extra?: Record<string, unknown>) => void;
  /** Told of each installed plan, so serve's worker threads load the same commit (E43). */
  onReloaded?: (ref: string, read: PlanRead) => void;
}

/**
 * Read the plan at `ref` and install it on `board` with ONE assignment, so a request sees the old
 * plan or the new one, never a mix. A failed read (git, parse or validation) keeps the old plan
 * serving, ledgers `serve.plan_reload_failed` and resolves false — the caller retries at its next
 * check and never turns it into a restart, because a restarted serve would read the same bad plan.
 */
export async function reloadServePlan(
  board: PlanSourceHolder,
  repoDir: string,
  ref: string,
  options: ServePlanReloadOptions = {},
): Promise<boolean> {
  const clock = options.clock ?? systemClock;
  const log = options.log ?? (() => {});
  const startedAt = clock.now();
  let read: PlanRead;
  try {
    read = await (options.read ?? ((dir, at) => readServePlanPreferringWorker(dir, at, options)))(repoDir, ref);
  } catch (err) {
    log("serve.plan_reload_failed", { ref, reason: err instanceof Error ? err.message : String(err) });
    // Only a board that carries an outcome is qualified; one that does not keeps the plan it always had.
    if (board.planSource !== undefined) board.planSource = planSourceFailed(board.planSource, err, clock);
    return false;
  }
  if (read.quarantined.length > 0) {
    log("serve.plan_quarantined", { ref, ids: read.quarantined.map((q) => q.id), files: read.quarantined.flatMap((q) => q.files) });
  }
  const catalogs = await readBoardCatalogs(() => read.plan,
    board.ledgerPath === undefined ? undefined : dirname(board.ledgerPath), options.opsCatalogApi, clock);
  board.plan = read.plan;
  adoptBoardCatalogs(board, catalogs);
  if (board.planSource !== undefined) board.planSource = planSourceLoaded(board.planSource, `ref:${repoDir}@${ref}`, clock);
  options.onReloaded?.(ref, read);
  log("serve.plan_reloaded", { ref, tasks: read.plan.tasks.length, elapsedMs: clock.now() - startedAt, gitMs: read.gitMs, parseMs: read.parseMs });
  return true;
}
