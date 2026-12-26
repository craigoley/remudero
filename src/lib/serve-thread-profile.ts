/**
 * W1-T17589: serve profiles its own threads when it runs over its CPU budget.
 *
 * OBSERVED 2026-12-20 (desk PROFILE CG, /mnt/project-files/profile-CG-summary.txt): the loop-stall profiles named only
 * 4.9% of serve's profiled time, and the one external 60 s inspector profile that named the rest (the read-model child's
 * heavy view lane at 84%, the generation's ledger-union gunzips, the board pass) needed SIGUSR1 and an operator's OK. This
 * module takes the same profile in process: one inspector session on the main thread, which reaches every worker thread
 * through the NodeWorker domain, so a process names where all of its threads spend their CPU.
 *
 * IT CANNOT TAKE DOWN SERVE: every inspector failure resolves to `{ ok: false, reason }`, which the caller ledgers.
 */
import { relative } from "node:path";

/** The row a profiled process writes: one per process, each thread's busy time and top frames. */
export const SERVE_THREAD_PROFILE_STEP = "serve.thread_profile";
/** W1-T17589: the message serve posts to its read-model child to profile the child's threads. */
export const READ_MODEL_THREAD_PROFILE_MESSAGE = "thread_profile";
/** How long each over-budget profile samples: PROFILE CG's window, long enough to see a periodic pass. */
export const SERVE_THREAD_PROFILE_MS = 60_000;
/** V8's sampling interval, in microseconds: PROFILE CG's. */
export const SERVE_THREAD_PROFILE_INTERVAL_US = 1_000;
/** How many self and inclusive frames each thread's summary keeps. */
export const SERVE_THREAD_PROFILE_FRAMES = 12;
/** How many frames above a self frame each of its caller chains names: enough to leave Node's internals. */
export const SERVE_THREAD_PROFILE_CALLER_DEPTH = 6;
/** How many of a self frame's heaviest caller chains its summary keeps. */
export const SERVE_THREAD_PROFILE_CALLER_CHAINS = 2;
/** How long the attach events of already-running workers take to arrive after NodeWorker.enable answers. */
const WORKER_ATTACH_SETTLE_MS = 250;

/** The parts of a V8 `Profiler.Profile` the summary reads. */
export interface CpuProfile {
  nodes: Array<{ id: number; callFrame: { functionName: string; url: string; lineNumber: number }; children?: number[] }>;
  samples?: number[];
  timeDeltas?: number[];
}

export interface ProfileFrame {
  function: string;
  module: string;
  line: number;
  ms: number;
  /** A self frame's heaviest caller chains, nearest caller first, each as `function@module:line`. */
  callers?: Array<{ chain: string[]; ms: number }>;
}

export interface ThreadProfileSummary {
  thread: string;
  sampledMs: number;
  idleMs: number;
  busyMs: number;
  self: ProfileFrame[];
  inclusive: ProfileFrame[];
}

/** A frame's module as a repository path where it is one (src/..., dist/..., node_modules/...), else as V8 gave it. */
function moduleOf(url: string): string {
  const path = url.startsWith("file://") ? url.slice("file://".length) : url;
  const anchored = /(?:^|\/)((?:src|dist|node_modules|scripts)\/.*)$/.exec(path);
  return anchored ? anchored[1]! : path.startsWith("/") ? relative("/", path) : path;
}

const PSEUDO_FRAMES = new Set(["(root)", "(program)", "(idle)"]);

