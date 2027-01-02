/**
 * Serve's ledger projector and view worker (Phase 1 D1, D5, §1.4, §1.7, §5; P1-03).
 * Each instance has its own ledger and DB under core's `state/read-model/`; the worker renews
 * writer leases until stop. Main serves posted bodies from memory, loading committed bodies
 * once at construction for warm boot; requests never open SQLite.
 * Loaded in both threads: `workerData.kind` gates {@link runReadModelWorker}, also testable in-process.
 */
import { threadName } from "./thread-names.js";
import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { setFlagsFromString } from "node:v8";
import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isMainThread, parentPort, SHARE_ENV, Worker, workerData } from "node:worker_threads";
import { heapGrowingFlag } from "./daemon-memory-policy.js";
import { installLedgerRotationReadSink, LEDGER_ROTATION_READS_STEP, setLedgerMemoRetentionContext } from "./ledger-union.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { captureSelectedRegistryIntent, copySelectedRegistryIntent, selectedRegistryObserverFromIntent,
  type SelectedRegistryConsumerOptions, type SelectedRegistryIntent } from "./selected-registry-consumers.js";
import { CODE_HEALTH_VIEW_NAME, createCodeHealthView } from "./code-health-view.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import { AGENT_QUALIFICATION_GENERATION, AGENT_VIEW_NAME, createAgentView } from "./agent-view.js";
import { ANALYTICS_VIEW_NAME, ANALYTICS_SOURCE_CONSOLE_V1, createAnalyticsView, type HostModelApprovalConfig } from "./analytics-view.js";
import { captureRepositoryFlow, unavailableRepositoryFlow, type RepositoryFlow } from "./repository-flow.js";
import { createGithubKeepWarm, type GithubKeepWarm } from "./github-refresh-pacer.js";
import { ghIssueGateway, tryEscalate, type EscalateDeps, type Escalation, type IssueGateway } from "./escalate.js";
import { createHostView, HOST_VIEW_NAME, hostViewConfig, type HostViewConfig } from "./host-view.js";
import { createIncidentsView, INCIDENTS_VIEW_NAME } from "./incidents-view.js";
import { createInboxThreadView, INBOX_THREAD_VIEW_NAME } from "./inbox-thread-view.js";
import { createInboxThreadsView, INBOX_THREADS_VIEW_NAME } from "./inbox-threads-view.js";
import { createInstancesView, INSTANCES_VIEW_NAME, INSTANCES_QUALIFICATION_GENERATION } from "./instances-view.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { FUTURE_ROW_TOLERANCE_MS, LEDGER_PROJECTOR_SCHEMA_VERSION, createLedgerProjector, openProjectorReadModel, watchLedgerDir, type LedgerProjector, type ProjectorTickResult } from "./ledger-projector.js";
import { createNavBadgeReadModelView, NAV_BADGE_VIEW_NAME } from "./nav-badge-view.js";
import { createNowView, NOW_VIEW_NAME, nowBoardIsOld, releaseBoardSnapshots } from "./now-view.js";
import { BOARD_CATALOG_WIRE_VERSION, createBoardCatalogParentBridge, createWorkerBoardCatalogClient,
  isBoardCatalogReply, isBoardCatalogRequest, type BoardCatalogClient, type BoardCatalogReply, type BoardCatalogRequest, type PlanText } from "./serve-plan-reload.js";
import { createOperatorAgentRowsView, OPERATOR_AGENT_ROWS_VIEW } from "./operator-agent-read-model.js";
import { createTaskView, type ReadModelInstanceState as TaskViewInstanceState } from "./task-view.js";
import { acceptForwardedThreadPlan, forwardThreadPlans, planFilesIdentity, releaseThreadPlans, threadPlanPin, type PinPost } from "./thread-plan.js";
import { createWorkstreamsView, WORKSTREAMS_VIEW_NAME } from "./workstreams-view.js";
import { ACTIONS_VIEW_NAME, createActionsView } from "./actions-view.js";
import { CHANGES_VIEW_NAME, createChangesView } from "./changes-view.js";
import { createDemandBook, TASK_VIEW_NAME, VIEW_DEMAND_EVICT_MS, type DemandBook } from "./view-demand.js";
import {
  ORACLE_DEFAULT_WINDOW_MS,
  ORACLE_DRIFT_INTERVAL_MS,
  ORACLE_INGEST_SETTLE_MS,
  ORACLE_SLICE_BUDGET_MS,
  advanceOracleSlice,
  consistencyCheckDue,
  nextOracleSlice,
  recordIngestMark,
  retryOracleSlice,
  runConsistencyCheck,
  settledIngestMark,
  type IngestMark,
  type OracleWindow,
} from "./read-model-consistency.js";
import {
  PROJECTOR_LEASE_NAME,
  READ_MODEL_DIRNAME,
  READ_MODEL_LEASE_TTL_MS,
  ReadModelError,
  acquireLease,
  attachReadModel,
  currentReadModelPath,
  openReadModel,
  peekLease,
  quickCheckReadModel,
  readReadModelTransactions,
  readModelLeaseEpoch,
  releaseLease,
  SOURCE_SNAPSHOT_DDL,
  withWriteTransaction,
  writeSourceSnapshot,
  type ReadModelDb,
  type ReadModelLease,
  type SourceSnapshotWrite,
} from "./read-model-db.js";
import { threadSlowLane, type SlowLane, type SlowLaneBodies, type SlowLaneConfig } from "./read-model-slow-lane.js";
import { commitDailyProgressPublication, type DailyProgressPublication } from "./daily-progress-store.js";
import { createDailyProgressView, DAILY_PROGRESS_VIEW_NAME } from "./daily-progress-view.js";
import { readModelCommand } from "./read-model-cli.js";
import { createRepositoriesReadModelView } from "./repositories-view.js";
import { answerThreadHeaps, askNestedThreadHeaps, ownHeapReading, readChildProcessMemory, threadHeapsAsker, workerThreads, type ChildProcessMemory, type ThreadHeapsAnswer, type ThreadHolds, type ThreadHoldsSnapshot } from "./worker-heaps.js";
import { createViewShadow, fileShadowStore, readShadowEvidence, storedShadowReadinessReader, unreadySources, viewShadowPath, type ShadowLegacy, type ShadowPopulation, type ShadowReadiness, type ShadowRequest, type ShadowSample, type ShadowSampleIdentity, type ViewShadow } from "./view-shadow.js";
import { INBOX_VIEW_NAME, INBOX_QUALIFICATION_ERROR_META, INBOX_QUALIFICATION_PENDING, INBOX_QUALIFICATION_POPULATION_META, inboxQualificationPolicy, inboxShadowPopulation, inboxShadowSampleKey, parseInboxShadowPopulation, restoreInboxShadowPopulation, type InboxQualificationScope } from "./inbox-view.js";
import { effectiveViewMode, oldestAsOf, READ_MODEL_STATUS_VIEW, shadowSampled, shownReadiness, viewEtag, type EffectiveViewMode, type ViewBody, type ViewBodyEntry, type ViewSource, type ViewSwitchMode } from "./views.js";
import { describeSource, judgeLedgerReads, judgeSource, type SourcePhase } from "./view-freshness.js";
import { startSpawnHelper, type SpawnHelper } from "./spawn-helper.js";
import { forkWorkerEntry, startWorker, type WorkerEntryFork } from "./child-entry-argv.js";
import { createThreadProfileResponder, READ_MODEL_THREAD_PROFILE_MESSAGE } from "./serve-thread-profile.js";
const READ_MODEL_WORKER_KIND = "remudero-read-model" as const;
/** The SSE publisher's cadence (design §1.1). */
export const READ_MODEL_TICK_MS = 250;
/** The lease is renewed this often; its expiry is `READ_MODEL_LEASE_TTL_MS` (20 s). */
export const READ_MODEL_LEASE_RENEW_MS = 5_000;
/** A projector whose last good tick is older than this makes its `ledger:<i>` source stale (§3.2). */
export const READ_MODEL_LEDGER_STALE_MS = 10_000;
/** How often a running worker re-reads the switch file (design §5). */
export const READ_MODEL_SWITCH_RECHECK_MS = 5_000;
/** BACKSTOP: the ceiling of a failing instance's doubling back-off; a success resets it. */
export const READ_MODEL_MAX_BACKOFF_MS = 60_000;
/** BACKSTOP: how long a stopping serve waits for the worker to release its leases. */
export const READ_MODEL_STOP_WAIT_MS = 2_000;

/** Classifies the earliest incomplete phase from observations of a read-model request and refetch. */
export function classifyReadModelWait(facts: {
  workerReady: boolean;
  bodyArrived: boolean;
  firstEtag: string | null | undefined;
  refetchEtag: string | null | undefined;
}): "worker-startup" | "body-delivery" | "etag-publication" | "ok" {
  if (!facts.workerReady) return "worker-startup";
  if (!facts.bodyArrived) return "body-delivery";
  if (!facts.refetchEtag || facts.refetchEtag === facts.firstEtag) return "etag-publication";
  return "ok";
}
/**
 * W1-T13205: "on" runs serve's read-model worker as a child process instead of a thread, so its view builds, projector
 * and their garbage collection stop sharing serve's heap and memory lock. Default off: the thread path is unchanged.
 */
export const READ_MODEL_PROCESS_SWITCH = "RMD_READ_MODEL_PROCESS";
/** W1-T13205: the argv marker the read-model child process starts under. */
export const READ_MODEL_PROCESS_CHILD_ARG = "--rmd-read-model-process";
/**
 * W1-T13205: how long stop() waits for a read-model child's stopped receipt. MEASURED 2026-11-17 on the Azure host at
 * load 25 to 30: a child confirmed in 3.1 s, past the thread's 2 s, because its message is read only between ticks.
 * stop() runs only at serve's shutdown, inside the drain's 30 s backstop.
 */
export const READ_MODEL_PROCESS_STOP_WAIT_MS = 10_000;

/** W1-T13205: the slice of a Worker the handle uses, which a thread and the child-process adapter both give. */
interface ReadModelWorkerPort {
  postMessage(value: unknown): void;
  on(event: "message", run: (msg: ReadModelWorkerMessage) => void): unknown;
  on(event: "error", run: (error: Error) => void): unknown;
  on(event: "exit", run: (code: number | null) => void): unknown;
  unref(): void;
  terminate(): Promise<unknown> | void;
}

/** A board-catalog reply carries a SharedArrayBuffer, which no process boundary passes: it crosses as bytes. */
function catalogReplyForChild(msg: unknown): unknown {
  return isBoardCatalogReply(msg) ? { ...msg, buffer: Buffer.from(new Uint8Array(msg.buffer)) } : msg;
}

/** The child's side of {@link catalogReplyForChild}: the bytes become a SharedArrayBuffer again. */
function catalogReplyFromParent(msg: unknown): unknown {
  const reply = msg as { type?: unknown; buffer?: unknown } | null;
  if (reply?.type !== "ops_catalog_snapshot" || !(reply.buffer instanceof Uint8Array)) return msg;
  const shared = new SharedArrayBuffer(reply.buffer.byteLength);
  new Uint8Array(shared).set(reply.buffer);
  return { ...reply, buffer: shared };
}

/** W1-T14052: a plan pin as it crosses to the read-model child: its SharedArrayBuffer of blobs travels as bytes. */
type PlanPinWire = { type: "plan_pin"; pin: PinPost["pin"]; gitMs?: number; text?: Omit<PlanText, "buffer"> & { bytes: Uint8Array } };

function planPinForChild({ pin, text, gitMs }: PinPost): PlanPinWire {
  return { type: "plan_pin", pin, ...(gitMs === undefined ? {} : { gitMs }),
    ...(text ? { text: { bytes: Buffer.from(new Uint8Array(text.buffer)), labels: text.labels, ends: text.ends, ...(text.hashes ? { hashes: text.hashes } : {}) } } : {}) };
}

/** The child's side of {@link planPinForChild}, or undefined for any other message. */
function planPinFromParent(msg: unknown): PinPost | undefined {
  const wire = msg as Partial<PlanPinWire> | null;
  if (wire?.type !== "plan_pin" || !wire.pin) return undefined;
  if (!wire.text || !(wire.text.bytes instanceof Uint8Array)) return { pin: wire.pin, ...(wire.gitMs === undefined ? {} : { gitMs: wire.gitMs }) };
  const buffer = new SharedArrayBuffer(wire.text.bytes.byteLength);
  new Uint8Array(buffer).set(wire.text.bytes);
  return { pin: wire.pin, text: { buffer, labels: wire.text.labels, ends: wire.text.ends, ...(wire.text.hashes ? { hashes: wire.text.hashes } : {}) }, ...(wire.gitMs === undefined ? {} : { gitMs: wire.gitMs }) };
}

/** W1-T13205: wrap a forked read-model child as a {@link ReadModelWorkerPort}. */
function childPort(child: ChildProcess): ReadModelWorkerPort {
  const port: ReadModelWorkerPort = {
    postMessage: (value) => {
      if (child.connected) child.send(catalogReplyForChild(value) as never);
    },
    on: (event: string, run: (...args: never[]) => void) => (event === "message" ? child.on("message", run as never) : event === "error" ? child.on("error", run as never) : child.on("exit", run as never)),
    unref: () => {
      child.unref();
      (child.channel as { unref?: () => void } | undefined)?.unref?.();
    },
    terminate: () => void child.kill(),
  };
  return port;
}
export const READ_MODEL_SWITCHES_FILE = "switches.json";
/** The share of worker time the oracle's slices may take: the next slice waits cost / share. */
export const READ_MODEL_CHECK_SHARE = 0.02;
/** Share of a renewal interval split among instance tick budgets; backlogs cannot delay lease renewal. */
export const READ_MODEL_PASS_SHARE = 0.5;
/** BACKSTOP: the oracle's heap, thread or child; a slice that outgrows it kills that runner, never serve. */
export const READ_MODEL_ORACLE_HEAP_MB = 1_024;
const READ_MODEL_ORACLE_KIND = "remudero-read-model-oracle" as const;
/** C5 (#13207): the argument that makes this module, started as a process, run one oracle slice and exit. */
const READ_MODEL_ORACLE_CHILD_ARG = "--remudero-read-model-oracle-child";
/** C5 (#13207): written as each oracle child exits: what it cost to start, and its peak resident size, all returned by its exit. */
export const READ_MODEL_ORACLE_CHILD_STEP = "read_model.oracle_child_exited";
/**
 * Pass/time share for views: rebuild after cost / share. On core as three instances, `now` cost
 * 0.6-1.4 s/instance per generation and nav-badge ~130 ms idle: unbudgeted ticks took 2-4 s.
 */
export const READ_MODEL_VIEW_SHARE = 0.4;
/** BACKSTOP: sample the first would-be skip and every twentieth thereafter to detect missing inputs. */
export const READ_MODEL_SKIP_AUDIT_EVERY = 20;
/**
 * {@link ReadModelView.readPaced}: after this unread window, each finished build doubles the wait;
 * a read restores cost / share cadence (stale units run next tick). MEASURED 2026-10-06 20:25Z to
 * 10-08 18:38Z: `now@core` rebuilt 5,320 times, costing 25,605 CPU s; `now`, `needs-you`, `nav-badge`
 * and `/v1/status` were read in 20/46 hours (console: 7). Open consoles read nav-badge about every minute.
 */
export const READ_MODEL_READ_HOT_MS = 2 * 60_000;
/**
 * BACKSTOP: maximum unread interval multiplier, doubled per unread build and reset by any read.
 * `now@core` (~4.8 s cost, ~12 s interval) reaches it at ~6.4 min, which is also its unread window (W1-T12270).
 */
export const READ_MODEL_IDLE_STRETCH_MAX = 32;
/**
 * PRIMARY CONTROL (W1-T12270): the least cost a read-paced unit's unread window is computed from. A build cheaper
 * than one tick ({@link READ_MODEL_TICK_MS}) is not timed reliably by the pass that ran it.
 */
export const READ_MODEL_UNREAD_COST_FLOOR_MS = 250;
/** W1-T12270: how long a read-paced unit may go unread before it stops: today's largest wait, from the floored cost. */
export function readModelUnreadWindowMs(costMs: number): number {
  return (Math.max(costMs, READ_MODEL_UNREAD_COST_FLOOR_MS) / READ_MODEL_VIEW_SHARE) * READ_MODEL_IDLE_STRETCH_MAX;
}
/**
 * W1-T12270: the source a stopped unit's bodies carry until the first build after the next read. A read is answered
 * at once, never held for that build (a `now` build takes up to ~5 s): the answer says the body is stale, and its
 * `asOf` and `lagMs` give the age of the body. The marker also moves the body's ETag, so a conditional GET sending
 * the ETag from before the stop gets the body, not a 304.
 */
export const READ_MODEL_IDLE_SOURCE_PREFIX = "read-model:idle:";
/**
 * W1-T15008: the source a heavy-lane unit's last body carries while the lane restarts after it idled (W1-T11937),
 * until the lane's first fresh body replaces it. Its phase is `warming`, which the Console shows as "warming up".
 */
export const READ_MODEL_WARMING_SOURCE_PREFIX = "read-model:warming:";
const republishedSource = (source: ViewSource): boolean =>
  source.name.startsWith(READ_MODEL_IDLE_SOURCE_PREFIX) || source.name.startsWith(READ_MODEL_WARMING_SOURCE_PREFIX);
const carriesIdleSource = (body: ViewBody | undefined): boolean => body?.sources.some(republishedSource) === true;
/**
 * BACKSTOP (W1-T11933): an {@link ReadModelView.idleFloor} unit unread for {@link READ_MODEL_READ_HOT_MS}
 * waits at least this long between builds; a read restores cost / share cadence on the next tick.
 * OBSERVED 2026-11-10, no console open: instances, nav-badge and analytics rebuilt ~3.4 times a second.
 */
export const READ_MODEL_IDLE_FLOOR_MS = 45_000;
/** Main posts one read of a path to the worker at most this often: well inside {@link READ_MODEL_READ_HOT_MS}. */
export const READ_MODEL_READ_NOTE_MS = 5_000;
/**
 * BACKSTOP (W1-T11937): the heavy view lane ends between builds after this long with no read or want,
 * returning its heap (0.86 GB, serve research 2026-11-10); the next one restarts it. An open console
 * reads every minute, so only a closed one reaches it. Costs the first paint 0.3-5 s after idle.
 * W1-T15003 (operator ruling 2026-11-26 16:55Z): this holds whatever the now view's switch. W1-T14444 kept the lane
 * warm while now served; OBSERVED 2026-11-26 16:35Z the worker then ran at 114% CPU and 2.7 GB around the clock on a
 * CPU-bound host. The first read after an idle stretch answers from the last body while the lane rebuilds.
 */
export const READ_MODEL_HEAVY_IDLE_MS = 10 * 60_000;
/** BACKSTOP: a single heavy-lane build past ten minutes is ended so the other views can run. */
export const READ_MODEL_HEAVY_BUILD_LIMIT_MS = 10 * 60_000;
/**
 * PRIMARY CONTROL (W1-T18498, operator ruling 2026-12-24 08:25Z): an ended heavy lane that holds a view switched `auto` or
 * `shadow` whose readiness is not proven starts again this often, for that comparison only. OBSERVED 2026-12-23: with no
 * Console open, `workstreams` took no sample in 21 minutes, so it could not earn readiness.
 */
export const READ_MODEL_COMPARE_EVERY_MS = 60 * 60_000;
/** BACKSTOP (W1-T18498): the longest such a wake lasts with no read. It ends sooner, once each key it built is compared. */
export const READ_MODEL_COMPARE_AWAKE_MS = 3 * 60_000;
/** BACKSTOP: how long an ending comparison wake waits for its thread's last CPU and heap reading before it stops the thread. */
const READ_MODEL_COMPARE_READING_MS = 1_000;
/** `GET /v1/views/versions` (view-events.ts's VIEW_VERSIONS_PATH): a console polling every view's version reads them all. */
const READ_MODEL_SUBSCRIBED_PATH = "/v1/views/versions";
const READ_MODEL_EVERY_VIEW_PATHS: ReadonlySet<string> = new Set([READ_MODEL_SUBSCRIBED_PATH]);
/** W1-T11979: the versions poll's optional comma-separated list of the views its page shows. */
export const READ_MODEL_VERSIONS_VIEWS_PARAM = "views";
/**
 * A legacy read that serves a view's body inside its own answer: `/v1/status` carries `needs-you`'s human gates, and
 * `/v1/recent` the now view's recent feed (serve-memory.ts LEGACY_CACHE_VIEWS).
 */
const READ_MODEL_LEGACY_VIEW_READS: Readonly<Record<string, string>> = { "/v1/status": "needs-you", "/v1/recent": NOW_VIEW_NAME };
/**
 * W1-T18570: reads that serve a per-instance view's body only in their `/v1/i/<x>/` copy. A product's conversation list
 * takes its board flags from its own `now` body; core's list has its own board and must not keep every `now` building.
 */
const READ_MODEL_INSTANCE_VIEW_READS: Readonly<Record<string, string>> = { "/v1/escalation/threads": NOW_VIEW_NAME };
/**
 * W1-T19222: the reads that answer from a view's body and whose path does not name it, by view: `/v1/registry`, and each operator
 * agent GET that takes its rows from the read model (operator-agent.ts `servedGet`). Its other routes, `ask` among them, read no
 * view. The heavy lane builds such a view only for these reads. {@link viewsReadBy} leaves them out, so their pace stays as it is.
 * `/v1/operator-activity` and `/v1/action-results` take a fresh body when there is one and answer without it, so they need none.
 */
export const READ_MODEL_UNNAMED_VIEW_READS: Readonly<Record<string, ReadonlySet<string>>> = {
  [INSTANCES_VIEW_NAME]: new Set(["/v1/registry"]),
  [OPERATOR_AGENT_ROWS_VIEW]: new Set(["actions", "consequences", "context", "delegations", "emergency/status", "experiments", "follow-ups",
    "intent-plans", "preferences", "promotions", "proposals", "settings"].map((name) => `/v1/operator-agent/${name}`)),
};
/** Whether `path` is one of those reads of `view`. Another project's copy of a route answers from that project's own ledger. */
const readsUnnamedView = (path: string, view: string, core: string | undefined): boolean =>
  READ_MODEL_UNNAMED_VIEW_READS[view]?.has(path.split("?")[0]!.replace(`/v1/i/${core}/`, "/v1/")) === true;
/** Work outstanding without a commit for this long is stalled; serve watches silent workers too. */
export const READ_MODEL_STALL_MS = 60_000;
/**
 * Check clean opens after this interval and repeat. Unlike the recent-row oracle, quick_check
 * reads every page, detecting damaged b-trees, freelists and untouched old pages.
 */
export const READ_MODEL_INTEGRITY_INTERVAL_MS = 24 * 3_600_000;
const READ_MODEL_INTEGRITY_KIND = "remudero-read-model-integrity" as const;
const READ_MODEL_ISSUE_KIND = "remudero-read-model-issue" as const;

const VIEW_BODY_DDL = `CREATE TABLE IF NOT EXISTS view_body(view TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL,
  generation INTEGER NOT NULL, etag TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(view, key)) WITHOUT ROWID;`;

export interface ReadModelInstance {
  name: string;
  /** Server-resolved board snapshot root; independent of the ledger and source checkout paths. */
  boardRoot?: string;
  /** The instance's state dir: the one holding its live ledger and rotation archives. */
  ledgerDir: string;
  /** Inputs for the per-instance now view. */
  repo?: string;
  planPath?: string;
  feedbackRoot?: string;
  inbox?: NonNullable<SlowLaneConfig["inbox"]> & { instance: string };
}

export type ReadModelViewMode = ViewSwitchMode;

export interface ReadModelSwitches {
  projector: "on" | "off";
  views: Record<string, ReadModelViewMode>;
  /** GET /v1/views/events' kill switch (view-events.ts); absent reads `off`, so push is dark until switched on. */
  push?: "on" | "off";
  /** Who keeps GitHub facts warm (Phase 1 cutover); absent reads `serve`, and `worker` falls back to serve while the worker is not live. */
  github?: "serve" | "worker";
  /** W1-T13683: where the worker runs; absent reads `thread`. Read once per handle, so a generation handoff applies it. */
  process?: "thread" | "child";
}

/** Which keep-warm took over serve's gateway, and why. */
export const GITHUB_FETCHER_STEP = "github.keep_warm.owner";

/** An `auto` view's effective mode moved: to served on readiness, or back to legacy on a real diff or unknown readiness. */
export const VIEW_AUTO_PROMOTED_STEP = "view.auto_promoted";
export const VIEW_AUTO_DEMOTED_STEP = "view.auto_demoted";

export const DEFAULT_READ_MODEL_SWITCHES: ReadModelSwitches = { projector: "on", views: {} };

/** The calling thread's own user plus system CPU in microseconds, or undefined when the runtime has no per-thread reading. */
function threadCpuMicros(): number | undefined {
  try {
    const usage = process.threadCpuUsage();
    return usage.user + usage.system;
  } catch {
    return undefined; // a missing reading only omits cpuMs; it must never fail a build
  }
}

export function readModelSwitchesPath(stateDir: string): string {
  return join(stateDir, READ_MODEL_DIRNAME, READ_MODEL_SWITCHES_FILE);
}

/**
 * Absent kill-switch file: defaults, views dark, `absent` explains why. Invalid file: `{ ok: false }`
 * with reason; worker keeps its last projector switch, routes go dark. Half-written "off" cannot enable.
 */
export function readReadModelSwitches(path: string): { ok: true; switches: ReadModelSwitches; mtimeMs: number; absent?: string } | { ok: false; reason: string } {
  let text: string;
  let mtimeMs: number;
  let fd: number | undefined;
  try {
    // Inspect/read one fd: separate path reads allow a path/symlink swap after the metadata check.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile()) return { ok: false, reason: "switch file unreadable: not a regular file" };
    text = readFileSync(fd, "utf8");
    const after = fstatSync(fd, { bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      return { ok: false, reason: "switch file changed while being read" };
    }
    mtimeMs = Number(before.mtimeNs) / 1_000_000;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, switches: DEFAULT_READ_MODEL_SWITCHES, mtimeMs: 0, absent: `no switch file at ${path}` };
    return { ok: false, reason: `switch file unreadable: ${(error as Error).message}` };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { ok: false, reason: `switch file is not JSON: ${(error as Error).message}` };
  }
  const obj = (raw ?? {}) as { projector?: unknown; views?: unknown; push?: unknown; github?: unknown; process?: unknown };
  const views: Record<string, ReadModelViewMode> = {};
  for (const [name, mode] of Object.entries(typeof obj.views === "object" && obj.views !== null ? obj.views : {})) {
    if (mode !== "serve" && mode !== "shadow" && mode !== "off" && mode !== "auto") return { ok: false, reason: `view ${name} has mode ${JSON.stringify(mode)}` };
    views[name] = mode;
  }
  const projector = obj.projector ?? "on";
  if (projector !== "on" && projector !== "off") return { ok: false, reason: `projector has mode ${JSON.stringify(projector)}` };
  if (obj.push !== undefined && obj.push !== "on" && obj.push !== "off") return { ok: false, reason: `push has mode ${JSON.stringify(obj.push)}` };
  if (obj.github !== undefined && obj.github !== "serve" && obj.github !== "worker") return { ok: false, reason: `github has mode ${JSON.stringify(obj.github)}` };
  if (obj.process !== undefined && obj.process !== "thread" && obj.process !== "child") return { ok: false, reason: `process has mode ${JSON.stringify(obj.process)}` };
  return { ok: true, switches: { projector, views, ...(obj.push !== undefined ? { push: obj.push } : {}), ...(obj.github !== undefined ? { github: obj.github } : {}),
    ...(obj.process !== undefined ? { process: obj.process } : {}) }, mtimeMs };
}

/** W1-T13683: the step that names where a read-model handle runs its worker, and which switch chose it. */
export const READ_MODEL_PROCESS_MODE_STEP = "read_model.process_mode";

/**
 * W1-T13683: where a new handle runs its worker. The environment switch (W1-T13205) wins when it is `on` or `off`;
 * otherwise switches.json's `process` decides, so a trial needs no container change, only the next generation.
 * An unreadable switch file runs the thread, as before.
 */
export function readModelProcessMode(env: NodeJS.ProcessEnv, switchesPath: string):
  { mode: "thread" | "child"; source: "env" | "switches" | "default"; reason?: string } {
  const value = env[READ_MODEL_PROCESS_SWITCH];
  if (value === "on") return { mode: "child", source: "env" };
  if (value === "off") return { mode: "thread", source: "env" };
  const read = readReadModelSwitches(switchesPath);
  if (!read.ok) return { mode: "thread", source: "default", reason: read.reason };
  return read.switches.process === undefined ? { mode: "thread", source: "default" } : { mode: read.switches.process, source: "switches" };
}

/** One instance's projector, as the worker last saw it. Posted to the main thread every tick. */
export type ReadModelInstanceState = TaskViewInstanceState;

export type ReadModelBodyEntry = ViewBodyEntry;

export type ReadModelWorkerMessage =
  | BoardCatalogRequest
  | { type: "body"; entry: ReadModelBodyEntry }
  /** Pending precedes bodies; current follows the whole committed batch, including retired-key drops. */
  | { type: "qualification"; view: typeof INBOX_VIEW_NAME; generation: string; scope: InboxQualificationScope; snapshotKey?: string }
  | { type: "state"; at: number; instances: ReadModelInstanceState[]; switches: ReadModelSwitches }
  | { type: "log"; step: string; extra: Record<string, unknown> }
  /** A key the slow lane's view no longer has (a page that emptied): serve forgets its body. */
  | { type: "drop"; view: string; key: string }
  /** Each source's latest reading, posted once per tick when one changed (`bodies`: per body, ledger included), so an unmoved body is judged by its last build. */
  | { type: "sources"; sources: ViewSource[]; bodies?: Array<{ view: string; key: string; sources: ViewSource[] }>; ledgerReads?: Record<string, Record<string, string | null>> }
  /** The heartbeat inside a long tick: `open` before a store's open (its quick_check), `opened` with what it took, `commit` per applied transaction. */
  | { type: "progress"; instance: string; phase: "open" | "opened" | "commit"; ms?: number; rows?: number }
  /** The view thread's own heartbeat, read by the projector thread's view lane and never relayed to serve. */
  | { type: "view_unit"; view: string; instance?: string; phase: "start" | "end" }
  | ({ type: "view_lane"; view: string } & ReadModelLaneMove)
  | { type: "shadow_prepared"; request: ShadowRequest }
  /** W1-T19201: the view thread starts or ends a comparison's old side, `at` its own clock. */
  | { type: "shadow_legacy"; phase: "start" | "end"; at: number }
  /** W1-T18973: the fast lane's answer to `old_saves`: the units it handed over whose saved state the running code cannot use. */
  | { type: "old_saves"; units: Array<{ view: string; instance?: string }> }
  /** W1-T5480: the heaps of the threads this worker spawned, answering serve's memory sample. */
  | ThreadHeapsAnswer
  | { type: "view_holds"; lane: "fast" | "heavy"; holds: ReadModelViewHolds; observedAt?: number };

export type ReadModelViewHolds = Record<string, { rows?: number; keptBytes?: number; entries?: number; bytes?: number; unsized?: string; unit?: string; bytes_basis?: string }>;

export interface ReadModelLaneMove {
  view?: string;
  instance?: string;
  heavy: boolean;
  dueAt: number;
  costMs?: number;
  coldCostMs?: number;
  restoredCost?: boolean;
  /** W1-T12270: the unit was stopped unread, so the lane it moves to keeps it stopped until a read. */
  stopped?: true;
}

export interface ReadModelViewContext {
  now: number;
  sourceStore?: ReadModelDb; // Home snapshots stay shared when instances are scoped.
  instances: ReadonlyArray<{ state: ReadModelInstanceState; db?: ReadModelDb; lease?: ReadModelLease }>;
  switches?: ReadModelSwitches;
  /** Each shadowed view's diff counters and cutover readiness (view-shadow.ts). */
  shadow?: ShadowReadiness[];
  /** W1-T13457: the body the home store last committed for a view's key, so a view can carry it across a restart instead of publishing a warming one over it. */
  committed?(view: string, key: string): ViewBody | undefined;
  /** W1-T12270: the first build after a read-paced unit was stopped: a view that holds its own measurements takes them again. */
  resumed?: true;
}

