import { ChildProcess, execFile, fork, spawn, type ForkOptions, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { deserialize, serialize } from "node:v8";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { clockFromMillisFn, loopAvailableDeadline, type Clock } from "./clock.js";
import { boundChildByLoopTime, execFileLoopBounded, LoopBoundedChildTimeout, type LoopBound } from "./loop-bounded-child.js";

/** The sub-millisecond reading a spawn's loop time is measured with, through the Clock port. */
const monotonicClock = (): Clock => clockFromMillisFn(() => performance.now());

/**
 * W1-T9754 — A SMALL LONG-LIVED PROCESS THAT FORKS ON THE DAEMON'S BEHALF.
 *
 * The synchronous part of a child spawn (the fork copying the parent's page tables) runs on the calling thread and
 * grows with the parent's resident size: measured on this host, p50 2 ms at 50 MB, 87 ms at 587 MB, 161 ms at 1.1 GB.
 * The daemon runs at 1.5-2 GB and awaits hundreds of children a landing pass. The helper is one node process started
 * once, with a small heap: the daemon writes a request line to its stdin, the helper forks, and the answer comes back
 * on its stdout, so the fork costs the helper's size and the daemon's loop pays only a pipe write.
 *
 * Any doubt falls back to a direct spawn and the result names why. A request already written when the helper dies is
 * never re-run: it may have had an effect, so it settles as failed with `helper_died_in_flight`.
 */

export type SpawnVia = "helper" | "direct";

let keepsLoopPriority = false;

/**
 * W1-T18527: run `start`, a synchronous spawn call, so that the child it starts keeps the daemon loop's own priority
 * (daemon-child-priority.ts, the rule and its exceptions). It lives here because the serve supervisor's image carries
 * this file and has no use for that one.
 */
export function atLoopPriority<T>(start: () => T): T {
  const outer = keepsLoopPriority;
  keepsLoopPriority = true;
  try { return start(); }
  finally { keepsLoopPriority = outer; }
}
/** Whether a child started now was asked to keep the loop's priority. */
export const startsAtLoopPriority = (): boolean => keepsLoopPriority;

export interface SpawnRequest {
  file: string;
  args?: readonly string[];
  cwd?: string;
  /** The child's whole environment; absent means this process's own at call time, exactly as a direct spawn. */
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  /** Files in place of pipes, for output too large for the pipe: the child writes `out` (created or emptied) and reads
   *  `in`, or nothing when absent. `input` and stdout's `maxBuffer` do not apply, and the result's `stdout` is empty. */
  files?: { in?: string; out: string };
  timeoutMs?: number;
  killSignal?: NodeJS.Signals;
  /** A child still running this long after the signal at `timeoutMs` is sent SIGKILL. */
  escalateAfterMs?: number;
  maxBuffer?: number;
  /** W1-T17788: once this aborts the child is sent SIGTERM; the request still settles only when the child has exited. */
  stop?: AbortSignal;
}

/** Call `send` once `stop` aborts, or now when it already has. Returns the release for a child that has settled. */
function onStop(stop: AbortSignal | undefined, send: () => void): () => void {
  if (stop?.aborted) send();
  else stop?.addEventListener("abort", send, { once: true });
  return () => stop?.removeEventListener("abort", send);
}

export interface SpawnResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** A spawn that never produced an exit: `ENOENT`, `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`, `helper_died_in_flight`. */
  error?: string;
  /** The child was stopped at its `timeoutMs` budget, even if it trapped the signal and exited 0. */
  timedOut?: boolean;
  via: SpawnVia;
  /** Why a request meant for the helper ran directly. */
  reason?: string;
  /** The time the call held this process's loop before it returned. */
  sync_ms: number;
}

/** Which git command `args` runs, such as `git cat-file`: the one word a row may hold, never an argument. */
export function gitCommandName(args: readonly string[]): string {
  // `-c` and `-C` are git's only options here that take the next argument.
  let at = 0;
  while (at < args.length && args[at]!.startsWith("-")) at += /^-[cC]$/.test(args[at]!) ? 2 : 1;
  return /^[a-z][a-z-]*$/.test(args[at] ?? "") ? `git ${args[at]}` : "git";
}

export interface HelperFork {
  child: ChildProcess;
  via: SpawnVia;
  reason?: string;
  spawnSyncMs: number;
}

export interface SpawnHelper {
  readonly pid: number | undefined;
  /** Undefined while the helper can take a request; otherwise why it cannot. */
  unhealthy(): string | undefined;
  run(request: SpawnRequest): Promise<SpawnResult>;
  /** An IPC child relayed through this process; optional for command-only helper implementations. */
  fork?(module: string, args: readonly string[], options: ForkOptions): HelperFork;
  /** Writes the `spawn.routed` row of a spawn the caller ran directly without asking the helper, naming why. */
  noteDirect(file: string, syncMs: number, reason: string, args?: readonly string[]): void;
  stop(): void;
}

/** W1-T19146: how a helper process ended by itself. `exitCode` and `signal` are both null when it never started. */
export interface SpawnHelperEnd {
  reason: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** The requests it had taken and not answered. */
  inFlight: number;
}

