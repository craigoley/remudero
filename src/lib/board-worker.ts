/** The status board's plan/ledger projection runs here, never in serve's request loop. */
import { threadName } from "./thread-names.js";
import { MessageChannel, Worker, isMainThread, parentPort, receiveMessageOnPort, workerData, type MessagePort } from "node:worker_threads";
import { statSync } from "node:fs";
import { dirname } from "node:path";
import { planDestinationRepository } from "./plan-destination.js";
import { performance } from "node:perf_hooks";
import { createBoardSnapshotCache, type BoardSnapshot, type BoardSnapshotCache, type BoardSnapshotSource, type BoardSnapshotState } from "./board.js";
import { systemClock, type Clock } from "./clock.js";
import { readInflightLock } from "./inflight-lock.js";
import { indexProseNamedTaskIds, type BoardDeps, type GitHub, type PrRef } from "./status.js";
import { planFilesIdentity, threadPlanPin, threadStrictPlan } from "./thread-plan.js";
import { startWorker } from "./child-entry-argv.js";
import { adoptBoardCatalogs, BOARD_CATALOG_WIRE_VERSION, createBoardCatalogParentBridge, createWorkerBoardCatalogClient,
  isBoardCatalogReply, isBoardCatalogRequest, type BoardCatalogClient, type BoardCatalogParentBridge, type BoardCatalogReply, type BoardCatalogRequest } from "./serve-plan-reload.js";

const KIND = "remudero-board-projection";
export const BOARD_PROJECTION_INTERVAL_MS = 3_000;
/**
 * BACKSTOP: how often the thread projects while serve reports no status or event-stream client (W1-T11935).
 * Well under {@link BOARD_PROJECTION_STALE_MS}, so a reader that is not a client still finds a ready snapshot.
 */
export const BOARD_PROJECTION_IDLE_INTERVAL_MS = 15_000;
export const BOARD_PROJECTION_STALE_MS = 30_000;
const FACT_REPLY_BOUND_MS = 5_000;

type WorkerInput = {
  catalogBridgeVersion?: number;
  /** The parent answers {@link MERGED_ROWS_METHOD}; an older parent does not say so, and is asked for the whole list. */
  sendsMergedRowChanges?: boolean;
  kind: typeof KIND;
  planPath: string;
  ledgerPath: string;
  inflightDir: string;
  methods: string[];
  replyPort: MessagePort;
  signal: SharedArrayBuffer;
  intervalMs: number;
  delayMs: number;
};
type FactRequest = { kind: "fact"; id: number; method: string; args: unknown[] };
type FactReply = { id: number } & ({ ok: true; value: unknown } | { ok: false; error: string });
/** Parent to thread: the cadence for client presence, and whether to project at once because the snapshot is older than the active interval. */
export type BoardProjectionPace = { kind: "pace"; intervalMs: number; projectNow: boolean };
type ProjectionMessage =
  | { kind: "snapshot"; snapshot: BoardSnapshot; planIdentity: string }
  | { kind: "failure"; reason: string };

const MERGED_ROWS_METHOD = "mergedRowChanges";

/** The merged pull request list as one reply: whole when `base` is absent, otherwise the rows that differ from the list the thread holds as `base`. */
export type MergedRowsReply = { version: number; base?: number; order?: Int32Array; changed: PrRef[] };

function sameRow(a: PrRef, b: PrRef): boolean {
  const left = a as unknown as Record<string, unknown>, right = b as unknown as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
}

/**
 * W1-T17872, the parent's half. Every projection copied the whole merged list, bodies included, to the thread. This keeps
 * the rows it last sent and answers with only the ones that differ. The thread names the version it holds, so a reply
 * it dropped after a timeout is followed by the whole list, never by changes to rows it does not have.
 */
export function createMergedRowsSender(read: () => readonly PrRef[] | null): (heldVersion: unknown) => MergedRowsReply | null {
  let sent: { version: number; rows: readonly PrRef[]; byNumber: Map<number, PrRef> } | undefined;
  let version = 0;
  return (heldVersion) => {
    const rows = read();
    if (rows === null) return null;
    const byNumber = new Map(rows.map((row) => [row.number, row]));
    // Rows are matched by number, so a list that names one number twice is sent whole.
    const base = sent?.version === heldVersion && byNumber.size === rows.length ? sent : undefined;
    const changed = base ? rows.filter((row) => { const prior = base.byNumber.get(row.number); return !prior || !sameRow(prior, row); }) : [...rows];
    const sameOrder = base !== undefined && base.rows.length === rows.length && rows.every((row, i) => base.rows[i]!.number === row.number);
    if (base && sameOrder && changed.length === 0) return { version: base.version, base: base.version, changed };
    sent = { version: ++version, rows, byNumber };
    return { version, ...(base ? { base: base.version, order: Int32Array.from(rows, (row) => row.number) } : {}), changed };
  };
}