/** A view the worker materializes. `materialize` returns one body per key (`""` when unkeyed). */
export interface ReadModelView {
  name: string;
  version: number;
  qualificationGeneration?: string;
  materialize(ctx: ReadModelViewContext): Array<{ key: string; data: unknown; sources: ViewSource[] }>;
  /** The newest projected instant among the ledger rows this view reads, or null before its first input. */
  ledgerReads?(db: ReadModelDb): string | null;
  /** What reuse fingerprints instead of `ledgerReads` when the two differ; it never stamps a source's asOf. */
  digestReads?(db: ReadModelDb): string | null;
  /** All body and source inputs; undefined means this call cannot certify reuse. */
  inputsFingerprint?(ctx: ReadModelViewContext): string | undefined;
  /** Work ahead of `materialize`, one bounded step per `more()`; false while some remains, and no body is built before it is done. */
  prepare?(ctx: ReadModelViewContext, more: () => boolean): boolean;
  stages?(ctx: ReadModelViewContext): Record<string, number> | undefined;
  /** W1-T19201: reads ahead, off the caller's turn, what {@link legacy} would otherwise read on it; undefined when there is nothing to read. */
  loadLegacy?(key: string, data: unknown): Promise<void> | undefined;
  /** The shadow comparator's legacy side for one key, computed in the worker beside the view's body. */
  legacy?(key: string, now: number, data: unknown): ShadowLegacy | undefined;
  heldSizes?(): ReadModelViewHolds;
  /** W1-T18574: keeps what a fresh thread would otherwise read again; asked of a lane that ends because nobody reads. */
  save?(): void;
  /** Its bodies are per instance: each instance's is built, timed and paced as a unit of its own. */
  perInstance?: boolean;
  /** Its keys are built on demand (view-demand.ts): `materialize` returns only the keys the ticker's demand book holds live. */
  demand?: true;
  snapshotSourced?: true;
  /**
   * Its cadence follows its readers: kept while it or a view built from it was read within
   * {@link READ_MODEL_READ_HOT_MS}, stretched while nobody reads it, restored by the next read. Serve
   * judges every source at request time, so a body read before its rebuild says it is stale.
   * W1-T12270: once its view serves and its shadow readiness reads ready, a unit unread for
   * {@link readModelUnreadWindowMs} is stopped until the next read.
   */
  readPaced?: true;
  /** Its cadence floors while unread: {@link READ_MODEL_IDLE_FLOOR_MS} between builds, never for a `demand` view. */
  idleFloor?: true;
}

export interface ReadModelViewFactory {
  name: string;
  qualificationGeneration?: string;
  perInstance?: true;
  demand?: true;
  snapshotSourced?: true;
  /** {@link ReadModelView.readPaced}: the unit is paced by the factory's flag, so a view made cold after a lane move keeps it. */
  readPaced?: true;
  /** {@link ReadModelView.idleFloor}, read from the factory like `readPaced`. */
  idleFloor?: true;
  /** W1-T18973: whether what {@link ReadModelView.save} kept in this store is of no use to the running code, or ends far below
   *  the newest fact (W1-T20493). A cheap read. */
  savedIsOld?(db: ReadModelDb): boolean;
  create(): ReadModelView;
}

const isViewFactory = (view: ReadModelView | ReadModelViewFactory): view is ReadModelViewFactory => "create" in view;

const bodyQualificationKey = (view: string, key: string): string => `view_qualification:${JSON.stringify([view, key])}`;

/** Why a projector that is not fresh is not: the structured half of its `reason`. */
function ledgerPhase(state: ReadModelInstanceState): SourcePhase {
  if (state.lease === "elsewhere") return "elsewhere";
  if (state.failures > 0) return "failed";
  if (state.catchUp) return "catching_up";
  return state.tickedAt === undefined ? "warming" : "behind";
}

/** The `ledger:<i>` source every read-model view carries: stale while its projector is behind, with why and, catching up, when it is done. */
export function ledgerSource(state: ReadModelInstanceState, now: number, staleMs: number = READ_MODEL_LEDGER_STALE_MS): ViewSource {
  const base = describeSource({ name: `${LEDGER_SOURCE_PREFIX}${state.instance}`, asOf: state.newestTs, state: "fresh", budgetMs: staleMs });
  const behindMs = state.tickedAt === undefined ? undefined : Math.max(0, now - state.tickedAt);
  const lag = behindMs === undefined ? {} : { lagMs: behindMs };
  const eta = state.catchUp ? { etaMs: Math.max(0, state.catchUp.etaMs - (now - state.catchUp.at)) } : {};
  const stale = (reason: string): ViewSource => ({ ...base, state: "stale", reason, phase: ledgerPhase(state), ...lag, ...eta });
  // W1-T18976: an instance that is not installed has no first read coming, so it is not warming. This is its lasting
  // state, and with no phase a view that reads several instances is still compared.
  if (state.notInstalled) return { ...base, state: "unavailable", ...(state.reason === undefined ? {} : { reason: state.reason }) };
  if (behindMs === undefined) return stale(state.reason ?? "projector has not ticked yet");
  if (behindMs > staleMs) return stale(`projector ${Math.round(behindMs / 1000)} s behind${state.reason ? `: ${state.reason}` : ""}`);
  if (state.reason) return stale(state.reason);
  return { ...base, ...lag };
}

/** Of a body's own source and a later reading of it, the one read last. */
function newerReading(own: ViewSource, reading: ViewSource | undefined): ViewSource {
  if (!reading) return own;
  const at = (source: ViewSource): number => (source.asOf === null ? Number.NEGATIVE_INFINITY : Date.parse(source.asOf));
  return at(reading) >= at(own) ? reading : own;
}

/** A body's `ledger:` source by the rows its build read: once the projector holds newer rows it lags by their age, stale past the ledger budget. */
export function builtLedgerSource(built: ViewSource, state: ReadModelInstanceState, now: number, staleMs: number = READ_MODEL_LEDGER_STALE_MS, reads?: string | null): ViewSource {
  const current = ledgerSource(state, now, staleMs);
  if (reads !== undefined) return judgeLedgerReads(built, current, reads, now);
  const builtMs = built.asOf === null ? Number.NaN : Date.parse(built.asOf);
  const headMs = state.newestTs === null ? Number.NaN : Date.parse(state.newestTs);
  if (!Number.isFinite(builtMs) || !Number.isFinite(headMs) || headMs <= builtMs) return current;
  const lagMs = Math.max(0, now - builtMs);
  const behind = { ...current, asOf: built.asOf, lagMs };
  if (current.state !== "fresh" || lagMs <= staleMs) return behind;
  return { ...behind, state: "stale", phase: "behind", reason: `built from the ledger as of ${built.asOf}, ${Math.round(lagMs / 1000)} s old (budget ${Math.round(staleMs / 1000)} s); the projector has newer rows` };
}

/** PRIMARY CONTROL (W1-T13836): how long the status body keeps showing a projector generation that has since moved. */
export const READ_MODEL_STATUS_GENERATION_HOLD_MS = 10_000;

/**
 * The read model's own status, one body per serve: what each projector has applied and who holds it.
 *
 * W1-T13836: the body declares its inputs. A projector's `generation` advances on every projected row, about once a
 * second on the host, and rebuilt this body on 359 of 446 calls in one 10-minute window. It is now shown as of its last
 * showing for up to {@link READ_MODEL_STATUS_GENERATION_HOLD_MS}, so a run of rows rebuilds the body at most once per
 * hold; every other field (lease, holder, quarantine, failure reason, shadow readiness) rebuilds it at once, and
 * each projector's progress stays current in its ledger source's `asOf`, which a skip restamps.
 */
export function createReadModelStatusView(holdMs = READ_MODEL_STATUS_GENERATION_HOLD_MS): ReadModelView {
  // Keyed by store, so two tickers in one process (a standby, a test) never share a showing.
  const shown = new WeakMap<ReadModelDb, { generation: number; atMs: number }>();
  const shownGeneration = (state: ReadModelInstanceState, db: ReadModelDb | undefined, now: number): number => {
    if (db === undefined) return state.generation;
    const last = shown.get(db);
    if (last !== undefined && (last.generation === state.generation || now - last.atMs < holdMs)) return last.generation;
    shown.set(db, { generation: state.generation, atMs: now });
    return state.generation;
  };
  const data = ({ now, instances, shadow }: ReadModelViewContext): Record<string, unknown> => ({
    instances: instances.map(({ state, db }) => ({
      instance: state.instance,
      generation: shownGeneration(state, db, now),
      lease: state.lease,
      ...(state.heldBy ? { heldBy: state.heldBy } : {}),
      quarantined: db ? Number(db.prepare("SELECT count(*) AS n FROM quarantine").get()?.n ?? 0) : 0,
      ...(state.reason ? { reason: state.reason } : {}),
    })),
    ...(shadow && shadow.length > 0 ? { shadow } : {}),
  });
  return {
    name: READ_MODEL_STATUS_VIEW,
    version: 1,
    // Status reads the projector head and its quarantine.
    ledgerReads: db => {
      const row = db.prepare("SELECT max(m) AS last_ms FROM (SELECT max(ts_ms) AS m FROM seen WHERE ts_ms > 0 UNION ALL SELECT max(ts_ms) FROM quarantine)").get();
      return row?.last_ms == null ? null : fixedClock(Number(row.last_ms)).iso();
    },
    inputsFingerprint: (ctx) => JSON.stringify(data(ctx)),
    materialize: (ctx) => [{ key: "", data: data(ctx), sources: ctx.instances.map(({ state }) => ledgerSource(state, ctx.now)) }],
  };
}

/** The status view production serve builds. */
export const readModelStatusView: ReadModelView = createReadModelStatusView();

/** Every view the worker materializes; later Phase 1 views register here. */
export const READ_MODEL_VIEWS: readonly ReadModelView[] = [createNavBadgeReadModelView(ledgerSource), createRepositoriesReadModelView(ledgerSource), createAnalyticsView(), createDailyProgressView(), readModelStatusView];

export interface ReadModelViewReader {
  consumer: string;
  reader: string;
  view?: string;
}

export type ReadModelViewReaders = Readonly<Record<string, readonly ReadModelViewReader[]>>;

export const READ_MODEL_VIEW_READERS: ReadModelViewReaders = {
  [READ_MODEL_STATUS_VIEW]: [
    { consumer: "GET /v1/views/read-model", reader: "serve.ts servedByDefault" },
    { consumer: "every auto switch", reader: "views.ts shownReadiness" },
  ],
  [NOW_VIEW_NAME]: [{ consumer: "needs-you", reader: "needs-you-view.ts composeNeedsYou", view: "needs-you" }],
  "needs-you": [
    { consumer: "GET /v1/status", reader: "serve.ts needsYouGates via withStatusNeedsYou" },
    { consumer: NAV_BADGE_VIEW_NAME, reader: "needs-you-view.ts withNeedsYouView; serve.ts navBadgeWithDecisions", view: NAV_BADGE_VIEW_NAME },
  ],
  [OPERATOR_AGENT_ROWS_VIEW]: [{ consumer: "the operator agent", reader: "operator-agent-read-model.ts createOperatorAgentRowsSource: legacy only on an explicit off" }],
  // W1-T13455: served with no switch entry, so the worker builds its demanded keys with none either.
  [INBOX_THREAD_VIEW_NAME]: [{ consumer: "GET /v1/views/inbox-thread", reader: "serve.ts servedByDefault" }],
  // W1-T13455: served by default since W1-T13282, but never rebuilt with no switch entry: on 2026-11-17 the Console read
  // an agent body built from the ledger of 2026-11-10 (stale for 7 days).
  [AGENT_VIEW_NAME]: [{ consumer: "GET /v1/views/agent", reader: "serve.ts servedByDefault" }],
  // W1-T13456: served with no switch entry, so it is built with none.
  [INBOX_THREADS_VIEW_NAME]: [{ consumer: "GET /v1/views/inbox-threads", reader: "serve.ts servedByDefault" }],
  // W1-T19199: a new view with no older route to compare with, so it is built and served with no switch entry.
  [CHANGES_VIEW_NAME]: [{ consumer: "GET /v1/views/changes", reader: "serve.ts servedByDefault" }],
};

function readModelViewRead(view: string, switches: ReadModelSwitches, readers: ReadModelViewReaders, seen: Set<string>): boolean {
  seen.add(view);
  return (readers[view] ?? []).some(({ view: consumer }) => consumer === undefined
    || (!seen.has(consumer) && ((switches.views[consumer] ?? "off") !== "off" || readModelViewRead(consumer, switches, readers, seen))));
}

export function readModelViewBuilt(view: string, switches: ReadModelSwitches, readers: ReadModelViewReaders = READ_MODEL_VIEW_READERS): boolean {
  const mode = switches.views[view];
  if (mode !== undefined) return mode !== "off";
  return readModelViewRead(view, switches, readers, new Set());
}

/** The view a product's copy of a route reads ({@link READ_MODEL_INSTANCE_VIEW_READS}); `core`'s own copy is core's route, so it reads none. */
function productViewRead(route: string, core: string | undefined): string | undefined {
  const [, instance, rest] = /^\/v1\/i\/([^/]+)\/(.*)$/.exec(route) ?? [];
  return instance === undefined || instance === core ? undefined : READ_MODEL_INSTANCE_VIEW_READS[`/v1/${rest}`];
}

/**
 * The views a read of `path` reads, directly or through a view built from them ({@link READ_MODEL_VIEW_READERS}):
 * `/v1/views/nav-badge` reads `nav-badge`, `needs-you` and `now`. A per-instance copy (`/v1/i/<x>/...`) reads what
 * its core path does; `/v1/views/versions` reads every view in `names`, or with a `views` parameter only the known
 * views it names; any other path reads none.
 */