export interface SpawnHelperOptions {
  /** Each routed spawn's row: `spawn.routed` with `via`, its synchronous loop ms, any fallback reason or failure, and a git child's
   *  command as `kind` ({@link gitCommandName}). A start that `caller` names carries it as `asked_by`. */
  log?: (step: string, extra?: Record<string, unknown>) => void;
  /** The helper's old-space ceiling, in MB. Its resident size is what it touches, not this bound. */
  heapMb?: number;
  /** The monotonic reading `sync_ms` is measured with; absent, `performance.now()`. */
  clock?: Clock;
  /** The helper's program; absent, {@link HELPER_SOURCE}. A test seam for a helper that dies or garbles. */
  source?: string;
  /** W1-T19146: called once when the process has ended without {@link SpawnHelper.stop}. */
  onEnd?: (end: SpawnHelperEnd) => void;
  /** W1-T19278: names what asked for a program, or undefined to leave this start's row without a name. Read as the start is
   *  asked for, while the callers are still on the stack. */
  caller?: () => string | undefined;
  /** W1-T18527: the niceness a routed child running `file` starts at; absent or undefined, it keeps the helper's. */
  niceness?: (file: string) => number | undefined;
}

/** The helper's whole program: CommonJS on `node -e`, so it loads nothing from this repository. */
export const HELPER_SOURCE = String.raw`
const cp = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const v8 = require("node:v8");
const rl = require("node:readline").createInterface({ input: process.stdin });
const running = new Map();
const packet = (id, event, extra = {}) => process.stdout.write(JSON.stringify({ id, event, ...extra }) + "\n");
const b64 = (v) => Buffer.isBuffer(v) ? v.toString("base64") : Buffer.from(String(v ?? "")).toString("base64");
const onFiles = (req, answer) => {
  const fds = [];
  const open = (path, flags) => { fds.push(fs.openSync(path, flags)); return fds.at(-1); };
  try {
    const child = cp.spawn(req.file, req.args, { cwd: req.cwd, env: req.env,
      stdio: [req.files.in === undefined ? "ignore" : open(req.files.in, "r"), open(req.files.out, "w"), "pipe"] });
    const said = [];
    child.stderr?.on("data", (chunk) => said.push(chunk));
    child.on("error", (err) => answer(err, "", Buffer.concat(said)));
    child.on("close", (code, signal) => answer({ code: code ?? undefined, signal }, "", Buffer.concat(said)));
    return child;
  } finally { for (const fd of fds) fs.closeSync(fd); }
};
rl.on("line", (line) => {
  let req;
  try { req = JSON.parse(line); } catch (error) {
    return; /* Reason: the parent writes only JSON lines; a line with no id has no request to answer. */
  }
  if (req.stop) return void running.get(req.id)?.kill(req.signal || "SIGTERM");
  if (req.event === "send") {
    const target = running.get(req.id);
    if (target?.connected) target.send(v8.deserialize(Buffer.from(req.message, "base64")), (error) => {
      if (error) packet(req.id, "error", { error: error.message });
    });
    return;
  }
  if (req.event === "fork") {
    try {
      const worker = cp.fork(req.module, req.args, { ...req.options, serialization: "advanced", stdio: ["ignore", "pipe", "pipe", "ipc"] });
      running.set(req.id, worker);
      worker.on("spawn", () => packet(req.id, "spawn", { pid: worker.pid }));
      worker.on("message", (message) => packet(req.id, "message", { message: v8.serialize(message).toString("base64") }));
      worker.stdout.on("data", (chunk) => packet(req.id, "stdout", { data: b64(chunk) }));
      worker.stderr.on("data", (chunk) => packet(req.id, "stderr", { data: b64(chunk) }));
      worker.on("error", (error) => packet(req.id, "error", { error: error.message }));
      worker.on("close", (code, signal) => { running.delete(req.id); packet(req.id, "exit", { code, signal }); });
    } catch (error) { /* Reason: the caller retries a refused fork directly and records this error. */ packet(req.id, "error", { error: error.message }); }
    return;
  }
  let child;
  let timer;
  let timedOut = false;
  const answer = (err, stdout, stderr) => {
    clearTimeout(timer);
    running.delete(req.id);
    process.stdout.write(JSON.stringify({ id: req.id, code: err ? err.code : 0, signal: err ? err.signal ?? null : null,
      timedOut, stdout: b64(stdout), stderr: b64(stderr) }) + "\n");
  };
  try {
    child = req.files ? onFiles(req, answer)
      : cp.execFile(req.file, req.args, { cwd: req.cwd, env: req.env, maxBuffer: req.maxBuffer, encoding: "buffer" }, answer);
  } catch (error) {
    answer(error, "", ""); /* Reason: a spawn that throws settles as that error, as execFile's own does. */
  }
  if (!child) return;
  running.set(req.id, child);
  if (req.niceness !== undefined && child.pid !== undefined) {
    try { if (os.getPriority(child.pid) < req.niceness) os.setPriority(child.pid, req.niceness); } catch { /* Reason: the child has ended, or the host refuses; it runs on as it is. */ }
  }
  if (req.timeoutMs > 0) {
    // This loop is never held, so a plain timer is the budget; the kill is child.kill, which keeps the unread stdout.
    timer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      timedOut = true;
      child.kill(req.killSignal || "SIGTERM");
      if (req.escalateAfterMs > 0) timer = setTimeout(() => child.kill("SIGKILL"), req.escalateAfterMs);
    }, req.timeoutMs);
  }
  child.stdin?.on("error", () => {});
  child.stdin?.end(req.input === undefined ? undefined : Buffer.from(req.input, "base64"));
});
rl.on("close", () => { for (const child of running.values()) child.kill(); process.exit(0); });
`;

const decode = (text: unknown): string => Buffer.from(String(text ?? ""), "base64").toString("utf8");