/** W1-T17872, the thread's half: the list it holds, brought up to date by each reply. An unchanged list is the same array, so what was computed from it still holds. */
export function createMergedRowsHolder(ask: (heldVersion: number | undefined) => MergedRowsReply | null): () => PrRef[] | null {
  let held: { version: number; rows: PrRef[] } | undefined;
  return () => {
    const reply = ask(held?.version);
    if (reply === null) return null;
    if (reply.base === undefined) held = { version: reply.version, rows: reply.changed };
    else if (!held || reply.base !== held.version) throw new Error("board merged rows: changes to a list this thread does not hold");
    else if (reply.order) {
      const byNumber = new Map(held.rows.map((row) => [row.number, row]));
      for (const row of reply.changed) byNumber.set(row.number, row);
      held = { version: reply.version, rows: Array.from(reply.order, (number) => byNumber.get(number)!) };
    }
    return held.rows;
  };
}

/** The prose index of a merged list, held for as long as the list is the same array. The parent's own index is keyed by the parent's array, which a copy sent to it can never match. */
export function holdProseIndex(): NonNullable<GitHub["mergedProseIndex"]> {
  let held: { rows: readonly PrRef[]; index: ReturnType<typeof indexProseNamedTaskIds> } | undefined;
  return (rows) => (held?.rows === rows ? held : (held = { rows, index: indexProseNamedTaskIds(rows) })).index;
}