export function viewsReadBy(path: string, names: readonly string[], readers: ReadModelViewReaders = READ_MODEL_VIEW_READERS, core?: string): string[] {
  const [route = "", query = ""] = path.split("?");
  const base = route.replace(/^\/v1\/i\/[^/]+\//, "/v1/");
  if (READ_MODEL_EVERY_VIEW_PATHS.has(base)) {
    // W1-T11979: a poll naming the views its page shows reads only those and what they are built from.
    const named = new URLSearchParams(query).get(READ_MODEL_VERSIONS_VIEWS_PARAM);
    if (named === null) return [...names];
    // Expand before keeping the known names: a served composite such as `needs-you` is not a worker view, but the
    // views it is built from (`now`) are.
    const known = new Set(names);
    return withSourceViews(named.split(",").map((name) => name.trim()).filter(Boolean), readers).filter((name) => known.has(name));
  }
  const direct = base.startsWith("/v1/views/") ? base.slice("/v1/views/".length)
    : READ_MODEL_LEGACY_VIEW_READS[base] ?? productViewRead(route, core);
  if (!direct) return [];
  return withSourceViews([direct], readers);
}

/**
 * W1-T11979: the `views` list serve forwards with a read of `routePath`, from the request's query. Only a versions
 * poll (core or per-instance) carries one; any other read, and a poll without the parameter, forwards none.
 */
export function versionsReadViews(routePath: string, params: URLSearchParams): string | undefined {
  if (!READ_MODEL_EVERY_VIEW_PATHS.has(routePath.replace(/^\/v1\/i\/[^/]+\//, "/v1/"))) return undefined;
  return params.get(READ_MODEL_VERSIONS_VIEWS_PARAM) ?? undefined;
}

/**
 * W1-T11979: a versions poll's `views` list as one read-note key: trimmed, deduplicated, sorted, and limited to the
 * names in `known`, so a reordered list or an added unknown name does not post a second read inside the spacing.
 */
export function canonicalVersionsViews(views: string, known: ReadonlySet<string>): string {
  return [...new Set(views.split(",").map((name) => name.trim()).filter((name) => known.has(name)))].sort().join(",");
}

/**
 * The view names serve can tell apart without the worker: the built-in views, every view the production view lane
 * registers ({@link readModelLaneViews}, named without building one), and every view in the reader graph. A view a
 * `viewsModule` adds joins once its first body arrives.
 */
export function readModelViewLexicon(instances: ReadonlyArray<ReadModelInstance>, readers: ReadModelViewReaders = READ_MODEL_VIEW_READERS): Set<string> {
  const names = new Set(READ_MODEL_VIEWS.map((view) => view.name));
  for (const view of readModelLaneViews({ instances: [...instances] }, systemClock, () => undefined, createDemandBook({ clock: systemClock }))) names.add(view.name);
  for (const [view, list] of Object.entries(readers)) {
    names.add(view);
    for (const { view: consumer } of list) if (consumer !== undefined) names.add(consumer);
  }
  return names;
}

/** `read` and every view a view in it is built from ({@link READ_MODEL_VIEW_READERS}). */
function withSourceViews(direct: readonly string[], readers: ReadModelViewReaders): string[] {
  const read = new Set(direct);
  for (let grew = true; grew;) {
    grew = false;
    for (const [view, list] of Object.entries(readers)) {
      if (read.has(view) || !list.some(({ view: consumer }) => consumer !== undefined && read.has(consumer))) continue;
      read.add(view);
      grew = true;
    }
  }
  return [...read];
}

/** The instance a read names (`?instance=` or a `/v1/i/<x>/` copy) and the view it reads directly: only that view's unit for that instance is warmed. */
export function readScopeOf(path: string, core?: string): { direct?: string; instance?: string } {
  const [route = "", query = ""] = path.split("?");
  const instance = new URLSearchParams(query).get("instance") ?? /^\/v1\/i\/([^/]+)\//.exec(route)?.[1];
  const base = route.replace(/^\/v1\/i\/[^/]+\//, "/v1/");
  const direct = base.startsWith("/v1/views/") ? base.slice("/v1/views/".length) : productViewRead(route, core);
  return { ...(direct ? { direct } : {}), ...(instance ? { instance } : {}) };
}

export function scopedReadPath(path: string, instance: string | undefined): string {
  return instance === undefined ? path : `${path}?instance=${encodeURIComponent(instance)}`;
}

const LEDGER_SOURCE_PREFIX = "ledger:";

export interface ReadModelTickerOptions {
  /** The keys of the demand views that stay materialized, and a demand unit is due only while it holds one; absent, `want` is refused, nothing is evicted and demand units are paced like any other. */
  demand?: DemandBook;
  /** Core's state dir: every instance's DB lives under its `read-model/` (design §1.7). */
  stateDir: string;
  /** The first instance is home: its DB also stores the view bodies. */
  instances: readonly ReadModelInstance[];
  post: (message: ReadModelWorkerMessage) => void;
  clock?: Clock;
  holder?: string;
  views?: ReadonlyArray<ReadModelView | ReadModelViewFactory>;
  tickMs?: number;
  /** Checked between instances and inside every projector transaction, so a stop lands mid-rebuild. */
  stopRequested?: () => boolean;
  /** Minimum time between per-instance projector cost rows; defaults to one minute. */
  projectorCostIntervalMs?: number;
  /** Where the consistency oracle's escalations go; without it drift is still healed and recorded. */
  escalation?: EscalateDeps;
  consistencyWindowMs?: number;
  /** "off" leaves every tick to the projector: a suite that pins what each tick projects. */
  oracle?: "on" | "off";
  /** How old an ingest mark must be before the oracle compares the rows below it. */
  ingestSettleMs?: number;
  /** One slice's time budget; the measured rows per ms turn it into a row count. */
  oracleSliceBudgetMs?: number;
  /** Each instance's projector budget per tick; derived from the lease timing when absent. */
  tickBudgetMs?: number;
  /** A whole pass's budget: projection, then view bodies in what is left of it. */
  passBudgetMs?: number;
  /** Where slices run; in this thread by default, on the oracle's own thread inside serve's worker. */
  oracleRunner?: ReadModelOracle;
  /** Where the background integrity check runs; in this thread by default, on a thread of its own inside serve's worker. */
  integrityCheck?: (request: IntegrityRequest, done: (result: IntegrityResult) => void) => void;
  /** Projects nothing: attaches to the stores the projector thread holds, takes its states from `observe`, and builds view bodies only. */
  viewsOnly?: boolean;
  /** View workers can build while another thread initializes the shadow counter store. */
  allowInitializingShadowCounters?: boolean;
  readers?: ReadModelViewReaders;
  lane?: "fast" | "heavy";
  restoreCosts?: boolean;
  /** W1-T13490: how long an earlier run's demand keys are carried before an unread one is dropped; one eviction window by default. */
  demandCarryMs?: number;
}

export interface IntegrityRequest {
  instance: string;
  stateDir: string;
  ledgerDir: string;
  dbPath: string;
}

/** `rebuild`: what `rmd read-model rebuild` answered for a corrupt file; absent when the file was healthy or unreadable. */
export type IntegrityResult = { ok: true; ms: number } | { ok: false; corrupt: boolean; error: string; ms: number; rebuild?: { code: number; output: string[] } };

/**
 * quick_check on a connection of its own; a corrupt file is rebuilt into a new generation and the
 * pointer flipped (`rmd read-model rebuild`), whose fence sends the projector to the new file.
 */
export function checkReadModelIntegrity(
  request: IntegrityRequest,
  clock: Clock = systemClock,
  rebuild: (request: IntegrityRequest) => { code: number; output: string[] } = (r) => {
    const output: string[] = [];
    const sink = (line: string): void => void output.push(line);
    const code = readModelCommand(["rebuild", "--instance", r.instance, "--ledger-dir", r.ledgerDir], { stateDir: r.stateDir, clock, out: sink, error: sink });
    return { code, output };
  },
): IntegrityResult {
  const started = clock.now();
  const check = quickCheckReadModel(request.dbPath);
  if (check.ok) return { ok: true, ms: clock.now() - started };
  return { ...check, ms: clock.now() - started, ...(check.corrupt ? { rebuild: rebuild(request) } : {}) };
}

/** One thread per check, which exits when done: a check is rare, and one that dies is reported, never hung on. */
export function threadIntegrityCheck(workerUrl?: URL): NonNullable<ReadModelTickerOptions["integrityCheck"]> {
  // Named: serve's memory sample names each thread by the function that spawned it (serve-memory.ts).
  const spawnIntegrityCheck: NonNullable<ReadModelTickerOptions["integrityCheck"]> = (request, done) => {
    let settled = false;
    let failure = "";
    const thread = startWorker(import.meta.url, { name: threadName("readModelIntegrity"), workerData: { kind: READ_MODEL_INTEGRITY_KIND, request } }, { override: workerUrl });
    thread.unref();
    thread.on("message", (result: IntegrityResult) => {
      settled = true;
      done(result);
    });
    thread.on("error", (error) => void (failure = `: ${error.message}`));
    thread.on("exit", (code) => {
      if (!settled) done({ ok: false, corrupt: false, error: `the integrity thread exited with code ${code}${failure}`, ms: 0 });
    });
  };
  return spawnIntegrityCheck;
}

/** A recycle loop's issue to open (through {@link tryEscalate}, its dedup and its failure row) or to close. */
export type ReadModelIssueRequest =
  | { op: "escalate"; repository: string; ledgerPath: string; escalation: Escalation }
  | { op: "close"; repository: string; url: string; comment: string };
export type ReadModelIssueAnswer = { url: string | null } | { error: string };

/** The issue thread's body. `gh` blocks, so it runs here and never on serve's event loop. */
export function answerReadModelIssueRequest(request: ReadModelIssueRequest, issues: IssueGateway = ghIssueGateway(...(request.repository.split("/") as [string, string]))): ReadModelIssueAnswer {
  try {
    if (request.op === "escalate") return { url: tryEscalate(request.escalation, { issues, ledgerPath: request.ledgerPath, runId: READ_MODEL_WORKER_KIND }) };
    issues.closeWithComment?.(request.url, request.comment);
    return { url: request.url };
  } catch (error) {
    return { error: String((error as Error)?.message ?? error) };
  }
}

/** One thread per issue request, which exits when done: a loop escalates once, and a thread that dies answers with why. */
export function threadIssueRequest(workerUrl?: URL): (request: ReadModelIssueRequest) => Promise<ReadModelIssueAnswer> {
  return (request) => new Promise((resolve) => {
    let failure = "";
    const thread = startWorker(import.meta.url, { name: threadName("readModelIssue"), workerData: { kind: READ_MODEL_ISSUE_KIND, request } }, { override: workerUrl });
    thread.unref();
    thread.on("message", (answer: ReadModelIssueAnswer) => resolve(answer));
    thread.on("error", (error) => void (failure = `: ${error.message}`));
    thread.on("exit", (code) => resolve({ error: `the issue thread exited with code ${code}${failure}` })); // a no-op once it answered
  });
}

/** One oracle slice: everything a thread needs to attach to the store and check it. */
export interface OracleSliceRequest {
  instance: string;
  stateDir: string;
  ledgerDir: string;
  dbPath: string;
  lease: { name: string; holder: string; ttlMs: number };
  window: OracleWindow;
  mark: IngestMark;
}

/** `died`: the slice never finished (its thread ran out of memory or exited), so it is retried smaller, never skipped. */
export type OracleSliceResult = { ok: true; rows: number; elapsedMs: number } | { ok: false; error: string; leaseLost: boolean; died?: true };

/** Runs oracle slices. `done` is called exactly once, before `run` returns or later. */
export interface ReadModelOracle {
  run(request: OracleSliceRequest, done: (result: OracleSliceResult) => void): void;
  close(): void;
}

/** One slice against an open store, under the request's lease holder; every failure becomes a result. */
export function checkOracleSlice(db: ReadModelDb, request: OracleSliceRequest, clock: Clock, escalation?: EscalateDeps): OracleSliceResult {
  try {
    const run = runConsistencyCheck({
      db, ledgerDir: request.ledgerDir, instance: request.instance, metricLedgerPath: join(request.stateDir, LEDGER_FILENAME),
      lease: { ...request.lease, clock }, clock, window: request.window, ingestMark: request.mark, ...(escalation ? { escalation } : {}),
    });
    return { ok: true, rows: run.ledgerRows, elapsedMs: run.elapsedMs };
  } catch (error) {
    return { ok: false, error: (error as Error).message, leaseLost: error instanceof ReadModelError && error.reason === "lease_lost" };
  }
}

/** Slices run in the calling thread, on the ticker's own connection: `done` is called before `run` returns. */
export function inProcessOracle(dbFor: (request: OracleSliceRequest) => ReadModelDb | undefined, clock: Clock, escalation?: EscalateDeps): ReadModelOracle {
  return {
    run: (request, done) => {
      const db = dbFor(request);
      done(db ? checkOracleSlice(db, request, clock, escalation) : { ok: false, error: `no open store for ${request.instance}`, leaseLost: false });
    },
    close: () => {},
  };
}

/**
 * Own thread/connection keeps projection ticking. Fleet slices cost 0.03-1.9 s, but healing held
 * projection 19.5 min on 2026-09-30, staling every view. Spawn lazily and after death; fail in-flight slices.
 */
export function threadOracle(opts: { workerUrl?: URL; escalationRepository?: string; log: (step: string, extra: Record<string, unknown>) => void }): ReadModelOracle {
  let worker: Worker | undefined;
  let pending: { id: number; done: (result: OracleSliceResult) => void } | undefined;
  let seq = 0;
  const settle = (result: OracleSliceResult): void => {
    const waiting = pending;
    pending = undefined;
    waiting?.done(result);
  };
  const spawnOracle = (): Worker => {
    const data: ReadModelOracleData = { kind: READ_MODEL_ORACLE_KIND, ...(opts.escalationRepository ? { escalationRepository: opts.escalationRepository } : {}) };
    const spawned = startWorker(import.meta.url, { name: threadName("readModelOracle"), workerData: data, env: SHARE_ENV, resourceLimits: { maxOldGenerationSizeMb: READ_MODEL_ORACLE_HEAP_MB } }, { override: opts.workerUrl });
    spawned.unref();
    spawned.on("message", (msg: { type?: string; id?: number; result?: OracleSliceResult }) => {
      if (msg.type === "done" && msg.id === pending?.id) settle(msg.result!);
    });
    spawned.on("error", (error) => opts.log("read_model.oracle_failed", { error: String(error?.message ?? error) }));
    spawned.on("exit", (code) => {
      if (worker !== spawned) return;
      worker = undefined;
      settle({ ok: false, error: `the oracle thread exited with code ${code}`, leaseLost: false, died: true });
    });
    return spawned;
  };
  return {
    run: (request, done) => {
      worker ??= spawnOracle();
      pending = { id: ++seq, done };
      worker.postMessage({ type: "check", id: pending.id, request });
    },
    close: () => {
      pending = undefined;
      const running = worker;
      worker = undefined;
      void running?.terminate();
    },
  };
}

interface ReadModelOracleData {
  kind: typeof READ_MODEL_ORACLE_KIND;
  escalationRepository?: string;
}

/**
 * C5: replace parent's heap ceiling and growth flag with oracle ceiling and `heapArgs` (W1-T10290).
 * Serve passes growth flags in worker data; NODE_OPTIONS rejects `--heap-growing-percent`, so use child argv.
 */
export function oracleChildExecArgv(inherited: readonly string[], heapArgs: readonly string[] = []): string[] {
  const kept = inherited.filter((flag) => !/^--max[-_]old[-_]space[-_]size=/.test(flag) && (heapArgs.length === 0 || !/^--heap[-_]growing[-_]percent=/.test(flag)));
  return [...kept, `--max-old-space-size=${READ_MODEL_ORACLE_HEAP_MB}`, ...heapArgs];
}

type OracleChildMessage = { type?: string; id?: number; result?: OracleSliceResult; maxRssBytes?: number };

/**
 * C5: one child per slice returns memory to the OS on exit (serve.memory 10-19/20: oracle thread
 * heap 115 MiB p50, 604 MiB max, ~4% active). Keep {@link threadOracle}'s result/death/close contract;
 * each exit records costs via {@link READ_MODEL_ORACLE_CHILD_STEP}.
 */
export function childOracle(opts: {
  workerUrl?: URL;
  escalationRepository?: string;
  log: (step: string, extra: Record<string, unknown>) => void;
  clock?: Clock;
  fork?: typeof forkWorkerEntry;
  spawnHelper?: SpawnHelper;
  helperReason?: string;
  /** W1-T10290: the node flags each child starts with beside its heap ceiling; absent, V8's default growth factor. */
  heapArgs?: readonly string[];
}): ReadModelOracle {
  const clock = opts.clock ?? systemClock;
  let seq = 0;
  let running: ChildProcess | undefined;
  let closed = false;
  return {
    run: (request, done) => {
      const id = ++seq;
      const started = clock.now();
      let launched: WorkerEntryFork;
      const execArgv = oracleChildExecArgv(process.execArgv, opts.heapArgs);
      try {
        launched = (opts.fork ?? forkWorkerEntry)(import.meta.url, [READ_MODEL_ORACLE_CHILD_ARG, opts.escalationRepository ?? ""],
          { execArgv, serialization: "advanced", stdio: ["ignore", "inherit", "inherit", "ipc"] },
          { override: opts.workerUrl, helper: opts.spawnHelper });
      } catch (error) {
        const message = String((error as Error)?.message ?? error);
        opts.log("read_model.oracle_failed", { error: message });
        return done({ ok: false, error: `the oracle child could not start: ${message}`, leaseLost: false });
      }
      const { child } = launched;
      running = child;
      let answer: OracleChildMessage | undefined;
      let readyMs: number | undefined;
      let failure = "";
      let finished = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (finished) return;
        finished = true;
        if (running === child) running = undefined;
        if (closed) return;
        if (!answer) done({ ok: false, error: `the oracle child exited with code ${code}${signal ? ` (${signal})` : ""}${failure}`, leaseLost: false, died: true });
        opts.log(READ_MODEL_ORACLE_CHILD_STEP, {
          instance: request.instance, outcome: !answer ? "died" : answer.result?.ok ? "ok" : "failed", code, signal, entry: launched.kind,
          spawn_sync_ms: Math.round(launched.spawnSyncMs * 10) / 10, ready_ms: readyMs ?? null, wall_ms: clock.now() - started,
          child_max_rss_bytes: answer?.maxRssBytes ?? null, node_args: execArgv,
          via: launched.via ?? "direct", ...(launched.reason || opts.helperReason ? { reason: launched.reason ?? opts.helperReason } : {}),
        });
      };
      child.on("message", (msg: OracleChildMessage) => {
        if (msg?.type === "ready") readyMs ??= clock.now() - started;
        if (msg?.type !== "done" || msg.id !== id || answer) return;
        answer = msg;
        if (!closed) done(msg.result!);
      });
      child.on("error", (error) => {
        failure = `: ${error.message}`;
        opts.log("read_model.oracle_failed", { error: error.message });
        // A child that never started has no exit to wait for.
        if (child.pid === undefined) finish(null, null);
      });
      child.on("exit", finish);
      child.send({ type: "check", id, request });
    },
    close: () => {
      closed = true;
      const child = running;
      running = undefined;
      child?.kill();
    },
  };
}

/**
 * C5: VmHWM measures peak RSS since exec; getrusage's maxRSS inherits the parent's peak on Linux.
 * Unreadable /proc means undefined (null in the row), never a guessed child peak.
 */
export function residentPeakBytes(statusPath = "/proc/self/status"): number | undefined {
  try {
    const kb = /^VmHWM:\s+(\d+) kB$/m.exec(readFileSync(statusPath, "utf8"))?.[1];
    return kb === undefined ? undefined : Number(kb) * 1024;
  } catch (error) {
    // An unreadable status is an unknown peak (null on the row), never a slice that fails for want of a metric.
    void error;
    return undefined;
  }
}

/**
 * C5: answer one slice with peak RSS, then exit; parent disconnect also exits, avoiding orphan slices.
 */
export function runReadModelOracleChild(
  proc: {
    on(event: "message", run: (msg: { type?: string; id?: number; request?: OracleSliceRequest }) => void): unknown;
    once(event: "disconnect", run: () => void): unknown;
    send(message: unknown, sent: () => void): unknown;
  },
  escalationRepository: string,
  exit: () => void,
  clock: Clock = systemClock,
): void {
  runReadModelOracleWorker({
    on: (event, run) => proc.on(event, run),
    postMessage: (value) => void proc.send({ ...(value as object), maxRssBytes: residentPeakBytes() }, exit),
  }, { kind: READ_MODEL_ORACLE_KIND, ...(escalationRepository ? { escalationRepository } : {}) }, clock);
  proc.once("disconnect", exit);
  proc.send({ type: "ready" }, () => {});
}

/** The oracle thread's body: attach to each store once, run each slice, post its result. */
export function runReadModelOracleWorker(
  port: { on(event: "message", run: (msg: { type?: string; id?: number; request?: OracleSliceRequest }) => void): unknown; postMessage(value: unknown): void },
  data: ReadModelOracleData,
  clock: Clock = systemClock,
): void {
  const stores = new Map<string, ReadModelDb>();
  const [owner, repo] = data.escalationRepository?.split("/") ?? [];
  port.on("message", (msg) => {
    if (msg.type !== "check" || !msg.request) return;
    const request = msg.request;
    let result: OracleSliceResult;
    try {
      let db = stores.get(request.dbPath);
      if (!db) stores.set(request.dbPath, (db = attachReadModel(request.dbPath, LEDGER_PROJECTOR_SCHEMA_VERSION)));
      const escalation = owner && repo ? { issues: ghIssueGateway(owner, repo), ledgerPath: join(request.stateDir, LEDGER_FILENAME), runId: READ_MODEL_WORKER_KIND } : undefined;
      result = checkOracleSlice(db, request, clock, escalation);
    } catch (error) {
      result = { ok: false, error: `the oracle could not attach to ${request.dbPath}: ${(error as Error).message}`, leaseLost: false };
    }
    port.postMessage({ type: "done", id: msg.id, result });
  });
}

export interface ReadModelTicker {
  /** Opens every instance's DB and takes its lease before the first tick, then posts the state. */
  start(): void;
  tick(): void;
  /** Compares one sampled shadow request against the latest body; false when there was nothing to compare. */
  shadow(request: ShadowRequest): boolean;
  prepareShadow(request: ShadowRequest): ShadowRequest | undefined;
  /** W1-T19201: {@link prepareShadow} after the view has read ahead, for the body of this call; undefined for a view that reads nothing ahead. */
  loadShadow(request: ShadowRequest): Promise<ShadowRequest | undefined> | undefined;
  /** W1-T18574: asks each view that can to keep its fold. Announced as a unit, so the lane is not ended in the middle. */
  saveViews(): void;
  /** Releases every held lease and closes every DB; returns how many leases were released. */
  release(): number;
  /** Takes every key of a view the slow lane built: each is served like a materialized body, and a key not among them is dropped. */
  accept(built: SlowLaneBodies): void;
  acceptSnapshot(write: SourceSnapshotWrite): boolean;
  /** Publish staged daily history only through this projector's current home lease. */
  publishDailyProgress(publication: DailyProgressPublication, expectedLeaseIdentity: string): void;
  homeLeaseIdentity(): string | undefined;
  /** A views-only ticker's instance states, as the projector thread last posted them. */
  observe(instances: readonly ReadModelInstanceState[]): void;
  /** Main asked for a key of a demand view. True when the key is new, and its view is due at once. */
  want(view: string, key: string): boolean;
  /** Builds `view` now, in a pass of its own: main waits on a wanted key for 300 ms. W1-T12270: only `key`'s units, never a stopped one. */
  buildNow(view: string, key?: string): void;
  /**
   * Serve answered a read of `path`: each read-paced view it reads ({@link viewsReadBy}) goes back on its unstretched
   * cadence, and a stopped unit is due at once. `subscribed` (W1-T12270): a connected event-stream subscriber, which
   * counts only for read-paced views, so no other view's idle floor moves.
   */
  read(path: string, subscribed?: boolean): void;
  lane(move: ReadModelLaneMove): void;
  /** W1-T18973: the units handed to the heavy lane whose saved state the running code cannot use. */
  oldSaves(): Array<{ view: string; instance?: string }>;
  peer(entry: ReadModelBodyEntry): void;
  /** W1-T15008: the heavy lane restarted; republish this unit's last bodies as warming until its first fresh body. */
  warming(view: string, instance?: string): void;
  /** W1-T15008: the heavy lane dropped this key, so its peer copy here is forgotten and never republished. */
  peerDrop(view: string, key: string): void;
}

/** One view, or one instance's share of a per-instance view: the unit the pass budgets, times and paces. */
/** W1-T15777: the incident kind a unit working without publishing raises. */
export const UNPUBLISHED_VIEW_INCIDENT = "read_model.view_unpublished";

/** W1-T15777: a stored run count is a whole count. */
function isRunCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

interface ViewUnit {
  view: ReadModelView | ReadModelViewFactory;
  made?: ReadModelView;
  cold?: boolean;
  coldCostMs?: number;
  slot?: Slot;
  costSeeded?: boolean;
  restoredColdCost?: boolean;
  storedCost?: string;
  storedCostIno?: string;
  /** What its last build call took (absent until one ran); `startedAt` is the first call of a bounded build in flight. */
  costMs?: number;
  /** Not rebuilt before this: its last cost divided by {@link READ_MODEL_VIEW_SHARE}, times `stretch`. */
  dueAt: number;
  /** W1-T12270: a read-paced unit stopped unread: `dueAt` is Infinity until a read, or its view may no longer stop. */
  stopped?: true;
  /** A read-paced unit's multiplier on that wait: 1 while read, doubled by each build finished unread. */
  stretch?: number;
  /** When it would be due unstretched; a read pulls `dueAt` back to it. */
  baseDueAt?: number;
  /** W1-T12270: its next build is the first after a stop, so it measures again ({@link ReadModelViewContext.resumed}). */
  resumed?: true;
  /** An idle-floor unit's last build was finished unread, so `dueAt` waits {@link READ_MODEL_IDLE_FLOOR_MS}. */
  floored?: true;
  startedAt?: number;
  peakMs?: number;
  heavy?: boolean;
  lastBuiltAt?: number;
  lastInputDigest?: InputDigest;
  builtKeys?: string[];
  skipCandidates?: number;
  skipMismatch?: true;
  /** W1-T15777: view_builds windows since its last ready build call in which it spent time and never reached one. */
  openRun?: number;
  /** W1-T15777: the longest such run that ended in a ready call without raising; undefined until one ended. */
  healthyRun?: number;
  /** W1-T15777: the open run already raised its one incident. */
  raisedRun?: true;
}

/** A unit's inputs as named parts, in the order a moved part is reported; two digests are equal when every part is. */
type InputDigest = ReadonlyArray<readonly [part: string, value: string]>;

/** Why a due build cannot be skipped, or undefined when no input moved since the unit's last successful build. */
function notSkippedReason(unit: ViewUnit, declared: boolean, reusable: boolean, digest: InputDigest | undefined): string | undefined {
  if (!declared) return "no_declaration";
  if (unit.builtKeys !== undefined && !reusable) return "sources";
  if (digest === undefined) return "unreadable";
  const last = unit.lastInputDigest;
  if (unit.builtKeys === undefined || last === undefined || last.length !== digest.length) return "no_previous";
  return digest.find(([part, value], index) => last[index]![0] !== part || last[index]![1] !== value)?.[0];
}

class ReadModelViewFactoryMismatch extends RmdError {
  constructor(view: string) {
    super("read-model", GENERIC_EXIT_CODE, `the ${view} factory made a view that does not match what it declares`);
  }
}

class ReadModelStopRequested extends RmdError {
  constructor() {
    super("read-model", GENERIC_EXIT_CODE, "the read-model worker is stopping");
  }
}

interface Slot {
  instance: ReadModelInstance;
  state: ReadModelInstanceState;
  db?: ReadModelDb;
  lease?: ReadModelLease;
  projector?: LedgerProjector;
  projectorCost?: { ticks: number; rows_ingested: number; files_read: number; cpu_ms: number; wall_ms: number };
  projectorCostLoggedAt?: number;
  /** The inode `db` was opened on: `rmd read-model rebuild` renames a new file over the path. */
  ino?: string;
  renewedAt: number;
  backoffUntil: number;
  /** A check that could not run (blind, deferred behind a rebuild) is not asked again before this. */
  checkAfter: number;
  /** Set by a caught-up projector tick when a slice is due; the NEXT tick runs it instead of projecting. */
  checkPending: boolean;
  /** When this slot's newest ingest mark was taken; a new one is due half a settle period later. */
  markAt?: number;
  /** Present while a backlog is being applied over several ticks; the oracle waits until it clears. */
  catchUp?: { startedAt: number; ticks: number; maxTickMs: number; lines: number; sourceBytes: number; loggedAt: number };
  /** Present while work is outstanding and nothing commits: the watchdog's episode. */
  stall?: { since: number; generation: number; reopened: boolean; escalated: boolean };
  /** The next background integrity check: at once after an unclean shutdown, else on the interval. */
  integrity?: { at: number; reason: string; running: boolean };
}

/**
 * Rebuild leases the new generation and, after pointer flip, the old one for a TTL. Another live
 * lease means rebuild in flight; unreadable files count only below TTL age, else belong to the reaper.
 */
function rebuildHolder(stateDir: string, instance: string, now: number): string | undefined {
  const current = currentReadModelPath(stateDir, instance, LEDGER_PROJECTOR_SCHEMA_VERSION);
  const prefix = `${instance}.v${LEDGER_PROJECTOR_SCHEMA_VERSION}.`;
  for (const name of readdirSync(dirname(current))) {
    const path = join(dirname(current), name);
    if (!name.startsWith(prefix) || !name.endsWith(".sqlite") || path === current) continue;
    try {
      const lease = peekLease(path);
      if (lease && lease.expiresMs > now) return lease.holder;
    } catch (error) {
      if (now - statSync(path).mtimeMs < READ_MODEL_LEASE_TTL_MS) return `${name} (unreadable: ${(error as Error).message})`;
    }
  }
  return undefined;
}

function fileIno(path: string): string | undefined {
  try {
    return String(statSync(path, { bigint: true }).ino);
  } catch {
    // deliberate: a path with no file reads as replaced, and the reopen that follows creates it.
    return undefined;
  }
}

function registeredProjectPages(keys: readonly string[], registered: ReadonlySet<string>): Map<string, string> {
  const pages = new Map<string, string>();
  for (const key of keys) {
    const instances = new URLSearchParams(key).getAll("instance");
    if (instances.length !== 1 || !instances[0]) throw new Error(`committed page ${key} has no unique project`);
    if (registered.has(instances[0])) pages.set(key, instances[0]);
  }
  return pages;
}

/** The status body as serve publishes it: the page lists behind per-project verdicts are the worker's own evidence. The ETag still covers them. */
function withoutProjectPages(entry: ReadModelBodyEntry): ReadModelBodyEntry {
  if (entry.view !== READ_MODEL_STATUS_VIEW) return entry;
  const data = entry.body.data as { shadow?: ShadowReadiness[] } | null | undefined;
  if (data?.shadow === undefined || data.shadow.every(row => row.projectPages === undefined)) return entry;
  return { ...entry, body: { ...entry.body, data: { ...data, shadow: data.shadow.map(({ projectPages: _pages, ...row }) => row) } } };
}

/** The worker's per-tick work, runnable in any thread. Every instance fails and backs off alone. */
export function createReadModelTicker(opts: ReadModelTickerOptions): ReadModelTicker {
  const clock = opts.clock ?? systemClock;
  const holder = opts.holder ?? randomUUID();
  const homeLeaseIdentity = (): string | undefined => {
    const home = slots[0];
    if (!home || !home.db || !home.lease || home.state.lease !== "held") return undefined;
    const epoch = readModelLeaseEpoch(home.db, home.lease);
    return epoch === undefined ? undefined : JSON.stringify([home.db.path, epoch]);
  };
  const views = opts.views ?? READ_MODEL_VIEWS;
  const qualifications = Object.fromEntries(views.flatMap((view) => view.qualificationGeneration === undefined ? [] : [[view.name, view.qualificationGeneration]]));
  const inboxOwner = opts.instances[0];
  const inboxScope = inboxOwner?.name && inboxOwner.repo && /^[^/\s]+\/[^/\s]+$/.test(inboxOwner.repo) ? { instance: inboxOwner.name, repository: inboxOwner.repo } : undefined;
  if (inboxScope) qualifications[INBOX_VIEW_NAME] = inboxQualificationPolicy(inboxScope);
  let inboxQualificationRefusal: string | undefined;
  const inboxPopulations = inboxScope ? () => {
    if (inboxQualificationRefusal) throw new Error(inboxQualificationRefusal);
    const db = slots[0]?.db;
    if (!db) return { [INBOX_VIEW_NAME]: undefined };
    const rows = new Map(db.prepare("SELECT k, v FROM meta WHERE k IN (?, ?)").all(INBOX_QUALIFICATION_POPULATION_META, INBOX_QUALIFICATION_ERROR_META).map(row => [String(row.k), String(row.v)]));
    if (rows.has(INBOX_QUALIFICATION_ERROR_META)) throw new Error(rows.get(INBOX_QUALIFICATION_ERROR_META)!);
    const raw = rows.get(INBOX_QUALIFICATION_POPULATION_META);
    if (raw === undefined) return { [INBOX_VIEW_NAME]: undefined };
    const population = parseInboxShadowPopulation(raw);
    if (population.scope.instance !== inboxScope.instance || population.scope.repository !== inboxScope.repository) throw new Error("Inbox population belongs to another configured source");
    return { [INBOX_VIEW_NAME]: population };
  } : undefined;
  const tickMs = opts.tickMs ?? READ_MODEL_TICK_MS;
  const projectorCostIntervalMs = opts.projectorCostIntervalMs ?? 60_000;
  const projectorCostStartedAt = clock.now();
  const stopRequested = opts.stopRequested ?? (() => false);
  const windowMs = opts.consistencyWindowMs ?? ORACLE_DEFAULT_WINDOW_MS;
  const settleMs = opts.ingestSettleMs ?? ORACLE_INGEST_SETTLE_MS;
  const sliceBudgetMs = opts.oracleSliceBudgetMs ?? ORACLE_SLICE_BUDGET_MS;
  const oracle = opts.oracleRunner ?? inProcessOracle((request) => slots.find((slot) => slot.db?.path === request.dbPath)?.db, clock, opts.escalation);
  const integrityCheck = opts.integrityCheck ?? ((request, done) => done(checkReadModelIntegrity(request, clock)));
  /** The slot whose slice is running; one at a time across every instance. */
  let checking: Slot | undefined;
  const passMs = opts.passBudgetMs ?? READ_MODEL_LEASE_RENEW_MS * READ_MODEL_PASS_SHARE;
  const budgetMs = opts.tickBudgetMs ?? (passMs * (1 - READ_MODEL_VIEW_SHARE)) / Math.max(1, opts.instances.length);
  /** A view unit measured over this runs in a tick of its own, so it never lands on top of a projection. */
  const soloMs = passMs * READ_MODEL_VIEW_SHARE;
  const switchesPath = readModelSwitchesPath(opts.stateDir);
  const slots: Slot[] = opts.instances.map((instance) => ({
    instance,
    state: { instance: instance.name, generation: 0, lease: "none", failures: 0, newestTs: null },
    renewedAt: 0,
    backoffUntil: 0,
    checkAfter: 0,
    checkPending: false,
  }));
  const registered = new Set(opts.instances.map(instance => instance.name));
  const projectPages = Object.fromEntries(views.filter(view => view.perInstance).map(({ name }) => [name, () => {
    const db = slots[0]?.db;
    if (!db) throw new Error("home view store is unavailable");
    const keys = db.prepare("SELECT key FROM view_body WHERE view = ?").all(name).map(row => String(row.key));
    return registeredProjectPages(keys, registered);
  }]));
  const units = views.flatMap((view): ViewUnit[] => (view.perInstance ? slots.map((slot) => ({ view, slot, dueAt: 0 })) : [{ view, dueAt: 0 }]));
  let lastSolo = false;
  const lastEtag = new Map<string, string>();
  const latest = new Map<string, ReadModelBodyEntry>();
  const clocks = new Map<string, { key: string; source: ViewSource }>();
  let clocksMoved = false;
  const readings = new Map<string, { key: string; body: { view: string; key: string; sources: ViewSource[] } }>();
  const movedReadings = new Set<string>();
  const ledgerReads = new Map<string, NonNullable<ReadModelView["ledgerReads"]>>();
  let ledgerReadsKey = "{}";
  let comparator: { db: ReadModelDb; shadow: ViewShadow } | undefined;
  let deferredLoggedAt = Number.NEGATIVE_INFINITY;
  let heldLoggedAt = Number.NEGATIVE_INFINITY;
  let switches = DEFAULT_READ_MODEL_SWITCHES;
  let switchesMtimeMs = -1;
  let switchesCheckedAt = Number.NEGATIVE_INFINITY;
  const viewsOnly = opts.viewsOnly === true;
  /** When the projector thread last posted its states: a views-only ticker trusts a held lease only while that is fresh. */
  let observedAt = Number.NEGATIVE_INFINITY;
  /** Each instance's last attach failure, logged once until it changes or clears. */
  const attachErrors = new Map<string, string>();

  const log = (step: string, extra: Record<string, unknown>): void => opts.post({ type: "log", step, extra });

  function reloadSwitches(now: number): void {
    if (now - switchesCheckedAt < READ_MODEL_SWITCH_RECHECK_MS) return;
    switchesCheckedAt = now;
    const read = readReadModelSwitches(switchesPath);
    if (!read.ok) return log("read_model.switch_unreadable", { reason: read.reason, kept: switches });
    if (read.mtimeMs === switchesMtimeMs) return;
    switchesMtimeMs = read.mtimeMs;
    switches = read.switches;
  }

  /** Drops the connection, its projector and its lease; the next tick reopens the file by path. */
  function closeSlot(slot: Slot): void {
    if (comparator && comparator.db === slot.db) { comparator.shadow.close(); comparator = undefined; }
    slot.db?.close();
    slot.db = undefined;
    slot.projector?.close();
    slot.projector = undefined;
    slot.lease = undefined;
    slot.ino = undefined;
  }

  /**
   * Views attach without recovery to the pointer's store, reattaching after rebuild swaps.
   * Body writes fence on the projector's lease and require its last report to be fresh.
   */
  function attachViews(slot: Slot, now: number): void {
    const instance = slot.instance.name;
    try {
      const path = currentReadModelPath(opts.stateDir, instance, LEDGER_PROJECTOR_SCHEMA_VERSION);
      if (slot.db && (slot.db.path !== path || fileIno(path) !== slot.ino)) {
        log("read_model.reopened", { instance, reason: "the file was replaced", thread: "views" });
        closeSlot(slot);
      }
      if (!slot.db && slot.state.lease === "held" && existsSync(path)) {
        slot.db = attachReadModel(path, LEDGER_PROJECTOR_SCHEMA_VERSION);
        slot.ino = fileIno(path);
      }
      attachErrors.delete(instance);
    } catch (error) {
      const message = (error as Error).message;
      if (attachErrors.get(instance) !== message) log("read_model.view_attach_failed", { instance, error: message });
      attachErrors.set(instance, message);
    }
    const held = slot.db !== undefined && slot.state.lease === "held" && now - observedAt < READ_MODEL_LEASE_TTL_MS;
    slot.lease = held ? { name: PROJECTOR_LEASE_NAME, holder, ttlMs: READ_MODEL_LEASE_TTL_MS, clock } : undefined;
  }

  function ensureLease(slot: Slot, now: number): boolean {
    if (slot.db && fileIno(slot.db.path) !== slot.ino) {
      // Close the old inode before opening its rebuild replacement: writes could share the new file's WAL.
      log("read_model.reopened", { instance: slot.instance.name, reason: "the file was replaced" });
      closeSlot(slot);
    }
    if (!slot.db) {
      const opening = clock.now();
      opts.post({ type: "progress", instance: slot.instance.name, phase: "open" });
      slot.db = openProjectorReadModel(opts.stateDir, slot.instance.name, clock);
      slot.ino = fileIno(slot.db.path);
      opts.post({ type: "progress", instance: slot.instance.name, phase: "opened", ms: clock.now() - opening });
      if (slot.db.uncleanShutdown) slot.integrity = { at: now, reason: "unclean shutdown", running: slot.integrity?.running ?? false };
      slot.integrity ??= { at: now + READ_MODEL_INTEGRITY_INTERVAL_MS, reason: "periodic", running: false };
    }
    if (slot.lease && now - slot.renewedAt < READ_MODEL_LEASE_RENEW_MS) return true;
    const got = acquireLease(slot.db, { holder, clock });
    if (!got.ok) {
      slot.lease = undefined;
      if (slot.state.heldBy !== `${got.pid}@${got.host}`) log("read_model.lease_elsewhere", { instance: slot.instance.name, heldBy: got.heldBy, pid: got.pid, host: got.host, expiresMs: got.expiresMs });
      Object.assign(slot.state, { lease: "elsewhere", heldBy: `${got.pid}@${got.host}`, reason: `lease held by pid ${got.pid} on ${got.host}` });
      return false;
    }
    if (slot.state.lease !== "held") log("read_model.lease_acquired", { instance: slot.instance.name, holder, was: slot.state.lease });
    if (!slot.projector) {
      const db = slot.db;
      withWriteTransaction(db, got.lease, () => db.exec(`${VIEW_BODY_DDL} ${SOURCE_SNAPSHOT_DDL}`));
      slot.projector = createLedgerProjector({
        ledgerDir: slot.instance.ledgerDir, db, lease: got.lease, clock, watch: watchLedgerDir,
        beforeCheckpoint: () => {
          if (stopRequested()) throw new ReadModelStopRequested();
        },
        onCommit: (_source, rows) => opts.post({ type: "progress", instance: slot.instance.name, phase: "commit", rows }),
      });
    }
    slot.lease = got.lease;
    slot.renewedAt = now;
    slot.state.lease = "held";
    delete slot.state.heldBy;
    return true;
  }

  /** A tick that stopped at its budget leaves the instance stale with its backlog and ETA; the last one ledgers the whole catch-up. */
  function trackCatchUp(slot: Slot, result: ProjectorTickResult, started: number, ended: number): void {
    if (!result.pending && !slot.catchUp) return;
    const instance = slot.instance.name;
    const run = (slot.catchUp ??= { startedAt: started, ticks: 0, maxTickMs: 0, lines: 0, sourceBytes: 0, loggedAt: Number.NEGATIVE_INFINITY });
    run.ticks++;
    run.maxTickMs = Math.max(run.maxTickMs, ended - started);
    run.lines += result.lines;
    run.sourceBytes += result.sourceBytes;
    if (!result.pending) {
      log("read_model.caught_up", { instance, ms: ended - run.startedAt, ticks: run.ticks, maxTickMs: run.maxTickMs, rows: run.lines, budgetMs });
      slot.catchUp = undefined;
      delete slot.state.catchUp;
      return;
    }
    const rowsBehind = Math.round((result.backlogBytes * run.lines) / Math.max(1, run.sourceBytes));
    const etaMs = Math.round((result.backlogBytes * Math.max(1, ended - run.startedAt)) / Math.max(1, run.sourceBytes));
    slot.state.reason = `catching up: about ${rowsBehind} rows (${result.backlogBytes} bytes) behind, done in about ${Math.ceil(etaMs / 1000)} s`;
    slot.state.catchUp = { rowsBehind, etaMs, at: ended };
    if (ended - run.loggedAt < READ_MODEL_LEDGER_STALE_MS) return;
    run.loggedAt = ended;
    log("read_model.catch_up", { instance, rowsBehind, bytesBehind: result.backlogBytes, etaMs, ticks: run.ticks, maxTickMs: run.maxTickMs, budgetMs });
  }

  function tickSlot(slot: Slot, now: number): void {
    try {
      if (!ensureLease(slot, now)) return;
      if (now >= slot.integrity!.at && !slot.integrity!.running) startIntegrity(slot, now);
      const result = projectSlot(slot);
      const db = slot.db!;
      const newest = db.prepare("SELECT max(ts_ms) AS m FROM seen WHERE ts_ms > 0 AND ts_ms <= ?").get(now + FUTURE_ROW_TOLERANCE_MS)?.m;
      // Stamped when the tick COMPLETED: a catch-up tick is judged from its end, not from its start.
      const tickedAt = clock.now();
      if (tickedAt - now > READ_MODEL_LEDGER_STALE_MS) {
        log("read_model.slow_tick", { instance: slot.instance.name, ms: tickedAt - now, transactions: result.transactions, archivesRead: result.archivesRead, liveRestarted: result.liveRestarted });
      }
      Object.assign(slot.state, { tickedAt, generation: Number(db.meta("generation")), failures: 0, newestTs: newest == null ? null : fixedClock(Number(newest)).iso() });
      delete slot.state.reason;
      delete slot.state.notInstalled;
      if (result.unread.length > 0) slot.state.reason = `unread archives: ${result.unread.join("; ")}`;
      trackCatchUp(slot, result, now, tickedAt);
      slot.backoffUntil = 0;
      // A tick that read archives, restarted the live file or needed several chunks was catching up.
      const caughtUp = result.archivesRead === 0 && !result.liveRestarted && result.transactions <= 1 && result.unread.length === 0;
      if (opts.oracle !== "off") {
        if (slot.markAt === undefined || tickedAt - slot.markAt >= settleMs / 2) slot.markAt = recordIngestMark(db, slot.lease!, tickedAt, settleMs);
        slot.checkPending = caughtUp && now >= slot.checkAfter && (!nextOracleSlice(db, now, windowMs, sliceBudgetMs).startsCycle || consistencyCheckDue(db, now));
      }
      watchProgress(slot, tickedAt, result.pending || result.unread.length > 0);
    } catch (error) {
      if (isNotInstalled(slot, error)) return waitForInstall(slot, now);
      delete slot.state.notInstalled;
      // failSlot logs it, backs this instance off, and closes the slot on a lost lease.
      failSlot(slot, now, error);
      watchProgress(slot, now, true);
    }
  }

  /**
   * W1-T18787: the instance list comes from the checkout's registry, so a new instance is on it from the merge until the
   * host installs it. That is a wait, not a fault: its mount is absent as a whole AND its store has never held a row.
   * An instance that was read before, a mount without its state folder, and core stay errors.
   */
  function isNotInstalled(slot: Slot, error: unknown): boolean {
    if (slot === slots[0] || (error as NodeJS.ErrnoException).code !== "ENOENT" || !slot.db) return false;
    if (hasMount(slot)) return false;
    try {
      return slot.db.prepare("SELECT 1 FROM seen LIMIT 1").get() === undefined;
    } catch {
      // deliberate: a store that cannot say whether it ever held a row proves nothing, so the failure stays a failure.
      return false;
    }
  }

  /** The folder that installing an instance creates, on this host. */
  function hasMount(slot: Slot): boolean {
    return existsSync(dirname(slot.instance.ledgerDir));
  }

  function waitForInstall(slot: Slot, now: number): void {
    slot.state.failures = 0;
    slot.state.reason = "not installed: this server has no folder for the instance and has never read a row from it";
    slot.backoffUntil = now + READ_MODEL_MAX_BACKOFF_MS;
    watchProgress(slot, now, false);
    if (slot.state.notInstalled) return;
    slot.state.notInstalled = true;
    log("read_model.not_installed", { instance: slot.instance.name, retryInMs: READ_MODEL_MAX_BACKOFF_MS });
  }

  function projectSlot(slot: Slot): ProjectorTickResult {
    const cost = slot.projectorCost ??= { ticks: 0, rows_ingested: 0, files_read: 0, cpu_ms: 0, wall_ms: 0 };
    const started = performance.now();
    const cpu = process.threadCpuUsage();
    try {
      const result = slot.projector!.tick({ budgetMs });
      cost.rows_ingested += result.fresh;
      cost.files_read += result.archivesRead + Number(result.liveBytes > 0);
      return result;
    } finally {
      const used = process.threadCpuUsage(cpu);
      cost.ticks++;
      cost.cpu_ms += (used.user + used.system) / 1_000;
      cost.wall_ms += performance.now() - started;
      const ended = clock.now();
      if (ended - (slot.projectorCostLoggedAt ?? projectorCostStartedAt) >= projectorCostIntervalMs) {
        log("read_model.projector_cost", { instance: slot.instance.name, ...cost });
        slot.projectorCostLoggedAt = ended;
        slot.projectorCost = undefined;
      }
    }
  }

  /**
   * Commit or no pending work means progress; {@link READ_MODEL_STALL_MS} without it reopens,
   * then another interval escalates via the oracle, once per episode.
   */
  function watchProgress(slot: Slot, now: number, outstanding: boolean): void {
    const generation = slot.state.generation;
    if (!outstanding || (slot.stall && generation > slot.stall.generation)) {
      if (slot.stall?.reopened) log("read_model.unstalled", { instance: slot.instance.name, stalledMs: now - slot.stall.since });
      slot.stall = outstanding ? { since: now, generation, reopened: false, escalated: false } : undefined;
      return;
    }
    const stall = (slot.stall ??= { since: now, generation, reopened: false, escalated: false });
    const stalledMs = now - stall.since;
    // Read sidecars only when emitting a tier, not on every hot-path tick. A missing path is unknown.
    const emitting = (stalledMs >= READ_MODEL_STALL_MS && !stall.reopened) || (stalledMs >= 2 * READ_MODEL_STALL_MS && !stall.escalated);
    let path = slot.db?.path;
    if (emitting && !path) {
      try { path = currentReadModelPath(opts.stateDir, slot.instance.name, LEDGER_PROJECTOR_SCHEMA_VERSION); }
      catch { /* An unreadable pointer cannot establish a transaction inventory. */ }
    }
    const transactions = emitting ? readReadModelTransactions(path) : undefined;
    const extra = { instance: slot.instance.name, stalledMs, generation, reason: slot.state.reason ?? "work outstanding", transactions };
    if (stalledMs >= READ_MODEL_STALL_MS && !stall.reopened) {
      stall.reopened = true;
      log("read_model.stalled", extra);
      closeSlot(slot);
    } else if (stalledMs >= 2 * READ_MODEL_STALL_MS && !stall.escalated) {
      stall.escalated = true;
      const issueUrl = opts.escalation ? tryEscalate({
        class: "MANUAL",
        taskId: `READ-MODEL-${slot.instance.name.toUpperCase()}`,
        summary: `read model ${slot.instance.name} has stopped advancing`,
        detail: `The projector has had work outstanding for ${Math.round(stalledMs / 1000)} s with no commit, and reopening its store did not help. Last reason: ${extra.reason}. Recorded transactions (lock ownership unverified): ${JSON.stringify(transactions)}.`,
        options: [
          { label: "rebuild the read model", detail: "Run `rmd read-model rebuild`; the views keep serving the old file until the new one passes its check.", kind: { type: "operator-only" } },
          { label: "restart serve", detail: "Recycle the serve container; the projector resumes from its checkpoints.", kind: { type: "operator-only" } },
        ],
        recommendation: "restart serve",
        consequence: "Every view that reads this instance stays stale until the projector advances.",
      }, opts.escalation) : null;
      log("read_model.stall_escalated", { ...extra, issueUrl });
    }
  }

  /** Started, never waited for: the projector ticks on beside it, and a corrupt file's rebuild flips the pointer under it. */
  function startIntegrity(slot: Slot, now: number): void {
    const integrity = slot.integrity!;
    const instance = slot.instance.name;
    integrity.running = true;
    log("read_model.integrity_started", { instance, reason: integrity.reason });
    integrityCheck({ instance, stateDir: opts.stateDir, ledgerDir: slot.instance.ledgerDir, dbPath: slot.db!.path }, (result) => {
      Object.assign(integrity, { running: false, at: clock.now() + READ_MODEL_INTEGRITY_INTERVAL_MS, reason: "periodic" });
      log(result.ok ? "read_model.integrity_ok" : "read_model.integrity_failed", { instance, startedAt: now, ...result });
    });
  }

  function failSlot(slot: Slot, now: number, error: unknown): void {
    if (error instanceof ReadModelStopRequested) return;
    if (error instanceof ReadModelError && error.reason === "lease_lost") {
      // Another writer fenced this one off, usually a rebuild about to swap the file: reopen by path.
      closeSlot(slot);
      slot.state.lease = "none";
    }
    slot.state.failures++;
    const backoffMs = Math.min(tickMs * 2 ** slot.state.failures, READ_MODEL_MAX_BACKOFF_MS);
    slot.backoffUntil = now + backoffMs;
    slot.state.reason = `tick failed: ${(error as Error).message}`;
    const transactions = (error as Error & { readModelTransactions?: unknown }).readModelTransactions;
    log("read_model.tick_failed", { instance: slot.instance.name, error: (error as Error).message, failures: slot.state.failures, backoffMs, ...(transactions === undefined ? {} : { transactions }) });
  }

  /**
   * Lease holder starts a slice below a settled ingest mark, never beside rebuild. Projection
   * continues; the next slice waits in proportion to this one's cost.
   */
  function startCheck(slot: Slot, now: number): void {
    slot.checkPending = false;
    try {
      if (!ensureLease(slot, now)) return;
      const db = slot.db!;
      const instance = slot.instance.name;
      const rebuild = rebuildHolder(opts.stateDir, instance, now);
      if (rebuild !== undefined) {
        slot.checkAfter = now + ORACLE_DRIFT_INTERVAL_MS;
        return log("read_model.consistency_deferred", { instance, reason: `a rebuild holds ${rebuild}`, retryInMs: ORACLE_DRIFT_INTERVAL_MS });
      }
      // Only rows the projector had applied a settle period ago are compared: a late row is never drift.
      const mark = settledIngestMark(db, now, settleMs);
      if (mark === undefined) {
        slot.checkAfter = now + settleMs;
        return log("read_model.consistency_deferred", { instance, reason: `no ingest mark is ${settleMs} ms old yet`, retryInMs: settleMs });
      }
      const slice = nextOracleSlice(db, now, windowMs, sliceBudgetMs);
      const lease = slot.lease!;
      checking = slot;
      slot.state.checking = true;
      oracle.run(
        { instance, stateDir: opts.stateDir, ledgerDir: slot.instance.ledgerDir, dbPath: db.path, lease: { name: lease.name, holder: lease.holder, ttlMs: lease.ttlMs }, window: slice.window, mark },
        (result) => finishCheck(slot, db, slice, now, result),
      );
    } catch (error) {
      // failSlot logs it, backs this instance off, and closes the slot on a lost lease.
      failSlot(slot, now, error);
    }
  }

  function finishCheck(slot: Slot, db: ReadModelDb, slice: ReturnType<typeof nextOracleSlice>, started: number, result: OracleSliceResult): void {
    checking = undefined;
    delete slot.state.checking;
    const now = clock.now();
    const instance = slot.instance.name;
    try {
      if (!result.ok && result.leaseLost) throw new ReadModelError("lease_lost", result.error);
      if (!result.ok) {
        slot.checkAfter = now + ORACLE_DRIFT_INTERVAL_MS;
        log("read_model.consistency_failed", { instance, window: [slice.window.t0, slice.window.t1], error: result.error, retryInMs: ORACLE_DRIFT_INTERVAL_MS });
      }
      // A slot reopened meanwhile plans its next slice afresh from its own store.
      if (slot.db !== db || slot.lease === undefined) return;
      if (!result.ok && result.died) retryOracleSlice(db, slot.lease, slice);
      else advanceOracleSlice(db, slot.lease, slice, result.ok ? { rows: result.rows, ms: result.elapsedMs } : undefined);
      slot.checkAfter = Math.max(slot.checkAfter, now + (now - started) / READ_MODEL_CHECK_SHARE);
    } catch (error) {
      // failSlot logs it, backs this instance off, and closes the slot on a lost lease.
      failSlot(slot, now, error);
    }
  }

  function persistBodyInTransaction(db: ReadModelDb, entry: ReadModelBodyEntry): void {
    db.prepare(`INSERT INTO view_body(view, key, version, generation, etag, body) VALUES(?, ?, ?, ?, ?, ?)
      ON CONFLICT(view, key) DO UPDATE SET version = excluded.version, generation = excluded.generation, etag = excluded.etag, body = excluded.body`)
      .run(entry.view, entry.key, entry.version, entry.generation, entry.etag, JSON.stringify(entry.body));
    const key = bodyQualificationKey(entry.view, entry.key);
    if (entry.qualificationGeneration !== undefined || db.meta(key) !== undefined) {
      db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
        .run(key, JSON.stringify({ etag: entry.etag, qualificationGeneration: entry.qualificationGeneration ?? null }));
    }
  }

  function persist(entry: ReadModelBodyEntry): void {
    const home = slots[0];
    if (home === undefined || home.db === undefined || home.lease === undefined) return;
    const db = home.db;
    retryBusy(() => withWriteTransaction(db, home.lease!, () => persistBodyInTransaction(db, entry)));
  }

  /**
   * W1-T19112: a competing writer (the projector) that held the file past one busy deadline is transient; one more
   * deadline's wait ends most of those failures. Every other failure, and a second busy one, still propagates and is logged.
   */
  function retryBusy<T>(write: () => T): T {
    try { return write(); }
    catch (error) {
      if (((error as { errcode?: number }).errcode ?? 0) % 256 !== 5) throw error;
      return write();
    }
  }

  const costKey = (unit: ViewUnit): string => `view_cost:${JSON.stringify([unit.view.name, unit.slot?.instance.name ?? null])}`;
  /**
   * W1-T18665: during a container swap the old container keeps the leases for up to a minute, and a view thread opens no
   * store until they are released. Costs read only then came too late: workstreams was built on the fast lane first and
   * on the heavy lane after it. They are read without the lease, before the first build; nothing else is.
   */
  function seedUnitCosts(): void {
    if (opts.restoreCosts === false || !units.some((unit) => !unit.costSeeded && unit.costMs === undefined)) return;
    const attached = slots[0]?.db;
    if (attached) return seedUnitCostsFrom(attached);
    const home = slots[0]?.instance.name;
    if (!viewsOnly || home === undefined || !existsSync(currentReadModelPath(opts.stateDir, home, LEDGER_PROJECTOR_SCHEMA_VERSION))) return;
    let reader: ReadModelDb | undefined;
    try {
      reader = openReadModel({ stateDir: opts.stateDir, instance: home, schemaVersion: LEDGER_PROJECTOR_SCHEMA_VERSION, readOnly: true });
      seedUnitCostsFrom(reader);
    } catch (error) {
      const message = (error as Error).message;
      if (costReadError !== message) log("read_model.view_cost_read_failed", { error: message });
      costReadError = message;
    } finally {
      reader?.close();
    }
  }
  /** The lanes' owner reads readiness from the status body while the heavy lane sleeps, so one slow build never sends it there. */
  const staysFast = (unit: ViewUnit): boolean => unit.view.name === READ_MODEL_STATUS_VIEW;
  let costReadError: string | undefined;
  function seedUnitCostsFrom(home: ReadModelDb): void {
    for (const unit of units) {
      if (unit.costSeeded || unit.costMs !== undefined) continue;
      unit.costSeeded = true;
      try {
        const raw = home.meta(costKey(unit));
        if (raw === undefined) continue;
        const saved = JSON.parse(raw) as { version?: number; holder?: string; costMs?: number; coldCostMs?: number; heavy?: boolean; openRun?: number; healthyRun?: number; raisedRun?: boolean } | null;
        if (!saved || saved.version !== 1 || typeof saved.holder !== "string" || saved.holder === holder || typeof saved.costMs !== "number" || !Number.isFinite(saved.costMs) || saved.costMs < 0 ||
          (saved.coldCostMs !== undefined && (typeof saved.coldCostMs !== "number" || !Number.isFinite(saved.coldCostMs) || saved.coldCostMs < 0))) continue;
        unit.costMs = saved.costMs;
        unit.coldCostMs = saved.coldCostMs;
        // W1-T15777: the run counts are optional; one that is not a whole count is dropped alone.
        if (isRunCount(saved.openRun)) unit.openRun = saved.openRun;
        if (isRunCount(saved.healthyRun)) unit.healthyRun = saved.healthyRun;
        if (saved.raisedRun === true) unit.raisedRun = true;
        unit.restoredColdCost = true;
        unit.heavy = !staysFast(unit) && Math.max(saved.costMs, saved.coldCostMs ?? 0) > soloMs;
        unit.storedCost = raw;
        unit.storedCostIno = slots[0]?.ino;
        if (opts.lane === "fast" && unit.heavy) opts.post({ type: "view_lane", view: unit.view.name,
          ...(unit.slot ? { instance: unit.slot.instance.name } : {}), heavy: true, dueAt: unit.dueAt,
          costMs: unit.costMs, restoredCost: true, ...(unit.coldCostMs === undefined ? {} : { coldCostMs: unit.coldCostMs }) });
      } catch (error) {
        log("read_model.view_cost_read_failed", { view: unit.view.name, ...(unit.slot ? { instance: unit.slot.instance.name } : {}), error: (error as Error).message });
      }
    }
  }

  function persistUnitCost(unit: ViewUnit, laneCostMs: number): void {
    const home = slots[0];
    if (switches.projector !== "on" || home?.db === undefined || home.lease === undefined) return;
    const value = JSON.stringify({ version: 1, holder, costMs: unit.costMs, heavy: laneCostMs > soloMs,
      ...(unit.coldCostMs === undefined ? {} : { coldCostMs: unit.coldCostMs }),
      ...(unit.openRun === undefined ? {} : { openRun: unit.openRun }),
      ...(unit.healthyRun === undefined ? {} : { healthyRun: unit.healthyRun }),
      ...(unit.raisedRun ? { raisedRun: true } : {}) });
    if (value === unit.storedCost && home.ino === unit.storedCostIno) return;
    try {
      const { db, lease } = home;
      retryBusy(() => withWriteTransaction(db, lease, () => db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(costKey(unit), value)));
      unit.storedCost = value;
      unit.storedCostIno = home.ino;
    } catch (error) {
      log("read_model.view_cost_write_failed", { view: unit.view.name, ...(unit.slot ? { instance: unit.slot.instance.name } : {}), error: (error as Error).message });
    }
  }

  function viewShadow(): ViewShadow | undefined {
    const home = slots[0];
    if (home?.db === undefined || home.lease === undefined) return undefined;
    if (comparator?.db !== home.db) {
      const store = fileShadowStore(viewShadowPath(opts.stateDir), home.db, home.lease, qualifications);
      comparator = { db: home.db, shadow: createViewShadow({
        clock, log, qualifications, projectPages,
        onHeld: ({ view, sinceMs, skipped, reason }) => {
          if (!opts.escalation) return;
          tryEscalate({
            class: "MANUAL",
            taskId: `VIEW-SHADOW-${view.toUpperCase()}-${sinceMs}`,
            summary: `view ${view} has stopped counting shadow samples`,
            detail: `Every comparison since ${fixedClock(sinceMs).iso()} skipped (${skipped} samples). The last skip reason was ${reason}.`,
            options: [{ label: "investigate the skipped comparisons", detail: "Use the last skip reason to find which input is holding the comparison and restore that input.", kind: { type: "operator-only" } }],
            recommendation: "investigate the skipped comparisons",
            consequence: "The comparison collects no new cutover evidence until it counts a sample again.",
          }, opts.escalation);
        },
        // Retry only persistence: comparing again would count the same sample and requests twice.
        store: { ...store, save: (...args) => retryBusy(() => store.save(...args)) },
        ...(inboxPopulations ? { populations: inboxPopulations, populationViews: [INBOX_VIEW_NAME] } : {}),
        evidence: (input) => {
          const instance = new URLSearchParams(input.key).get("instance");
          const evidenceSlots = instance === null ? slots : slots.filter(slot => slot.instance.name === instance);
          return readShadowEvidence(evidenceSlots.flatMap(slot => slot.db ? [slot.db] : []), input);
        },
      }) };
    }
    return comparator.shadow;
  }

  /** A view's prepare steps until `deadline`; the first is always allowed, so every build makes progress. */
  function stepsUntil(deadline: number): () => boolean {
    let first = true;
    return () => {
      const allowed = first || clock.now() < deadline;
      first = false;
      return allowed;
    };
  }

  /** One materialized body: its source readings are noted, and it is persisted and posted only when its ETag moved. */
  function publish(name: string, version: number, key: string, data: unknown, sources: ViewSource[], generation: number, buildStartedMs?: number, qualificationGeneration?: string): void {
    const stale = sources.some((source) => source.state !== "fresh");
    const etag = viewEtag(name, version, stale, data);
    const body: ViewBody = { view: name, version, generatedAt: clock.iso(), asOf: oldestAsOf(sources), stale, sources, data };
    const entry: ReadModelBodyEntry = { view: name, key, version, generation, etag, body, ...(qualificationGeneration === undefined ? {} : { qualificationGeneration }), ...(buildStartedMs !== undefined ? { buildStartedMs } : {}) };
    publishEntry(entry);
  }

  function publishEntry(entry: ReadModelBodyEntry, committed = false): void {
    const { view: name, key, etag, body, qualificationGeneration } = entry;
    const sources = body.sources;
    for (const source of sources) {
      if (source.name.startsWith(LEDGER_SOURCE_PREFIX)) continue;
      const reading = JSON.stringify({ ...source, lagMs: undefined });
      if (clocks.get(source.name)?.key === reading) continue;
      clocks.set(source.name, { key: reading, source });
      clocksMoved = true;
    }
    const id = `${name}\u0000${key}`;
    const read = JSON.stringify(sources.map((source) => ({ ...source, lagMs: undefined })));
    if (readings.get(id)?.key !== read) {
      readings.set(id, { key: read, body: { view: name, key, sources } });
      movedReadings.add(id);
    }
    const previous = latest.get(id);
    latest.set(id, entry);
    if (lastEtag.get(id) === etag && previous?.qualificationGeneration === qualificationGeneration) return;
    if (switches.projector === "on" && !committed) persist(entry);
    lastEtag.set(id, etag);
    opts.post({ type: "body", entry });
  }

  /** Every key this view has served: this run's and, from the home store, an earlier run's. */
  function knownKeys(view: string): Set<string> {
    const keys = new Set([...lastEtag.keys()].filter((id) => id.startsWith(`${view}\u0000`)).map((id) => id.slice(view.length + 1)));
    const db = slots[0]?.db;
    for (const row of db ? db.prepare("SELECT key FROM view_body WHERE view = ?").all(view) : []) keys.add(String(row.key));
    return keys;
  }

  /** A key a view no longer has: forgotten here, deleted from the store, and dropped from serve's memory. */
  function drop(view: string, key: string, committed = false): void {
    const id = `${view}\u0000${key}`;
    lastEtag.delete(id);
    latest.delete(id);
    const home = slots[0];
    if (!committed && switches.projector === "on" && home?.db && home.lease) {
      const db = home.db;
      withWriteTransaction(db, home.lease, () => db.prepare("DELETE FROM view_body WHERE view = ? AND key = ?").run(view, key));
    }
    opts.post({ type: "drop", view, key });
  }

  /** Home bodies and their required population commit together; the counter store remains separate. */
  function acceptInboxPopulation(built: SlowLaneBodies, generation: number): void {
    if (!inboxScope) return;
    const announce = (identity: string, snapshotKey?: string) => opts.post({ type: "qualification", view: INBOX_VIEW_NAME, generation: identity, scope: inboxScope, ...(snapshotKey ? { snapshotKey } : {}) });
    announce(INBOX_QUALIFICATION_PENDING);
    const home = slots[0];
    try {
      if (switches.projector !== "on" || home === undefined || home.db === undefined || home.lease === undefined) throw new Error("Inbox population has no held projector write fence");
      const db = home.db, now = clock.now();
      const committed = retryBusy(() => withWriteTransaction(db, home.lease!, () => {
        const raw = db.meta(INBOX_QUALIFICATION_POPULATION_META), previous = raw === undefined ? undefined : parseInboxShadowPopulation(raw);
        const population = inboxShadowPopulation(built.bodies, inboxScope, now, previous);
        const entries: ReadModelBodyEntry[] = built.bodies.map(({ key, data, sources }) => {
          const stale = sources.some(source => source.state !== "fresh");
          return { view: built.view, key, version: built.version, generation, qualificationGeneration: population.generation,
            etag: viewEtag(built.view, built.version, stale, data),
            body: { view: built.view, version: built.version, generatedAt: fixedClock(now).iso(), asOf: oldestAsOf(sources), stale, sources, data } };
        });
        const keep = new Set(entries.map(entry => entry.key)), retired = [...knownKeys(INBOX_VIEW_NAME)].filter(key => !keep.has(key));
        for (const entry of entries) persistBodyInTransaction(db, entry);
        for (const key of retired) db.prepare("DELETE FROM view_body WHERE view = ? AND key = ?").run(INBOX_VIEW_NAME, key);
        if (previous && previous.generation !== population.generation) {
          db.prepare("INSERT OR IGNORE INTO meta(k,v) VALUES(?,?)").run(`inbox_qualification_history:${previous.generation}`, raw!);
        }
        db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(INBOX_QUALIFICATION_POPULATION_META, JSON.stringify(population));
        db.prepare("DELETE FROM meta WHERE k = ?").run(INBOX_QUALIFICATION_ERROR_META);
        return { population, entries, retired };
      }));
      inboxQualificationRefusal = undefined;
      for (const entry of committed.entries) publishEntry(entry, true);
      for (const key of committed.retired) drop(INBOX_VIEW_NAME, key, true);
      announce(committed.population.generation, committed.population.snapshotKey);
    } catch (error) {
      inboxQualificationRefusal = (error as Error).message;
      // Keep the last whole population; a committed failure marker also withholds warm qualification.
      if (home?.db && home.lease && switches.projector === "on") {
        try { withWriteTransaction(home.db, home.lease, () => home.db!.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(INBOX_QUALIFICATION_ERROR_META, inboxQualificationRefusal!)); }
        catch (failure) { log("read_model.inbox_qualification_refusal_uncommitted", { error: (failure as Error).message }); }
      }
      log("read_model.materialize_failed", { view: INBOX_VIEW_NAME, error: inboxQualificationRefusal });
    }
  }

  const demandViews = views.filter((view) => view.demand === true).map((view) => view.name);
  const demandSwept = new Set<ViewUnit>();
  /**
   * W1-T13490: until one eviction window has passed since this worker started, an earlier run's persisted demand key
   * is carried, not dropped: serve keeps answering it (stale, by W1-T13457's carried rule), and a read in the window
   * wants it like any other. The first sweep after the window drops what nobody read.
   */
  const demandCarriedUntil = clock.now() + (opts.demandCarryMs ?? VIEW_DEMAND_EVICT_MS);

  function demandKeyBelongsTo(unit: ViewUnit, key: string): boolean {
    const instances = new URLSearchParams(key).getAll("instance");
    if (unit.slot) return instances.length === 1 && instances[0] === unit.slot.instance.name;
    return instances.length === 0 || (instances.length === 1 && slots.some(slot => slot.instance.name === instances[0]));
  }

  /**
   * Evict demand keys unread ten minutes; the first sweep after the carry window (W1-T13490) drops earlier runs' persisted keys
   * for owned units only. Transferred units get their own first sweep.
   */
  function sweepDemand(): void {
    const book = opts.demand;
    if (!book || demandViews.length === 0) return;
    const owned = units.filter(unit => unit.view.demand === true && owns(unit));
    const ownedSet = new Set(owned);
    for (const unit of demandSwept) if (!ownedSet.has(unit)) demandSwept.delete(unit);
    try {
      for (const { view, key } of book.expire()) {
        if (owned.some(unit => unit.view.name === view && demandKeyBelongsTo(unit, key))) drop(view, key);
      }
      const starting = clock.now() < demandCarriedUntil ? [] : owned.filter(unit => !demandSwept.has(unit));
      for (const unit of starting) demandSwept.add(unit);
      for (const view of new Set(starting.map(unit => unit.view.name))) {
        for (const key of knownKeys(view)) {
          if (!book.has(view, key) && starting.some(unit => unit.view.name === view && demandKeyBelongsTo(unit, key))) drop(view, key);
        }
      }
    } catch (error) {
      log("read_model.demand_sweep_failed", { error: (error as Error).message });
    }
  }

  const unswitched = new Map<string, { builds: number; ms: number }>();
  const viewBuilds = new Map<ViewUnit, { calls: number; builds: number; skipped: number; notSkipped: Record<string, number>; ms: number; maxMs: number; cpuUs?: number; stageMs?: Record<string, number> }>();
  let viewBuildsFrom = clock.now();
  function reportViewBuilds(): void {
    const now = clock.now();
    if (now - viewBuildsFrom < 10 * 60_000) return;
    for (const [unit, tally] of viewBuilds) {
      if (tally.calls === 0 && tally.ms === 0) continue;
      const { skipped, notSkipped, cpuUs, stageMs, ...counts } = tally;
      log("read_model.view_builds", {
        view: unit.view.name,
        ...(unit.slot ? { instance: unit.slot.instance.name } : {}),
        thread: viewsOnly ? "views" : "projector",
        ...(opts.lane ? { lane: opts.lane } : {}),
        ...counts, ...(cpuUs === undefined ? {} : { cpuMs: Math.round(cpuUs / 1000) }), ...(stageMs ? { stageMs } : {}), ...(skipped > 0 ? { skipped } : {}), ...(Object.keys(notSkipped).length > 0 ? { not_skipped: notSkipped } : {}), window: [viewBuildsFrom, now],
      });
      noteUnpublishedRun(unit, tally.calls > 0, tally.ms > 0, cpuUs);
    }
    viewBuilds.clear();
    viewBuildsFrom = now;
  }
  /**
   * W1-T15777 — A UNIT THAT WORKS WITHOUT PUBLISHING REACHES SOMEONE. OBSERVED 2026-12-02 on the Azure host: repositories
   * spent 41 core-hours in 7 days in windows with calls 0 and builds 0 (a plan read that never succeeded, W1-T15657), and
   * only a hand RECON found it; these rows were written and nothing read them. A window counts when the unit spent time
   * and no build call was ready; idle and read-paced stretches write no row, so the count is in windows, never time. A ready
   * call ends the run, and a run that did not raise is learned. Past twice the unit's longest healthy run (floor one)
   * it appends ONE incident.event the SRE gardener triages (the cost-anomaly route, W1-T4417), and no more until the run
   * ends. A unit with no learned run is never raised. It reports only: nothing is stopped, skipped or deferred.
   */
  function noteUnpublishedRun(unit: ViewUnit, ready: boolean, worked: boolean, cpuUs: number | undefined): void {
    const before = JSON.stringify([unit.openRun, unit.healthyRun, unit.raisedRun]);
    if (ready) {
      if (!unit.raisedRun) unit.healthyRun = Math.max(unit.healthyRun ?? 0, unit.openRun ?? 0);
      unit.openRun = 0;
      unit.raisedRun = undefined;
    } else if (worked) {
      unit.openRun = (unit.openRun ?? 0) + 1;
      if (!unit.raisedRun && unit.healthyRun !== undefined && unit.openRun > 2 * Math.max(unit.healthyRun, 1)) {
        unit.raisedRun = true;
        const where = `${unit.view.name}@${unit.slot?.instance.name ?? "all"}:${opts.lane ?? (viewsOnly ? "views" : "projector")}`;
        const name = `${UNPUBLISHED_VIEW_INCIDENT}:${where}`;
        log("incident.event", {
          run_id: `INCIDENT-${UNPUBLISHED_VIEW_INCIDENT}-${where}`, task_id: "INCIDENT", source: "daemon", kind: UNPUBLISHED_VIEW_INCIDENT, name, template_id: "read-model.view-unpublished",
          fingerprint: createHash("sha256").update(`${UNPUBLISHED_VIEW_INCIDENT}\u0000${name}`, "utf8").digest("hex"),
          message: `read-model unit ${where} has worked ${unit.openRun} view_builds windows without a ready build call; its longest healthy run is ${unit.healthyRun}` +
            `${cpuUs === undefined ? "" : `, and this window spent ${Math.round(cpuUs / 1000)} ms of thread CPU`}. Its stepped prepare is not finishing: read its read_model.slow_view stages.`,
        });
      }
    } else return;
    if (JSON.stringify([unit.openRun, unit.healthyRun, unit.raisedRun]) !== before && unit.costMs !== undefined) {
      persistUnitCost(unit, Math.max(unit.peakMs ?? unit.costMs, unit.coldCostMs ?? 0));
    }
  }

  /** When serve last answered a read of each view; a view never read counts from this ticker's start. */
  const readAt = new Map<string, number>();
  const pacedFrom = clock.now();
  function lastReadOf(unit: ViewUnit): number {
    const whole = readAt.get(unit.view.name);
    const own = unit.slot ? readAt.get(`${unit.view.name}@${unit.slot.instance.name}`) : undefined;
    return whole === undefined && own === undefined ? pacedFrom : Math.max(whole ?? Number.NEGATIVE_INFINITY, own ?? Number.NEGATIVE_INFINITY);
  }

  /**
   * A finished build's next due time: cost / share, stretched for a read-paced unit nobody has read lately. W1-T12270:
   * a read-paced unit unread for its unread window gets none, once {@link stopsUnread} allows it.
   */
  function paced(unit: ViewUnit, finished: number, shadow: readonly ShadowReadiness[] | undefined): number {
    const waitMs = unit.costMs! / READ_MODEL_VIEW_SHARE;
    unit.baseDueAt = finished + waitMs;
    const idleMs = finished - lastReadOf(unit);
    if (unit.view.readPaced !== true) {
      unit.floored = unit.view.idleFloor === true && unit.view.demand !== true && idleMs >= READ_MODEL_READ_HOT_MS ? true : undefined;
      return unit.floored ? finished + Math.max(waitMs, READ_MODEL_IDLE_FLOOR_MS) : unit.baseDueAt;
    }
    unit.stretch = idleMs < READ_MODEL_READ_HOT_MS ? 1 : Math.min(READ_MODEL_IDLE_STRETCH_MAX, (unit.stretch ?? 1) * 2);
    if (idleMs >= readModelUnreadWindowMs(unit.costMs!) && stopsUnread(unit.view.name, shadow)) {
      markIdle(unit, idleMs);
      unit.stopped = true;
      return Number.POSITIVE_INFINITY;
    }
    return finished + waitMs * unit.stretch;
  }

  /**
   * W1-T12270: an unread read-paced unit may stop only while its view serves and its shadow readiness, as this worker
   * already holds it, reads ready. Until then unattended shadow qualification needs fresh bodies with no reader
   * connected (operator decision of 2026-11-20), so the shadow readiness gate counts as a reader.
   */
  function stopsUnread(view: string, shadow: readonly ShadowReadiness[] | undefined): boolean {
    const mode = switches.views[view];
    return (mode === "serve" || mode === "auto") && shadow?.some((readiness) => readiness.view === view && readiness.ready) === true;
  }

  /** W1-T12270: each body a stopped unit holds is posted again, stale, with a source that says how old it is. */
  function markIdle(unit: ViewUnit, idleMs: number): void {
    const view = unit.view.name, instance = unit.slot?.instance.name;
    for (const entry of [...latest.values()]) {
      if (entry.view !== view || carriesIdleSource(entry.body) || !demandKeyBelongsTo(unit, entry.key)) continue;
      const idle: ViewSource = {
        name: `${READ_MODEL_IDLE_SOURCE_PREFIX}${view}${instance === undefined ? "" : `@${instance}`}`, kind: "read-model",
        ...(instance === undefined ? {} : { instance }), asOf: entry.body.generatedAt, state: "stale", phase: "refreshing",
        reason: `not rebuilt since ${entry.body.generatedAt}: nobody read it for ${Math.round(idleMs / 1000)} s; the next read rebuilds it`,
      };
      const sources = [...entry.body.sources, idle];
      // Posted, never persisted: a restart carries the committed body, which says it is carried.
      publishEntry({ ...entry, etag: `${entry.etag.replace(/"$/, "")}.idle"`, body: { ...entry.body, stale: true, asOf: oldestAsOf(sources), sources } }, true);
    }
  }

  /** W1-T15008: each body a restarting heavy-lane unit last published is posted again, stale, saying the lane is warming. */
  function markWarming(unit: ViewUnit): void {
    const view = unit.view.name, instance = unit.slot?.instance.name, at = clock.iso();
    for (const entry of [...latest.values()]) {
      if (entry.view !== view || !demandKeyBelongsTo(unit, entry.key)) continue;
      if (entry.body.sources.some((source) => source.name.startsWith(READ_MODEL_WARMING_SOURCE_PREFIX))) continue;
      const warming: ViewSource = {
        name: `${READ_MODEL_WARMING_SOURCE_PREFIX}${view}${instance === undefined ? "" : `@${instance}`}`, kind: "read-model",
        ...(instance === undefined ? {} : { instance }), asOf: entry.body.generatedAt, state: "stale", phase: "warming",
        reason: `rebuilding: this view's lane idled while nobody read it and restarted at ${at}; showing its last answer, from ${entry.body.generatedAt}`,
      };
      const sources = [...entry.body.sources.filter((source) => !republishedSource(source)), warming];
      // Posted, never persisted, as markIdle's: the heavy lane's first fresh body replaces it.
      publishEntry({ ...entry, etag: `${entry.etag.replace(/"$/, "")}.warming"`, body: { ...entry.body, stale: true, asOf: oldestAsOf(sources), sources } }, true);
    }
  }

  /** W1-T12270: a stopped unit is due at once, and its next build measures again rather than reusing inputs. */
  function resume(unit: ViewUnit, at: number): void {
    unit.stopped = undefined;
    unit.dueAt = at;
    unit.resumed = true;
    unit.lastInputDigest = undefined;
  }

  function inputDigest(ctx: ReadModelViewContext, readAsOf: Map<string, string | null> | undefined, view: ReadModelView): InputDigest | undefined {
    if ((!view.inputsFingerprint && (!readAsOf || readAsOf.size === 0)) || !ctx.sourceStore) return undefined;
    const stores = [...new Set([ctx.sourceStore, ...ctx.instances.flatMap(({ db }) => db ? [db] : [])])];
    const generations = stores.map(db => [db.path, fileIno(db.path), view.inputsFingerprint ? undefined : db.meta("generation")]);
    if (generations.some(([, ino, generation]) => ino === undefined || !view.inputsFingerprint && (generation === undefined || !/^\d+$/.test(generation)))) return undefined;
    if (ctx.instances.some(({ db, state }) => !db || state.reason || state.failures > 0 || state.lease !== "held")) return undefined;
    const plans = ctx.instances.map(({ state }) => {
      const path = opts.instances.find(instance => instance.name === state.instance)?.planPath;
      if (!path) return null;
      const pin = threadPlanPin(path);
      if (!pin) statSync(path); // An unreadable plan is not evidence of unchanged inputs.
      return [path, pin || planFilesIdentity(path)];
    });
    if (view.inputsFingerprint) {
      const inputs = view.inputsFingerprint(ctx);
      if (inputs === undefined) return undefined;
      const ownership = stores.map(db => {
        const slot = slots.find(slot => slot.db === db);
        const lease = db.prepare("SELECT holder, expires_ms FROM lease WHERE name = ?").get(PROJECTOR_LEASE_NAME);
        if (!slot || slot.state.reason || slot.state.failures > 0 || slot.state.lease !== "held" || !slot.lease || !lease || lease.holder !== slot.lease.holder || Number(lease.expires_ms) <= ctx.now) return undefined;
        return [slot.state.instance, slot.state.lease, slot.state.heldBy, lease.holder];
      });
      if (ownership.some(state => state === undefined)) return undefined;
      const state = [generations.map(([path, ino]) => [path, ino]), ownership];
      return Object.entries({ inputs, plan: plans, state, switches: ctx.switches, shadow: ctx.shadow })
        .map(([part, value]) => [part, JSON.stringify(value) ?? "null"] as const);
    }
    const snapshots = ctx.sourceStore.prepare("SELECT instance, name, as_of, error, error_ms FROM source_snapshot ORDER BY instance, name").all();
    if (snapshots.some(snapshot => snapshot.error !== null)) return undefined;
    // Status reads these alongside generation. Quarantined diagnostics can leave generation unchanged.
    const states = ctx.instances.map(({ state, db }) => [state.instance, state.generation, state.lease, state.heldBy,
      Number(db!.prepare("SELECT count(*) AS n FROM quarantine").get()?.n ?? 0)]);
    const parts = { ledger: Array.from(readAsOf!), plan: plans, generation: generations, state: states, snapshot: snapshots, switches: ctx.switches, shadow: ctx.shadow };
    return Object.entries(parts).map(([part, value]) => [part, JSON.stringify(value) ?? "null"] as const);
  }

  /** File-backed and other undeclared sources need their producer; a ledger declaration cannot verify them. */
  function reusableSources(unit: ViewUnit, ctx: ReadModelViewContext, declared: boolean): boolean {
    return unit.builtKeys !== undefined && unit.builtKeys.length > 0 && unit.builtKeys.every(id => {
      const entry = latest.get(id);
      return entry !== undefined && entry.body.sources.every(source => source.state === "fresh" &&
        (declared ? source.name.startsWith(LEDGER_SOURCE_PREFIX) || judgeSource(source, ctx.now).state === "fresh" :
          ctx.instances.some(({ state }) => source.name === `${LEDGER_SOURCE_PREFIX}${state.instance}`) || ctx.instances.some(({ state }) =>
          source.name === `plan:${state.instance}` && opts.instances.some(instance => instance.name === state.instance && instance.planPath !== undefined))));
    });
  }

  function restamp(unit: ViewUnit, ctx: ReadModelViewContext, readAsOf: Map<string, string | null> | undefined, declared: boolean): void {
    for (const id of unit.builtKeys!) {
      const entry = latest.get(id)!;
      const sources = entry.body.sources.map(source => {
        const instance = ctx.instances.find(({ state }) => source.name === `${LEDGER_SOURCE_PREFIX}${state.instance}`);
        return instance ? { ...ledgerSource(instance.state, ctx.now), ...(readAsOf?.has(source.name) ? { asOf: readAsOf.get(source.name)! } : {}) }
          : declared ? source : { ...source, asOf: fixedClock(ctx.now).iso() };
      });
      publishEntry({ ...entry, body: { ...entry.body, sources, asOf: oldestAsOf(sources) } });
    }
  }

  /**
   * W1-T17098: a whole build of an undeclared view names every key the unit has, so a key it held before (this run's,
   * or one the home store carried from an earlier run) that the build no longer emits is retired, as the slow lane's
   * accept() and a declared view already retire theirs. Only the unit's own keys: a per-instance unit leaves another
   * instance's alone. A demand view keeps its own eviction (sweepDemand), and a failed, unready or empty build drops nothing.
   */
  function retireUnbuilt(unit: ViewUnit, builtKeys: readonly string[]): void {
    const name = unit.view.name;
    const built = new Set(builtKeys.map((id) => id.slice(name.length + 1)));
    for (const key of knownKeys(name)) if (!built.has(key) && (!unit.slot || demandKeyBelongsTo(unit, key))) drop(name, key);
  }

  function build(unit: ViewUnit, now: number, ctx: ReadModelViewContext, generation: number, allowanceMs: number): void {
    const { view } = unit;
    const started = clock.now();
    const cpuFrom = threadCpuMicros();
    const named = { view: view.name, ...(unit.slot ? { instance: unit.slot.instance.name } : {}) };
    if (viewsOnly) opts.post({ type: "view_unit", ...named, phase: "start" });
    let ready = true;
    let succeeded = false;
    let yielded = 0;
    let calls = 0;
    let skipped = false;
    let why: string | undefined;
    let digest: InputDigest | undefined;
    const builtKeys: string[] = [];
    const scope = unit.slot ? { ...ctx, instances: ctx.instances.filter(({ state }) => state === unit.slot!.state) } : ctx;
    const scoped: ReadModelViewContext = unit.resumed ? { ...scope, resumed: true } : scope;
    const buildStartedMs = (unit.startedAt ??= started);
    let live: ReadModelView | undefined;
    try {
      live = viewOf(unit);
      if (live.ledgerReads) ledgerReads.set(view.name, live.ledgerReads);
      ready = live.prepare?.(scoped, stepsUntil(started + allowanceMs)) ?? true;
      if (ready) {
        calls++;
        const read = live.ledgerReads;
        const readAsOf = read ? new Map(scoped.instances.map(({ state, db }) =>
          [`${LEDGER_SOURCE_PREFIX}${state.instance}`, db ? read(db) : null])) : undefined;
        const declared = live.inputsFingerprint !== undefined;
        const reusable = reusableSources(unit, scoped, declared);
        const fingerprint = declared ? undefined : live.digestReads;
        const digestAsOf = fingerprint ? new Map(scoped.instances.map(({ state, db }) =>
          [`${LEDGER_SOURCE_PREFIX}${state.instance}`, db ? fingerprint(db) : null])) : readAsOf;
        // A declared digest is cheap, so a rebuild forced by an aged source still records it and the next pass can skip.
        try { if (declared || unit.builtKeys === undefined || reusable) digest = inputDigest(scoped, digestAsOf, live); }
        catch (error) { log("read_model.view_digest_unreadable", { ...named, error: (error as Error).message }); }
        why = unit.skipMismatch ? "mismatch" : notSkippedReason(unit, declared || digestAsOf !== undefined, reusable, digest);
        if (declared && digest === undefined && why === "unreadable") why = "inputs";
        let audit = false;
        if (why === undefined && declared) {
          audit = (unit.skipCandidates ?? 0) % READ_MODEL_SKIP_AUDIT_EVERY === 0;
          unit.skipCandidates = (unit.skipCandidates ?? 0) + 1;
          if (audit) why = "audit";
        }
        if (why === undefined) {
          restamp(unit, scoped, readAsOf, declared);
          skipped = true;
        } else {
          const bodies = live.materialize(scoped);
          if (audit) {
            const expected = new Map((unit.builtKeys ?? []).map(id => [id, latest.get(id)?.etag]));
            const actual = new Map(bodies.map(({ key, data, sources }) => [`${view.name}\u0000${key}`,
              viewEtag(view.name, live!.version, sources.some(source => source.state !== "fresh"), data)]));
            const differingKeys = [...new Set([...expected.keys(), ...actual.keys()])]
              .filter(id => expected.get(id) !== actual.get(id)).length;
            if (differingKeys > 0) {
              unit.skipMismatch = true;
              log("read_model.view_skip_mismatch", { ...named, differing_keys: differingKeys });
            }
          }
          for (const { key, data, sources } of bodies) {
            yielded++;
            const stamped = readAsOf ? sources.map((source) => readAsOf.has(source.name)
              ? { ...source, asOf: readAsOf.get(source.name)! } : source) : sources;
            publish(view.name, live.version, key, data, stamped, generation, buildStartedMs, live.qualificationGeneration);
            builtKeys.push(`${view.name}\u0000${key}`);
          }
          if (declared) {
            for (const id of unit.builtKeys ?? []) if (!builtKeys.includes(id)) drop(view.name, id.slice(view.name.length + 1));
          } else if (yielded > 0 && view.demand !== true) retireUnbuilt(unit, builtKeys);
        }
      }
      succeeded = ready && yielded > 0;
    } catch (error) {
      log("read_model.materialize_failed", { view: view.name, error: (error as Error).message });
    }
    const finished = clock.now();
    const cpuTo = cpuFrom === undefined ? undefined : threadCpuMicros();
    const cpuUs = cpuFrom === undefined || cpuTo === undefined ? undefined : Math.max(0, cpuTo - cpuFrom);
    if (!skipped) {
      unit.lastInputDigest = succeeded ? digest : undefined;
      unit.builtKeys = succeeded ? builtKeys : undefined;
      if (succeeded) {
        unit.lastBuiltAt = finished;
        unit.resumed = undefined;
      }
    }
    const elapsedMs = finished - started;
    unit.costMs = skipped ? unit.costMs ?? elapsedMs : elapsedMs;
    const counts = viewBuilds.get(unit) ?? { calls: 0, builds: 0, skipped: 0, notSkipped: {}, ms: 0, maxMs: 0 };
    counts.calls += calls;
    counts.builds += yielded > 0 ? 1 : 0;
    counts.skipped += skipped ? 1 : 0;
    if (why !== undefined) counts.notSkipped[why] = (counts.notSkipped[why] ?? 0) + 1;
    counts.ms += elapsedMs;
    counts.maxMs = Math.max(counts.maxMs, elapsedMs);
    if (cpuUs !== undefined) counts.cpuUs = (counts.cpuUs ?? 0) + cpuUs;
    // W1-T14380: every worker call's stage times, so the usual build's dominant stage shows, not only a slow pass's.
    const stages = live?.stages?.(scoped);
    if (stages) for (const [stage, ms] of Object.entries(stages)) (counts.stageMs ??= {})[stage] = (counts.stageMs[stage] ?? 0) + ms;
    viewBuilds.set(unit, counts);
    const peakMs = (unit.peakMs = Math.max(unit.peakMs ?? 0, unit.costMs));
    if (unit.cold && succeeded) {
      unit.coldCostMs = unit.restoredColdCost ? peakMs : Math.max(unit.coldCostMs ?? 0, peakMs);
      unit.restoredColdCost = undefined;
      unit.cold = undefined;
    }
    const laneCostMs = Math.max(peakMs, unit.coldCostMs ?? 0);
    if (succeeded) persistUnitCost(unit, laneCostMs);
    unit.dueAt = ready ? paced(unit, finished, ctx.shadow) : finished;
    if (ready) {
      unit.startedAt = undefined;
      unit.peakMs = undefined;
    }
    if (opts.lane && !staysFast(unit) && ready && yielded > 0 && laneCostMs > soloMs !== (opts.lane === "heavy")) {
      unit.heavy = opts.lane === "fast";
      opts.post({ type: "view_lane", ...named, heavy: unit.heavy, dueAt: unit.dueAt, costMs: peakMs,
        ...(unit.coldCostMs === undefined ? {} : { coldCostMs: unit.coldCostMs }), ...(unit.stopped ? { stopped: true as const } : {}) });
      letGo(unit);
      reportHeld(true);
    }
    if (viewsOnly && opts.lane && ready) reportHolds(opts.lane);
    if (viewsOnly) opts.post({ type: "view_unit", ...named, phase: "end" });
    const tally = switches.views[view.name] === undefined ? unswitched.get(view.name) ?? { builds: 0, ms: 0 } : undefined;
    if (tally) unswitched.set(view.name, { builds: tally.builds + (yielded > 0 ? 1 : 0), ms: tally.ms + elapsedMs });
    if (elapsedMs > passMs) log("read_model.slow_view", { ...named, ms: elapsedMs, ...(cpuUs === undefined ? {} : { cpuMs: Math.round(cpuUs / 1000) }), passMs, thread: viewsOnly ? "views" : "projector", ...(stages ? { stages } : {}), ...(tally ? { unswitched: unswitched.get(view.name) } : {}) });
  }

  const readers = opts.readers ?? READ_MODEL_VIEW_READERS;
  let builtFor: ReadModelSwitches | undefined;
  let builtViews = new Set<string>();
  const built = (view: string): boolean => {
    if (builtFor !== switches) {
      builtFor = switches;
      builtViews = new Set(views.filter((v) => readModelViewBuilt(v.name, switches, readers)).map((v) => v.name));
    }
    return builtViews.has(view);
  };
  const owns = (unit: ViewUnit): boolean => opts.lane === undefined || (unit.heavy === true) === (opts.lane === "heavy");
  function viewOf(unit: ViewUnit): ReadModelView {
    const spec = unit.view;
    if (!isViewFactory(spec)) return spec;
    if (unit.made) return unit.made;
    const made = spec.create();
    if (made.name !== spec.name || made.qualificationGeneration !== spec.qualificationGeneration || !!made.perInstance !== !!spec.perInstance || !!made.demand !== !!spec.demand || !!made.snapshotSourced !== !!spec.snapshotSourced) {
      throw new ReadModelViewFactoryMismatch(spec.name);
    }
    unit.cold = true;
    return (unit.made = made);
  }
  function letGo(unit: ViewUnit): void {
    if (!unit.made || owns(unit)) return;
    unit.made = undefined;
    unit.lastInputDigest = undefined;
    unit.builtKeys = undefined;
    unit.cold = undefined;
    unit.startedAt = undefined;
    unit.peakMs = undefined;
    // W1-T18665: the view's plans and pull requests are this thread's, not the view's, so they would outlive the move.
    if (viewsOnly) {
      releaseThreadPlans();
      releaseBoardSnapshots();
    }
  }
  function madeViews(name: string): ReadModelView[] {
    const spec = views.find((view) => view.name === name);
    if (!spec) return [];
    return isViewFactory(spec) ? units.flatMap((unit) => (unit.view === spec && unit.made ? [unit.made] : [])) : [spec];
  }
  function legacyOf(name: string, key: string, now: number, data: unknown): ShadowLegacy | undefined {
    for (const view of madeViews(name)) {
      const legacy = view.legacy?.(key, now, data);
      if (legacy) return { ...legacy, ...(view.qualificationGeneration === undefined ? {} : { qualificationGeneration: view.qualificationGeneration }) };
    }
    return undefined;
  }
  const comparableEntry = (request: ShadowRequest) => {
    const entry = latest.get(`${request.view}\u0000${request.key}`);
    return carriesIdleSource(entry?.body) ? undefined : entry;
  };
  const shadowFailure = (request: ShadowRequest, error: unknown) => ({ view: request.view, key: request.key, error: (error as Error).message });
  /** `request` with `entry`'s body and the old side computed for it. */
  function pairShadow(request: ShadowRequest, entry: ReturnType<typeof comparableEntry>): ShadowRequest | undefined {
    try {
      const body = entry?.body;
      const legacy = body ? legacyOf(request.view, request.key, clock.now(), body.data) : undefined;
      return body && legacy ? { ...request, paired: { body, legacy, ...(entry?.qualificationGeneration === undefined ? {} : { qualificationGeneration: entry.qualificationGeneration }) } } : undefined;
    } catch (error) {
      log("view.shadow_failed", shadowFailure(request, error));
      return undefined;
    }
  }
  function reportHolds(lane: "fast" | "heavy"): void {
    const holds: ReadModelViewHolds = {};
    for (const unit of units) {
      const made = isViewFactory(unit.view) ? unit.made : unit.view;
      if (made?.heldSizes) for (const [name, size] of Object.entries(made.heldSizes())) {
        const key = unit.slot && name.includes(":") && !name.includes("@") ? `${name}@${unit.slot.instance.name}` : name;
        holds[key] = size;
      }
    }
    holds[`lane:${lane}`] = { entries: units.length, unit: "units", unsized: "unit bookkeeping retains view objects, DB handles and shared scheduling state; exclusive bytes unavailable" };
    opts.post({ type: "view_holds", lane, holds, observedAt: clock.now() });
  }
  function reportHeld(moved = false): void {
    if (!viewsOnly || !opts.lane) return;
    const now = clock.now();
    if (!moved && now - heldLoggedAt < 10 * 60_000) return;
    heldLoggedAt = now;
    const held = units.filter((unit) => unit.lastBuiltAt !== undefined && !owns(unit) && (!isViewFactory(unit.view) || unit.made)).map((unit) => ({
      view: unit.view.name,
      ...(unit.slot ? { instance: unit.slot.instance.name } : {}),
      minutesSinceBuild: Math.max(0, now - unit.lastBuiltAt!) / 60_000,
    }));
    log("read_model.view_lane_held", { lane: opts.lane, count: held.length, units: held });
  }
  /** W1-T11934: a demand unit is due only while the book holds a key of its view; its default keys alone rebuilt it every tick. */
  const demanded = (unit: ViewUnit): boolean => unit.view.demand !== true || !opts.demand || opts.demand.keys(unit.view.name).length > 0;
  /** W1-T13536: a view thread asks on every pass; the counter store is re-read at most once per refresh interval. */
  const storedReadiness = storedShadowReadinessReader(clock);
  let shadowReadError: string | undefined;
  function readViewReadiness(home: ReadModelDb, now: number): ShadowReadiness[] | undefined {
    if (comparator?.db === home && slots[0]?.lease !== undefined) return comparator.shadow.readiness();
    try {
      const readiness = storedReadiness(viewShadowPath(opts.stateDir), home, now, qualifications, inboxPopulations, inboxPopulations ? [INBOX_VIEW_NAME] : undefined, projectPages);
      shadowReadError = undefined;
      return readiness;
    } catch (error) {
      if (!opts.allowInitializingShadowCounters || !(error instanceof Error)) throw error;
      const message = error.message;
      // The first save exposes the file before the schema commits, then commits the migrated counters separately.
      const missingMeta = message === "no such table: meta" && (error as NodeJS.ErrnoException).code === "ERR_SQLITE_ERROR";
      if (!missingMeta && message !== "shadow counter migration is not committed") throw error;
      if (shadowReadError !== message) log("view.shadow_failed", { phase: "readiness", error: message });
      shadowReadError = message;
      return undefined;
    }
  }
  const dueUnits = (now: number): ViewUnit[] => units.filter((unit) => owns(unit) && built(unit.view.name) && !unit.stopped && unit.dueAt <= now && demanded(unit)).sort((a, b) => a.dueAt - b.dueAt);

  /**
   * Build oldest due units within the pass left since `tickStart`, fitting each by last cost.
   * Unmeasured units start only before any phase spend: at most one isolated overshoot before measurement.
   */
  function materialize(now: number, tickStart: number, only?: ViewUnit): void {
    if (units.length === 0) return;
    seedUnitCosts();
    sweepDemand();
    const home = slots[0]?.db;
    const shadow = home ? readViewReadiness(home, now) : undefined;
    const ctx: ReadModelViewContext = { now, switches, ...(home ? { sourceStore: home, committed: (view: string, key: string) => committedBody(home, view, key) } : {}), instances: slots.map((slot) => ({ state: slot.state, ...(slot.db ? { db: slot.db } : {}), ...(slot.lease ? { lease: slot.lease } : {}) })), ...(shadow ? { shadow } : {}) };
    const generation = slots.reduce((sum, slot) => sum + slot.state.generation, 0);
    // W1-T12270: a unit stopped while its view could stop resumes, at its stretch, once its view no longer may.
    for (const unit of units) if (unit.stopped && owns(unit) && !stopsUnread(unit.view.name, shadow)) resume(unit, now);
    if (only) return build(only, now, ctx, generation, soloMs);
    const left = passMs - (clock.now() - tickStart);
    let spent = 0;
    const deferred: string[] = [];
    for (const unit of dueUnits(now)) {
      if (stopRequested()) return;
      // On the view thread a unit too big for a pass has no projection to land on: it runs first in a pass of its own.
      const fits = unit.costMs === undefined || (viewsOnly && unit.costMs > soloMs) ? spent === 0 : unit.costMs <= soloMs && spent + unit.costMs <= left;
      if (!fits) {
        deferred.push(unit.slot ? `${unit.view.name}@${unit.slot.instance.name}` : unit.view.name);
        continue;
      }
      const before = clock.now();
      build(unit, now, ctx, generation, Math.min(soloMs, left - spent));
      spent += clock.now() - before;
    }
    if (deferred.length > 0 && now - deferredLoggedAt >= READ_MODEL_LEDGER_STALE_MS) {
      deferredLoggedAt = now;
      log("read_model.materialize_deferred", { ms: spent, budgetMs: Math.max(0, left), deferred });
    }
  }

  function writeSnapshot(write: SourceSnapshotWrite): boolean {
    const home = slots[0]!;
    if (viewsOnly && observedAt !== Number.NEGATIVE_INFINITY) attachViews(home, clock.now());
    const named = { instance: write.instance, ok: write.ok };
    if (switches.projector !== "on" || home.db === undefined || home.lease === undefined) {
      log("read_model.source_snapshot_dropped", { ...named, reason: switches.projector !== "on" ? "projector switched off" : "this serve does not hold the home store's lease" });
      return false;
    }
    try {
      writeSourceSnapshot(home.db, home.lease, write);
    } catch (error) {
      log("read_model.source_snapshot_failed", { ...named, error: (error as Error).message });
      return false;
    }
    return true;
  }

  const postState = (now: number): void => {
    reportViewBuilds();
    const reads = Object.fromEntries([...ledgerReads].map(([view, read]) => [view,
      Object.fromEntries(slots.map((slot) => [`${LEDGER_SOURCE_PREFIX}${slot.instance.name}`, slot.db ? read(slot.db) : null])),
    ]));
    const readsKey = JSON.stringify(reads);
    if (clocksMoved || movedReadings.size > 0 || readsKey !== ledgerReadsKey) {
      clocksMoved = false;
      ledgerReadsKey = readsKey;
      const bodies = [...movedReadings].map((id) => readings.get(id)!.body);
      movedReadings.clear();
      opts.post({ type: "sources", sources: [...clocks.values()].map((clock) => clock.source), ...(bodies.length > 0 ? { bodies } : {}), ledgerReads: reads });
    }
    if (!viewsOnly) opts.post({ type: "state", at: now, instances: slots.map((slot) => ({ ...slot.state })), switches });
  };

  return {
    start(): void {
      const now = clock.now();
      reloadSwitches(now);
      if (switches.projector === "on" && !viewsOnly) {
        for (const slot of slots) {
          try {
            ensureLease(slot, now);
          } catch (error) {
            // failSlot logs it and backs this instance off; its first tick retries the open.
            failSlot(slot, now, error);
          }
        }
      }
      seedUnitCosts();
      postState(now);
    },
    tick(): void {
      const now = clock.now();
      reloadSwitches(now);
      if (viewsOnly) {
        // Nothing is built before the projector's first word: a body then always has its store behind it.
        if (observedAt === Number.NEGATIVE_INFINITY) return;
        for (const slot of slots) attachViews(slot, now);
        materialize(now, now);
        reportHeld();
        return postState(now);
      }
      // The oracle's slices wait while any instance is still applying a backlog.
      const due = switches.projector === "on" && checking === undefined && !slots.some((slot) => slot.catchUp)
        ? slots.find((slot) => slot.checkPending && now >= slot.checkAfter)
        : undefined;
      // A slice is started, never waited for: on the oracle's thread it runs while this tick projects.
      if (due) startCheck(due, now);
      // A view too big to share a pass gets a tick of its own, never two in a row, so the projector keeps moving.
      const solo = lastSolo ? undefined : dueUnits(now).find((unit) => (unit.costMs ?? 0) > soloMs);
      lastSolo = solo !== undefined;
      if (solo) {
        materialize(now, now, solo);
        return postState(now);
      }
      if (switches.projector === "off") {
        for (const slot of slots) slot.state.reason = "projector switched off";
      } else {
        for (const slot of slots) {
          if (stopRequested()) return;
          // W1-T18976: once its folder is there, an instance is installed and warming, and it is read now, not at the next retry.
          if (slot.state.notInstalled && hasMount(slot)) {
            delete slot.state.notInstalled;
            delete slot.state.reason;
            slot.backoffUntil = 0;
          }
          if (now >= slot.backoffUntil) tickSlot(slot, clock.now());
        }
      }
      materialize(now, now);
      postState(now);
    },
    shadow(request: ShadowRequest): boolean {
      const entry = latest.get(`${request.view}\u0000${request.key}`);
      const body = request.paired?.body ?? entry?.body;
      const qualificationGeneration = request.paired ? request.paired.qualificationGeneration : entry?.qualificationGeneration;
      try {
        let legacy = request.paired?.legacy ?? request.legacy
          ?? (body ? legacyOf(request.view, request.key, clock.now(), body.data) : undefined);
        if (request.view === INBOX_VIEW_NAME && legacy && body && inboxPopulations && legacy.qualificationGeneration === undefined) {
          const population = inboxPopulations()[INBOX_VIEW_NAME], page = population?.pages.find(page => page.key === request.key);
          const data = legacy.data as { snapshotKey?: unknown; section?: unknown; page?: { index?: unknown } } | null;
          if (population && page && data?.snapshotKey === population.snapshotKey && data.section === page.section && data.page?.index === page.index) legacy = { ...legacy, qualificationGeneration: population.generation };
        }
        // W1-T12270: a stopped unit's body is not compared: measured against a fresh legacy side it is only old.
        const shadow = body && legacy && !carriesIdleSource(body) ? viewShadow() : undefined;
        if (!body || !legacy || !shadow) {
          if (request.view === INBOX_VIEW_NAME && inboxScope && request.requests > 0) viewShadow()?.observeRequests(request.view, request.requests);
          return false;
        }
        shadow.compare({ view: request.view, key: request.key, requests: request.requests, legacy, body, qualificationGeneration });
        return true;
      } catch (error) {
        log("view.shadow_failed", { view: request.view, key: request.key, error: (error as Error).message });
        return false;
      }
    },
    prepareShadow: (request) => pairShadow(request, comparableEntry(request)),
    loadShadow(request) {
      // The body is the one shown now: a build that ends during the load must not be paired with rows read before it.
      const entry = comparableEntry(request);
      if (!entry) return undefined;
      let loading: Promise<void> | undefined;
      for (const view of madeViews(request.view)) loading ??= view.loadLegacy?.(request.key, entry.body.data);
      return loading?.then(() => pairShadow(request, entry), (error: unknown) => {
        log("view.shadow_failed", shadowFailure(request, error));
        return undefined;
      });
    },
    buildNow(view: string, key?: string): void {
      const now = clock.now();
      if (viewsOnly) {
        if (observedAt === Number.NEGATIVE_INFINITY) return;
        for (const slot of slots) attachViews(slot, now);
      }
      // W1-T12270: only the units the wanted key names, and never a stopped one: a stop ends only on a read of it.
      for (const unit of units) {
        if (unit.view.name !== view || !owns(unit) || !built(view) || unit.stopped) continue;
        if (key !== undefined && unit.slot && !demandKeyBelongsTo(unit, key)) continue;
        materialize(now, now, unit);
      }
      postState(now);
    },
    read(path: string, subscribed = false): void {
      const now = clock.now();
      const core = opts.instances[0]?.name; // serve.ts readModelInstances puts core first
      // W1-T12270 invariant unpaced-views-unchanged: a subscriber's read reaches only read-paced views.
      const read = new Set(viewsReadBy(path, views.map((view) => view.name), readers, core).filter((name) => !subscribed || views.some((view) => view.name === name && view.readPaced === true)));
      const { direct, instance } = readScopeOf(path, core);
      const only = (name: string): string | undefined =>
        instance !== undefined && name === direct && views.some((view) => view.name === name && view.perInstance) ? instance : undefined;
      for (const view of read) readAt.set(only(view) === undefined ? view : `${view}@${only(view)}`, now);
      for (const unit of units) {
        if (!read.has(unit.view.name)) continue;
        const scope = only(unit.view.name);
        if (scope !== undefined && unit.slot?.instance.name !== scope) continue;
        if (unit.stopped) {
          // W1-T12270: the first read after a stop builds the unit on the next tick, ahead of every other due unit.
          resume(unit, 0);
          unit.stretch = 1;
          continue;
        }
        if ((unit.stretch ?? 1) === 1 && unit.floored !== true) continue;
        unit.stretch = 1;
        unit.floored = undefined;
        if (unit.baseDueAt !== undefined) unit.dueAt = Math.min(unit.dueAt, unit.baseDueAt);
      }
    },
    want(view: string, key: string): boolean {
      if (!opts.demand || !demandViews.includes(view)) return false;
      const fresh = opts.demand.want(view, key);
      // W1-T12270: a per-instance unit is due only for a key naming its instance.
      if (fresh) for (const unit of units) if (unit.view.name === view && (!unit.slot || demandKeyBelongsTo(unit, key))) {
        unit.dueAt = 0;
        unit.lastInputDigest = undefined;
      }
      return fresh;
    },
    accept(built: SlowLaneBodies): void {
      // An auto view is built in either effective mode, so its readiness does not matter here.
      const mode = effectiveViewMode(switches.views[built.view], undefined);
      if (mode !== "shadow" && mode !== "serve") return;
      const generation = slots.reduce((sum, slot) => sum + slot.state.generation, 0);
      if (built.view === INBOX_VIEW_NAME && inboxScope) return acceptInboxPopulation(built, generation);
      try {
        for (const { key, data, sources } of built.bodies) publish(built.view, built.version, key, data, sources, generation);
        const keep = new Set(built.bodies.map((body) => body.key));
        for (const key of knownKeys(built.view)) if (!keep.has(key)) drop(built.view, key);
      } catch (error) {
        log("read_model.materialize_failed", { view: built.view, error: (error as Error).message });
      }
    },
    lane(move: ReadModelLaneMove): void {
      for (const unit of units) {
        if (move.view !== undefined && (unit.view.name !== move.view || unit.slot?.instance.name !== move.instance)) continue;
        unit.costSeeded = true;
        unit.restoredColdCost = move.restoredCost === true;
        Object.assign(unit, { heavy: move.heavy, dueAt: move.dueAt, coldCostMs: move.coldCostMs, stopped: move.stopped === true ? true : undefined }, move.costMs === undefined ? {} : { costMs: move.costMs });
        letGo(unit);
      }
      reportHeld(true);
    },
    warming(view: string, instance?: string): void {
      // Only a unit this lane handed to the heavy lane: a unit it builds itself is not restarting.
      for (const unit of units) if (unit.heavy === true && unit.view.name === view && unit.slot?.instance.name === instance) markWarming(unit);
    },
    oldSaves() {
      return units.flatMap((unit) => {
        const { view, slot } = unit;
        if (unit.heavy !== true || !isViewFactory(view) || slot === undefined || slot.db === undefined) return [];
        const named = { view: view.name, instance: slot.instance.name };
        try {
          return view.savedIsOld?.(slot.db) ? [named] : [];
        } catch (error) {
          // Not rebuilt ahead of a reader: that reader's own build reads the store again and reports what is wrong with it.
          log("read_model.materialize_failed", { ...named, error: (error as Error).message });
          return [];
        }
      });
    },
    peer(entry: ReadModelBodyEntry): void {
      lastEtag.set(`${entry.view}\u0000${entry.key}`, entry.etag);
      latest.set(`${entry.view}\u0000${entry.key}`, entry);
    },
    peerDrop(view: string, key: string): void {
      lastEtag.delete(`${view}\u0000${key}`);
      latest.delete(`${view}\u0000${key}`);
    },
    homeLeaseIdentity,
    publishDailyProgress(publication, expectedLeaseIdentity): void {
      const home = slots[0];
      if (viewsOnly || !home || !home.db || !home.lease || home.state.lease !== "held" || stopRequested()) throw new Error("daily publication has no active home projector owner");
      const db = home.db;
      commitDailyProgressPublication(opts.stateDir, publication, db, home.lease,
        () => !stopRequested() && homeLeaseIdentity() === expectedLeaseIdentity && currentReadModelPath(opts.stateDir, home.instance.name, LEDGER_PROJECTOR_SCHEMA_VERSION) === db.path);
    },
    acceptSnapshot(write: SourceSnapshotWrite): boolean {
      if (opts.lane !== "heavy" && !writeSnapshot(write)) return false;
      for (const unit of units) if (unit.view.snapshotSourced) unit.dueAt = 0;
      return true;
    },
    observe(instances): void {
      observedAt = clock.now();
      for (const slot of slots) {
        const state = instances.find((s) => s.instance === slot.instance.name);
        if (state) slot.state = { ...state };
      }
    },
    saveViews(): void {
      for (const unit of units) {
        const made = isViewFactory(unit.view) ? unit.made : unit.view;
        if (made === undefined || made.save === undefined) continue; // not built in this lane, or holds nothing worth keeping
        const named = { view: made.name, ...(unit.slot ? { instance: unit.slot.instance.name } : {}) };
        opts.post({ type: "view_unit", ...named, phase: "start" });
        try {
          made.save();
        } catch (error) {
          log("read_model.view_save_failed", { ...named, error: (error as Error).message });
        }
        opts.post({ type: "view_unit", ...named, phase: "end" });
      }
    },
    release(): number {
      oracle.close();
      checking = undefined;
      let released = 0;
      for (const slot of slots) {
        try {
          if (!viewsOnly && slot.db && slot.lease && releaseLease(slot.db, slot.lease)) released++;
        } catch (error) {
          log("read_model.release_failed", { instance: slot.instance.name, error: (error as Error).message });
        }
        closeSlot(slot);
      }
      return released;
    },
  };
}

const READ_MODEL_VIEWS_KIND = "remudero-read-model-views" as const;

/** What the view thread needs, all serializable. */
export interface ReadModelViewsData {
  catalogBridgeVersion?: number;
  selectedRegistryIntent?: SelectedRegistryIntent;
  kind: typeof READ_MODEL_VIEWS_KIND;
  stateDir: string;
  instances: ReadModelInstance[];
  tickMs: number;
  /** The projector's lease holder: bodies are written under it, so a write still fences on the lease. */
  holder: string;
  /** The projector's escalation destination for comparisons that stop counting. */
  escalationRepository?: string;
  registry?: ReadModelWorkerData["registry"];
  /** A module URL whose default export lists views built beside the built-in ones. */
  viewsModule?: string;
  /** The inbox root the `inbox-thread` view reads its thread store from; absent, that view reports why it has no body. */
  inboxRoot?: string;
  lane?: "fast" | "heavy";
  host?: HostViewConfig;
  restoreCosts?: boolean;
  modelApprovalConfig?: HostModelApprovalConfig;
  dailyProgressTimeZone?: string;
}

/** What the projector thread tells its view thread. */
export type ReadModelViewsInput =
  | BoardCatalogReply
  | { type: "state"; instances: ReadModelInstanceState[] }
  | { type: "shadow"; request: ShadowRequest }
  | { type: "shadow-prepare"; request: ShadowRequest }
  | { type: "bodies"; built: SlowLaneBodies }
  | { type: "snapshot"; snapshot: SourceSnapshotWrite }
  | { type: "want"; view: string; key: string }
  | { type: "read"; path: string; subscribed?: true }
  | ({ type: "lane" } & ReadModelLaneMove)
  | { type: "peer"; entry: ReadModelBodyEntry }
  /** W1-T15008: to the fast lane, as the idle heavy lane restarts: mark this unit's last bodies warming. */
  | { type: "warming"; view: string; instance?: string }
  | { type: "old_saves" }
  /** W1-T15008: to the fast lane, as the heavy lane drops a key: forget its peer copy. */
  | { type: "peer_drop"; view: string; key: string }
  /** `save`: the lane ends because nobody reads, so its views first keep what the next one resumes from (W1-T18574). */
  | { type: "stop"; save?: true };

/**
 * Build views off the projector thread to preserve projection/heartbeats: a fleet `now` build
 * held projection 352 s on 2026-10-01, triggering the silent-worker watchdog mid-build.
 */
export function runReadModelViewWorker(
  port: { on(event: "message", run: (msg: ReadModelViewsInput) => void): unknown; postMessage(value: unknown): void; close(): void },
  data: Omit<ReadModelViewsData, "kind">,
  clock: Clock = systemClock,
): void {
  const post = (m: ReadModelWorkerMessage): void => port.postMessage(m);
  const log = readModelWorkerLog(post, true, data.lane);
  const [owner, repo] = data.escalationRepository?.split("/") ?? [];
  const escalation = owner && repo ? { issues: ghIssueGateway(owner, repo), ledgerPath: join(data.stateDir, LEDGER_FILENAME), runId: READ_MODEL_WORKER_KIND, clock } : undefined;
  setLedgerMemoRetentionContext({ thread: "views", ...(data.lane ? { lane: data.lane } : {}), log, instances: data.instances });
  let ticker: ReadModelTicker | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const early: ReadModelViewsInput[] = [];
  const catalogs = createWorkerBoardCatalogClient(data.catalogBridgeVersion === BOARD_CATALOG_WIRE_VERSION, post, clock);
  /** W1-T19201: the comparisons whose view is still reading ahead, by view and key. */
  const loads = new Map<string, ShadowRequest>();
  /** Adds a sample to the comparison of its key that is already being loaded; false when there is none. */
  const joinLoad = (request: ShadowRequest): boolean => {
    const running = loads.get(`${request.view}\u0000${request.key}`);
    if (running) running.requests += request.requests;
    return running !== undefined;
  };
  /** Pairs `request` once its view has read ahead, then calls `done`; false, with nothing called, for a view that reads nothing ahead. */
  const loadThen = (request: ShadowRequest, done: (paired: ShadowRequest | undefined) => void): boolean => {
    if (joinLoad(request)) return true;
    const own = { ...request }, id = `${request.view}\u0000${request.key}`;
    const loading = ticker!.loadShadow(own);
    if (!loading) return false;
    loads.set(id, own);
    void loading.then((paired) => {
      loads.delete(id);
      if (!stopped) done(paired);
    });
    return true;
  };
  const handle = (msg: ReadModelViewsInput): void => {
    if (isBoardCatalogReply(msg)) { catalogs.accept(msg); return; }
    if (msg.type === "stop") {
      stopped = true;
      clearTimeout(timer);
      if (msg.save) ticker?.saveViews();
      ticker?.release();
      return port.close();
    }
    if (!ticker) return void early.push(msg);
    if (msg.type === "state") ticker.observe(msg.instances);
    else if (msg.type === "shadow") {
      if (msg.request.paired || msg.request.legacy || !loadThen(msg.request, (request) => request && ticker!.shadow(request))) ticker.shadow(msg.request);
    } else if (msg.type === "shadow-prepare") {
      const prepared = (request: ShadowRequest | undefined): void => {
        post({ type: "shadow_legacy", phase: "end", at: clock.now() });
        if (request) post({ type: "shadow_prepared", request });
      };
      if (joinLoad(msg.request)) return;
      post({ type: "shadow_legacy", phase: "start", at: clock.now() });
      if (!loadThen(msg.request, prepared)) prepared(ticker.prepareShadow(msg.request));
    }
    else if (msg.type === "want") {
      // A new key is built in a pass of its own, now: main is waiting on it for 300 ms.
      try {
        if (ticker.want(msg.view, msg.key)) ticker.buildNow(msg.view, msg.key);
      } catch (error) {
        log("read_model.want_failed", { view: msg.view, error: (error as Error).message });
      }
    } else if (msg.type === "read") ticker.read(msg.path, msg.subscribed === true);
    else if (msg.type === "snapshot") ticker.acceptSnapshot(msg.snapshot);
    else if (msg.type === "lane") ticker.lane(msg);
    else if (msg.type === "peer") ticker.peer(msg.entry);
    else if (msg.type === "warming") ticker.warming(msg.view, msg.instance);
    else if (msg.type === "old_saves") post({ type: "old_saves", units: ticker.oldSaves() });
    else if (msg.type === "peer_drop") ticker.peerDrop(msg.view, msg.key);
    else ticker.accept(msg.built);
  };
  port.on("message", handle);
  const loop = (): void => {
    if (stopped) return;
    // A throw here ends the thread, and the view lane respawns it: every view build already catches its own.
    ticker!.tick();
    timer = setTimeout(loop, data.tickMs);
  };
  void (async () => {
    let extra: ReadModelView[] = [];
    try {
      if (data.viewsModule) extra = ((await import(data.viewsModule)) as { default: ReadModelView[] }).default;
    } catch (error) {
      log("read_model.views_module_failed", { module: data.viewsModule, error: (error as Error).message });
    }
    if (stopped) return;
    const demand = createDemandBook({ clock });
    ticker = createReadModelTicker({
      stateDir: data.stateDir, instances: data.instances, tickMs: data.tickMs, clock, holder: data.holder, post, viewsOnly: true, oracle: "off", demand, ...(data.lane ? { lane: data.lane } : {}), ...(data.restoreCosts === false ? { restoreCosts: false } : {}),
      allowInitializingShadowCounters: true,
      ...(escalation ? { escalation } : {}),
      views: [...readModelLaneViews(data, clock, log, demand, catalogs), ...extra],
    });
    ticker.start();
    for (const msg of early.splice(0)) handle(msg);
    loop();
  })();
}

export function readModelLaneViews(
  data: Pick<ReadModelViewsData, "instances" | "registry" | "inboxRoot" | "host" | "modelApprovalConfig" | "selectedRegistryIntent"> & Partial<Pick<ReadModelViewsData, "stateDir" | "dailyProgressTimeZone">>,
  clock: Clock,
  log: (step: string, extra: Record<string, unknown>) => void,
  demand: DemandBook,
  catalogs?: BoardCatalogClient,
): Array<ReadModelView | ReadModelViewFactory> {
  const instances = data.instances;
  const selectedRegistryObserver = selectedRegistryObserverFromIntent(data.selectedRegistryIntent, log);
  const views: Array<ReadModelView | ReadModelViewFactory> = [
    { name: NAV_BADGE_VIEW_NAME, create: () => createNavBadgeReadModelView(ledgerSource) },
    { name: "repositories", create: () => createRepositoriesReadModelView(ledgerSource, selectedRegistryObserver, catalogs) },
    { name: CODE_HEALTH_VIEW_NAME, demand: true, create: () => createCodeHealthView({
      ...(data.stateDir ? { stateDir: data.stateDir } : {}), keys: () => demand.keys(CODE_HEALTH_VIEW_NAME),
    }) },
    { name: ANALYTICS_VIEW_NAME, snapshotSourced: true, create: () => createAnalyticsView({ modelApprovalConfig: data.modelApprovalConfig }) },
    { name: DAILY_PROGRESS_VIEW_NAME, demand: true, create: () => createDailyProgressView({
      ...(data.stateDir ? { stateDir: data.stateDir } : {}), ...(data.dailyProgressTimeZone ? { timeZone: data.dailyProgressTimeZone } : {}),
      keys: () => demand.keys(DAILY_PROGRESS_VIEW_NAME),
    }) },
    readModelStatusView,
    { name: NOW_VIEW_NAME, perInstance: true, readPaced: true, savedIsOld: nowBoardIsOld, create: () => createNowView({ instances, ledgerSource, clock, log, catalogs }) },
    { name: INSTANCES_VIEW_NAME, qualificationGeneration: INSTANCES_QUALIFICATION_GENERATION, create: () => createInstancesView({ instances, ...data.registry, ledgerSource }) },
    { name: TASK_VIEW_NAME, demand: true, create: () => createTaskView({ instances, ledgerSource, clock, demand, log, catalogs }) },
    { name: INBOX_THREAD_VIEW_NAME, demand: true, create: () => createInboxThreadView({ ...(data.inboxRoot ? { inboxRoot: data.inboxRoot } : {}), clock, demand, log }) },
    { name: INBOX_THREADS_VIEW_NAME, create: () => createInboxThreadsView({ ...(data.inboxRoot ? { inboxRoot: data.inboxRoot } : {}), log }) },
    { name: WORKSTREAMS_VIEW_NAME, create: () => createWorkstreamsView({ instances, ledgerSource, clock, log, catalogs }) },
    { name: ACTIONS_VIEW_NAME, create: () => createActionsView({ instances, ledgerSource }) },
    { name: CHANGES_VIEW_NAME, create: () => createChangesView({ instances }) },
    { name: HOST_VIEW_NAME, create: () => createHostView({ ...(data.host ? { config: data.host } : {}), ledgerSource, clock }) },
    { name: AGENT_VIEW_NAME, qualificationGeneration: AGENT_QUALIFICATION_GENERATION, perInstance: true, snapshotSourced: true, create: () => createAgentView({ instances, ledgerSource, log }) },
    { name: INCIDENTS_VIEW_NAME, create: () => createIncidentsView({ instances, ledgerSource }) },
    { name: OPERATOR_AGENT_ROWS_VIEW, create: () => createOperatorAgentRowsView(ledgerSource) },
  ];
  // W1-T11933: a view no demand key holds and not already read-paced floors its cadence while unread.
  return views.map((view) => view.demand === true || view.readPaced === true ? view : { ...view, idleFloor: true as const });
}

export function readModelWorkerLog(post: (message: ReadModelWorkerMessage) => void, viewsOnly: boolean, lane?: "fast" | "heavy"): (step: string, extra: Record<string, unknown>) => void {
  return (step, extra) => post({ type: "log", step, extra: { ...extra, thread: viewsOnly ? "views" : "projector", ...(lane ? { lane } : {}) } });
}

/** The projector thread's handle on its view thread. */
export interface ReadModelViewLane {
  catalog(reply: BoardCatalogReply): void;
  /** `views`: the view switches the projector last read, which say what a comparison wake is for (W1-T18498). */
  state(instances: ReadModelInstanceState[], views?: Record<string, ViewSwitchMode>): void;
  shadow(request: ShadowRequest): void;
  accept(built: SlowLaneBodies): void;
  snapshot(write: SourceSnapshotWrite): void;
  /** Main asked for a key of a demand view. */
  want(view: string, key: string): ReadModelLaneWake;
  /** Serve answered a read of `path`: both lanes, since either may own a unit it reads. A `subscribed` one never wakes the heavy lane. */
  read(path: string, subscribed?: boolean): ReadModelLaneWake;
  holdsOf(threadId: number): ThreadHoldsSnapshot | undefined;
  close(): void;
}

/** What a read or want did to an idle-ended heavy lane: nothing to restart, a restart, or a failed one the next read retries. */
export type ReadModelLaneWake = { woke: "none" } | { woke: "restarted" } | { woke: "failed"; error: string };

/**
 * One wake of an ended heavy lane that no read asked for: to compare views that nobody reads (W1-T18498), or once after a start to
 * rebuild a board that other code saved (W1-T18973). It builds only `units`.
 */
interface ComparisonWake {
  startedAt: number;
  rebuild?: true;
  units: ReadonlySet<string>;
  views: ReadonlySet<string>;
  /** The handed units no body has come from yet. */
  unbuilt: Set<string>;
  /** Each key built in this wake, and whether a comparison of it was made ready since. */
  keys: Map<string, boolean>;
  /** Samples offered before their key was built, sent on once it is: the sampler offers a key once a minute. */
  held: Map<string, ShadowRequest>;
  /** What the old sides of its comparisons took so far, and since when at least one of `legacyOpen` is being computed. */
  legacyMs?: number;
  legacySince?: number;
  legacyOpen: number;
  cpuMs?: number;
  /** The largest committed heap any reading saw; readings are taken at each watch and at the end. */
  peakHeapBytes?: number;
  unmeasured?: string;
  reading?: Promise<void>;
}

/**
 * Relay fast/heavy view threads (solo budget: W1-T5885). Watch each lane's heartbeat; report builds
 * past {@link READ_MODEL_STALL_MS} and end heavy builds past {@link READ_MODEL_HEAVY_BUILD_LIMIT_MS}.
 * Respawn dead lanes with doubling delay; the surviving lane reclaims their units.
 */
export function threadViews(opts: {
  data: Omit<ReadModelViewsData, "kind">;
  relay: (msg: ReadModelWorkerMessage) => void;
  log: (step: string, extra: Record<string, unknown>) => void;
  workerUrl?: URL;
  clock?: Clock;
  every?: (run: () => void, ms: number) => () => void;
}): ReadModelViewLane {
  const selectedRegistryIntent = copySelectedRegistryIntent(opts.data.selectedRegistryIntent);
  const clock = opts.clock ?? systemClock;
  let closed = false;
  interface Lane { name: "fast" | "heavy"; worker?: Worker; deaths: number; respawn?: NodeJS.Timeout; building?: { view: string; instance?: string; since: number; reported: boolean }; holds?: ThreadHoldsSnapshot;
    /** Ended for want of a read (W1-T11937): its units stay its own, unbuilt, until a read restarts it. */
    idle?: boolean;
    /** When a read or a comparison restarted it, until its first paint; `wokeFor` is logged with that paint when it was no plain read. */
    wokeAt?: number; wokeFor?: string }
  const fast: Lane = { name: "fast", deaths: 0 };
  const heavy: Lane = { name: "heavy", deaths: 0 };
  const other = (lane: Lane): Lane => (lane === fast ? heavy : fast);
  const reset: ReadModelViewsInput = { type: "lane", heavy: false, dueAt: 0 };
  const heavyUnits = new Set<string>();
  /**
   * W1-T19222: the units the running heavy thread was handed, and the reads that say which ones to hand over. It used to be handed
   * every unit at the first read of any page: 1,354 MB after a start on 2026-12-26, workstreams among them, with nobody on its page.
   * A unit it was not handed keeps its last body, as while the lane sleeps. An idle end clears both.
   */
  const handed = new Set<string>();
  const askedPaths = new Set<string>();
  // Each thread between a unit's start and its end: one is never ended for idleness mid-build.
  const busy = new WeakSet<Worker>();
  let lastReadAt = clock.now();
  // W1-T18973: whether anybody has read since this start, and whether a read has woken the heavy lane since.
  let readSinceStart = false, wokenByRead = false;
  // When a start that waits for a read asks for the boards that other code saved, and its answer until the lane rebuilt them.
  let askOldSavesAt: number | undefined;
  let oldSaves: string[] = [];
  let comparison: ComparisonWake | undefined;
  // W1-T18641: the keys the running heavy thread has built since it started. The fast lane's copy of any other heavy key is an old body.
  const freshHeavy = new Set<string>();
  // The requests of samples that were not compared, by key: the next sample brings them, so the traffic bound still counts them.
  const uncompared = new Map<string, number>();
  let compareDueAt = lastReadAt + READ_MODEL_COMPARE_EVERY_MS;
  // When each view's last comparison turn began, and the threads of ended turns that have not exited yet. A read never waits for them.
  const turnAt = new Map<string, number>(), leaving = new Set<Worker>();
  const endedBuilds = new Map<string, { delayMs: number; until: number }>();
  const mayBuildUnread = (id: string): boolean => clock.now() >= (endedBuilds.get(id)?.until ?? -Infinity);
  let viewModes: Record<string, ViewSwitchMode> = {};
  let status: ReadModelBodyEntry | undefined;
  const unitOf = (id: string): { view: string; instance?: string } => {
    const [view, instance] = JSON.parse(id) as [string, string | null];
    return { view, ...(instance === null ? {} : { instance }) };
  };
  const sampleId = (view: string, key: string): string => `${view}\u0000${key}`;
  const coreName = opts.data.instances[0]?.name; // serve.ts readModelInstances puts core first
  /** Whether a read of `path` needs the unit. A read of one project's copy of a view needs that project's unit alone. */
  const pathNeedsUnit = (path: string, id: string): boolean => {
    const { view, instance } = unitOf(id);
    if (readsUnnamedView(path, view, coreName)) return true;
    if (!viewsReadBy(path, [view], undefined, coreName).includes(view)) return false;
    const scope = readScopeOf(path, coreName);
    return scope.direct !== view || scope.instance === undefined || instance === undefined || scope.instance === instance;
  };
  const askedUnit = (id: string): boolean => [...askedPaths].some((path) => pathNeedsUnit(path, id));
  let lexicon: Set<string> | undefined;
  /** Whether `path` reads any view at all; most routes of serve read none, and are not kept. */
  const pathReadsView = (path: string): boolean => Object.keys(READ_MODEL_UNNAMED_VIEW_READS).some((view) => readsUnnamedView(path, view, coreName)) ||
    viewsReadBy(path, [...(lexicon ??= readModelViewLexicon(opts.data.instances)), ...[...heavyUnits].map((id) => unitOf(id).view)], undefined, coreName).length > 0;
  const reclaim = (lane: Lane, reason: "exit" | "respawn"): void => {
    const survivor = other(lane);
    const count = survivor.name === "fast" ? heavyUnits.size : 0;
    heavyUnits.clear();
    if (!survivor.worker) return;
    survivor.worker.postMessage(reset);
    opts.log("read_model.view_lane_reclaimed", { lane: survivor.name, from: lane.name, count, reason });
  };
  const spawnLane = (lane: Lane, restoreCosts = true): void => {
    const data: ReadModelViewsData = { ...opts.data, selectedRegistryIntent, kind: READ_MODEL_VIEWS_KIND, lane: lane.name, restoreCosts };
    if (selectedRegistryIntent === undefined) delete data.selectedRegistryIntent;
    const spawned = lane === fast ? spawnViews(opts.workerUrl, data) : spawnHeavyViews(opts.workerUrl, data);
    lane.worker = spawned;
    if (lane === heavy) {
      freshHeavy.clear();
      handed.clear();
    }
    lane.building = undefined;
    lane.holds = undefined;
    spawned.unref();
    spawned.on("message", (msg: ReadModelWorkerMessage) => {
      if (msg.type === "view_holds") {
        const holds: ThreadHolds = {};
        for (const [name, held] of Object.entries(msg.holds)) {
          const legacy = held.entries === undefined && held.rows !== undefined;
          const key = legacy && !name.includes(":") ? `board:${name}` : name;
          const bytes = legacy ? held.keptBytes : held.bytes;
          holds[key] = { entries: held.entries ?? held.rows ?? 1, ...(bytes === undefined ? { unsized: held.unsized ?? "holder bytes not measured" } : { bytes }),
            ...(held.unit ? { unit: held.unit } : {}), ...(held.bytes_basis ? { bytes_basis: held.bytes_basis } : {}) };
        }
        lane.holds = { holds, observedAt: msg.observedAt };
        return;
      }
      if (msg.type === "shadow_prepared") {
        const { view, key, paired } = msg.request;
        if (lane === heavy && lane.worker === spawned && paired && !paired.legacy.unready && !unreadySources(paired.body.sources)) noteCompared(view, key);
        return fast.worker?.postMessage({ type: "shadow", request: msg.request } satisfies ReadModelViewsInput);
      }
      if (msg.type === "shadow_legacy") {
        if (lane === heavy && lane.worker === spawned && comparison) noteLegacy(comparison, msg.phase, msg.at);
        return;
      }
      if (msg.type === "old_saves") {
        oldSaves = msg.units.map(({ view, instance }) => JSON.stringify([view, instance])).filter((id) => heavyUnits.has(id));
        return;
      }
      if (msg.type === "view_lane") {
        const id = JSON.stringify([msg.view, msg.instance]);
        if (msg.heavy) heavyUnits.add(id);
        else {
          heavyUnits.delete(id);
          handed.delete(id);
          if (comparison) {
            comparison.unbuilt.delete(id);
            const prefix = sampleId(msg.view, "");
            const belongs = (key: string): boolean => key.startsWith(prefix) && (msg.instance === undefined || new URLSearchParams(key.slice(prefix.length)).get("instance") === msg.instance);
            for (const key of comparison.keys.keys()) if (belongs(key)) comparison.keys.delete(key);
            for (const [key, request] of comparison.held) if (belongs(key)) {
              uncompared.set(key, (uncompared.get(key) ?? 0) + request.requests);
              comparison.held.delete(key);
            }
          }
        }
        opts.log("read_model.view_lane_moved", {
          view: msg.view, ...(msg.instance !== undefined ? { instance: msg.instance } : {}),
          from: lane.name, to: msg.heavy ? "heavy" : "fast", costMs: msg.costMs,
          soloMs: READ_MODEL_LEASE_RENEW_MS * READ_MODEL_PASS_SHARE * READ_MODEL_VIEW_SHARE,
        });
        // A unit the fast lane has just found too slow is handed on, as its next build is due. One it only remembers as slow
        // from an earlier run waits for a read that needs it.
        const due = msg.restoredCost === true ? askedUnit(id) : readSinceStart;
        if (!heavy.worker && !heavy.respawn && !heavy.idle && !closed) {
          // Started for a remembered unit, it restores no costs of its own: it would then build every unit that has one.
          if (due) {
            wokenByRead = true;
            spawnLane(heavy, msg.restoredCost !== true);
          } else waitForRead();
        }
        if (msg.heavy) {
          if (!heavy.worker || !due) return;
          handed.add(id);
        }
        return other(lane).worker?.postMessage({ ...msg, type: "lane" } satisfies ReadModelViewsInput);
      }
      if (msg.type === "body" && msg.entry.view === READ_MODEL_STATUS_VIEW) status = msg.entry;
      if (msg.type === "body" && lane === heavy) {
        fast.worker?.postMessage({ type: "peer", entry: msg.entry } satisfies ReadModelViewsInput);
        if (lane.worker === spawned) {
          freshHeavy.add(sampleId(msg.entry.view, msg.entry.key));
          noteBuilt(msg.entry);
        }
      }
      // A key the heavy lane dropped leaves the fast lane's peer copies too, so a later warming never posts it again.
      if (msg.type === "drop" && lane === heavy) {
        if (lane.worker === spawned) freshHeavy.delete(sampleId(msg.view, msg.key));
        fast.worker?.postMessage({ type: "peer_drop", view: msg.view, key: msg.key } satisfies ReadModelViewsInput);
      }
      if (lane.wokeAt !== undefined && lane.worker === spawned && (msg.type === "body" || (msg.type === "view_unit" && msg.phase === "end"))) {
        opts.log("read_model.view_lane_restarted", { lane: lane.name, firstPaintMs: clock.now() - lane.wokeAt, units: heavyUnits.size,
          ...(!comparison && handed.size < heavyUnits.size ? { handed: handed.size } : {}), ...(lane.wokeFor ? { reason: lane.wokeFor } : {}) });
        lane.wokeAt = lane.wokeFor = undefined;
      }
      if (msg.type !== "view_unit") return opts.relay(msg);
      if (msg.phase === "start") busy.add(spawned);
      else busy.delete(spawned);
      if (lane.worker !== spawned) return;
      lane.deaths = 0;
      if (lane === heavy && msg.phase === "end" && lane.building) {
        const { view, instance, since } = lane.building, ms = clock.now() - since;
        if (ms > READ_MODEL_STALL_MS) opts.log("read_model.view_build_long_finished", { lane: lane.name, view, ...(instance !== undefined ? { instance } : {}), ms });
      }
      // A comparison wake past its time ends as its build does, not at the next watch.
      if (comparison && msg.phase === "end") endIdle();
      lane.building = msg.phase === "start" ? { view: msg.view, ...(msg.instance ? { instance: msg.instance } : {}), since: clock.now(), reported: false } : undefined;
    });
    spawned.on("error", (error) => opts.log("read_model.views_failed", { lane: lane.name, error: String(error?.message ?? error) }));
    spawned.on("exit", (code) => {
      leaving.delete(spawned);
      if (lane.worker !== spawned || closed) return;
      lane.worker = undefined;
      if (lane === heavy) handed.clear();
      if (lane.wokeAt !== undefined || (lane === heavy && comparison)) {
        // A restart that died before its first paint is left idle: the next read retries it. So is any comparison wake
        // that died: its units go back to the fast lane only when somebody reads them.
        lane.wokeAt = lane.wokeFor = undefined;
        if (lane === heavy) comparison = undefined;
        lane.idle = true;
        return opts.log("read_model.view_lane_restart_failed", { lane: lane.name, code });
      }
      lane.deaths++;
      reclaim(lane, "exit");
      const delayMs = Math.min(opts.data.tickMs * 2 ** lane.deaths, READ_MODEL_MAX_BACKOFF_MS);
      opts.log("read_model.views_exited", { lane: lane.name, code, deaths: lane.deaths, respawnInMs: delayMs, ...(lane.building ? { view: lane.building.view } : {}) });
      lane.respawn = setTimeout(() => {
        lane.respawn = undefined;
        if (closed) return;
        spawnLane(lane, false);
        reclaim(lane, "respawn");
      }, delayMs);
      lane.respawn.unref();
    });
  };
  /**
   * W1-T18973: OBSERVED 2026-12-25 at six starts of serve in a row: the heavy lane built every view, 1.0 to 1.4 GiB while the old
   * generation could still be running, and ended ten minutes later with no read. So a start leaves it ended, as an idle end does,
   * until the first read. The last committed bodies answer meanwhile, and say that they were carried across the start. When that
   * idle end was due, long after the old generation left, two things run without a read, one after the other: the first comparison,
   * so a start takes no hour from a view that is still proving itself, and the rebuild of a board that other code saved, so the
   * first reader after such a deploy does not wait for it (131 s on core, 2026-12-25).
   */
  const waitForRead = (): void => {
    heavy.idle = true;
    compareDueAt = askOldSavesAt = lastReadAt + READ_MODEL_HEAVY_IDLE_MS;
  };
  /** Asks an ended lane's thread to save and stop. The stop ends it between builds; one that outlives it is terminated, but never mid-build. */
  const stopThread = (running: Worker): void => {
    let exited = false;
    running.once("exit", () => void (exited = true));
    running.postMessage({ type: "stop", save: true } satisfies ReadModelViewsInput);
    const reap = (): void => {
      if (exited) return;
      if (busy.has(running)) return void setTimeout(reap, READ_MODEL_STOP_WAIT_MS).unref();
      void running.terminate();
    };
    setTimeout(reap, READ_MODEL_STOP_WAIT_MS).unref();
  };
  /** Takes the comparison thread's CPU so far and its heap now; one reading is out at a time. A failed one is named on the row, never a zero. */
  const measure = (running: Worker, wake: ComparisonWake): Promise<void> => wake.reading ??= (async () => {
    try {
      const [cpu, heap] = await Promise.all([running.cpuUsage(), running.getHeapStatistics()]);
      wake.cpuMs = Math.round((cpu.user + cpu.system) / 1_000);
      wake.peakHeapBytes = Math.max(wake.peakHeapBytes ?? 0, heap.total_heap_size + heap.external_memory);
      wake.unmeasured = undefined;
    } catch (error) {
      // The thread is exiting or gone: the end row carries this reason beside the last good reading, if there was one.
      wake.unmeasured = String((error as Error)?.message ?? error);
    } finally {
      wake.reading = undefined;
    }
  })();
  const endComparison = async (running: Worker, wake: ComparisonWake, row: Record<string, unknown>, buildEnded: boolean): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, READ_MODEL_COMPARE_READING_MS); });
    await Promise.race([measure(running, wake), late]);
    clearTimeout(timer);
    if (wake.reading) wake.unmeasured = `no reading within ${READ_MODEL_COMPARE_READING_MS} ms`;
    if (!buildEnded) stopThread(running);
    opts.log("read_model.view_lane_idle_ended", { ...row, views: [...wake.views].sort(), keys: wake.keys.size, compared: [...wake.keys.values()].filter(Boolean).length,
      ...(wake.cpuMs === undefined ? {} : { cpuMs: wake.cpuMs }), ...(wake.peakHeapBytes === undefined ? {} : { peakHeapBytes: wake.peakHeapBytes }),
      ...(wake.unmeasured === undefined ? {} : { unmeasured: wake.unmeasured }) });
  };
  const endIdle = (buildEnded = false): void => {
    const running = heavy.worker, now = clock.now(), idleMs = now - lastReadAt, wake = comparison;
    if (closed || !running || (!buildEnded && busy.has(running))) return;
    const awakeMs = wake ? now - wake.startedAt : 0;
    const compared = wake !== undefined && wake.unbuilt.size === 0 && [...wake.keys.values()].every(Boolean);
    // The watch runs every READ_MODEL_SWITCH_RECHECK_MS, so the last check inside the limit ends the wake.
    const limitMs = wake?.rebuild ? READ_MODEL_HEAVY_IDLE_MS : READ_MODEL_COMPARE_AWAKE_MS;
    if (!buildEnded && wake && !compared && awakeMs + READ_MODEL_SWITCH_RECHECK_MS <= limitMs) return void measure(running, wake);
    if (!buildEnded && !wake && idleMs < READ_MODEL_HEAVY_IDLE_MS) return;
    if (comparison || buildEnded) leaving.add(running);
    Object.assign(heavy, { worker: undefined, idle: true, building: undefined, holds: undefined, wokeAt: undefined, wokeFor: undefined });
    const row = { lane: heavy.name, idleMs, units: heavyUnits.size };
    handed.clear();
    askedPaths.clear();
    if (buildEnded) void running.terminate();
    if (wake) {
      comparison = undefined;
      if (buildEnded && wake.rebuild) oldSaves.push(...wake.unbuilt);
      return void endComparison(running, wake, { ...row, reason: buildEnded ? "build time limit" : wake.rebuild ? (compared ? "rebuilt" : "rebuild time limit") : compared ? "compared" : "comparison time limit", awakeMs,
        ...(wake.legacySince === undefined ? wake.legacyMs === undefined ? {} : { legacyMs: wake.legacyMs } : { legacyMs: (wake.legacyMs ?? 0) + now - wake.legacySince, legacyUnfinished: true }) }, buildEnded);
    }
    if (buildEnded) return;
    compareDueAt = now + READ_MODEL_COMPARE_EVERY_MS;
    stopThread(running);
    opts.log("read_model.view_lane_idle_ended", row);
  };
  // Units are handed straight back, due now, so the fast lane keeps its own pace. The fast lane, which holds a
  // copy of each unit's last body, republishes it as warming until the restarted lane's first paint (W1-T15008).
  const handHeavy = (ids: Iterable<string>): void => {
    for (const id of ids) {
      const unit = unitOf(id);
      handed.add(id);
      heavy.worker?.postMessage({ type: "lane", ...unit, heavy: true, dueAt: 0 } satisfies ReadModelViewsInput);
      fast.worker?.postMessage({ type: "warming", ...unit } satisfies ReadModelViewsInput);
    }
  };
  /** Starts the ended heavy lane on `ids`; returns why it could not. */
  const restartHeavy = (ids: Iterable<string>, wokeFor?: string): string | undefined => {
    try {
      spawnLane(heavy, false);
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      opts.log("read_model.view_lane_restart_failed", { lane: heavy.name, error: message });
      return message;
    }
    Object.assign(heavy, { idle: false, wokeAt: clock.now(), wokeFor });
    handHeavy(ids);
    return undefined;
  };
  /** A read of `path`, or a want of a key: hands the heavy lane the units it needs and does not hold yet, and starts it if it ended. */
  const wake = (path: string): ReadModelLaneWake => {
    lastReadAt = clock.now();
    readSinceStart = true;
    if (closed || !pathReadsView(path)) return { woke: "none" };
    askedPaths.add(path);
    const needed = [...heavyUnits].filter((id) => pathNeedsUnit(path, id));
    if (needed.length === 0) return { woke: "none" };
    const first = !wokenByRead;
    wokenByRead = true;
    if (heavy.idle) {
      const error = restartHeavy(needed, first ? "first read since the start" : undefined);
      return error === undefined ? { woke: "restarted" } : { woke: "failed", error };
    }
    const rest = needed.filter((id) => !handed.has(id));
    if (comparison) {
      // A read takes the lane over: from now on only the idle window ends it.
      if (rest.length > 0) Object.assign(heavy, { wokeAt: lastReadAt, wokeFor: comparison.rebuild ? "read during a rebuild" : "read during a comparison" });
      comparison = undefined;
    }
    if (heavy.worker) handHeavy(rest);
    return { woke: "none" };
  };
  /** W1-T18973: once after a start, rebuilds the boards that other code saved and no read asked for. */
  const rebuildOldSaves = (): void => {
    const now = clock.now();
    if (closed || comparison || (!heavy.idle && !heavy.worker)) return;
    if (askOldSavesAt !== undefined && now >= askOldSavesAt) {
      askOldSavesAt = undefined;
      fast.worker?.postMessage({ type: "old_saves" } satisfies ReadModelViewsInput);
    }
    if (!heavy.worker && leaving.size > 0) return; // the boards stay queued until the thread of the last turn is gone
    const ids = oldSaves.filter((id) => !handed.has(id) && mayBuildUnread(id));
    oldSaves = oldSaves.filter((id) => !handed.has(id) && !mayBuildUnread(id));
    if (ids.length > 0 && heavy.worker) return handHeavy(ids);
    if (ids.length === 0 || restartHeavy(ids, "board saved by other code") !== undefined) return;
    comparison = { startedAt: now, rebuild: true, units: new Set(ids), views: new Set(ids.map((id) => unitOf(id).view)), unbuilt: new Set(ids), keys: new Map(), held: new Map(), legacyOpen: 0 };
  };
  /**
   * W1-T18498: once an hour, starts an ended lane on the units of its sampled views that are not proven ready. W1-T19222: a lane
   * that runs for other views is handed them too. It is no read: `lastReadAt` stays.
   * W1-T19830: an ended lane takes one view per turn, the longest-waiting first, each with its own time limit. In a shared turn a
   * slow view used the time up, and the view after it was never compared. A turn waits until the thread before it is gone.
   */
  const compareUnproven = (): void => {
    const now = clock.now();
    if (closed || comparison || (!heavy.idle && !heavy.worker) || now < compareDueAt) return;
    const due = [...heavyUnits].filter((id) => {
      const { view } = unitOf(id);
      return !handed.has(id) && mayBuildUnread(id) && now - (turnAt.get(view) ?? -Infinity) >= READ_MODEL_COMPARE_EVERY_MS
        && shadowSampled(viewModes[view]) && shownReadiness({ body: () => status }, view)?.ready !== true;
    });
    if (due.length === 0 || (!heavy.worker && leaving.size > 0)) return;
    const views = [...new Set(due.map((id) => unitOf(id).view))].sort((a, b) => (turnAt.get(a) ?? 0) - (turnAt.get(b) ?? 0));
    const turn = new Set(heavy.worker ? views : views.slice(0, 1)), ids = due.filter((id) => turn.has(unitOf(id).view));
    for (const view of turn) turnAt.set(view, now);
    if (heavy.worker) return handHeavy(ids);
    if (restartHeavy(ids, "comparison") !== undefined) return;
    comparison = { startedAt: now, units: new Set(ids), views: new Set(ids.map((id) => unitOf(id).view)), unbuilt: new Set(ids), keys: new Map(), held: new Map(), legacyOpen: 0 };
  };
  /** Two keys' old sides can overlap; their shared time counts once. */
  const noteLegacy = (wake: ComparisonWake, phase: "start" | "end", at: number): void => {
    if (phase === "start") {
      if (wake.legacyOpen++ === 0) wake.legacySince = at;
    } else if (--wake.legacyOpen === 0) {
      wake.legacyMs = (wake.legacyMs ?? 0) + at - wake.legacySince!;
      wake.legacySince = undefined;
    }
  };
  const noteCompared = (view: string, key: string): void => {
    if (comparison?.keys.has(sampleId(view, key))) comparison.keys.set(sampleId(view, key), true);
  };
  /** A comparison wake built `entry`: its unit is no longer awaited, and a sample held for its key is sent on. */
  const noteBuilt = (entry: ReadModelBodyEntry): void => {
    if (comparison === undefined || !comparison.views.has(entry.view)) return;
    const id = sampleId(entry.view, entry.key), instance = new URLSearchParams(entry.key).get("instance");
    for (const unit of comparison.unbuilt) {
      const handed = unitOf(unit);
      if (handed.view === entry.view && (handed.instance === undefined || handed.instance === instance)) comparison.unbuilt.delete(unit);
    }
    if (comparison.rebuild) return;
    if (!comparison.keys.has(id)) comparison.keys.set(id, false);
    const held = comparison.held.get(id);
    comparison.held.delete(id);
    if (held) send({ type: "shadow-prepare", request: held }, [heavy]);
  };
  const stopWatch = (opts.every ?? everyUnref)(() => {
    for (const lane of [fast, heavy]) {
      const building = lane.building;
      if (!building) continue;
      const ms = clock.now() - building.since;
      const named = { lane: lane.name, view: building.view, ...(building.instance !== undefined ? { instance: building.instance } : {}), ms };
      if (!building.reported && ms >= READ_MODEL_STALL_MS) {
        building.reported = true;
        opts.log("read_model.view_build_long", named);
      }
      if (lane === heavy && lane.worker && ms > READ_MODEL_HEAVY_BUILD_LIMIT_MS) {
        const id = JSON.stringify([building.view, building.instance]);
        // PRIMARY CONTROL: unread retries start an hour after an end, doubling up to one day.
        const delayMs = Math.min((endedBuilds.get(id)?.delayMs ?? READ_MODEL_COMPARE_EVERY_MS / 2) * 2, 24 * READ_MODEL_COMPARE_EVERY_MS);
        endedBuilds.set(id, { delayMs, until: clock.now() + delayMs });
        opts.log("read_model.view_build_ended", { ...named, retryInMs: delayMs });
        endIdle(true);
      }
    }
    endIdle();
    rebuildOldSaves();
    compareUnproven();
  }, READ_MODEL_SWITCH_RECHECK_MS);
  const send = (msg: ReadModelViewsInput, lanes = [fast, heavy]): void => {
    for (const lane of lanes) lane.worker?.postMessage(msg);
  };
  spawnLane(fast);
  return {
    catalog: (reply) => send(reply),
    state: (instances, modes) => {
      if (modes) viewModes = modes;
      send({ type: "state", instances });
    },
    shadow: (request) => {
      const instance = new URLSearchParams(request.key).get("instance") ?? undefined;
      const unit = [undefined, instance].map((named) => JSON.stringify([request.view, named])).find((each) => heavyUnits.has(each));
      const owner = unit === undefined ? fast : heavy;
      const prepare = owner === heavy && request.legacy === undefined && request.paired === undefined;
      const id = sampleId(request.view, request.key);
      if (prepare && comparison && !comparison.rebuild && comparison.views.has(request.view) && !comparison.keys.has(id)) {
        const before = comparison.held.get(id);
        return void comparison.held.set(id, { ...request, requests: request.requests + (before?.requests ?? 0) });
      }
      // W1-T18641: with no thread, or one that was not handed the unit, there is no fresh body, and serve's own legacy side would be compared with the fast lane's old copy.
      if (owner === heavy && request.paired === undefined && (!heavy.worker || !handed.has(unit!) || (!prepare && !freshHeavy.has(id)))) {
        if (request.requests > 0) uncompared.set(id, (uncompared.get(id) ?? 0) + request.requests);
        return;
      }
      if (request.legacy && !request.legacy.unready) noteCompared(request.view, request.key);
      const requests = request.requests + (uncompared.get(id) ?? 0);
      uncompared.delete(id);
      send({ type: prepare ? "shadow-prepare" : "shadow", request: { ...request, requests } }, [prepare ? heavy : fast]);
    },
    accept: (built) => send({ type: "bodies", built }, [fast]),
    snapshot: (write) => send({ type: "snapshot", snapshot: write }),
    want: (view, key) => {
      const woke = wake(scopedReadPath(`/v1/views/${view}`, new URLSearchParams(key).get("instance") ?? undefined));
      send({ type: "want", view, key });
      return woke;
    },
    read: (path, subscribed) => {
      if (subscribed) {
        send({ type: "read", path, subscribed: true });
        return { woke: "none" };
      }
      const woke = wake(path);
      send({ type: "read", path });
      return woke;
    },
    holdsOf: (threadId) => [fast, heavy].find((lane) => lane.worker?.threadId === threadId)?.holds,
    close: () => {
      closed = true;
      stopWatch();
      for (const lane of [fast, heavy]) {
        clearTimeout(lane.respawn);
        const running = lane.worker;
        lane.worker = undefined;
        running?.postMessage({ type: "stop" } satisfies ReadModelViewsInput);
        // The stop lets the thread close its connections; one still mid-build past the bound is terminated.
        setTimeout(() => void running?.terminate(), READ_MODEL_STOP_WAIT_MS).unref();
      }
    },
  };
}