/** One shape for both paths: execFile's error carries a numeric exit code, or a string code when nothing exited. */
function settled(code: unknown, signal: unknown, stdout: string, stderr: string):
  Pick<SpawnResult, "exitCode" | "signal" | "stdout" | "stderr" | "error"> {
  const out: Pick<SpawnResult, "exitCode" | "signal" | "stdout" | "stderr" | "error"> = {
    exitCode: code === undefined || code === null ? (signal ? null : 0) : typeof code === "number" ? code : null,
    signal: typeof signal === "string" ? signal as NodeJS.Signals : null, stdout, stderr };
  if (typeof code === "string") out.error = code;
  return out;
}

type ChildAnswer = (err: { code?: unknown; signal?: unknown } | null, stdout: unknown, stderr: unknown) => void;

/** A direct child on {@link SpawnRequest.files}: the same few lines as `onFiles` in {@link HELPER_SOURCE}. */
function startOnFiles(request: SpawnRequest, files: NonNullable<SpawnRequest["files"]>, answer: ChildAnswer): ChildProcess {
  const fds: number[] = [];
  const open = (path: string, flags: string): number => { const fd = openSync(path, flags); fds.push(fd); return fd; };
  try {
    const child = spawn(request.file, [...(request.args ?? [])], { cwd: request.cwd, env: request.env,
      stdio: [files.in === undefined ? "ignore" : open(files.in, "r"), open(files.out, "w"), "pipe"] });
    const said: Buffer[] = [];
    child.stderr?.on("data", (chunk: Buffer) => { said.push(chunk); });
    child.on("error", (error) => { answer(error as Error & { code?: unknown }, "", Buffer.concat(said)); });
    child.on("close", (code, signal) => { answer({ code: code ?? undefined, signal }, "", Buffer.concat(said)); });
    return child;
  } finally {
    for (const fd of fds) closeSync(fd); // The child holds its own copies.
  }
}

/** The direct path, the one every fallback takes: a spawn from this process, its fork on this loop. */
export function runDirect(request: SpawnRequest, clock: Clock = monotonicClock(), reason?: string):
  Promise<SpawnResult> {
  const now = clock.now;
  const began = now();
  let syncMs = 0;
  return new Promise((resolve) => {
    let bound: LoopBound | undefined;
    let release = (): void => {};
    const answer: ChildAnswer = (err, stdout, stderr) => {
      bound?.cancel();
      release();
      resolve({ ...settled(err?.code, err?.signal, String(stdout ?? ""), String(stderr ?? "")), via: "direct",
        ...(bound?.timedOut ? { timedOut: true } : {}),
        ...(reason === undefined ? {} : { reason }), sync_ms: syncMs });
    };
    let child: ChildProcess;
    try {
      // No execFile `timeout`: that is a wall-clock timer, which on a held loop destroys a finished child's stdout.
      child = request.files !== undefined ? startOnFiles(request, request.files, answer)
        : execFile(request.file, [...(request.args ?? [])], { cwd: request.cwd, env: request.env,
          maxBuffer: request.maxBuffer, encoding: "utf8" }, answer);
    } catch (error) {
      // Reason: execFile throws on an argument it refuses; that settles as its error code, never as a throw.
      syncMs = now() - began;
      answer(error as Error & { code?: unknown }, "", "");
      return;
    }
    if (request.timeoutMs !== undefined && request.timeoutMs > 0) {
      bound = boundChildByLoopTime(child, request.timeoutMs, { killSignal: request.killSignal, escalateAfterMs: request.escalateAfterMs });
    }
    child.stdin?.on("error", () => { /* Reason: a child that exits before reading its input settles by its exit. */ });
    child.stdin?.end(request.input);
    release = onStop(request.stop, () => { child.kill("SIGTERM"); });
    syncMs = now() - began;
  });
}

type Pending = { resolve: (result: SpawnResult) => void; syncMs: number };

