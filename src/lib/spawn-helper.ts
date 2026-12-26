import { execFile, spawn, type ChildProcess, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { clockFromMillisFn, systemClock, type Clock } from "./clock.js";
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

/**
 * W1-T14006 — per-call telemetry nothing decides on is one summary ledger row per tick or per run; each call's own
 * line goes to `<stateDir>/telemetry/<name>.<UTC day>.ndjson`, a path no ledger reader opens.
 */
export const TELEMETRY_DETAIL_DIR = "telemetry";
/** BACKSTOP: one side file's append bound, twice the largest per-day ledger bytes measured for these steps on
 *  2026-12-26 (`spawn.routed`, 41 MB a day over 7 days), so a healthy day stays under half of it. */
export const TELEMETRY_DETAIL_DAY_BOUND_BYTES = 82_000_000;

/** Appends `records` to the day's side file and names it (relative to `stateDir`). Past `boundBytes` none are written
 *  and `detail_dropped` counts them. A filesystem failure throws. */
export function appendTelemetryDetail(stateDir: string, name: string, records: readonly object[], atIso: string,
  boundBytes: number = TELEMETRY_DETAIL_DAY_BOUND_BYTES): { detail_file: string; detail_dropped?: number } {
  const detail_file = join(TELEMETRY_DETAIL_DIR, `${name}.${atIso.slice(0, 10)}.ndjson`);
  const path = join(stateDir, detail_file);
  const text = records.map((record) => `${JSON.stringify(record)}\n`).join("");
  if (Buffer.byteLength(text) > boundBytes) return { detail_file, detail_dropped: records.length };
  mkdirSync(dirname(path), { recursive: true });
  // One descriptor for the size read and the append, so both are of the same file.
  const fd = openSync(path, "a");
  try {
    if (fstatSync(fd).size + Buffer.byteLength(text) > boundBytes) return { detail_file, detail_dropped: records.length };
    appendFileSync(fd, text);
    return { detail_file };
  } finally {
    closeSync(fd);
  }
}

/** {@link appendTelemetryDetail} for a writer whose summary row must be written either way: a failure is named on
 *  the row as `detail_error` rather than thrown. */
export function tryAppendTelemetryDetail(stateDir: string, name: string, records: readonly object[], atIso: string):
  { detail_file: string | null; detail_dropped?: number; detail_error?: string } {
  try {
    return appendTelemetryDetail(stateDir, name, records, atIso);
  } catch (error) {
    // Reason: the detail is observability; the row says it was lost and why, and no caller pays for it.
    return { detail_file: null, detail_dropped: records.length,
      detail_error: String((error as Error)?.message ?? error).slice(0, 120) };
  }
}

export const SPAWN_ROUTED_SUMMARY_STEP = "spawn.routed_summary";
/** PRIMARY CONTROL: the detail lines held between two ticks; the counts stay exact past it. */
const SPAWN_ROUTED_PENDING_MAX = 100_000;

type RoutedCall = { via: SpawnVia; sync_ms: number; command: string | undefined; reason?: string };
type RoutedGroup = { via: SpawnVia; command: string | undefined; count: number; sync_ms_sum: number; sync_ms_max: number };

const routedGroups = new Map<string, RoutedGroup>();
let routedDetail: Array<RoutedCall & { ts: string }> = [];
let routedDropped = 0;
let summarizingRouted = false;

/** W1-T14006: on while a caller runs {@link flushSpawnRoutedSummary} on its tick: each helper call is then tallied for
 *  that summary, and only a call carrying a `reason` also writes its own `spawn.routed` row. */
export function summarizeRoutedSpawns(on: boolean): void {
  summarizingRouted = on;
}

const twoPlaces = (value: number): number => Math.round(value * 100) / 100;

function tallyRouted(call: RoutedCall): void {
  const key = `${call.via}\u0000${call.command}`;
  let group = routedGroups.get(key);
  if (!group) {
    group = { via: call.via, command: call.command, count: 0, sync_ms_sum: 0, sync_ms_max: 0 };
    routedGroups.set(key, group);
  }
  group.count++;
  group.sync_ms_sum = twoPlaces(group.sync_ms_sum + call.sync_ms);
  group.sync_ms_max = Math.max(group.sync_ms_max, call.sync_ms);
  if (routedDetail.length < SPAWN_ROUTED_PENDING_MAX) routedDetail.push({ ts: systemClock.iso(), ...call });
  else routedDropped++;
}

/**
 * W1-T14006: writes the one `spawn.routed_summary` row of the calls tallied since the previous flush and appends
 * their lines to the side file. With no state directory the detail has nowhere to go, so each call is logged as its
 * own `spawn.routed` row instead. A call carrying a `reason` already wrote that row. Never throws.
 */
export function flushSpawnRoutedSummary(log: (step: string, extra?: Record<string, unknown>) => void,
  stateDir: string | undefined, clock: Pick<Clock, "iso"> = systemClock): void {
  if (routedGroups.size === 0) return;
  const groups = [...routedGroups.values()];
  const detail = routedDetail;
  const dropped = routedDropped;
  routedGroups.clear();
  routedDetail = [];
  routedDropped = 0;
  try {
    if (stateDir === undefined) {
      for (const { via, sync_ms, command, reason } of detail) if (reason === undefined) log("spawn.routed", { via, sync_ms, command });
      return;
    }
    const written = tryAppendTelemetryDetail(stateDir, "spawn-routed", detail, clock.iso());
    const lost = dropped + (written.detail_dropped ?? 0);
    log(SPAWN_ROUTED_SUMMARY_STEP, {
      calls: groups.reduce((n, group) => n + group.count, 0),
      with_reason: detail.filter((call) => call.reason !== undefined).length,
      sync_ms_sum: twoPlaces(groups.reduce((n, group) => n + group.sync_ms_sum, 0)),
      sync_ms_max: groups.reduce((max, group) => Math.max(max, group.sync_ms_max), 0),
      by_via_command: groups,
      ...written,
      ...(lost > 0 ? { detail_dropped: lost } : {}),
    });
  } catch (error) {
    void error; // Reason: the row is observability; a throwing logger must never cost the tick.
  }
}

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
  timeoutMs?: number;
  killSignal?: NodeJS.Signals;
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

export interface SpawnHelper {
  readonly pid: number | undefined;
  /** Undefined while the helper can take a request; otherwise why it cannot. */
  unhealthy(): string | undefined;
  run(request: SpawnRequest): Promise<SpawnResult>;
  /** Writes the `spawn.routed` row of a spawn the caller ran directly without asking the helper, naming why. */
  noteDirect(file: string, syncMs: number, reason: string): void;
  stop(): void;
}

export interface SpawnHelperOptions {
  /** Each routed spawn's row: `spawn.routed` with `via`, its synchronous loop ms and any fallback reason. With
   *  {@link summarizeRoutedSpawns} on, only the rows carrying a reason. */
  log?: (step: string, extra?: Record<string, unknown>) => void;
  /** The helper's old-space ceiling, in MB. Its resident size is what it touches, not this bound. */
  heapMb?: number;
  /** The monotonic reading `sync_ms` is measured with; absent, `performance.now()`. */
  clock?: Clock;
  /** The helper's program; absent, {@link HELPER_SOURCE}. A test seam for a helper that dies or garbles. */
  source?: string;
  /** W1-T18527: the niceness a routed child running `file` starts at; absent or undefined, it keeps the helper's. */
  niceness?: (file: string) => number | undefined;
}

/** The helper's whole program: CommonJS on `node -e`, so it loads nothing from this repository. */
export const HELPER_SOURCE = String.raw`
const cp = require("node:child_process");
const os = require("node:os");
const rl = require("node:readline").createInterface({ input: process.stdin });
const running = new Map();
const b64 = (v) => Buffer.isBuffer(v) ? v.toString("base64") : Buffer.from(String(v ?? "")).toString("base64");
rl.on("line", (line) => {
  let req;
  try { req = JSON.parse(line); } catch (error) {
    return; /* Reason: the parent writes only JSON lines; a line with no id has no request to answer. */
  }
  if (req.stop) return void running.get(req.id)?.kill("SIGTERM");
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
    child = cp.execFile(req.file, req.args, { cwd: req.cwd, env: req.env, maxBuffer: req.maxBuffer, encoding: "buffer" }, answer);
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
    }, req.timeoutMs);
  }
  child.stdin?.on("error", () => {});
  child.stdin?.end(req.input === undefined ? undefined : Buffer.from(req.input, "base64"));
});
rl.on("close", () => process.exit(0));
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

/** The direct path, the one every fallback takes: a spawn from this process, its fork on this loop. */
export function runDirect(request: SpawnRequest, clock: Clock = monotonicClock(), reason?: string):
  Promise<SpawnResult> {
  const now = clock.now;
  const began = now();
  let syncMs = 0;
  return new Promise((resolve) => {
    let bound: LoopBound | undefined;
    let release = (): void => {};
    const answer = (err: (Error & { code?: unknown; signal?: unknown }) | null, stdout: unknown, stderr: unknown): void => {
      bound?.cancel();
      release();
      resolve({ ...settled(err?.code, err?.signal, String(stdout ?? ""), String(stderr ?? "")), via: "direct",
        ...(bound?.timedOut ? { timedOut: true } : {}),
        ...(reason === undefined ? {} : { reason }), sync_ms: syncMs });
    };
    let child: ChildProcess;
    try {
      // No execFile `timeout`: that is a wall-clock timer, which on a held loop destroys a finished child's stdout.
      child = execFile(request.file, [...(request.args ?? [])], { cwd: request.cwd, env: request.env,
        maxBuffer: request.maxBuffer, encoding: "utf8" }, answer);
    } catch (error) {
      // Reason: execFile throws on an argument it refuses; that settles as its error code, never as a throw.
      syncMs = now() - began;
      answer(error as Error & { code?: unknown }, "", "");
      return;
    }
    if (request.timeoutMs !== undefined && request.timeoutMs > 0) {
      bound = boundChildByLoopTime(child, request.timeoutMs, { killSignal: request.killSignal });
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
  let nextId = 1;
  let dead: string | undefined;
  // The one fork this process pays for the helper, at boot while the daemon is still small.
  const child = atLoopPriority(() => spawn(process.execPath, [`--max-old-space-size=${options.heapMb ?? 256}`, "-e",
    options.source ?? HELPER_SOURCE], { stdio: ["pipe", "pipe", "ignore"] }));
  const refs = (): void => {
    const ref = pending.size > 0 ? "ref" : "unref";
    child[ref]();
    (child.stdout as unknown as { [k: string]: (() => void) | undefined } | null)?.[ref]?.();
    (child.stdin as unknown as { [k: string]: (() => void) | undefined } | null)?.[ref]?.();
  };
  const die = (why: string): void => {
    dead ??= why;
    for (const [id, waiting] of pending) {
      pending.delete(id);
      waiting.resolve({ exitCode: null, signal: null, stdout: "", stderr: "", error: "helper_died_in_flight",
        via: "helper", reason: dead, sync_ms: waiting.syncMs });
    }
    refs();
  };
  child.on("error", (error) => die(`helper_error: ${String(error?.message ?? error).slice(0, 120)}`));
  child.on("exit", (code, signal) => die(`helper_exited: ${signal ?? code}`));
  child.stdin?.on("error", (error) => die(`helper_stdin_closed: ${String(error?.message ?? error).slice(0, 120)}`));
  if (child.stdout) {
    createInterface({ input: child.stdout }).on("line", (line) => {
      let answer: { id?: number; code?: unknown; signal?: unknown; timedOut?: unknown; stdout?: string; stderr?: string };
      try { answer = JSON.parse(line); } catch (error) {
        // Reason: an unreadable answer means the protocol is lost; every waiting request is failed and named.
        die(`helper_garbled: ${String((error as Error)?.message ?? error).slice(0, 80)}`);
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
  function row(file: string, via: SpawnVia, syncMs: number, reason: string | undefined): void {
    try {
      if (!options.log) return;
      const call = { via, sync_ms: twoPlaces(syncMs), command: file.split("/").pop(),
        ...(reason === undefined ? {} : { reason }) };
      if (summarizingRouted) tallyRouted(call);
      if (!summarizingRouted || reason !== undefined) options.log("spawn.routed", call);
    } catch (error) {
      void error; // Reason: the row is observability; a throwing logger must never cost the spawn's result.
    }
  }
  function routed(result: Promise<SpawnResult>, file: string): Promise<SpawnResult> {
    if (!options.log) return result;
    return result.then((settledResult) => {
      row(file, settledResult.via, settledResult.sync_ms, settledResult.reason);
      return settledResult;
    });
  }
  const unhealthy = (): string | undefined =>
    dead ?? (child.stdin && !child.stdin.destroyed && child.stdin.writable ? undefined : "helper_stdin_closed");
  return {
    pid: child.pid,
    unhealthy,
    run(request) {
      const began = now();
      const why = unhealthy();
      if (why !== undefined) return routed(runDirect(request, clock, why), request.file);
      const id = nextId++;
      const line = JSON.stringify({ id, file: request.file, args: request.args ?? [], cwd: request.cwd,
        env: request.env ?? process.env, timeoutMs: request.timeoutMs, killSignal: request.killSignal,
        niceness: options.niceness?.(request.file),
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
      }), request.file);
    },
    noteDirect: (file, syncMs, reason) => row(file, "direct", syncMs, reason),
    stop() {
      die("helper_stopped");
      child.stdin?.end();
      child.kill();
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

/** W1-T9754: the environment switch for the spawn helper. W1-T13437: on unless set to exactly "off" (operator ruling). */
export const SPAWN_HELPER_SWITCH = "RMD_SPAWN_HELPER";

/**
 * W1-T13664 — the one boot routine the daemon and serve share: starts a helper while this process is still small and
 * installs it, unless the switch is exactly "off". One `<step>` row either way (`started`, and the reason when not); a
 * start that throws leaves the direct path with that named row. Returns the helper it installed, if any.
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
    const helper = start({ log });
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
  if (options.escalateAfterMs !== undefined && options.escalateAfterMs > 0) return "escalation_requested";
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
    helper.noteDirect(file, performance.now() - began, why);
    return direct;
  }
  return helper.run({ file, args, cwd: options.cwd === undefined ? undefined : String(options.cwd), env: options.env,
    timeoutMs: options.timeout, killSignal: typeof options.killSignal === "string" ? options.killSignal : undefined,
    maxBuffer: options.maxBuffer, input: options.input, stop: options.stop }).then((result) => {
    if (result.exitCode === 0 && result.error === undefined && !result.timedOut) return { stdout: result.stdout, stderr: result.stderr };
    throw failure(file, args, result, options);
  });
}