const spawnViews = (override: URL | undefined, data: ReadModelViewsData): Worker => startWorker(import.meta.url, { name: threadName("readModelViews"), workerData: data, env: SHARE_ENV }, { override });
const spawnHeavyViews = (override: URL | undefined, data: ReadModelViewsData): Worker => startWorker(import.meta.url, { name: threadName("readModelHeavyViews"), workerData: data, env: SHARE_ENV }, { override });

export interface ReadModelWorkerData {
  catalogBridgeVersion?: number;
  selectedRegistryIntent?: SelectedRegistryIntent;
  kind: typeof READ_MODEL_WORKER_KIND;
  stateDir: string;
  instances: ReadModelInstance[];
  tickMs: number;
  /** The repo and host instance registries the `instances` view joins with the mounts (instances-view.ts). */
  registry?: { repoPath?: string; repoDigest?: string; hostPath?: string };
  /** `[0]` is set by the main thread to ask for a stop; `[1]` by the worker once its leases are released. */
  signal: SharedArrayBuffer;
  /** `owner/name` the oracle's escalations are filed on; the worker builds its own issue gateway. */
  escalationRepository?: string;
  /** W1-T10290: oracle growth flags computed on main; this isolate's module policy was never set. */
  childHeapArgs?: string[];
  /** The slow lane's units (read-model-slow-lane.ts); absent, no slow lane runs. */
  slowLane?: SlowLaneConfig;
  viewsModule?: string;
  modelApprovalConfig?: HostModelApprovalConfig;
}