/** Start the helper once; every `run` after that writes one line and awaits one answer. */
export function startSpawnHelper(options: SpawnHelperOptions = {}): SpawnHelper {
  const clock = options.clock ?? monotonicClock();
  const now = clock.now;
  const pending = new Map<number, Pending>();
  const forks = new Map<number, (event: string, answer: Record<string, unknown>) => void>();
  let nextId = 1;
  let dead: string | undefined;
  let stopped = false;
  let inFlight = 0;
  // The one fork this process pays for the helper, at boot while the daemon is still small.
  const child = atLoopPriority(() => spawn(process.execPath, [`--max-old-space-size=${options.heapMb ?? 256}`, "-e",
    options.source ?? HELPER_SOURCE], { stdio: ["pipe", "pipe", "ignore"] }));
  const refs = (): void => {
    const ref = pending.size + forks.size > 0 ? "ref" : "unref";
    child[ref]();
    (child.stdout as unknown as { [k: string]: (() => void) | undefined } | null)?.[ref]?.();
    (child.stdin as unknown as { [k: string]: (() => void) | undefined } | null)?.[ref]?.();
  };
  const die = (why: string): void => {
    dead ??= why;
    inFlight += pending.size + forks.size;
    for (const receive of [...forks.values()]) receive("lost", { error: dead });
    for (const [id, waiting] of pending) {
      pending.delete(id);
      waiting.resolve({ exitCode: null, signal: null, stdout: "", stderr: "", error: "helper_died_in_flight",
        via: "helper", reason: dead, sync_ms: waiting.syncMs });
    }
    refs();
  };
  const ended = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
    if (!stopped) options.onEnd?.({ reason: dead ?? "unknown", exitCode, signal, inFlight });
    stopped = true;
  };
  child.on("error", (error) => {
    die(`helper_error: ${String(error?.message ?? error).slice(0, 120)}`);
    if (child.pid === undefined) ended(null, null);
  });
  child.on("exit", (code, signal) => {
    die(`helper_exited: ${signal ?? code}`);
    ended(code, signal);
  });
  child.stdin?.on("error", (error) => die(`helper_stdin_closed: ${String(error?.message ?? error).slice(0, 120)}`));
  if (child.stdout) {
    createInterface({ input: child.stdout }).on("line", (line) => {
      let answer: { event?: string; id?: number; code?: unknown; signal?: unknown; timedOut?: unknown; stdout?: string; stderr?: string };
      try { answer = JSON.parse(line); } catch (error) {
        // Reason: an unreadable answer means the protocol is lost; every waiting request is failed and named.
        die(`helper_garbled: ${String((error as Error)?.message ?? error).slice(0, 80)}`);
        child.kill(); // Nothing reads its answers any more.
        return;
      }
      if (answer.event) {
        forks.get(Number(answer.id))?.(answer.event, answer as Record<string, unknown>);
        return;
      }
      const waiting = pending.get(Number(answer.id));
      if (!waiting) return;
      pending.delete(Number(answer.id));
      refs();
      waiting.resolve({ ...settled(answer.code, answer.signal, decode(answer.stdout), decode(answer.stderr)),
        ...(answer.timedOut === true ? { timedOut: true } : {}), via: "helper", sync_ms: waiting.syncMs });
    });
  }
  refs();
  function row(file: string, { via, sync_ms, reason, error, timedOut }: Pick<SpawnResult, "via" | "sync_ms" | "reason" | "error" | "timedOut">,
    args: readonly string[] | undefined, by: string | undefined): void {
    try {
      const command = file.split("/").pop();
      options.log?.(SPAWN_ROUTED_STEP, { via, sync_ms: hundredths(sync_ms), command,
        ...(command === "git" && args !== undefined ? { kind: gitCommandName(args) } : {}),
        ...(reason === undefined ? {} : { reason }), ...(error === undefined ? {} : { error }), ...(timedOut === true ? { timed_out: true } : {}),
        ...(by === undefined ? {} : { asked_by: by }) });
    } catch (thrown) {
      void thrown; // Reason: the row is observability; a throwing logger must never cost the spawn's result.
    }
  }
  function routed(result: Promise<SpawnResult>, { file, args }: SpawnRequest, by: string | undefined): Promise<SpawnResult> {
    if (!options.log) return result;
    return result.then((settledResult) => {
      row(file, settledResult, args ?? [], by);
      return settledResult;
    });
  }
  const unhealthy = (): string | undefined =>
    dead ?? (child.pid === undefined ? "helper_not_started" : child.stdin && !child.stdin.destroyed && child.stdin.writable ? undefined : "helper_stdin_closed");
  return {
    pid: child.pid,
    unhealthy,
    run(request) {
      const by = options.caller?.();
      const began = now();
      const why = unhealthy();
      if (why !== undefined) return routed(runDirect(request, clock, why), request, by);
      const id = nextId++;
      const line = JSON.stringify({ id, file: request.file, args: request.args ?? [], cwd: request.cwd,
        env: request.env ?? process.env, files: request.files, timeoutMs: request.timeoutMs, killSignal: request.killSignal,
        escalateAfterMs: request.escalateAfterMs, niceness: options.niceness?.(request.file),
        // JSON has no Infinity: it would arrive as null, which execFile reads as a bound of nothing at all.
        maxBuffer: request.maxBuffer === Infinity ? Number.MAX_SAFE_INTEGER : request.maxBuffer,
        input: request.input === undefined ? undefined : Buffer.from(request.input).toString("base64") });
      return routed(new Promise<SpawnResult>((resolve) => {
        let release = (): void => {};
        const waiting: Pending = { resolve: (result) => { release(); resolve(result); }, syncMs: 0 };
        pending.set(id, waiting);
        refs();
        child.stdin?.write(`${line}\n`);
        release = onStop(request.stop, () => { child.stdin?.write(`${JSON.stringify({ id, stop: true })}\n`); });
        waiting.syncMs = now() - began;
      }), request, by);
    },
    fork(module, args, options) {
      const began = performance.now();
      const proxy = new ChildProcess();
      Object.assign(proxy, { spawnfile: process.execPath, spawnargs: [process.execPath, ...(options.execArgv ?? []), module, ...args] });
      const result: HelperFork = { child: proxy, via: "helper", spawnSyncMs: 0 };
      const id = nextId++;
      let actual: ChildProcess | undefined;
      let acknowledged = false;
      let ended = false;
      let cancelled: NodeJS.Signals | undefined;
      let cancelAckDeadline: (() => void) | undefined;
      const queued: unknown[] = [];
      const write = (value: Record<string, unknown>): void => { child.stdin?.write(`${JSON.stringify({ id, ...value })}\n`); };
      const release = (): void => { cancelAckDeadline?.(); forks.delete(id); refs(); };
      const fallback = (reason: string): void => {
        release();
        if (cancelled) { ended = true; queueMicrotask(() => proxy.emit("exit", null, cancelled)); return; }
        result.via = "direct";
        result.reason = reason;
        const before = performance.now();
        try {
          actual = fork(module, [...args], options);
          for (const event of ["spawn", "message", "error", "exit"] as const) {
            actual.on(event, (...values: unknown[]) => { Object.assign(proxy, { pid: actual?.pid }); proxy.emit(event, ...values); });
          }
          Object.assign(proxy, { pid: actual.pid });
          for (const message of queued) actual.send(message as Parameters<ChildProcess["send"]>[0]);
        } catch (error) {
          // Reason: a refused direct fork has no exit event; the oracle settles its slice from this error.
          queueMicrotask(() => proxy.emit("error", error));
        }
        result.spawnSyncMs += performance.now() - before;
      };
      proxy.send = ((message: unknown) => {
        if (actual) return actual.send(message as Parameters<ChildProcess["send"]>[0]);
        if (ended || cancelled) return false;
        if (acknowledged) write({ event: "send", message: serialize(message).toString("base64") });
        else queued.push(message);
        return true;
      }) as ChildProcess["send"];
      proxy.kill = ((signal: NodeJS.Signals = "SIGTERM") => {
        cancelled = signal;
        if (actual) return actual.kill(signal);
        write({ stop: true, signal });
        return true;
      }) as ChildProcess["kill"];
      forks.set(id, (event, answer) => {
        if (ended) return;
        if (event === "spawn") {
          acknowledged = true;
          cancelAckDeadline?.();
          Object.assign(proxy, { pid: Number(answer.pid) });
          proxy.emit("spawn");
          if (cancelled) proxy.kill(cancelled);
          else for (const message of queued) proxy.send(message as Parameters<ChildProcess["send"]>[0]);
          queued.length = 0;
        } else if (event === "message") proxy.emit("message", deserialize(Buffer.from(String(answer.message), "base64")));
        else if (event === "stdout" || event === "stderr") process[event].write(Buffer.from(String(answer.data), "base64"));
        else if (event === "exit") {
          ended = true;
          release();
          proxy.emit("exit", answer.code, answer.signal);
        } else if (event === "error" || event === "lost") {
          const reason = `helper_fork_failed: ${String(answer.error)}`;
          if (!acknowledged) { fallback(reason); return; }
          ended = true;
          release();
          // The helper's channel is gone; end the read-only slice, never leave it waiting for a message.
          if (event === "lost" && proxy.pid) {
            try { process.kill(proxy.pid); } catch (error) { /* Reason: the helper is lost; retain the failed cleanup beside its cause. */ result.reason = `${reason}; child_kill: ${String(error)}`; }
          }
          proxy.emit("error", new Error(reason));
          proxy.emit("exit", null, null);
        }
      });
      const why = unhealthy();
      if (why) queueMicrotask(() => fallback(why));
      else {
        refs();
        // Let a queued acknowledgment arrive after a held loop; bound an unresponsive helper on a free loop.
        cancelAckDeadline = loopAvailableDeadline(clock, 5_000, () => {
          write({ stop: true }); fallback("helper_fork_ack_timeout");
        });
        write({ event: "fork", module, args, options: { execArgv: options.execArgv, cwd: options.cwd, env: options.env ?? process.env } });
      }
      result.spawnSyncMs += performance.now() - began;
      return result;
    },
    noteDirect: (file, syncMs, reason, args) => row(file, { via: "direct", sync_ms: syncMs, reason }, args, options.caller?.()),
    stop() {
      stopped = true;
      die("helper_stopped");
      child.stdin?.end();
      child.kill();
    },
  };
}