/** One thread's profile as busy and idle time plus its heaviest self and inclusive frames. */
export function summarizeCpuProfile(thread: string, profile: CpuProfile, frames = SERVE_THREAD_PROFILE_FRAMES): ThreadProfileSummary {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map<number, number>();
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  const samples = profile.samples ?? [], deltas = profile.timeDeltas ?? [];
  const msOf = new Map<number, number>();
  // V8 stamps each sample with the time since the one before it; the time a sample stands for is the next delta.
  for (let i = 0; i < samples.length; i++) msOf.set(samples[i]!, (msOf.get(samples[i]!) ?? 0) + (deltas[i + 1] ?? 0) / 1000);
  const key = (id: number): string => {
    const frame = nodes.get(id)!.callFrame;
    return `${frame.functionName || "(anonymous)"}\u0000${moduleOf(frame.url)}\u0000${frame.lineNumber + 1}`;
  };
  const self = new Map<string, number>(), inclusive = new Map<string, number>();
  const callers = new Map<string, Map<string, number>>();
  const label = (k: string): string => { const [fn, module, line] = k.split("\u0000"); return `${fn}@${module}:${line}`; };
  let sampledMs = 0, idleMs = 0;
  for (const [id, ms] of msOf) {
    sampledMs += ms;
    if (nodes.get(id)?.callFrame.functionName === "(idle)") { idleMs += ms; continue; }
    self.set(key(id), (self.get(key(id)) ?? 0) + ms);
    const chain: string[] = [];
    for (let cur = parent.get(id); cur !== undefined && chain.length < SERVE_THREAD_PROFILE_CALLER_DEPTH; cur = parent.get(cur)) {
      if (nodes.get(cur)!.callFrame.functionName !== "(root)") chain.push(label(key(cur)));
    }
    const chains = callers.get(key(id)) ?? new Map<string, number>();
    chains.set(chain.join("\u0000"), (chains.get(chain.join("\u0000")) ?? 0) + ms);
    callers.set(key(id), chains);
    const seen = new Set<string>();
    for (let cur: number | undefined = id; cur !== undefined; cur = parent.get(cur)) {
      const k = key(cur);
      if (seen.has(k)) continue;
      seen.add(k);
      inclusive.set(k, (inclusive.get(k) ?? 0) + ms);
    }
  }
  const top = (map: Map<string, number>): ProfileFrame[] => [...map]
    .filter(([k]) => !PSEUDO_FRAMES.has(k.split("\u0000")[0]!))
    .sort((a, b) => b[1] - a[1]).slice(0, frames)
    .map(([k, ms]) => { const [fn, module, line] = k.split("\u0000"); return { function: fn!, module: module!, line: Number(line), ms: Math.round(ms) }; });
  const withCallers = (f: ProfileFrame): ProfileFrame => {
    const chains = [...callers.get(`${f.function}\u0000${f.module}\u0000${f.line}`) ?? []].filter(([chain]) => chain !== "");
    if (chains.length === 0) return f;
    return { ...f, callers: chains.sort((a, b) => b[1] - a[1]).slice(0, SERVE_THREAD_PROFILE_CALLER_CHAINS)
      .map(([chain, ms]) => ({ chain: chain.split("\u0000"), ms: Math.round(ms) })) };
  };
  return { thread, sampledMs: Math.round(sampledMs), idleMs: Math.round(idleMs), busyMs: Math.round(sampledMs - idleMs), self: top(self).map(withCallers), inclusive: top(inclusive) };
}

/** The inspector calls the profiler makes: `node:inspector`'s Session in production, a fake in tests. */
export interface InspectorSessionLike {
  connect(): void;
  disconnect(): void;
  post(method: string, params: Record<string, unknown>, callback: (error: Error | null, result?: unknown) => void): void;
  on(event: string, listener: (message: { params: Record<string, unknown> }) => void): void;
}

export type ThreadProfileOutcome = { ok: true; threads: ThreadProfileSummary[] } | { ok: false; reason: string; threads: ThreadProfileSummary[] };