function hostOf(slowLane: SlowLaneConfig | undefined): { host?: HostViewConfig } {
  const host = hostViewConfig(slowLane);
  return host ? { host } : {};
}

/** The worker branch's body: tick on a timer until asked to stop, then release and signal. */
/**
 * W1-T13205: the read-model child process. The parent sends {type:"init", data, stopReceipt} first; this runs the same
 * {@link runReadModelWorker} over the IPC channel, writes the stop receipt once the leases are released, applies
 * {type:"env"} token updates, and exits when the parent goes away.
 *
 * W1-T18790: before any thread starts it takes the init's `heapGrowingPercent`, which V8 applies to every thread of the
 * process. OBSERVED 2026-12-24: at V8's default the slow lane held 1,301 MiB while each file it reads is under 103 MiB
 * once parsed, and its own SLOW_LANE_HEAP_MB did not stop it.
 */
export function runReadModelProcessChild(): void {
  const send = (value: unknown): void => { if (process.connected) process.send!(value as never); };
  // W1-T17591: this process's rotation inflates, booked to the code that asked for each.
  installLedgerRotationReadSink((reads) => send({ type: "log", step: LEDGER_ROTATION_READS_STEP, extra: { thread: "read-model", pid: process.pid, ...reads } }));
  process.on("disconnect", () => process.exit(0));
  process.once("message", (first: { type?: string; data?: Omit<ReadModelWorkerData, "signal">; stopReceipt?: string; heapGrowingPercent?: number }) => {
    if (first?.type !== "init" || !first.data) return void process.exit(1);
    if (first.heapGrowingPercent !== undefined) setFlagsFromString(heapGrowingFlag(first.heapGrowingPercent));
    const receipt = first.stopReceipt;
    const listeners: Array<(msg: { type?: string }) => void> = [];
    const profileChildThreads = createThreadProfileResponder("read-model", (step, extra) => send({ type: "log", step, extra }));
    process.on("message", (raw: unknown) => {
      const msg = catalogReplyFromParent(raw) as { type?: string; GH_TOKEN?: string | null };
      const pinned = planPinFromParent(msg);
      if (pinned) return void acceptForwardedThreadPlan(pinned, (step, extra) => send({ type: "log", step, extra: extra ?? {} }));
      // W1-T17589: the child's own threads (the heavy view lane, the slow lane) are invisible to the generation's profile.
      if (msg?.type === READ_MODEL_THREAD_PROFILE_MESSAGE) return void profileChildThreads(String((msg as { reason?: unknown }).reason ?? "over_budget"));
      if (msg?.type === "env") {
        if (typeof msg.GH_TOKEN === "string") process.env.GH_TOKEN = msg.GH_TOKEN;
        else delete process.env.GH_TOKEN;
        return;
      }
      for (const listener of listeners) listener(msg);
    });
    const port = {
      on: (_event: "message", run: (msg: { type?: string }) => void) => void listeners.push(run),
      postMessage: (value: unknown) => {
        send(value);
        const log = value as { type?: string; step?: string };
        if (receipt && log?.type === "log" && log.step === "read_model.stopped") writeFileSync(receipt, "stopped\n");
      },
      close: () => { if (process.connected) process.disconnect(); },
    };
    runReadModelWorker(port, { ...first.data, signal: new SharedArrayBuffer(8) } as ReadModelWorkerData);
  });
}