export const SPAWN_ROUTED_STEP = "spawn.routed";
const hundredths = (ms: number): number => Math.round(ms * 100) / 100;

type RowLog = (step: string, extra?: Record<string, unknown>) => void;
/** The notes of routed-spawn windows: a boot over one of these is already windowed and is not summarized again. */
const windowedLogs = new WeakSet<RowLog>();
export function createRoutedSpawnWindow(log: RowLog, seams: {
  clock?: Clock;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
} = {}): { note: RowLog; flush(): void; stop(): void } {
  const { now } = seams.clock ?? monotonicClock();
  let since = now();
  let calls = 0, helper = 0, direct = 0, syncMs = 0, maxSyncMs = 0;
  let commands: Record<string, number> = Object.create(null);
  let reasons: Record<string, number> = Object.create(null);
  let stopped = false;
  const count = (counts: Record<string, number>, value: unknown): void => {
    const name = String(value);
    const key = Object.hasOwn(counts, name) || Object.keys(counts).filter((key) => key !== "other").length < 16 ? name : "other";
    counts[key] = (counts[key] ?? 0) + 1;
  };
  const flush = (): void => {
    const end = now();
    const row = { calls, helper, direct, sync_ms: syncMs, sync_ms_max: maxSyncMs, window_ms: end - since, commands, reasons };
    calls = helper = direct = syncMs = maxSyncMs = 0;
    commands = Object.create(null);
    reasons = Object.create(null);
    since = end;
    if (row.calls === 0) return;
    try { log(SPAWN_ROUTED_STEP, row); } catch (error) {
      void error; // Observability must not fail a spawn or retain an already flushed window.
    }
  };
  const timer = (seams.setInterval ?? setInterval)(flush, 60_000);
  timer.unref();
  const note = (step: string, extra?: Record<string, unknown>): void => {
    if (step !== SPAWN_ROUTED_STEP) return log(step, extra);
    if (stopped) return;
    calls++;
    if (extra?.via === "helper") helper++;
    if (extra?.via === "direct") direct++;
    const ms = Number(extra?.sync_ms ?? 0);
    syncMs += ms;
    maxSyncMs = Math.max(maxSyncMs, ms);
    count(commands, extra?.command);
    if (extra?.reason !== undefined) count(reasons, extra.reason);
  };
  windowedLogs.add(note);
  return {
    note,
    flush,
    stop() {
      if (stopped) return;
      stopped = true;
      (seams.clearInterval ?? clearInterval)(timer);
      flush();
    },
  };
}