/** Also built in-process by a test: worker coverage is not collected in its parent. */
export function projectionGithub(input: WorkerInput): GitHub {
  const signal = new Int32Array(input.signal);
  let nextId = 0;
  const call = (method: string, args: unknown[] = []): unknown => {
    const id = ++nextId;
    const deadline = performance.now() + FACT_REPLY_BOUND_MS;
    parentPort!.postMessage({ kind: "fact", id, method, args } satisfies FactRequest);
    for (;;) {
      // Arm before draining the port: a reply arriving between the drain and a later arm
      // would otherwise lose its wake. A timed-out fact may still reply after the next fact
      // starts, so only this request's id may satisfy the call.
      Atomics.store(signal, 0, 0);
      let queued;
      while ((queued = receiveMessageOnPort(input.replyPort))) {
        const reply = queued.message as FactReply;
        if (reply.id !== id) continue;
        if (!reply.ok) throw new Error(reply.error);
        return reply.value;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error(`board GitHub fact ${method} timed out`);
      Atomics.wait(signal, 0, 0, remaining);
    }
  };
  const facade: Record<string, (...args: unknown[]) => unknown> = {};
  for (const method of input.methods) {
    if (method === "mergedTrailerLookup") {
      facade[method] = () => call("beginMergedTrailerLookup")
        ? (taskId: string) => call("lookupMergedTrailer", [taskId])
        : null;
    } else if (method === "listMergedHeadBranches" && input.sendsMergedRowChanges) {
      facade[method] = createMergedRowsHolder((heldVersion) => call(MERGED_ROWS_METHOD, [heldVersion]) as MergedRowsReply | null);
    } else {
      facade[method] = (...args: unknown[]) => call(method, args);
    }
  }
  facade.mergedProseIndex = holdProseIndex() as (...args: unknown[]) => unknown;
  return facade as unknown as GitHub;
}

/** Also called in-process by a test: worker coverage is not collected in its parent. */
export function computeWorkerBoardSnapshot(deps: BoardDeps, cache: BoardSnapshotCache): BoardSnapshot {
  if (!statSync(deps.ledgerPath).isFile()) throw new Error("board ledger is not a file");
  return cache.get(deps);
}

/** One worker pass: the plan comes from the thread's parse held per file identity, so a filed or retired task reaches the board without a restart. */
export function boardWorkerPass(
  input: { planPath: string; ledgerPath: string; inflightDir: string },
  github: GitHub,
  cache: BoardSnapshotCache,
  catalogs?: BoardCatalogClient,
): BoardSnapshot {
  const deps: BoardDeps = {
    plan: threadStrictPlan(input.planPath),
    ledgerPath: input.ledgerPath,
    github,
    inflightHolder: (taskId) => readInflightLock(input.inflightDir, taskId),
  };
  if (catalogs) adoptBoardCatalogs(deps, catalogs.current(deps.plan, dirname(input.ledgerPath)));
  return computeWorkerBoardSnapshot(deps, cache);
}

/**
 * The thread's cadence: one pass now, then one per interval, re-paced by each {@link BoardProjectionPace}.
 * Also called in-process by a test, with fake timers.
 */
export function paceBoardProjection(
  tick: () => void,
  intervalMs: number,
  timers: { setInterval: (run: () => void, ms: number) => unknown; clearInterval: (timer: never) => void } = { setInterval, clearInterval },
): (pace: BoardProjectionPace) => void {
  tick();
  let timer = timers.setInterval(tick, intervalMs);
  return (pace) => {
    timers.clearInterval(timer as never);
    if (pace.projectNow) tick();
    timer = timers.setInterval(tick, pace.intervalMs);
  };
}

function runBoardWorker(input: WorkerInput): void {
  const github = projectionGithub(input);
  const cache = createBoardSnapshotCache();
  const catalogs = createWorkerBoardCatalogClient(input.catalogBridgeVersion === BOARD_CATALOG_WIRE_VERSION, request => parentPort!.postMessage(request));
  let busy = false;
  const tick = (): void => {
    if (busy) return;
    busy = true;
    try {
      if (input.delayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, input.delayMs);
      // The identity is taken BEFORE the pass reads the plan, so it can only name a plan at least as old as the one projected.
      const planIdentity = threadPlanPin(input.planPath) || planFilesIdentity(input.planPath);
      parentPort!.postMessage({ kind: "snapshot", snapshot: boardWorkerPass(input, github, cache, catalogs), planIdentity } satisfies ProjectionMessage);
    } catch (error) {
      parentPort!.postMessage({ kind: "failure", reason: String((error as Error)?.message ?? error) } satisfies ProjectionMessage);
    } finally {
      busy = false;
    }
  };
  const pace = paceBoardProjection(tick, input.intervalMs);
  parentPort!.on("message", (message: BoardProjectionPace | BoardCatalogReply) => {
    if (isBoardCatalogReply(message)) { catalogs.accept(message); tick(); }
    else if (message.kind === "pace") pace(message);
  });
}

export interface BoardProjectionWorker extends BoardSnapshotSource {
  /** What plan the last published snapshot was projected from (W1-T5639): a commit pin, or the plan files' identity. */
  planIdentity?(): string | undefined;
  start(): void;
  stop(): void;
  /**
   * W1-T9508, memory tier 2: terminates the thread, keeping the last snapshot (dated by its `generated_at`), and
   * resolves once it has exited. True when a thread was running. {@link resume} starts it again.
   */
  pause(): Promise<boolean>;
  /** Starts a thread {@link pause} terminated; a no-op when none was paused. */
  resume(): void;
  isReady(): boolean;
  /**
   * W1-T11935: whether serve has a status or event-stream client. Absent, the thread projects every
   * idle interval; present again, it returns to the active interval at once and projects first when the
   * snapshot is older than that interval. Until serve reports presence the active interval holds.
   */
  setClientPresence(present: boolean): void;
}

export function createBoardProjectionWorker(
  github: GitHub,
  input: { planPath: string; ledgerPath: string; inflightDir: string },
  options: {
    intervalMs?: number; idleIntervalMs?: number; delayMs?: number; staleMs?: number; workerUrl?: URL; clock?: Clock;
    /** Told of every snapshot the thread publishes, so serve can reconcile its own plan with the one the thread read. */
    onSnapshot?: (planIdentity: string) => void;
  } = {},
): BoardProjectionWorker {
  const clock = options.clock ?? systemClock;
  const buildStartedAt = clock.iso();
  let state: BoardSnapshotState = { state: "unavailable", buildStartedAt, checkedAt: buildStartedAt, reason: "not_ready" };
  let thread: Worker | undefined;
  let planIdentity: string | undefined;
  let replyPort: MessagePort | undefined;
  let catalogBridge: BoardCatalogParentBridge | undefined;
  let stopped = false;
  let paused = false;
  let clientPresent = true;
  const activeMs = options.intervalMs ?? BOARD_PROJECTION_INTERVAL_MS;
  const idleMs = options.idleIntervalMs ?? BOARD_PROJECTION_IDLE_INTERVAL_MS;
  let mergedLookup: ((taskId: string) => ReturnType<GitHub["findMergedByTrailer"]>) | null = null;
  const unavailable = (reason: string): void => {
    state = { state: "unavailable", buildStartedAt, checkedAt: clock.iso(), reason };
  };
  const handle: BoardProjectionWorker = {
    current() {
      if (state.state === "ready" && clock.now() - Date.parse(state.snapshot.generated_at) > (options.staleMs ?? BOARD_PROJECTION_STALE_MS)) {
        return { state: "unavailable", buildStartedAt, checkedAt: clock.iso(), reason: "projection_stale" };
      }
      return state.state === "unavailable" ? { ...state, checkedAt: clock.iso() } : state;
    },
    isReady: () => handle.current().state === "ready",
    planIdentity: () => planIdentity,
    setClientPresence(present) {
      if (present === clientPresent) return;
      clientPresent = present;
      const ageMs = state.state === "ready" ? clock.now() - Date.parse(state.snapshot.generated_at) : Number.POSITIVE_INFINITY;
      thread?.postMessage({ kind: "pace", intervalMs: present ? activeMs : idleMs, projectNow: present && ageMs > activeMs } satisfies BoardProjectionPace);
    },
    start() {
      if (stopped || thread) return;
      const { port1, port2 } = new MessageChannel();
      replyPort = port1;
      const signal = new SharedArrayBuffer(4);
      const data: WorkerInput = {
        kind: KIND,
        catalogBridgeVersion: BOARD_CATALOG_WIRE_VERSION,
        sendsMergedRowChanges: true,
        ...input,
        methods: Object.entries(github).filter(([, value]) => typeof value === "function").map(([name]) => name),
        replyPort: port2,
        signal,
        intervalMs: clientPresent ? activeMs : idleMs,
        delayMs: options.delayMs ?? 0,
      };
      try {
        thread = startWorker(import.meta.url, { name: threadName("board"), workerData: data, transferList: [port2] }, { override: options.workerUrl });
      } catch (error) {
        // A spawn failure is not an absent projection: it is surfaced to the caller below with its
        // cause as the `worker_spawn_failed` reason, so the board falls back knowingly.
        port1.close();
        port2.close();
        unavailable(`worker_spawn_failed: ${String((error as Error)?.message ?? error)}`);
        return;
      }
      const wake = new Int32Array(signal);
      const spawned = thread;
      const mergedRowChanges = createMergedRowsSender(() => github.listMergedHeadBranches!());
      catalogBridge = createBoardCatalogParentBridge([dirname(input.ledgerPath)], reply => {
        if (!stopped && thread === spawned) spawned.postMessage(reply);
      }, clock);
      thread.on("message", (message: FactRequest | ProjectionMessage | BoardCatalogRequest) => {
        if (stopped || thread !== spawned) return;
        if (isBoardCatalogRequest(message)) { catalogBridge?.request(message); return; }
        if (message.kind === "fact") {
          let reply: FactReply;
          try {
            const value = message.method === "beginMergedTrailerLookup"
              ? (mergedLookup = github.mergedTrailerLookup?.() ?? null, mergedLookup !== null)
              : message.method === "lookupMergedTrailer"
                ? mergedLookup?.(String(message.args[0])) ?? null
                : message.method === MERGED_ROWS_METHOD ? mergedRowChanges(message.args[0])
                : (github[message.method as keyof GitHub] as (...args: unknown[]) => unknown).apply(github, message.args);
            reply = { id: message.id, ok: true, value };
          } catch (error) {
            reply = { id: message.id, ok: false, error: String((error as Error)?.message ?? error) };
          }
          replyPort?.postMessage(reply);
          Atomics.store(wake, 0, 1);
          Atomics.notify(wake, 0);
          return;
        }
        if (message.kind === "snapshot") {
          // An older child ignores the advertised capability and sends only public rows. Keep
          // those available, but never mistake that unsupported private producer for a healthy whole.
          const selected = planDestinationRepository(dirname(input.ledgerPath)).outcome !== "off";
          const snapshot = selected && message.snapshot.opsCatalog === undefined
            ? { ...message.snapshot, opsCatalog: { outcome: "unreadable" as const, observedAt: clock.iso(), reason: "catalog-bridge-unavailable" } }
            : message.snapshot;
          state = { state: "ready", snapshot };
          planIdentity = message.planIdentity;
          options.onSnapshot?.(message.planIdentity);
        } else unavailable(`worker_projection_failed: ${message.reason}`);
      });
      let crash: string | undefined;
      thread.once("error", (error) => unavailable(crash = `worker_crashed: ${error.message}`));
      // 'exit' follows 'error': still unavailable, but naming the crash, not its exit code (#8429).
      thread.once("exit", (code) => {
        // A paused thread is already replaced by undefined, or by its successor: neither is this exit's to clear.
        if (thread !== spawned) return;
        catalogBridge?.close();
        catalogBridge = undefined;
        if (!stopped) unavailable(crash ?? `worker_exited: ${code}`);
        thread = undefined;
        replyPort?.close();
        replyPort = undefined;
      });
    },
    stop() {
      stopped = true;
      catalogBridge?.close();
      catalogBridge = undefined;
      void thread?.terminate();
      replyPort?.close();
    },
    async pause() {
      const running = thread;
      if (stopped || !running) return false;
      paused = true;
      catalogBridge?.close();
      catalogBridge = undefined;
      thread = undefined;
      replyPort?.close();
      replyPort = undefined;
      await running.terminate();
      return true;
    },
    resume() {
      if (!paused) return;
      paused = false;
      handle.start();
    },
  };
  return handle;
}

if (!isMainThread && (workerData as { kind?: string } | undefined)?.kind === KIND && parentPort) {
  runBoardWorker(workerData as WorkerInput);
}