export function runReadModelWorker(
  port: { on(event: "message", run: (msg: { type?: string }) => void): unknown; postMessage(value: unknown): void; close(): void },
  data: ReadModelWorkerData,
  clock: Clock = systemClock,
): void {
  // W1-T5480: booked before the first spawn below, so serve's memory sample can ask for each heap.
  const threads = workerThreads();
  const signal = new Int32Array(data.signal);
  const stopRequested = (): boolean => Atomics.load(signal, 0) === 1;
  const [owner, repo] = data.escalationRepository?.split("/") ?? [];
  const escalation = owner && repo ? { issues: ghIssueGateway(owner, repo), ledgerPath: join(data.stateDir, LEDGER_FILENAME), runId: READ_MODEL_WORKER_KIND } : undefined;
  let slowLane: SlowLane | undefined;
  let dailyOwnershipEpoch = 0, dailyOwnershipKey = "";
  let dailyOwnershipIdentity: string | undefined;
  let readHomeLeaseIdentity: (() => string | undefined) | undefined;
  const log = readModelWorkerLog((message) => port.postMessage(message), false);
  // Oracle routing is opt-in pending the operator's measurements; this helper belongs to this worker generation.
  let spawnHelper: SpawnHelper | undefined;
  let helperReason = "helper_not_enabled";
  if (process.env.RMD_SPAWN_HELPER === "on") {
    try { spawnHelper = startSpawnHelper({ log: (step, extra) => log(step, extra ?? {}) }); }
    catch (error) { /* Reason: startup failure keeps oracle slices direct and names the failure on their rows. */ helperReason = `helper_start_failed: ${String((error as Error)?.message ?? error)}`; }
  }
  setLedgerMemoRetentionContext({ thread: "projector", log, instances: data.instances });
  const holder = randomUUID();
  const views = threadViews({
    data: { catalogBridgeVersion: data.catalogBridgeVersion, stateDir: data.stateDir, instances: data.instances, tickMs: data.tickMs, holder, ...(data.registry ? { registry: data.registry } : {}), ...(data.viewsModule ? { viewsModule: data.viewsModule } : {}), ...(data.slowLane?.inbox ? { inboxRoot: data.slowLane.inbox.inboxRoot } : {}), ...hostOf(data.slowLane), ...(data.modelApprovalConfig ? { modelApprovalConfig: data.modelApprovalConfig } : {}), ...(data.selectedRegistryIntent === undefined ? {} : { selectedRegistryIntent: data.selectedRegistryIntent }),
      ...(data.escalationRepository ? { escalationRepository: data.escalationRepository } : {}),
      ...(data.slowLane?.dailyProgress?.timeZone ? { dailyProgressTimeZone: data.slowLane.dailyProgress.timeZone } : {}) },
    relay: (m) => port.postMessage(m), log, clock,
  });
  const post = (m: ReadModelWorkerMessage): void => {
    if (m.type === "state") {
      const owned = m.instances.filter(i => i.lease === "held").map(i => i.instance);
      dailyOwnershipIdentity = readHomeLeaseIdentity?.();
      const ownershipKey = JSON.stringify([m.instances[0]?.lease === "held", owned, dailyOwnershipIdentity]);
      if (dailyOwnershipKey !== ownershipKey) { dailyOwnershipEpoch++; dailyOwnershipKey = ownershipKey; }
      slowLane?.views(m.switches.views);
      slowLane?.lease(m.instances[0]?.lease === "held", owned, dailyOwnershipEpoch);
      views.state(m.instances, m.switches.views);
    }
    port.postMessage(m);
  };
  const dailyInstances = data.instances.flatMap(i => i.repo && i.boardRoot ? [{ name: i.name, repository: i.repo, root: i.boardRoot, stateDir: i.ledgerDir }] : []);
  const dailyProgress = data.slowLane?.dailyProgress ?? (dailyInstances.length ? { stateDir: data.stateDir, instances: dailyInstances } : undefined);
  const slowLaneConfig: SlowLaneConfig | undefined = data.slowLane || dailyProgress ? { ...data.slowLane,
    ...(data.slowLane ? { instanceInboxes: data.instances.flatMap(i => i.inbox ? [i.inbox] : []),
      codeHealth: data.slowLane.codeHealth ?? { stateDir: data.stateDir, instances: data.instances.map(i => ({ name: i.name, stateDir: i.ledgerDir, repository: i.repo })) },
      analytics: data.slowLane.analytics ?? { instances: data.instances.map(i => ({ name: i.name, stateDir: i.ledgerDir, repository: i.repo })) } } : {}),
    ...(dailyProgress ? { dailyProgress } : {}),
    // W1-T14114: the slow lane's inbox units ask for the ops catalog over this worker's own bridge to serve.
    ...(data.catalogBridgeVersion === undefined ? {} : { catalogBridgeVersion: data.catalogBridgeVersion }) } : undefined;
  let snapshotWrites = Promise.resolve();
  if (slowLaneConfig) slowLane = threadSlowLane({ config: slowLaneConfig, log, onBodies: (built) => views.accept(built),
    onCatalogRequest: (request) => port.postMessage(request), onSnapshot: (write) => {
    snapshotWrites = snapshotWrites.then(async () => {
      if (stopRequested()) return;
      const instance = data.instances.find(i => i.name === write.instance);
      if (!write.ok || !instance || !write.bodies.some(body => body.name === ANALYTICS_SOURCE_CONSOLE_V1)) return views.snapshot(write);
      let repositoryFlow: RepositoryFlow | undefined;
      try {
        repositoryFlow = await captureRepositoryFlow(instance.boardRoot ?? dirname(instance.ledgerDir), instance.ledgerDir, instance.repo, clock);
      } catch (error) {
        log("read_model.source_snapshot_failed", { instance: instance.name, source: "repository-flow", error: error instanceof Error ? error.name : "unknown" });
        if (instance.repo) repositoryFlow = unavailableRepositoryFlow(instance.repo, clock.iso());
      }
      if (stopRequested()) return;
      views.snapshot({ ...write, bodies: write.bodies.map(body => body.name === ANALYTICS_SOURCE_CONSOLE_V1
        ? { ...body, body: { ...(body.body as object),
          ...(repositoryFlow ? { repositoryFlow } : {}) } } : body) });
    });
  }, onDailyProgress: (publication, ownershipEpoch) => {
    if (stopRequested() || ownershipEpoch !== dailyOwnershipEpoch || dailyOwnershipIdentity === undefined) return;
    try { ticker.publishDailyProgress(publication, dailyOwnershipIdentity); log("read_model.daily_committed", { generation: publication.baseGeneration + 1 }); }
    catch (error) { log("read_model.daily_publication_refused", { reason: String((error as Error).message).slice(0, 2048) }); }
  } });
  // C5: one short-lived child per slice, so a slice's memory leaves serve when it is done.
  const oracleRunner = childOracle({ spawnHelper, ...(spawnHelper ? {} : { helperReason }), ...(data.escalationRepository ? { escalationRepository: data.escalationRepository } : {}), ...(data.childHeapArgs ? { heapArgs: data.childHeapArgs } : {}), log });
  const ticker = createReadModelTicker({
    stateDir: data.stateDir, instances: data.instances, tickMs: data.tickMs, clock, holder, stopRequested, post, views: [], oracleRunner,
    integrityCheck: threadIntegrityCheck(), ...(escalation ? { escalation } : {}),
  });
  readHomeLeaseIdentity = () => ticker.homeLeaseIdentity();
  let timer: NodeJS.Timeout | undefined;
  let started = false;
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    slowLane?.close();
    views.close();
    const released = ticker.release();
    spawnHelper?.stop();
    port.postMessage({ type: "log", step: "read_model.stopped", extra: { released } } satisfies ReadModelWorkerMessage);
    Atomics.store(signal, 1, 1);
    Atomics.notify(signal, 1);
    port.close();
  };
  const loop = (): void => {
    if (!stopRequested()) {
      try {
        // The leases are taken before the first tick's work, so a long first tick never delays them.
        if (!started) {
          started = true;
          ticker.start();
        }
        ticker.tick();
      } catch (error) {
        port.postMessage({ type: "log", step: "read_model.tick_failed", extra: { error: (error as Error).message } } satisfies ReadModelWorkerMessage);
      }
    }
    if (stopRequested()) return finish();
    timer = setTimeout(loop, data.tickMs);
  };
  port.on("message", (msg) => {
    if (isBoardCatalogReply(msg)) {
      slowLane?.catalog(msg);
      return void views.catalog(msg);
    }
    if (answerThreadHeaps(port, msg, threads, views.holdsOf, systemClock, isMainThread ? ownHeapReading : undefined)) return;
    if (msg.type === "shadow") return void views.shadow(msg as unknown as ShadowRequest);
    if (msg.type === "want") return void views.want((msg as unknown as { view: string }).view, (msg as unknown as { key: string }).key);
    if (msg.type === "read") {
      const read = msg as unknown as { path: string; subscribed?: unknown };
      return void views.read(read.path, read.subscribed === true);
    }
    if (msg.type !== "stop") return;
    Atomics.store(signal, 0, 1);
    finish();
  });
  loop();
}