/** One kind of start in a summary row: command, git command, what asked, how many, and their loop ms, summed and longest. */
type StartGroup = [command: string, kind: string | null, askedBy: string | null, starts: number, syncMs: number, maxSyncMs: number];

/** How often the ordinary starts of a process are written down. */
export const SPAWN_SUMMARY_MS = 60_000;

/**
 * W1-T19727 — one `spawn.routed` row a minute for the ordinary starts, in place of one row for each. INVARIANT
 * an-unusual-start-keeps-its-own-row: a start that ran directly, gave a reason, never started, was stopped at its budget or lost
 * its answer is written at once, as before. A summary row counts starts through the helper only, so with the rows of the direct
 * ones it still says that every start came through this one door. A process that is killed loses its last minute of them.
 */
export function summarizeRoutedStarts(log: RowLog, everyMs: number = SPAWN_SUMMARY_MS, clock: Clock = monotonicClock()): { log: RowLog; flush(): void } {
  let groups = new Map<string, StartGroup>();
  let since = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = (): void => {
    clearTimeout(timer);
    timer = undefined;
    if (groups.size === 0) return;
    const by = [...groups.values()].sort((a, b) => b[3] - a[3]).map((group): StartGroup => [group[0], group[1], group[2], group[3], hundredths(group[4]), group[5]]);
    groups = new Map();
    try {
      log(SPAWN_ROUTED_STEP, { via: "helper", starts: by.reduce((n, group) => n + group[3], 0), window_ms: Math.round(clock.now() - since),
        sync_ms: hundredths(by.reduce((ms, group) => ms + group[4], 0)), by });
    } catch (error) {
      void error; // Reason: the row is observability; a throwing logger must never cost the process its timer or its stop.
    }
  };
  return {
    flush,
    log: (step, extra) => {
      if (step !== SPAWN_ROUTED_STEP || extra === undefined || extra.via !== "helper" || extra.reason !== undefined ||
        extra.error !== undefined || extra.timed_out !== undefined) return log(step, extra);
      const command = String(extra.command), kind = extra.kind === undefined ? null : String(extra.kind);
      const askedBy = extra.asked_by === undefined ? null : String(extra.asked_by), ms = Number(extra.sync_ms);
      const key = JSON.stringify([command, kind, askedBy]);
      const group = groups.get(key) ?? [command, kind, askedBy, 0, 0, 0];
      group[3] += 1;
      group[4] += ms;
      group[5] = Math.max(group[5], ms);
      groups.set(key, group);
      if (timer !== undefined) return;
      since = clock.now();
      timer = setTimeout(flush, everyMs);
      timer.unref();
    },
  };
}

/**
 * The starts that a `spawn.routed` row stands for, each in the form of a row of its own, so a count reads old and new rows
 * alike. A group's sum and longest time are exact; the times between are its average. Any other row stands for itself.
 */
export function routedStarts(row: Record<string, unknown>): Record<string, unknown>[] {
  if (row.step !== SPAWN_ROUTED_STEP || !Array.isArray(row.by)) return [row];
  const { by, starts: _starts, window_ms: _windowMs, ...shared } = row;
  return (by as StartGroup[]).flatMap(([command, kind, askedBy, starts, syncMs, maxSyncMs]) => Array.from({ length: starts }, (_, i) => ({ ...shared,
    command, ...(kind === null ? {} : { kind }), ...(askedBy === null ? {} : { asked_by: askedBy }),
    sync_ms: i === 0 ? maxSyncMs : hundredths((syncMs - maxSyncMs) / (starts - 1)) })));
}

/** A helper that lived this long was healthy: the next one starts at once. */
const HEALTHY_LIFETIME_MS = 60_000;
const FIRST_RESTART_WAIT_MS = 1_000;
const LONGEST_RESTART_WAIT_MS = 10 * 60_000;

/**
 * W1-T19146 — a helper that is started again when its process has ended. INVARIANT a-lost-request-is-never-re-run: the
 * requests the old process had taken settle as failed, and the new one never sees them.
 *
 * The first request after the end runs directly, as every request did for the rest of the daemon's life, and then the
 * next helper starts. After a helper that ended within {@link HEALTHY_LIFETIME_MS} requests stay direct for a wait
 * that doubles with each such end. One `<step>_ended` row names each end, one `<step>` row each new start.
 */
export function keepSpawnHelper(
  step: string,
  options: SpawnHelperOptions,
  start: (options: SpawnHelperOptions) => SpawnHelper = startSpawnHelper,
): SpawnHelper {
  const { now } = options.clock ?? monotonicClock();
  const log = (name: string, extra: Record<string, unknown>): void => {
    try { options.log?.(name, extra); } catch (error) {
      void error; // Reason: the row is observability; a throwing logger must never cost a spawn.
    }
  };
  let startedAt = now();
  let quickEnds = 0;
  let restarts = 0;
  let stopped = false;
  /** When the next helper may start; undefined while this one's process has not ended. */
  let restartAt: number | undefined;
  const begin = (): SpawnHelper => {
    startedAt = now();
    restartAt = undefined;
    return start({ ...options, onEnd: (end) => { wait(end); } });
  };
  function wait(end: SpawnHelperEnd): void {
    const lifetimeMs = now() - startedAt;
    quickEnds = lifetimeMs < HEALTHY_LIFETIME_MS ? quickEnds + 1 : 0;
    const waitMs = quickEnds === 0 ? 0 : Math.min(FIRST_RESTART_WAIT_MS * 2 ** (quickEnds - 1), LONGEST_RESTART_WAIT_MS);
    restartAt = now() + waitMs;
    log(`${step}_ended`, { reason: end.reason, exit_code: end.exitCode, signal: end.signal, in_flight: end.inFlight,
      lifetime_ms: Math.round(lifetimeMs), quick_ends: quickEnds, restart_wait_ms: waitMs });
  }
  let current = begin();
  function startAgain(): void {
    if (stopped || restartAt === undefined || now() < restartAt) return;
    restarts++;
    try {
      current = begin();
      log(step, { started: true, pid: current.pid, restarts });
    } catch (error) {
      // Reason: a helper that cannot start costs no spawn; it counts as one that ended at once.
      wait({ reason: `start_failed: ${String((error as Error)?.message ?? error).slice(0, 120)}`, exitCode: null, signal: null, inFlight: 0 });
    }
  }
  return {
    get pid() { return current.pid; },
    unhealthy: () => current.unhealthy(),
    run(request) {
      const answer = current.run(request);
      startAgain();
      return answer;
    },
    noteDirect(file, syncMs, reason, args) {
      current.noteDirect(file, syncMs, reason, args);
      startAgain();
    },
    stop() {
      stopped = true;
      current.stop();
    },
  };
}