export interface ProfileOwnThreadsOptions {
  ms?: number;
  frames?: number;
  /** The process's own main thread name in the row (`main` unless the caller names it). */
  mainName?: string;
  session?: () => InspectorSessionLike;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSession = (): InspectorSessionLike => new (process.getBuiltinModule("node:inspector").Session)() as unknown as InspectorSessionLike;

/**
 * Profiles this process's main thread and every worker thread alive when it starts, for `ms`, and summarises each.
 * A worker that will not start or stop its profiler is left out of `threads`; the main thread's failure fails the run.
 */
export async function profileOwnThreads(options: ProfileOwnThreadsOptions = {}): Promise<ThreadProfileOutcome> {
  const ms = options.ms ?? SERVE_THREAD_PROFILE_MS, frames = options.frames ?? SERVE_THREAD_PROFILE_FRAMES;
  const sleep = options.sleep ?? ((wait: number) => new Promise<void>((resolve) => setTimeout(resolve, wait).unref()));
  const threads: ThreadProfileSummary[] = [];
  let session: InspectorSessionLike | undefined;
  try {
    session = (options.session ?? defaultSession)();
    const live = session;
    live.connect();
    const post = (method: string, params: Record<string, unknown> = {}): Promise<unknown> =>
      new Promise((resolve, reject) => live.post(method, params, (error, result) => (error ? reject(error) : resolve(result))));
    let next = 0;
    const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
    const workers: Array<{ sessionId: string; title: string; started: boolean }> = [];
    live.on("NodeWorker.attachedToWorker", ({ params }) => {
      const info = params.workerInfo as { title?: unknown } | undefined;
      workers.push({ sessionId: String(params.sessionId), title: typeof info?.title === "string" ? info.title : "worker", started: false });
    });
    const detached = new Set<string>();
    live.on("NodeWorker.detachedFromWorker", ({ params }) => {
      detached.add(String(params.sessionId));
      const prefix = `${String(params.sessionId)}:`;
      for (const [key, waiting] of pending) {
        if (!key.startsWith(prefix)) continue;
        pending.delete(key);
        waiting.reject(new Error("worker detached"));
      }
    });
    live.on("NodeWorker.receivedMessageFromWorker", ({ params }) => {
      let reply: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        reply = JSON.parse(String(params.message)) as typeof reply;
      } catch (_err) {
        // Carried, not erased: a reply that is not JSON answers no ask; the ask it was meant for fails on its worker's detach.
        return;
      }
      const waiting = reply.id === undefined ? undefined : pending.get(`${String(params.sessionId)}:${reply.id}`);
      if (!waiting) return;
      pending.delete(`${String(params.sessionId)}:${reply.id}`);
      if (reply.error) waiting.reject(new Error(reply.error.message ?? "worker inspector error"));
      else waiting.resolve(reply.result);
    });
    const postWorker = (sessionId: string, method: string, params: Record<string, unknown> = {}): Promise<unknown> => new Promise((resolve, reject) => {
      if (detached.has(sessionId)) return reject(new Error("worker detached"));
      const id = ++next;
      pending.set(`${sessionId}:${id}`, { resolve, reject });
      post("NodeWorker.sendMessageToWorker", { sessionId, message: JSON.stringify({ id, method, params }) }).catch(reject);
    });
    await post("NodeWorker.enable", { waitForDebuggerOnStart: false });
    // The attach events for the workers already running are delivered just after the reply; let them land.
    await sleep(WORKER_ATTACH_SETTLE_MS);
    await post("Profiler.enable");
    await post("Profiler.setSamplingInterval", { interval: SERVE_THREAD_PROFILE_INTERVAL_US });
    await post("Profiler.start");
    for (const worker of workers) {
      try {
        await postWorker(worker.sessionId, "Profiler.enable");
        await postWorker(worker.sessionId, "Profiler.setSamplingInterval", { interval: SERVE_THREAD_PROFILE_INTERVAL_US });
        await postWorker(worker.sessionId, "Profiler.start");
        worker.started = true;
      } catch (_err) {
        // Carried, not erased: a worker that exited as the profile began is absent from `threads`, which names the rest.
      }
    }
    await sleep(ms);
    const main = (await post("Profiler.stop")) as { profile: CpuProfile };
    threads.push(summarizeCpuProfile(options.mainName ?? "main", main.profile, frames));
    for (const worker of workers.filter((w) => w.started)) {
      try {
        const stopped = (await postWorker(worker.sessionId, "Profiler.stop")) as { profile: CpuProfile };
        // A worker's title is "[worker N] <name>"; the row keeps the name serve gave it.
        threads.push(summarizeCpuProfile(worker.title.replace(/^\[worker \d+\]\s*/, ""), stopped.profile, frames));
      } catch (_err) {
        // Carried, not erased: a worker that exited mid-profile is absent from `threads`, which names the rest.
      }
    }
    await post("NodeWorker.disable").catch((_err: unknown) => {
      // Carried, not erased: the profile is already taken; a worker list that will not detach costs nothing here.
    });
    return { ok: true, threads };
  } catch (error) {
    return { ok: false, reason: String((error as Error)?.message ?? error), threads };
  } finally {
    try { session?.disconnect(); } catch (_err) { /* Carried, not erased: a session that never connected has nothing to close. */ }
  }
}

/** The row's fields for one process: `process` names it (generation, read-model) and `threads` lists the busiest first. */
export function threadProfileRow(processName: string, outcome: ThreadProfileOutcome, ms: number): Record<string, unknown> {
  const threads = [...outcome.threads].sort((a, b) => b.busyMs - a.busyMs);
  return { process: processName, ms, ok: outcome.ok, ...(outcome.ok ? {} : { reason: outcome.reason }), threads };
}

/**
 * W1-T17589: answers profile asks for one process: one profile at a time, since an ask while one samples is answered by
 * the row that one writes. `log` receives the serve.thread_profile row once the profile ends.
 */
export function createThreadProfileResponder(processName: string, log: (step: string, extra: Record<string, unknown>) => void,
  profile: (options: ProfileOwnThreadsOptions) => Promise<ThreadProfileOutcome> = profileOwnThreads, ms = SERVE_THREAD_PROFILE_MS): (reason: string) => boolean {
  let running = false;
  return (reason) => {
    if (running) return false;
    running = true;
    void new Promise<ThreadProfileOutcome>((resolve) => resolve(profile({ ms, mainName: "MainThread" })))
      .then((outcome) => log(SERVE_THREAD_PROFILE_STEP, { reason, ...threadProfileRow(processName, outcome, ms) }))
      .catch((error: unknown) => {
        process.stderr.write(`${SERVE_THREAD_PROFILE_STEP}: the ${processName} profile row was not written: ${String((error as Error)?.message ?? error)}\n`);
      })
      .finally(() => { running = false; });
    return true;
  };
}