if (!isMainThread && (workerData as { kind?: unknown } | undefined)?.kind === READ_MODEL_WORKER_KIND && parentPort) {
  runReadModelWorker(parentPort, workerData as ReadModelWorkerData);
}
if (isMainThread && process.argv[2] === READ_MODEL_PROCESS_CHILD_ARG && process.send) {
  runReadModelProcessChild();
}
if (!isMainThread && (workerData as { kind?: unknown } | undefined)?.kind === READ_MODEL_VIEWS_KIND && parentPort) {
  runReadModelViewWorker(parentPort, workerData as ReadModelViewsData);
}
if (!isMainThread && (workerData as { kind?: unknown } | undefined)?.kind === READ_MODEL_ORACLE_KIND && parentPort) {
  runReadModelOracleWorker(parentPort, workerData as ReadModelOracleData);
}
if (isMainThread && process.argv[2] === READ_MODEL_ORACLE_CHILD_ARG && process.send) {
  runReadModelOracleChild({ on: (event, run) => process.on(event, run), once: (event, run) => process.once(event, run),
    send: (message, sent) => process.send!(message, undefined, undefined, sent) },
    process.argv[3] ?? "", () => process.exit(0));
}
if (!isMainThread && (workerData as { kind?: unknown } | undefined)?.kind === READ_MODEL_INTEGRITY_KIND && parentPort) {
  parentPort.postMessage(checkReadModelIntegrity((workerData as { request: IntegrityRequest }).request));
}
if (!isMainThread && (workerData as { kind?: unknown } | undefined)?.kind === READ_MODEL_ISSUE_KIND && parentPort) {
  parentPort.postMessage(answerReadModelIssueRequest((workerData as { request: ReadModelIssueRequest }).request));
}

function storedBodyQualification(raw: string | undefined, etag: string): { qualificationGeneration?: string; reason?: string } {
  if (raw === undefined) return {};
  try {
    const identity: unknown = JSON.parse(raw);
    if (identity === null || typeof identity !== "object" || Array.isArray(identity)) return { reason: "stored qualification metadata is malformed" };
    const saved = identity as { etag?: unknown; qualificationGeneration?: unknown };
    if (saved.etag !== etag) return { reason: "stored qualification metadata names another body ETag" };
    if (typeof saved.qualificationGeneration === "string" && saved.qualificationGeneration.length > 0 && saved.qualificationGeneration.length <= 160) return { qualificationGeneration: saved.qualificationGeneration };
    return saved.qualificationGeneration === null ? {} : { reason: "stored qualification generation is malformed" };
  } catch {
    return { reason: "stored qualification metadata is not valid JSON" };
  }
}

/** W1-T13457: one key's last committed body in `db`, or undefined when none is stored or it cannot be read. */
export function committedBody(db: ReadModelDb, view: string, key: string): ViewBody | undefined {
  try {
    const row = db.prepare("SELECT body FROM view_body WHERE view = ? AND key = ?").get(view, key);
    return row === undefined ? undefined : JSON.parse(String(row.body)) as ViewBody;
  } catch (error) {
    // deliberate: no readable committed body means nothing to carry; the view builds as on a first boot.
    void error;
    return undefined;
  }
}

/** W1-T13457: why a body carried across a restart reads stale until this run's worker posts its key. */
export const CARRIED_BODY_REASON = "carried across a serve restart: this body was committed before serve started, and the read-model worker has not rebuilt it yet";

/** W1-T13457: the source a carried body with no sources of its own is marked stale by. */
export const CARRIED_BODY_SOURCE = "read-model:carried";

/** The last committed bodies, read once at construction through a read-only connection. */
export function loadCommittedViewBodies(stateDir: string, home: string, nowMs = systemClock.now()): { bodies: ReadModelBodyEntry[]; reason?: string; inboxPopulation?: ShadowPopulation; inboxQualificationReason?: string } {
  let db: ReadModelDb | undefined;
  try {
    db = openReadModel({ stateDir, instance: home, schemaVersion: LEDGER_PROJECTOR_SCHEMA_VERSION, readOnly: true });
    db.exec("BEGIN");
    const rows = db.prepare("SELECT view, key, version, generation, etag, body FROM view_body").all();
    const bodies = rows.map((row) => {
        const view = String(row.view), key = String(row.key), etag = String(row.etag);
        const raw = db!.meta(bodyQualificationKey(view, key));
        const { qualificationGeneration, reason: qualificationReason } = storedBodyQualification(raw, etag);
        return { view, key, version: Number(row.version), generation: Number(row.generation), etag, body: JSON.parse(String(row.body)) as ViewBody, ...(qualificationGeneration === undefined ? {} : { qualificationGeneration }), ...(qualificationReason === undefined ? {} : { qualificationReason }) };
      });
    let inboxPopulation: ShadowPopulation | undefined, inboxQualificationReason: string | undefined;
    try {
      const failure = db.meta(INBOX_QUALIFICATION_ERROR_META), raw = db.meta(INBOX_QUALIFICATION_POPULATION_META);
      if (failure !== undefined) throw new Error(`committed Inbox producer refusal: ${failure}`);
      if (raw !== undefined) {
        const own = bodies.filter(entry => entry.view === INBOX_VIEW_NAME);
        inboxPopulation = restoreInboxShadowPopulation(raw, own.map(entry => ({ key: entry.key, data: entry.body.data, sources: entry.body.sources })), nowMs);
        if (own.some(entry => entry.qualificationReason !== undefined || entry.qualificationGeneration !== inboxPopulation!.generation)) throw new Error("Inbox body provenance does not match the committed population");
      }
    } catch (error) {
      const reason = (error as Error).message;
      inboxPopulation = undefined;
      inboxQualificationReason = reason;
    }
    db.exec("COMMIT");
    return { bodies, ...(inboxPopulation ? { inboxPopulation } : {}), ...(inboxQualificationReason ? { inboxQualificationReason } : {}) };
  } catch (error) {
    return { bodies: [], reason: `no committed view bodies: ${(error as Error).message}` };
  } finally {
    db?.close();
  }
}

/**
 * Last commit/renewal is `expires_ms` minus TTL; released or absent leases provide no evidence.
 */
export function committedTickTimes(stateDir: string, instances: readonly ReadModelInstance[]): Map<string, number> {
  const times = new Map<string, number>();
  for (const { name } of instances) {
    try {
      const lease = peekLease(currentReadModelPath(stateDir, name, LEDGER_PROJECTOR_SCHEMA_VERSION));
      if (lease) times.set(name, lease.expiresMs - READ_MODEL_LEASE_TTL_MS);
    } catch {
      continue; // no DB file yet, or an unreadable pointer: that instance's warm bodies stay "warming"
    }
  }
  return times;
}

export interface ReadModelWorkerHandle {
  /** Keyed `<view>\u0000<key>`; loaded from the DB at construction, then replaced by each posted body. */
  readonly bodies: ReadonlyMap<string, ReadModelBodyEntry>;
  /**
   * W1-T13600: how many held bodies the last committed load also read. Bodies this generation built and posted
   * but the store no longer holds (demand-built keys) are left out: a fresh standby loads only the store.
   */
  committedBodies?(): number;
  /** Each instance's last posted state, and the switches the worker last read. */
  state(): { at?: number; instances: ReadonlyMap<string, ReadModelInstanceState>; switches: ReadModelSwitches; warmBoot?: string };
  body(view: string, key?: string): ReadModelBodyEntry | undefined;
  /** Re-judge persisted sources against the latest worker state. */
  judge(sources: readonly ViewSource[], now: number, body?: { view: string; key: string }): ViewSource[];
  /** The switch file as the main thread last read it. */
  switches(): ReadModelSwitches;
  /** Each `auto` view's effective mode as the switch recheck last resolved it (views.ts's `ViewBodySource.autoMode`). */
  autoMode?(view: string): EffectiveViewMode | undefined;
  qualificationGeneration?(view: string): string | undefined;
  shadowIdentity?(view: string, key: string): ShadowSampleIdentity | undefined;
  start(): void;
  /** Asks the worker to release its leases and waits, bounded, for it. True when it confirmed. */
  stop(): boolean;
  pause?(): Promise<boolean>;
  resume?(): void;
  /** Re-reads the committed bodies the worker has not replaced; a promoted standby calls it, so it never serves its boot-time copies. */
  reload(): number;
  /** Hands one sampled shadow request to the worker, which diffs it off serve's main thread. */
  shadow(request: ShadowRequest): void;
  /** W1-T17589: asks the read-model child process to profile its threads and log one serve.thread_profile row. */
  threadProfile?(reason: string): void;
  /** W1-T18664: the read-model child process's memory; undefined while the worker is a thread, whose heaps serve reads as its own. */
  processMemory?(): Promise<ChildProcessMemory | undefined>;
  /** Asks the worker to materialize a key of an on-demand view (view-demand.ts); false when no worker is running to ask. */
  want?(view: string, key: string): boolean;
  /** While started, offers `sample` every key of each view switched `shadow` or `auto` on each switch recheck; its throttle keeps one per sample period. */
  driveShadow(sample: ShadowSample): void;
  /** Calls `listener` with each body the worker posts, after it is stored; returns the unsubscribe. */
  onBody(listener: (entry: ReadModelBodyEntry) => void): () => void;
  /** A reader was served: paces the worker's GitHub keep-warm as serve's own is paced. */
  noteGithubRead?(): void;
  /** Serve answered a read-scoped route for `instance` (a known one, else all): the read-paced views it reads keep their cadence (posted at most every {@link READ_MODEL_READ_NOTE_MS} per path, instance and `views` list, W1-T11979). */
  noteViewRead?(path: string, instance?: string, views?: string): void;
  /** W1-T12270: an event-stream subscriber of `views` (all when absent) is connected; posted like a read, for read-paced views only. */
  noteViewSubscribed?(views?: readonly string[]): void;
}

export interface ReadModelWorkerOptions {
  selectedRegistryObservation?: SelectedRegistryConsumerOptions;
  stateDir: string;
  instances: readonly ReadModelInstance[];
  tickMs?: number;
  registry?: ReadModelWorkerData["registry"];
  stopWaitMs?: number;
  /** W1-T13205: forks the child entry; defaults to {@link forkWorkerEntry}. */
  fork?: typeof forkWorkerEntry;
  spawnHelper?: SpawnHelper;
  helperReason?: string;
  workerUrl?: URL;
  log?: (step: string, extra?: Record<string, unknown>) => void;
  escalationRepository?: string;
  /** W1-T10290: handed to the worker thread in its data for the oracle child's command line. */
  childHeapArgs?: readonly string[];
  /** W1-T18790: the growth percent the child process collects its threads' heaps under. A worker thread never takes it: V8
   *  would apply it to the whole of serve. */
  processHeapGrowingPercent?: number;
  /** Opens or closes a recycle loop's issue off serve's event loop; absent, one thread per request on `escalationRepository`. */
  issueRequest?: (request: ReadModelIssueRequest) => Promise<ReadModelIssueAnswer>;
  every?: (run: () => void, ms: number) => () => void;
  /** What the silent-worker watchdog measures against. */
  clock?: Clock;
  slowLane?: SlowLaneConfig;
  modelApprovalConfig?: HostModelApprovalConfig;
  /** A module URL whose default export lists views the view thread builds beside the built-in ones. */
  viewsModule?: string;
  /** Sees each worker message after the handle has applied it. */
  observe?: (msg: ReadModelWorkerMessage) => void;
  /** Serve's keep-warm and its gateway walk: exactly one of it and the worker's own runs (switch `github`). */
  github?: { serve: GithubKeepWarm } & Parameters<typeof createGithubKeepWarm>[0];
}

/** A worker in its steady state: every instance it leases has completed a tick since `since` with no backlog left. */
function workerSteadySince(instances: readonly ReadModelInstanceState[], since: number): boolean {
  const held = instances.filter((state) => state.lease === "held");
  return held.length > 0 && held.every((state) => state.tickedAt !== undefined && state.tickedAt >= since && !state.catchUp);
}

function everyUnref(run: () => void, ms: number): () => void {
  const timer = setInterval(run, ms);
  timer.unref();
  return () => clearInterval(timer);
}

export function readModelBodyKey(view: string, key = ""): string {
  return `${view}\u0000${key}`;
}