let installed: SpawnHelper | undefined;

/** The daemon's one helper, installed at boot (W1-T9754); a caller that awaits a child routes through it. */
export function installSpawnHelper(helper: SpawnHelper | undefined): void {
  installed = helper;
}

/** The helper {@link installSpawnHelper} holds, if any. */
export function installedSpawnHelper(): SpawnHelper | undefined {
  return installed;
}

/** The summaries a process still holds when it ends. One hook serves them all, so a boot adds no exit listener of its own. */
const summariesAtExit = new Set<() => void>();
process.once("exit", () => { for (const flush of summariesAtExit) flush(); });

/** W1-T9754: the environment switch for the spawn helper. W1-T13437: on unless set to exactly "off" (operator ruling). */
export const SPAWN_HELPER_SWITCH = "RMD_SPAWN_HELPER";

/**
 * W1-T13664 — the one boot routine the daemon and serve share: starts a helper while this process is still small and
 * installs it, unless the switch is exactly "off". One `<step>` row either way (`started`, and the reason when not); a
 * start that throws leaves the direct path with that named row. {@link keepSpawnHelper} starts it again, and
 * {@link summarizeRoutedStarts} writes daemon starts down once a minute; serve supplies its own window. Returns the installed helper.
 */
export function bootSpawnHelper(
  log: (step: string, extra?: Record<string, unknown>) => void,
  env: NodeJS.ProcessEnv,
  step: string,
  start: (options: SpawnHelperOptions) => SpawnHelper = startSpawnHelper,
): SpawnHelper | undefined {
  const switchValue = env[SPAWN_HELPER_SWITCH] ?? "unset";
  const helperRow = { switch: SPAWN_HELPER_SWITCH, value: switchValue };
  if (switchValue === "off") {
    log(step, { started: false, reason: "switch_off", ...helperRow });
    return undefined;
  }
  try {
    installedSpawnHelper()?.stop();
    const summary = windowedLogs.has(log) ? { log, flush: () => {} } : summarizeRoutedStarts(log);
    const helper = keepSpawnHelper(step, { log: summary.log }, start);
    const stop = helper.stop;
    summariesAtExit.add(summary.flush);
    helper.stop = () => {
      stop();
      summariesAtExit.delete(summary.flush);
      summary.flush();
    };
    installSpawnHelper(helper);
    log(step, { started: true, pid: helper.pid, ...helperRow });
    return helper;
  } catch (error) {
    // Reason: a helper that cannot start costs no spawn; the boot continues on the direct path, named here.
    installSpawnHelper(undefined);
    log(step, { started: false,
      reason: `start_failed: ${String((error as Error)?.message ?? error).slice(0, 120)}`, ...helperRow });
    return undefined;
  }
}

/** Stops the helper {@link bootSpawnHelper} returned, and uninstalls it only if it is still the installed one. */
export function stopBootedSpawnHelper(helper: SpawnHelper | undefined): void {
  if (helper === undefined) return;
  if (installed === helper) installed = undefined;
  helper.stop();
}

/** Through the installed helper while it is healthy; otherwise a direct spawn whose result names why. */
export function runRouted(request: SpawnRequest): Promise<SpawnResult> {
  return installed ? installed.run(request) : runDirect(request, undefined, "helper_not_installed");
}

/** `input` is the child's whole stdin, carried as {@link SpawnRequest.input} (W1-T13434); `stop` is {@link SpawnRequest.stop}. */
export type ExecFileRoutedOptions = ExecFileOptionsWithStringEncoding & { escalateAfterMs?: number; input?: string; stop?: AbortSignal };

const ROUTABLE_OPTIONS = new Set(["cwd", "env", "encoding", "maxBuffer", "timeout", "killSignal", "escalateAfterMs", "input", "stop"]);

/** Why an execFile call's options cannot be carried over the helper's pipe; undefined when they can. */
function unroutable(options: ExecFileRoutedOptions): string | undefined {
  const extra = Object.entries(options).filter(([key, value]) => value !== undefined && !ROUTABLE_OPTIONS.has(key));
  if (extra.length > 0) return `unsupported_option: ${extra.map(([key]) => key).join(",")}`;
  if (options.encoding !== undefined && options.encoding !== "utf8" && options.encoding !== "utf-8") return "unsupported_encoding";
  if (typeof options.killSignal === "number") return "numeric_kill_signal";
  return undefined;
}