/** Serve's side: warm bodies now, one worker on `start()`, respawned with back-off if it dies. */
export function createReadModelWorker(opts: ReadModelWorkerOptions): ReadModelWorkerHandle {
  const clock = opts.clock ?? systemClock;
  const selectedRegistryIntent = captureSelectedRegistryIntent(opts.selectedRegistryObservation);
  const bodies = new Map<string, ReadModelBodyEntry>();
  const instances = new Map<string, ReadModelInstanceState>();
  const sourceClocks = new Map<string, ViewSource>();
  const bodyReadings = new Map<string, ReadonlyMap<string, ViewSource>>();
  const ledgerReads = new Map<string, Record<string, string | null>>();
  let switches = DEFAULT_READ_MODEL_SWITCHES;
  let at: number | undefined;
  const home = opts.instances[0]?.name ?? "core";
  const registered = new Set(opts.instances.map(instance => instance.name));
  const loadWarmBodies = (): ReturnType<typeof loadCommittedViewBodies> => {
    const loaded = loadCommittedViewBodies(opts.stateDir, home, clock.now());
    const status = loaded.bodies.find(entry => entry.view === READ_MODEL_STATUS_VIEW);
    if (!status) return loaded;
    const data = status.body.data as { shadow?: ShadowReadiness[] } | undefined;
    let changed = false;
    for (const readiness of data?.shadow ?? []) {
      // A ready row with no page list predates per-project counts. An agent row of another generation is refused by shownReadiness.
      const perProject = readiness.projectPages !== undefined || readiness.view === NOW_VIEW_NAME
        || (readiness.view === AGENT_VIEW_NAME && readiness.qualificationGeneration === AGENT_QUALIFICATION_GENERATION);
      if (!readiness.ready || !perProject) continue;
      try {
        const keys = loaded.bodies.filter(entry => entry.view === readiness.view).map(entry => entry.key);
        const counted = new Set(readiness.projectPages ?? []);
        const current = [...registeredProjectPages(keys, registered).keys()];
        if (current.length > 0 && current.every(key => counted.has(key))) continue;
        readiness.reason = "committed project pages need current per-project shadow counts";
      } catch (error) {
        const reason = `cannot read committed project pages: ${error instanceof Error ? error.message : String(error)}`;
        readiness.reason = reason;
      }
      readiness.ready = false;
      changed = true;
    }
    if (changed) status.etag = viewEtag(status.view, status.version, status.body.stale, data);
    return { ...loaded, bodies: loaded.bodies.map(withoutProjectPages) };
  };
  const warm = loadWarmBodies();
  const inboxOwner = opts.instances[0];
  const inboxScope = inboxOwner?.name && inboxOwner.repo && /^[^/\s]+\/[^/\s]+$/.test(inboxOwner.repo) ? { instance: inboxOwner.name, repository: inboxOwner.repo } : undefined;
  const inboxIdentityFrom = (snapshot: typeof warm): string => inboxScope && snapshot.inboxPopulation?.scope.instance === inboxScope.instance && snapshot.inboxPopulation.scope.repository === inboxScope.repository
    ? snapshot.inboxPopulation.generation : INBOX_QUALIFICATION_PENDING;
  let inboxQualification = inboxIdentityFrom(warm);
  let inboxQualificationSnapshot = inboxQualification === INBOX_QUALIFICATION_PENDING ? undefined : warm.inboxPopulation?.snapshotKey;
  for (const entry of warm.bodies) bodies.set(readModelBodyKey(entry.view, entry.key), entry);
  /** W1-T13600: the keys the last committed load read, so a handoff's warm bar can leave out bodies only this generation built. */
  let committedKeys = new Set(warm.bodies.map(entry => readModelBodyKey(entry.view, entry.key)));
  opts.log?.("read_model.warm_boot", { bodies: warm.bodies.length, ...(warm.reason ? { reason: warm.reason } : {}) });
  for (const entry of warm.bodies) if (entry.qualificationReason !== undefined) opts.log?.("read_model.qualification_unknown", { view: entry.view, key: entry.key, reason: entry.qualificationReason });
  if (warm.inboxQualificationReason) opts.log?.("read_model.qualification_unknown", { view: INBOX_VIEW_NAME, reason: warm.inboxQualificationReason });
  /** Keys the running worker has posted: newer than anything committed, so a reload leaves them alone. */
  const posted = new Set<string>();
  /** A retired body leaves with all its per-key bookkeeping, so neither a reload nor a respawned producer resurrects it. */
  const forget = (key: string): void => {
    bodies.delete(key);
    bodyReadings.delete(key);
    posted.delete(key);
  };
  /**
   * Complete populations retire other cached Inbox pages, including old producers' pages already
   * absent from the store, for which replacements cannot emit drops.
   */
  const convergeInbox = (generation: string, snapshotKey: string): boolean => {
    const own = [...bodies].filter(([, entry]) => entry.view === INBOX_VIEW_NAME);
    const current = own.filter(([, entry]) => entry.qualificationGeneration === generation && (entry.body.data as { snapshotKey?: unknown } | null)?.snapshotKey === snapshotKey);
    if (!inboxScope) return false;
    let db: ReadModelDb | undefined;
    try {
      db = openReadModel({ stateDir: opts.stateDir, instance: home, schemaVersion: LEDGER_PROJECTOR_SCHEMA_VERSION, readOnly: true });
      db.exec("BEGIN");
      const failure = db.meta(INBOX_QUALIFICATION_ERROR_META), raw = db.meta(INBOX_QUALIFICATION_POPULATION_META);
      if (failure !== undefined) throw new Error(`committed Inbox producer refusal: ${failure}`);
      if (raw === undefined) throw new Error("committed Inbox population is unavailable");
      // Unchanged ETags suppress body messages even when the producer commits fresh source timestamps.
      // Bind each cached payload to its committed body before using that body's current provenance.
      const pages = current.map(([, entry]) => {
        const row = db!.prepare("SELECT version, etag, body FROM view_body WHERE view = ? AND key = ?").get(INBOX_VIEW_NAME, entry.key);
        const identity = storedBodyQualification(db!.meta(bodyQualificationKey(INBOX_VIEW_NAME, entry.key)), String(row?.etag));
        if (!row || row.etag !== entry.etag || row.version !== entry.version || identity.reason !== undefined || identity.qualificationGeneration !== generation)
          throw new Error("cached Inbox body does not match committed provenance");
        const body = JSON.parse(String(row.body)) as ViewBody;
        if (body.view !== entry.body.view || body.version !== entry.body.version || body.stale !== entry.body.stale || JSON.stringify(body.data) !== JSON.stringify(entry.body.data))
          throw new Error("cached Inbox payload does not match the committed body");
        return { key: entry.key, data: entry.body.data, sources: body.sources };
      });
      const population = restoreInboxShadowPopulation(raw, pages, clock.now());
      if (population.generation !== generation || population.snapshotKey !== snapshotKey || population.scope.instance !== inboxScope.instance ||
        population.scope.repository !== inboxScope.repository) throw new Error("committed Inbox population does not match the current message");
      db.exec("COMMIT");
    } catch (error) {
      opts.log?.("read_model.qualification_unknown", { view: INBOX_VIEW_NAME, reason: `complete page batch unavailable: ${(error as Error).message}` });
      return false;
    } finally {
      db?.close();
    }
    const keep = new Set(current.map(([key]) => key)), retired = own.filter(([key]) => !keep.has(key));
    for (const [key] of retired) forget(key);
    if (retired.length > 0) opts.log?.("read_model.inbox_converged", { generation, kept: keep.size, retired: retired.length });
    return true;
  };
  let committedAt = committedTickTimes(opts.stateDir, opts.instances);
  const switchesPath = readModelSwitchesPath(opts.stateDir);
  let mainSwitches = DEFAULT_READ_MODEL_SWITCHES;
  let darkReason: string | undefined;
  const refreshSwitches = (): void => {
    const read = readReadModelSwitches(switchesPath);
    mainSwitches = read.ok ? read.switches : { projector: mainSwitches.projector, views: {} };
    const reason = read.ok ? read.absent : read.reason;
    if (reason !== undefined && reason !== darkReason) opts.log?.(read.ok ? "read_model.switch_absent" : "read_model.switch_unreadable", { reason, views: "dark" });
    darkReason = reason;
  };
  refreshSwitches();
  let stopSwitchWatch: () => void = () => {};
  let driven: ShadowSample | undefined;
  /** Each `auto` view's effective mode as last ledgered; one entering auto starts as legacy (`shadow`). Routes read it via `autoMode`. */
  const autoModes = new Map<string, EffectiveViewMode>();
  const qualificationGeneration = (view: string): string | undefined => view === INBOX_VIEW_NAME ? inboxQualification : view === AGENT_VIEW_NAME ? AGENT_QUALIFICATION_GENERATION : view === INSTANCES_VIEW_NAME ? INSTANCES_QUALIFICATION_GENERATION : undefined;
  const noteAutoModes = (): void => {
    for (const view of autoModes.keys()) if (mainSwitches.views[view] !== "auto") autoModes.delete(view);
    for (const [view, mode] of Object.entries(mainSwitches.views)) {
      if (mode !== "auto") continue;
      const readiness = shownReadiness({ body: (name) => bodies.get(readModelBodyKey(name)), qualificationGeneration }, view);
      const was = autoModes.get(view) ?? "shadow";
      const effective = effectiveViewMode(mode, readiness, was)!;
      autoModes.set(view, effective);
      if (readiness && effective !== was) opts.log?.(effective === "serve" ? VIEW_AUTO_PROMOTED_STEP : VIEW_AUTO_DEMOTED_STEP, { view, reason: readiness.reason, samples: readiness.samples, lastRealMs: readiness.lastRealMs });
    }
  };

  let worker: ReadModelWorkerPort | undefined;
  let signal: Int32Array | undefined;
  // W1-T13205: the child path's stop receipt (a file the child writes once its leases are released) and the token
  // last handed to it.
  let stopReceipt: string | undefined;
  let sentToken: string | undefined;
  /** W1-T18664: how the running child is asked for its memory. */
  let readProcessMemory: (() => Promise<ChildProcessMemory>) | undefined;
  // W1-T13683: the environment switch, or else switches.json's `process`; one row names which.
  const processMode = readModelProcessMode(process.env, readModelSwitchesPath(opts.stateDir));
  const asChild = processMode.mode === "child";
  const growth: { heapGrowingPercent?: number } = asChild && opts.processHeapGrowingPercent !== undefined ? { heapGrowingPercent: opts.processHeapGrowingPercent } : {};
  opts.log?.(READ_MODEL_PROCESS_MODE_STEP, { ...processMode, ...(growth.heapGrowingPercent === undefined ? {} : { heap_growing_percent: growth.heapGrowingPercent }) });
  const sendToken = (): void => {
    const token = process.env.GH_TOKEN;
    if (!asChild || !worker || token === sentToken) return;
    sentToken = token;
    worker.postMessage({ type: "env", GH_TOKEN: token ?? null });
  };
  let stopping = false;
  let paused = false;
  let started = false;
  let deaths = 0;
  let respawnTimer: NodeJS.Timeout | undefined;
  /** When each path's read was last posted to the worker ({@link READ_MODEL_READ_NOTE_MS}). */
  const readNotedAt = new Map<string, number>();
  /** W1-T11979: the names a versions poll may key its read note on, built once on first use. */
  let lexicon: Set<string> | undefined;
  /** When the running worker last said anything; a worker that ticks posts its state four times a second. */
  let heardAt = clock.now();
  let silenceLogged = false;
  let recycles = 0;
  const repository = opts.escalationRepository;
  const issueRequest = opts.issueRequest ?? (repository?.includes("/") ? threadIssueRequest() : undefined);
  type Recycle = { at: number; silentMs: number; boundMs: number; phase?: string; instance?: string };
  /** The recycles since the worker last reached its steady state. A recycle while one is open is a loop. */
  type Episode = { since: number; count: number; last: Recycle[]; escalating?: true; issueUrl?: string };
  let loop: Episode | undefined;
  const loopTaskId = `READ-MODEL-${home.toUpperCase()}`;
  /** Off serve's event loop: the request runs on its own thread, and its outcome is ledgered when it settles. */
  const closeLoopIssue = (episode: Episode, url: string): void => {
    void issueRequest!({ op: "close", url, comment: `Resolved automatically: the read-model worker completed a tick with no backlog after ${episode.count} recycles.`, repository: repository ?? "" }).then((answer) => {
      opts.log?.("error" in answer ? "read_model.recycle_loop_close_failed" : "read_model.recycle_loop_closed", { recycles: episode.count, issueUrl: url, ...answer });
    });
  };
  const noteRecycle = (recycle: Recycle): void => {
    const episode = (loop ??= { since: recycle.at, count: 0, last: [] });
    episode.count++;
    episode.last = [...episode.last.slice(-4), recycle];
    if (episode.count < 2 || episode.issueUrl || episode.escalating) return;
    const evidence = { recycles: episode.count, loopMs: recycle.at - episode.since, last: episode.last, state: instances.get(home)?.reason ?? null };
    opts.log?.("read_model.recycle_loop", { ...evidence, escalating: issueRequest !== undefined });
    if (!issueRequest) return;
    episode.escalating = true;
    const reasons = episode.last.map((r) => `${fixedClock(r.at).iso()} silent ${Math.round(r.silentMs / 1000)} s (bound ${Math.round(r.boundMs / 1000)} s) in ${r.phase ?? "no reported phase"}`);
    void issueRequest({
      op: "escalate", repository: repository ?? "", ledgerPath: join(opts.stateDir, LEDGER_FILENAME),
      escalation: {
        class: "MANUAL",
        taskId: loopTaskId,
        summary: `read-model worker keeps being recycled before it reaches a steady state`,
        detail: `Serve's watchdog has recycled the read-model worker ${episode.count} times over ${Math.round(evidence.loopMs / 1000)} s, each time before it completed a tick with no backlog. Last state: ${evidence.state ?? "none reported"}.\n\nLast recycles:\n${reasons.map((r) => `- ${r}`).join("\n")}`,
        options: [
          { label: "rebuild the read model", detail: "Run `rmd read-model rebuild`; the views keep serving the old file until the new one passes its check.", kind: { type: "operator-only" } },
          { label: "restart serve", detail: "Recycle the serve container; the projector resumes from its checkpoints.", kind: { type: "operator-only" } },
        ],
        recommendation: "rebuild the read model",
        consequence: "Every view the worker builds stays stale, and each recycle repeats the work it lost. This issue closes itself once the worker is steady.",
      },
    }).then((answer) => {
      delete episode.escalating;
      const issueUrl = "url" in answer ? answer.url : null;
      opts.log?.("read_model.recycle_loop_escalated", { recycles: episode.count, ...answer, issueUrl });
      if (!issueUrl) return;
      episode.issueUrl = issueUrl;
      if (loop !== episode) closeLoopIssue(episode, issueUrl); // it recovered while the issue was being opened
    });
  };
  /** The steady state ends the episode, closes its issue, and returns the watchdog's bound to its base. */
  const noteSteady = (states: readonly ReadModelInstanceState[]): void => {
    const episode = loop;
    if (!episode || !workerSteadySince(states, episode.last.at(-1)!.at)) return;
    loop = undefined;
    recycles = 0;
    if (episode.count < 2) return;
    opts.log?.("read_model.recycle_loop_recovered", { recycles: episode.count, loopMs: clock.now() - episode.since, issueUrl: episode.issueUrl ?? null });
    if (episode.issueUrl) closeLoopIssue(episode, episode.issueUrl);
  };
  /** What the worker last said it was doing, and the slowest store open it has reported. */
  let phase: { instance: string; phase: string } | undefined;
  let slowestOpenMs = 0;
  const serveWarm = opts.github?.serve;
  const workerWarm = opts.github && createGithubKeepWarm({ clock, log: opts.log, ...opts.github });
  let githubOwner: "serve" | "worker" | undefined;
  /** Stops one keep-warm before starting the other, so there is never a second fetcher, and a dead or unleased worker never leaves none. */
  const handGithub = (): void => {
    if (!serveWarm || !workerWarm) return;
    const lease = instances.get(home)?.lease ?? "none";
    const reason = mainSwitches.github !== "worker" ? "switched to serve"
      : stopping || !worker ? "worker not running"
        : lease !== "held" ? `worker lease ${lease}`
          : clock.now() - heardAt >= READ_MODEL_LEASE_TTL_MS ? "worker silent" : undefined;
    const owner = reason === undefined ? "worker" : "serve";
    if (owner === githubOwner) return;
    const was = githubOwner;
    githubOwner = owner;
    (owner === "worker" ? serveWarm : workerWarm).stop();
    (owner === "worker" ? workerWarm : serveWarm).start();
    if (was !== undefined || owner === "worker") opts.log?.(GITHUB_FETCHER_STEP, { owner, was: was ?? null, reason: reason ?? `worker holds the ${home} lease` });
  };

  /**
   * Silent-worker watchdog: blocked/dead loops leave views stale despite last state "held".
   * Commits and store opens heartbeat. Log silence at {@link READ_MODEL_STALL_MS} with last phase;
   * at twice that (doubling per recycle), terminate with code 1 for respawn. Allow opens twice
   * the slowest reported sync quick_check duration: killing would restart the same open.
   */
  const watchWorker = (): void => {
    const running = worker;
    if (!running) return;
    const silentMs = clock.now() - heardAt;
    const last = phase ? { phase: phase.phase, instance: phase.instance } : {};
    if (silentMs >= READ_MODEL_STALL_MS && !silenceLogged) {
      silenceLogged = true;
      opts.log?.("read_model.worker_silent", { silentMs, recycles, ...last });
    }
    const boundMs = Math.max(2 * READ_MODEL_STALL_MS * 2 ** recycles, phase?.phase === "open" ? 2 * slowestOpenMs : 0);
    if (silentMs < boundMs) return;
    recycles++;
    opts.log?.("read_model.worker_recycled", { silentMs, recycles, boundMs, ...last });
    void running.terminate();
    noteRecycle({ at: clock.now(), silentMs, boundMs, ...last });
  };

  let closeCatalogBridge = (): void => {};
  // W1-T14052: a child process hears no BroadcastChannel; this stops forwarding serve's plan pins to the last one.
  let stopPlanForward = (): void => {};
  const bodyListeners = new Set<(entry: ReadModelBodyEntry) => void>();
  const onMessage = (msg: ReadModelWorkerMessage): void => {
    heardAt = clock.now();
    silenceLogged = false;
    if (msg.type === "progress") phase = { instance: msg.instance, phase: msg.phase };
    else if (msg.type !== "log") phase = undefined;
    if (msg.type === "qualification") {
      const matches = inboxScope && msg.scope?.instance === inboxScope.instance && msg.scope.repository === inboxScope.repository &&
        (msg.generation === INBOX_QUALIFICATION_PENDING || (/^inbox-current-pages-v1:[a-f0-9]{64}$/.test(msg.generation) && typeof msg.snapshotKey === "string" && /^[a-f0-9]{64}$/.test(msg.snapshotKey)));
      // Only a matching, complete current batch may retire pages; anything less retires nothing and stays unqualified.
      const complete = matches && (msg.generation === INBOX_QUALIFICATION_PENDING || convergeInbox(msg.generation, msg.snapshotKey!));
      if (complete) {
        inboxQualification = msg.generation;
        inboxQualificationSnapshot = msg.generation === INBOX_QUALIFICATION_PENDING ? undefined : msg.snapshotKey;
        noteAutoModes();
      } else {
        inboxQualification = INBOX_QUALIFICATION_PENDING;
        inboxQualificationSnapshot = undefined;
        noteAutoModes();
        opts.log?.("read_model.qualification_unknown", { view: INBOX_VIEW_NAME, reason: matches ? "population message arrived without its complete page batch" : "population message does not match configured scope or generation" });
      }
    } else if (msg.type === "body") {
      const entry = withoutProjectPages(msg.entry);
      bodies.set(readModelBodyKey(entry.view, entry.key), entry);
      posted.add(readModelBodyKey(entry.view, entry.key));
      for (const listener of bodyListeners) listener(entry);
    } else if (msg.type === "log") opts.log?.(msg.step, msg.extra);
    else if (msg.type === "drop") forget(readModelBodyKey(msg.view, msg.key)); else if (msg.type === "sources") {
      for (const source of msg.sources) sourceClocks.set(source.name, source);
      for (const [view, reads] of Object.entries(msg.ledgerReads ?? {})) ledgerReads.set(view, reads);
      for (const body of msg.bodies ?? []) bodyReadings.set(readModelBodyKey(body.view, body.key), new Map(body.sources.map((source) => [source.name, source])));
    } else if (msg.type === "progress") {
      if (msg.phase === "opened") slowestOpenMs = Math.max(slowestOpenMs, msg.ms ?? 0);
    } else if (msg.type === "state") {
      at = msg.at;
      switches = msg.switches;
      deaths = 0;
      for (const state of msg.instances) instances.set(state.instance, state);
      noteSteady(msg.instances);
    }
    opts.observe?.(msg);
  };

  const spawn = (): void => {
    const shared = new SharedArrayBuffer(8);
    const data: ReadModelWorkerData = {
      catalogBridgeVersion: BOARD_CATALOG_WIRE_VERSION,
      kind: READ_MODEL_WORKER_KIND, stateDir: opts.stateDir, instances: [...opts.instances], tickMs: opts.tickMs ?? READ_MODEL_TICK_MS, signal: shared, ...(opts.registry ? { registry: opts.registry } : {}),
      ...(selectedRegistryIntent === undefined ? {} : { selectedRegistryIntent }),
      ...(opts.escalationRepository ? { escalationRepository: opts.escalationRepository } : {}),
      ...(opts.childHeapArgs?.length ? { childHeapArgs: [...opts.childHeapArgs] } : {}),
      ...(opts.slowLane ? { slowLane: opts.slowLane } : {}),
      ...(opts.viewsModule ? { viewsModule: opts.viewsModule } : {}),
      ...(opts.modelApprovalConfig ? { modelApprovalConfig: opts.modelApprovalConfig } : {}),
    };
    let spawned: ReadModelWorkerPort;
    let heapAnswer: (msg: unknown) => boolean = () => false;
    if (asChild) {
      // W1-T13205: the same entry in a child process; the data arrives as the first message, and stop is confirmed by a
      // receipt file because no memory is shared.
      stopReceipt = join(tmpdir(), `rmd-read-model-stop-${process.pid}-${randomUUID()}`);
      const { signal: _signal, ...plain } = data;
      const launched = (opts.fork ?? forkWorkerEntry)(import.meta.url, [READ_MODEL_PROCESS_CHILD_ARG],
        { execArgv: [...process.execArgv], serialization: "advanced", stdio: ["ignore", "inherit", "inherit", "ipc"] }, { override: opts.workerUrl });
      const port = childPort(launched.child);
      spawned = port;
      const asker = threadHeapsAsker((request) => port.postMessage(request));
      heapAnswer = asker.settle;
      const pid = launched.child.pid;
      readProcessMemory = pid === undefined ? undefined : () => readChildProcessMemory({ name: "read-model", pid, ask: asker.ask });
      sentToken = undefined;
      launched.child.send({ type: "init", data: plain, stopReceipt, ...growth } as never);
      signal = undefined;
      worker = spawned;
      sendToken();
      stopPlanForward();
      stopPlanForward = forwardThreadPlans((pinned) => {
        if (worker === spawned && !stopping && !paused) spawned.postMessage(planPinForChild(pinned));
      });
    } else {
      // SHARE_ENV, as on every long-lived thread here: escalations need serve's refreshed GH_TOKEN (#9156).
      const thread = startWorker(import.meta.url, { name: threadName("readModel"), workerData: data, env: SHARE_ENV }, { override: opts.workerUrl });
      // A heap answer is not a sign of progress: the watchdog never hears it, so a loop that died still recycles.
      heapAnswer = askNestedThreadHeaps(thread);
      spawned = thread as unknown as ReadModelWorkerPort;
      signal = new Int32Array(shared);
      worker = spawned;
    }
    heardAt = clock.now();
    phase = undefined;
    spawned.unref();
    const catalogBridge = createBoardCatalogParentBridge(opts.instances.map(instance => instance.ledgerDir), reply => {
      if (worker === spawned && !stopping && !paused) spawned.postMessage(reply);
    }, clock);
    closeCatalogBridge = () => catalogBridge.close();
    spawned.on("message", (msg: ReadModelWorkerMessage) => {
      // Guard only the new private protocol. Legacy finalization messages, including the
      // stopped/lease-release receipt, must still arrive after stop or pause clears `worker`.
      if (isBoardCatalogRequest(msg)) {
        if (worker === spawned && !stopping && !paused) catalogBridge.request(msg);
        return;
      }
      void (heapAnswer(msg) || onMessage(msg));
    });
    spawned.on("error", (error) => opts.log?.("read_model.worker_failed", { error: String(error?.message ?? error) }));
    spawned.on("exit", (code) => {
      catalogBridge.close();
      if (worker === spawned) stopPlanForward();
      if (worker !== spawned || stopping) return;
      worker = undefined;
      readProcessMemory = undefined;
      deaths++;
      const delayMs = Math.min((opts.tickMs ?? READ_MODEL_TICK_MS) * 2 ** deaths, READ_MODEL_MAX_BACKOFF_MS);
      opts.log?.("read_model.worker_exited", { code, deaths, respawnInMs: delayMs });
      respawnTimer = setTimeout(spawn, delayMs);
      respawnTimer.unref();
    });
  };

  const judgeSources = (sources: readonly ViewSource[], now: number, body?: { view: string; key: string }): ViewSource[] => sources.map((source) => {
    const own = body ? bodyReadings.get(readModelBodyKey(body.view, body.key))?.get(source.name) : undefined;
    const declaredReads = body ? ledgerReads.get(body.view)?.[source.name] : undefined;
    const read = body ? (declaredReads !== undefined ? own ?? source : newerReading(source, own)) : undefined;
    if (!source.name.startsWith(LEDGER_SOURCE_PREFIX)) return judgeSource(read ?? sourceClocks.get(source.name) ?? source, now);
    const instance = source.name.slice(LEDGER_SOURCE_PREFIX.length);
    const state = instances.get(instance);
    if (state?.tickedAt !== undefined) return read ? builtLedgerSource(read, state, now, undefined, declaredReads) : ledgerSource(state, now);
    const committed = committedAt.get(instance);
    if (committed !== undefined && now - committed <= READ_MODEL_LEDGER_STALE_MS) {
      return describeSource({ name: source.name, asOf: source.asOf, state: "fresh", lagMs: Math.max(0, now - committed) });
    }
    return state ? ledgerSource(state, now) : { ...describeSource(source), state: "stale", phase: "warming", reason: "read model warming: this body was committed before serve started" };
  });

  const postRead = (route: string, instance: string | undefined, views: string | undefined, subscribed: boolean): void => {
    const now = clock.now();
    const scoped = scopedReadPath(route, instance !== undefined && opts.instances.some((known) => known.name === instance) ? instance : undefined);
    let path = scoped;
    if (views !== undefined) {
      const known = new Set(lexicon ??= readModelViewLexicon(opts.instances));
      for (const body of bodies.values()) known.add(body.view);
      path = `${scoped}${scoped.includes("?") ? "&" : "?"}${READ_MODEL_VERSIONS_VIEWS_PARAM}=${encodeURIComponent(canonicalVersionsViews(views, known))}`;
    }
    // A subscriber's note is spaced apart from a read of the same path, which it must never suppress.
    const noted = subscribed ? `subscribed:${path}` : path;
    if (!worker || now - (readNotedAt.get(noted) ?? Number.NEGATIVE_INFINITY) < READ_MODEL_READ_NOTE_MS) return;
    readNotedAt.set(noted, now);
    worker.postMessage(subscribed ? { type: "read", path, subscribed: true } : { type: "read", path });
  };

  const handle: ReadModelWorkerHandle = {
    bodies,
    committedBodies: () => {
      let held = 0;
      for (const key of bodies.keys()) if (committedKeys.has(key)) held++;
      return held;
    },
    state: () => ({ ...(at === undefined ? {} : { at }), instances, switches, ...(warm.reason ? { warmBoot: warm.reason } : {}) }),
    body: (view, key = "") => bodies.get(readModelBodyKey(view, key)),
    judge: (sources, now, body) => {
      const judged = judgeSources(sources, now, body);
      // W1-T13457 invariant stale-says-so: a body this run's worker has not posted was carried across a restart. Its
      // ledger sources are stale until the worker posts that key: a lease the dead serve renewed seconds ago says when
      // the store was last written, not that this serve's projector has read the rows since. A source with its own
      // observation clock (a probe, a scope read) is still judged by that clock and budget.
      if (!body || posted.has(readModelBodyKey(body.view, body.key))) return judged;
      const carried = judged.map((source): ViewSource => source.state !== "fresh" || !source.name.startsWith(LEDGER_SOURCE_PREFIX) ? source
        : { ...source, state: "stale", phase: "warming", reason: CARRIED_BODY_REASON });
      // A body with no sources has no clock to mark; it still says it is carried.
      return carried.length > 0 ? carried : [{ name: CARRIED_BODY_SOURCE, asOf: null, state: "stale", phase: "warming", reason: CARRIED_BODY_REASON }];
    },
    reload: () => {
      const again = loadWarmBodies();
      inboxQualification = inboxIdentityFrom(again);
      inboxQualificationSnapshot = inboxQualification === INBOX_QUALIFICATION_PENDING ? undefined : again.inboxPopulation?.snapshotKey;
      committedAt = committedTickTimes(opts.stateDir, opts.instances);
      let replaced = 0;
      let removed = 0;
      if (again.reason === undefined) {
        const committed = new Set(again.bodies.map(entry => readModelBodyKey(entry.view, entry.key)));
        committedKeys = committed;
        // Inbox pages are posted only after their commit, so a qualified committed population bounds even posted ones.
        const members = inboxQualification === INBOX_QUALIFICATION_PENDING ? undefined : new Set(again.inboxPopulation?.pages.map(page => readModelBodyKey(INBOX_VIEW_NAME, page.key)));
        for (const [key, entry] of bodies) if ((!posted.has(key) && !committed.has(key)) || (members && entry.view === INBOX_VIEW_NAME && !members.has(key))) {
          forget(key);
          removed++;
        }
      }
      for (const entry of again.bodies) {
        const key = readModelBodyKey(entry.view, entry.key);
        const previous = bodies.get(key);
        if (posted.has(key) || (previous?.etag === entry.etag
          && previous.qualificationGeneration === entry.qualificationGeneration
          && previous.qualificationReason === entry.qualificationReason)) continue;
        bodies.set(key, entry);
        replaced++;
      }
      opts.log?.("read_model.reloaded", { bodies: again.bodies.length, replaced, removed, ...(again.reason ? { reason: again.reason } : {}) });
      return replaced;
    },
    switches: () => mainSwitches,
    autoMode: (view) => autoModes.get(view),
    qualificationGeneration,
    shadowIdentity: (view, key) => {
      if (view !== INBOX_VIEW_NAME) return undefined;
      const entry = bodies.get(readModelBodyKey(view, key)), data = entry?.body.data as { snapshotKey?: unknown } | null;
      if (!inboxScope || inboxQualification === INBOX_QUALIFICATION_PENDING || entry?.qualificationGeneration !== inboxQualification || data?.snapshotKey !== inboxQualificationSnapshot) return { sharedRequests: true };
      return { sharedRequests: true, key: inboxShadowSampleKey(data, new URLSearchParams(key), inboxScope) };
    },
    shadow: (request) => worker?.postMessage({ type: "shadow", ...request }),
    // W1-T17589: only the child process answers; a worker thread is profiled with the generation that holds it.
    processMemory: async () => worker ? readProcessMemory?.() : undefined,
    threadProfile: (reason) => worker?.postMessage({ type: READ_MODEL_THREAD_PROFILE_MESSAGE, reason }),
    want: (view, key) => {
      if (!worker) return false;
      worker.postMessage({ type: "want", view, key });
      return true;
    },
    driveShadow: (sample) => void (driven = sample),
    onBody: (listener) => {
      bodyListeners.add(listener);
      return () => bodyListeners.delete(listener);
    },
    noteGithubRead: () => workerWarm?.noteRead(),
    noteViewRead: (route, instance, views) => postRead(route, instance, views, false),
    noteViewSubscribed: (views) => postRead(READ_MODEL_SUBSCRIBED_PATH, undefined, views?.join(","), true),
    start: () => {
      if (worker || stopping || paused) return;
      started = true;
      spawn();
      handGithub();
      stopSwitchWatch = (opts.every ?? everyUnref)(() => {
        // W1-T13205 invariant child-sees-the-refreshed-token: a changed GH_TOKEN reaches the child within one recheck.
        sendToken();
        refreshSwitches();
        watchWorker();
        handGithub();
        noteAutoModes();
        for (const entry of bodies.values()) if (shadowSampled(mainSwitches.views[entry.view])) driven?.(entry.view, entry.key, new URLSearchParams(entry.key), true);
      }, READ_MODEL_SWITCH_RECHECK_MS);
    },
    stop: () => {
      stopping = true;
      closeCatalogBridge();
      stopPlanForward();
      stopSwitchWatch();
      clearTimeout(respawnTimer);
      const running = worker;
      worker = undefined;
      handGithub();
      if (running && asChild && stopReceipt) {
        // W1-T13205: no shared memory with a child, so its receipt is a file, polled for up to the stop wait.
        running.postMessage({ type: "stop" });
        const receipt = stopReceipt;
        const deadline = clock.now() + (opts.stopWaitMs ?? READ_MODEL_PROCESS_STOP_WAIT_MS);
        const nap = new Int32Array(new SharedArrayBuffer(4));
        let confirmed = existsSync(receipt);
        while (!confirmed && clock.now() < deadline) {
          Atomics.wait(nap, 0, 0, 20);
          confirmed = existsSync(receipt);
        }
        rmSync(receipt, { force: true });
        void running.terminate();
        opts.log?.("read_model.stop", { confirmed });
        return confirmed;
      }
      if (!running || !signal) return false;
      Atomics.store(signal, 0, 1);
      running.postMessage({ type: "stop" });
      const waited = Atomics.wait(signal, 1, 0, opts.stopWaitMs ?? READ_MODEL_STOP_WAIT_MS);
      void running.terminate();
      opts.log?.("read_model.stop", { confirmed: waited !== "timed-out" });
      return waited !== "timed-out";
    },
    pause: async () => {
      if (stopping || paused || !started) return false;
      paused = true;
      closeCatalogBridge();
      stopPlanForward();
      stopSwitchWatch();
      clearTimeout(respawnTimer);
      const running = worker;
      worker = undefined;
      handGithub();
      const flag = signal;
      if (!running || (!flag && !asChild)) return false;
      if (flag) Atomics.store(flag, 0, 1);
      const confirmed = await new Promise<boolean>((resolve) => {
        const bound = setTimeout(() => resolve(false), opts.stopWaitMs ?? READ_MODEL_STOP_WAIT_MS);
        bound.unref();
        running.on("message", (msg: ReadModelWorkerMessage) => {
          if (msg.type === "log" && msg.step === "read_model.stopped") {
            clearTimeout(bound);
            resolve(true);
          }
        });
        running.postMessage({ type: "stop" });
      });
      await running.terminate();
      opts.log?.("read_model.paused", { confirmed });
      return true;
    },
    resume: () => {
      if (!paused || stopping) return;
      paused = false;
      handle.start();
    },
  };
  return handle;
}