/** W1-T13434 — the installed helper, and why a call with `options` would not go through it now (undefined: it would). */
export function spawnRoute(options: ExecFileRoutedOptions): { helper: SpawnHelper | undefined; why: string | undefined } {
  const helper = installed;
  return { helper, why: helper === undefined ? "helper_not_installed" : helper.unhealthy() ?? unroutable(options) };
}

/** The direct fallback: `execFileLoopBounded`, with any `input` written to the child's stdin as runDirect does. */
function loopBoundedDirect(file: string, args: readonly string[], { input, stop, ...options }: ExecFileRoutedOptions):
  Promise<{ stdout: string; stderr: string }> {
  const command = execFileLoopBounded(file, args, options);
  if (input !== undefined) {
    command.child.stdin?.on("error", () => { /* Reason: a child that exits before reading its input settles by its exit. */ });
    command.child.stdin?.end(input);
  }
  if (stop === undefined) return command;
  return command.finally(onStop(stop, () => { command.child.kill("SIGTERM"); }));
}

/** What a failed routed spawn rejects with: `execFile`'s own shape (`code`, `signal`, `stdout`, `stderr`), or the
 *  named {@link LoopBoundedChildTimeout} for a child stopped at its budget. */
function failure(file: string, args: readonly string[], result: SpawnResult, options: ExecFileRoutedOptions): Error {
  const label = [file, ...args].join(" ");
  if (result.timedOut) {
    const sent = typeof options.killSignal === "string" ? options.killSignal : "SIGTERM";
    return new LoopBoundedChildTimeout(label, options.timeout ?? 0,
      { signal: result.signal ?? sent, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr });
  }
  if (result.error === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    // execFile's own overflow error: a RangeError naming the stream; the larger-than-budget stream is the one.
    const stream = options.maxBuffer !== undefined && Buffer.byteLength(result.stderr) >= options.maxBuffer ? "stderr" : "stdout";
    return Object.assign(new RangeError(`${stream} maxBuffer length exceeded`), { code: result.error, signal: result.signal,
      killed: true, cmd: label, stdout: result.stdout, stderr: result.stderr });
  }
  const error = new Error(result.error !== undefined && result.exitCode === null && result.signal === null
    ? `spawn ${file} ${result.error}` : `Command failed: ${label}\n${result.stderr}`);
  return Object.assign(error, { code: result.error ?? result.exitCode, signal: result.signal, killed: result.signal !== null,
    cmd: label, stdout: result.stdout, stderr: result.stderr });
}

/**
 * The awaited-child seam the landing, the git leaves and the gh transport call (W1-T9754): `execFileLoopBounded`'s
 * contract (resolves `{stdout, stderr}`, rejects like `execFile`, a child stopped at its budget rejects with
 * {@link LoopBoundedChildTimeout}), through the installed spawn helper while it is healthy. With no helper installed it
 * IS `execFileLoopBounded`. Any doubt (options the pipe cannot carry, an unhealthy helper) runs the spawn directly, and
 * the `spawn.routed` row names why. A caller that reads `.child` does not use this seam.
 */
export function execFileRouted(file: string, args: readonly string[], options: ExecFileRoutedOptions):
  Promise<{ stdout: string; stderr: string }> {
  const helper = installed;
  if (helper === undefined) return loopBoundedDirect(file, args, options);
  const why = unroutable(options);
  if (why !== undefined) {
    const began = performance.now();
    const direct = loopBoundedDirect(file, args, options);
    helper.noteDirect(file, performance.now() - began, why, args);
    return direct;
  }
  return helper.run({ file, args, cwd: options.cwd === undefined ? undefined : String(options.cwd), env: options.env,
    timeoutMs: options.timeout, killSignal: typeof options.killSignal === "string" ? options.killSignal : undefined,
    escalateAfterMs: options.escalateAfterMs, maxBuffer: options.maxBuffer, input: options.input, stop: options.stop }).then((result) => {
    if (result.exitCode === 0 && result.error === undefined && !result.timedOut) return { stdout: result.stdout, stderr: result.stderr };
    throw failure(file, args, result, options);
  });
}

/** How {@link routedAnswer} names and bounds one call. */
export interface RoutedAnswerBounds {
  /** What a stopped call is named as, such as `git fetch`. */
  what: string;
  timeoutMs: number;
  /** How long a program that ignores SIGTERM may linger before SIGKILL. */
  graceMs: number;
}

/**
 * One program as an exit answer that never rejects, through {@link execFileRouted}. Exit N is N. A program stopped at its
 * bound is 1 with stderr naming the bound. One ended by a signal, one that never started, and one whose answer was lost
 * with the helper are 1 with stderr naming why, so none reads as an answer the program gave.
 */
export async function routedAnswer(file: string, args: readonly string[], bounds: RoutedAnswerBounds):
  Promise<{ status: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileRouted(file, args,
      { encoding: "utf8", maxBuffer: 1 << 26, timeout: bounds.timeoutMs, escalateAfterMs: bounds.graceMs });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const failed = error as Error & { code?: unknown; stdout?: string; stderr?: string };
    const stdout = failed.stdout ?? "";
    const stderr = failed.stderr ?? "";
    if (error instanceof LoopBoundedChildTimeout) {
      const said = stderr.trim() ? ` ${file.split("/").pop()} said: ${stderr.trim()}` : "";
      return { status: 1, stdout, stderr: `${bounds.what} timed out after ${bounds.timeoutMs}ms and was killed.${said}` };
    }
    return { status: typeof failed.code === "number" ? failed.code : 1, stdout, stderr: stderr || failed.message };
  }
}
