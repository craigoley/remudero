/**
 * lib/worker-containment.ts — W1-T117 worker process-tree containment.
 *
 * Agent SDK 0.3.217's `Options.spawnClaudeCodeProcess` replaces the default local spawn.
 * The SDK reads stdin/stdout; `spawnDetachedGroup` preserves the custom spawn's stderr pipe.
 * POSIX `detached: true` makes the child a group/session leader, so a negative
 * pid signal reaches the background descendants that share its group.
 *
 * Teardown signals only a group created here. Orphan sweeps additionally
 * require explicit run/task attribution and, in production, an exact opaque
 * installation scope. Missing or foreign attribution is reported, not killed.
 */
import { accessSync, constants as fsConstants, existsSync, readFileSync } from "node:fs";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import type { Socket } from "node:net";
import { resolve } from "node:path";
import type { SpawnedProcess as SdkSpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { WORKER_SCOPE_ENV } from "./live-write-guard.js";

/** Env var names carrying run/task/scope attribution into a spawned worker's
 * child process — inherited automatically by every descendant that does not
 * explicitly strip its env (the same propagation that let the incident's
 * `gh pr create` bomb survive: env flows downhill through `bash -c` by
 * default), so run/task/scope markers support orphan ownership; gardener context never does. */
export const RUN_ID_ENV = "REMUDERO_RUN_ID";
export const TASK_ID_ENV = "REMUDERO_TASK_ID";
export { WORKER_SCOPE_ENV };

export const GARDENER_ORIGIN_ENV = "REMUDERO_GARDENER_ORIGIN";
/** PRIMARY CONTROL: a carrier holds only the version, garden name, and UUID. */
export const GARDENER_ORIGIN_MAX_BYTES = 256;
export type GardenerOrigin =
  | { state: "linked"; version: 1; name: string; passId: string }
  | { state: "invalid"; reason: "malformed" };

export function readGardenerOrigin(env: NodeJS.ProcessEnv = process.env): GardenerOrigin | undefined {
  const text = env[GARDENER_ORIGIN_ENV];
  if (text === undefined) return undefined;
  if (Buffer.byteLength(text, "utf8") > GARDENER_ORIGIN_MAX_BYTES) return { state: "invalid", reason: "malformed" };
  try {
    const raw: unknown = JSON.parse(text);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { state: "invalid", reason: "malformed" };
    const value = raw as Record<string, unknown>;
    if (Object.keys(value).length !== 3 || value.version !== 1 ||
        typeof value.name !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(value.name) ||
        typeof value.passId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.passId)) {
      return { state: "invalid", reason: "malformed" };
    }
    return { state: "linked", version: 1, name: value.name, passId: value.passId };
  } catch {
    return { state: "invalid", reason: "malformed" };
  }
}

export function gardenerOriginEnv(name: string, passId: string | undefined): string | undefined {
  if (passId === undefined) return undefined;
  return JSON.stringify({ version: 1, name, passId });
}

/** Structural mirror of the SDK's own `SpawnOptions` (sdk.d.ts) — kept local
 *  (rather than imported) so this module's PUBLIC signature never depends on
 *  the SDK package's own type surface staying byte-identical release to
 *  release; a real call site (worker.ts) still receives the SDK's own value,
 *  which is structurally assignable here. */
export interface ContainedSpawnOptions {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string | undefined>;
  signal?: AbortSignal;
  /** Open file descriptors for the child's stdout and stderr, for a child that must outlive this process: a pipe
   *  breaks when its reader exits, and the child's next printed line then ends it. Absent: pipes. */
  outputFds?: readonly [stdout: number, stderr: number];
}

/** One spawned, contained process: the SDK-facing handle plus its own pid
 *  (== pgid under `detached: true` — the attribute teardown/sweep key off). */
export interface ContainedProcess {
  process: SdkSpawnedProcess;
  pid: number;
  outputClosed?: Promise<void>;
  /** Settles only when the harness closed this process's output itself ({@link watchWorkerOutput}). */
  outputAbandoned?: Promise<AbandonedOutput>;
}

/** What {@link watchWorkerOutput} saw when it closed the output of a process that had already exited. */
export interface AbandonedOutput {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Time from the exit to the close, and how much of its end brought no byte. */
  waitedMs: number;
  quietMs: number;
  /** Bytes read from stdout and stderr over the process's whole life. */
  bytesRead: number;
}

/** bound kind: calibrated — how long the output of an EXITED process may stay open: `quietTicks` with no byte, or `maxTicks`
 *  while something it started still writes. A live process is never measured, however long it runs. */
export const EXITED_OUTPUT_WAIT = { tickMs: 1_000, quietTicks: 5, maxTicks: 30 } as const;

/**
 * Watch a child's output from its exit on. `closed` is Node's own `close`, which waits for every pipe to end; two things
 * keep a pipe from ending after the exit, and each held a run open for good (W1-T18569, 2026-12-23: 12 h):
 *  - a program the child started still holds it;
 *  - its reader stopped with bytes left unread, so its end is never seen even when every process is gone.
 * Past {@link EXITED_OUTPUT_WAIT} the unread bytes are let through first, one tick, then both pipes are closed, which makes
 * Node emit `close`. Only `bytesRead` is polled: a `data` listener here would take bytes the reader has not asked for yet.
 */
export function watchWorkerOutput(
  child: ChildProcess,
  wait: { tickMs: number; quietTicks: number; maxTicks: number } = EXITED_OUTPUT_WAIT,
): { closed: Promise<void>; abandoned: Promise<AbandonedOutput> } {
  const pipes = [child.stdout, child.stderr].filter((pipe) => pipe !== null) as Socket[];
  const bytesRead = (): number => pipes.reduce((sum, pipe) => sum + (pipe.bytesRead ?? 0), 0);
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const abandoned = new Promise<AbandonedOutput>((resolve) => child.once("exit", (exitCode, signal) => {
    let last = bytesRead(), ticks = 0, quietTicks = 0, drained = false;
    // An interval, not one deadline: each tick follows a read of the pipes, so a stalled loop never counts as silence.
    const timer = setInterval(() => {
      const now = bytesRead();
      quietTicks = now === last ? quietTicks + 1 : 0;
      last = now;
      ticks++;
      if (quietTicks < wait.quietTicks && ticks < wait.maxTicks) return;
      if (!drained) {
        drained = true;
        for (const pipe of pipes) pipe.resume();
        return;
      }
      clearInterval(timer);
      for (const pipe of pipes) pipe.destroy();
    }, wait.tickMs);
    child.once("close", () => {
      clearInterval(timer);
      if (drained) resolve({ exitCode, signal, waitedMs: ticks * wait.tickMs, quietMs: quietTicks * wait.tickMs, bytesRead: bytesRead() });
    });
  }));
  return { closed, abandoned };
}

/** Read `messages` until they end, or until `abandoned` settles: the process is gone and its pipe was closed for it, so the
 *  reader would wait for good. An exit that failed, or one an abort asked for, throws as the reader itself would have. */
export async function* messagesUntilAbandoned<T>(
  messages: AsyncIterable<T>, abandoned: Promise<AbandonedOutput>, aborted: () => boolean = () => false,
): AsyncGenerator<T> {
  const reader = messages[Symbol.asyncIterator]();
  let gone: AbandonedOutput | undefined;
  let wake: (() => void) | undefined;
  void abandoned.then((output) => { gone = output; wake?.(); });
  let ended = false;
  try {
    for (;;) {
      // One waiter per read: racing one long promise would keep every message of the run alive.
      const step = gone ? undefined : await new Promise<IteratorResult<T> | undefined>((resolve, reject) => {
        wake = () => resolve(undefined);
        reader.next().then(resolve, (error: unknown) => { ended = true; reject(error); });
      });
      if (step === undefined) break;
      if (step.done) { ended = true; return; }
      yield step.value;
    }
    const { exitCode, signal } = gone!;
    if (aborted()) throw new Error("Claude Code process aborted by user");
    if (signal) throw Object.assign(new Error(`Claude Code process terminated by signal ${signal}`), { signal });
    if (exitCode !== 0) throw Object.assign(new Error(`Claude Code process exited with code ${exitCode}`), { exitCode });
  } finally {
    // Never awaited after an abandoned read: a generator queues this behind the read that will not settle.
    if (!ended) {
      const returned = reader.return?.().catch(() => { /* Reason: the read already ended this stream; its close has no reader. */ });
      if (!gone) await returned;
    }
  }
}

/** Longest args excerpt {@link describeSpawnTarget} will put on a throw. The
 *  worker's prompt travels over STDIN, not argv, so argv here is CLI flags and
 *  is normally far shorter — the cap exists so a future caller that does pass
 *  something large cannot turn one failed spawn into a multi-megabyte ledger
 *  row, not because anything today approaches it. */
export const SPAWN_TARGET_ARGS_EXCERPT_MAX = 240;

/**
 * The SYNCHRONOUS half of a no-pid diagnosis: everything that IS in hand at
 * throw time, in one line fit for an error message.
 *
 * `exists`/`executable` are probed LIVE against `command` rather than trusted
 * from whatever resolved it, because the gap between "resolved once, minutes or
 * hours ago" and "exists now" is precisely the failure this is meant to make
 * legible — a per-process memo of a path that has since been swapped out is
 * indistinguishable, on the evidence the ledger used to carry, from a transient
 * resource exhaustion.
 *
 * `opts.env` IS DELIBERATELY ABSENT AND MUST STAY ABSENT: it is the billing
 * boundary and carries credentials. Only command, args and cwd are named.
 */
export function describeSpawnTarget(opts: ContainedSpawnOptions): string {
  const args = opts.args.join(" ");
  const argsExcerpt =
    args.length > SPAWN_TARGET_ARGS_EXCERPT_MAX ? `${args.slice(0, SPAWN_TARGET_ARGS_EXCERPT_MAX)}…` : args;
  return [
    `command=${opts.command}`,
    `exists=${commandExists(opts.command)}`,
    `executable=${commandExecutable(opts.command)}`,
    `cwd=${opts.cwd ?? "<inherited>"}`,
    `args=[${argsExcerpt}]`,
  ].join(" ");
}

/** Does `command` exist on disk right now? A bare name (resolved via PATH by
 *  the OS, never by us) is reported `unresolved` rather than a misleading
 *  `false` — W1-T119: a probe that could not look is not a probe that said no. */
export function commandExists(command: string): string {
  if (!command.includes("/")) return "unresolved";
  // No try/catch: `existsSync` answers false rather than throwing, even for an
  // unrepresentable path (verified against a NUL-bearing string). A catch arm
  // here would be dead code that no falsifier could redden.
  return String(existsSync(command));
}

/** Is `command` executable by this process right now? Same `unresolved`
 *  discipline as {@link commandExists} for a bare, PATH-resolved name. */
export function commandExecutable(command: string): string {
  if (!command.includes("/")) return "unresolved";
  try {
    accessSync(command, fsConstants.X_OK);
    return "true";
  } catch {
    return "false";
  }
}

export interface StderrFailure {
  state: "malformed" | "unreadable";
  reason: string;
  fileBytes: number;
}

export type StderrSink = (chunk: string, failure?: StderrFailure) => void;

/**
 * Spawn `opts.command` DETACHED into its own process group/session (see file
 * header) and pipe its stderr into `onStderr` — replicating the SDK's own
 * default-spawn stderr wiring, which a custom `spawnClaudeCodeProcess` does
 * not get for free. Returns the real `ChildProcess` (already
 * `SpawnedProcess`-shaped, per the SDK's own doc comment) plus its pid.
 *
 * `onSpawnError` is the ASYNCHRONOUS half of the W1-T442 diagnosis and is
 * appended LAST so no positional caller shifts. It is optional, and an omitting
 * caller behaves exactly as before this existed.
 */
export function spawnDetachedGroup(
  opts: ContainedSpawnOptions,
  onStderr?: StderrSink,
  onSpawnError?: (err: NodeJS.ErrnoException) => void,
): ContainedProcess {
  const child = spawn(opts.command, opts.args, {
    cwd: opts.cwd,
    env: opts.env,
    signal: opts.signal,
    detached: true,
    stdio: ["pipe", ...(opts.outputFds ?? ["pipe", "pipe"] as const)],
    windowsHide: true,
  });
  // Exit can precede the final pipe bytes and the decoder's EOF validation.
  const { closed: outputClosed, abandoned: outputAbandoned } = watchWorkerOutput(child);
  // A no-pid spawn (below) still fires its 'error' event ASYNCHRONOUSLY after
  // this function has already thrown — with no listener attached, Node
  // treats that as an uncaught exception (crashing the caller's process)
  // rather than the ordinary, already-surfaced failure it is. Attached
  // UNCONDITIONALLY, before the pid check, so this holds on every path.
  //
  // W1-T442: it now takes the ERROR OBJECT rather than dropping it. The errno
  // that explains the failure (ENOENT / EAGAIN / EMFILE / EACCES) arrives ONLY
  // here — the throw below cannot carry it, because this event fires after the
  // throw has already unwound. A sink that throws is swallowed: a diagnostic
  // must never become the crash it exists to explain, and re-throwing from an
  // 'error' listener is an uncaught exception by another name.
  child.on("error", (err: NodeJS.ErrnoException) => {
    try {
      onSpawnError?.(err);
    } catch {
      /* a diagnostic sink must never become the crash it exists to explain */
    }
  });
  if (onStderr) {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let failure: Omit<StderrFailure, "fileBytes"> | undefined;
    let bytes = 0;
    child.stderr?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (failure) return;
      let text: string;
      try {
        text = decoder.decode(chunk, { stream: true });
      } catch (error) {
        failure = { state: "malformed", reason: String((error as Error)?.message ?? error).slice(0, 240) };
        onStderr("", { ...failure, fileBytes: bytes });
        return;
      }
      onStderr(text);
    });
    child.stderr?.once("error", (error) => {
      failure = { state: "unreadable", reason: error.message.slice(0, 240) };
      onStderr("", { ...failure, fileBytes: bytes });
    });
    child.stderr?.once("end", () => {
      if (!failure) {
        let text = "";
        try { text = decoder.decode(); }
        catch (error) {
          failure = { state: "malformed", reason: String((error as Error)?.message ?? error).slice(0, 240) };
        }
        onStderr(text);
      }
      if (failure) onStderr("", { ...failure, fileBytes: bytes });
    });
  }
  if (typeof child.pid !== "number") {
    // Synchronous spawn failure (e.g. a bad cwd) — the SDK's own default
    // spawn surfaces the same class of failure via the child's 'error'
    // event instead; without a pid there is nothing for teardown to track,
    // so this fails loud immediately rather than handing back an untracked
    // handle.
    //
    // W1-T442: what IS in hand synchronously goes on the message. The live
    // exists/executable probe is one `stat` and it is the DECISIVE bit: a
    // command that has VANISHED separates a stale resolved path from a
    // transient resource failure (EAGAIN/EMFILE), which is exactly the
    // distinction two events ten hours apart could not be read for. NEVER
    // `opts.env` — that is the billing boundary and carries credentials.
    throw new Error(`spawnDetachedGroup: child process has no pid (spawn failed synchronously) — ${describeSpawnTarget(opts)}`);
  }
  // `stdio: ["pipe","pipe","pipe"]` above GUARANTEES stdin/stdout/stderr are
  // real streams, never null (null only happens for "inherit"/"ignore"/an fd
  // spec, used here only for a caller's own `outputFds`) — the cast covers TS's conservative
  // `ChildProcess.stdin: Writable | null` typing, which does not narrow off
  // the literal `stdio` tuple. The SDK's own doc comment on `SpawnedProcess`
  // states "ChildProcess already satisfies this interface".
  return { process: child as unknown as SdkSpawnedProcess, pid: child.pid, outputClosed, outputAbandoned };
}

/**
 * Best-effort SIGKILL to the whole process group (negative pid — POSIX
 * `kill(2)` semantics). Already-dead (ESRCH — the group exited on its own
 * before teardown ran) is treated as success, never thrown: teardown must
 * never crash a run's own success/error handling over a group that is
 * already gone.
 */
export function killProcessGroup(pgid: number, signal: NodeJS.Signals = "SIGKILL"): void {
  try {
    process.kill(-pgid, signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ESRCH") throw err;
  }
}

/** `process.kill(pid, 0)` liveness probe, wrapped — true iff `pid` still
 *  answers. `ESRCH` ("no such process") is the only CONFIRMED absence;
 *  `EPERM` ("process exists, no permission to signal it") is still alive,
 *  just not ours to signal — everything else is treated conservatively as
 *  "still there" rather than guessed dead. */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

function defaultPsGroupListing(): string {
  return execFileSync("ps", ["-eo", "pid=,pgid=,stat="], { encoding: "utf8" });
}

/**
 * List the live member pids of process group `pgid` (a real `ps` scan over
 * `pid=,pgid=,stat=` columns — POSIX-portable across macOS/Linux, no `/proc`
 * dependency). Injectable via `listFn` for tests. Best-effort: a `ps`
 * failure (e.g. a sandboxed environment with no `ps`) reports an EMPTY list
 * rather than throwing — the caller degrades to "kill sent, survivors
 * unknown ⇒ assumed none" rather than crashing the run's own teardown.
 *
 * A ZOMBIE (`stat` starting `Z`) is deliberately EXCLUDED, not counted as a
 * survivor: its own parent already reaped its exit status at the kernel
 * level — it holds nothing but a process-table slot pending a `wait()` its
 * parent (this Node process, for the group's own leader) has not yet gotten
 * an event-loop tick to perform, cannot execute any code, and answers no
 * further signal. Observed empirically as a source of test flake: a
 * `SIGKILL`ed leader can still show up in `ps` as `Z` for a few ms.
 */
export function listProcessGroupMembers(pgid: number, listFn: () => string = defaultPsGroupListing): number[] {
  let out: string;
  try {
    out = listFn();
  } catch {
    return [];
  }
  const members: number[] = [];
  for (const line of out.split("\n")) {
    const [pidStr, pgidStr, stat] = line.trim().split(/\s+/);
    const pid = Number(pidStr);
    const rowPgid = Number(pgidStr);
    if (stat?.startsWith("Z")) continue;
    if (Number.isFinite(pid) && Number.isFinite(rowPgid) && rowPgid === pgid) members.push(pid);
  }
  return members;
}

/**
 * Kill-and-verify bundled: sends SIGKILL to the group, then re-scans for any
 * still-live member. Returns the survivor list (empty ⇒ clean teardown) —
 * this function never throws over a nonempty result; a caller that cares
 * (e.g. a test asserting containment) reads the returned list itself.
 */
export function teardownProcessGroup(
  pgid: number,
  deps: { kill?: (pgid: number, signal?: NodeJS.Signals) => void; list?: () => string } = {},
): { survivors: number[] } {
  const kill = deps.kill ?? killProcessGroup;
  kill(pgid);
  const survivors = listProcessGroupMembers(pgid, deps.list);
  return { survivors };
}

/**
 * Build the child env carrying the attribution markers (see `RUN_ID_ENV`/
 * `TASK_ID_ENV`, above) — extracted as its OWN pure function (worker.ts's
 * established discipline: small, directly-testable pieces around the
 * SDK-spawn boundary, e.g. `workerKeychainGrantApps`, `cacheTokenLedgerFields`)
 * so the merge logic is provable without invoking `spawnWorker` itself, which
 * cannot be unit-tested past its real `query()` call. Any value absent ⇒ its
 * key is simply omitted, never written as `"undefined"`.
 */
/** Stable, opaque installation capability derived only from the configured root. */
export function workerInstallationScope(root: string): string {
  return `rmd-v1-${createHash("sha256").update(resolve(root)).digest("hex").slice(0, 32)}`;
}

export function workerMarkerEnv(runId?: string, taskId?: string, scope?: string): Record<string, string> {
  const env: Record<string, string> = {};
  if (runId) env[RUN_ID_ENV] = runId;
  if (taskId) env[TASK_ID_ENV] = taskId;
  if (scope) env[WORKER_SCOPE_ENV] = scope;
  return env;
}

/**
 * Build the `Options.spawnClaudeCodeProcess` closure `spawnWorker` installs:
 * delegates to `spawnContained` (real: `spawnDetachedGroup`; test: a fake),
 * routes its stderr into `onStderr` (the SAME sink `collectWorkerResult`'s
 * `stderrChunks` reads — see the file header's stderr note), and records the
 * resulting pid into `pidRef` for `withWorkerGroupTeardown` to tear down
 * later. Extracted so this wiring is directly unit-testable with a FAKE
 * `spawnContained` — `spawnWorker` itself cannot be unit-tested past its real
 * `query()` call (every existing spawnWorker test throws before reaching it).
 */
export function buildContainedSpawnFn(
  spawnContained: (
    opts: ContainedSpawnOptions,
    onStderr?: StderrSink,
    onSpawnError?: (err: NodeJS.ErrnoException) => void,
  ) => ContainedProcess,
  onStderr: StderrSink,
  pidRef: { pid?: number; outputClosed?: Promise<void>; onOutputAbandoned?: (output: AbandonedOutput) => void },
  onSpawnError?: (err: NodeJS.ErrnoException) => void,
): (spawnOpts: ContainedSpawnOptions) => SdkSpawnedProcess {
  return (spawnOpts) => {
    const spawned = spawnContained(spawnOpts, onStderr, onSpawnError);
    pidRef.pid = spawned.pid;
    pidRef.outputClosed = spawned.outputClosed;
    void spawned.outputAbandoned?.then((output) => pidRef.onOutputAbandoned?.(output));
    return spawned.process;
  };
}

/**
 * Run `run()` (the SDK message-stream collection, in worker.ts's real call
 * site) with a GUARANTEED process-group teardown afterward, on EITHER path —
 * success or a thrown error (W1-T117 acceptance: "no worker child survives
 * run teardown, on any verdict path"). `pidRef.pid` is populated by the
 * caller's own `spawnClaudeCodeProcess` closure once the SDK actually spawns
 * (lazily, on the returned async iterable's first pull) — a `finally` with
 * no pid recorded (the real spawn never ran, e.g. an earlier guard threw
 * first) is a correct no-op, never an error.
 */
export async function withWorkerGroupTeardown<T>(
  pidRef: { pid?: number },
  run: () => Promise<T>,
  teardown: (pgid: number) => void = (pgid) => void teardownProcessGroup(pgid),
): Promise<T> {
  try {
    return await run();
  } finally {
    if (pidRef.pid !== undefined) teardown(pidRef.pid);
  }
}

// ── Orphan sweep (daemon boot + poll) ───────────────────────────────────────

/** One process the sweep considered a candidate — real: a live `ps` row. */
export interface OrphanCandidate {
  pid: number;
  cmdline: string;
}

/** Attribution extracted from a candidate's markers (see `RUN_ID_ENV`/`TASK_ID_ENV`). */
export interface OrphanMarkers {
  runId: string;
  taskId: string;
  scope?: string;
}

export interface OrphanSweepDeps {
  /** When supplied, only an exact installation capability match may be signalled. */
  expectedScope?: string;
  /** Candidate processes to consider (real: a live `ps` scan; test: seeded). */
  listCandidates: () => OrphanCandidate[];
  /**
   * Attribution: the markers `pid` carries, or `undefined` when unattributable
   * (real: best-effort env read off the live process; test: seeded per pid).
   * BLAST RADIUS (design part iv): `undefined` here means "never signalled",
   * no matter what else is true about the process — the sweep never guesses.
   */
  readMarkers: (pid: number) => OrphanMarkers | undefined;
  /**
   * True while `runId` is still tracked as in-flight. An attributable
   * process belonging to a STILL-ACTIVE run is left alone too — it is
   * legitimately running, not a stray from an ENDED run.
   */
  isRunActive: (runId: string) => boolean;
  /** Best-effort termination (real: `killProcessGroup`; test: a spy). */
  kill: (pid: number) => void;
  /** One ledger line per kill — `worker_orphan_killed` (design part ii). */
  ledger: (line: { run_id: string; task_id: string; worker_scope?: string; pid: number; cmdline: string }) => void;
}

export interface OrphanSweepReport {
  killed: Array<{ pid: number; run_id: string; task_id: string; worker_scope?: string; cmdline: string }>;
  leftAlone: Array<{
    pid: number;
    reason: "unattributable" | "scope_missing" | "scope_mismatch" | "run_active";
    scope?: string;
  }>;
}

/**
 * Daemon boot + poll orphan sweep (W1-T117 design ii/iv): terminate stray
 * processes ATTRIBUTABLE to an ENDED run, ledger each; an UNATTRIBUTABLE
 * process is reported but NEVER signalled. Attribution precedes every
 * signal — production additionally requires an exact installation scope,
 * then kills only when that attributed run is no longer tracked in-flight.
 */
export function sweepOrphanWorkers(deps: OrphanSweepDeps): OrphanSweepReport {
  // W1-T14087: open this sweep's marker-listing scope, so a ps fallback in defaultReadMarkers
  // lists once for every candidate. Restored in `finally`, so it never outlives the sweep.
  const outerListing = sweepMarkerListing;
  sweepMarkerListing = {};
  try {
    return sweepOrphanCandidates(deps);
  } finally {
    sweepMarkerListing = outerListing;
  }
}

function sweepOrphanCandidates(deps: OrphanSweepDeps): OrphanSweepReport {
  const killed: OrphanSweepReport["killed"] = [];
  const leftAlone: OrphanSweepReport["leftAlone"] = [];
  for (const candidate of deps.listCandidates()) {
    const markers = deps.readMarkers(candidate.pid);
    if (!markers) {
      leftAlone.push({ pid: candidate.pid, reason: "unattributable" });
      continue;
    }
    if (deps.expectedScope && !markers.scope) {
      leftAlone.push({ pid: candidate.pid, reason: "scope_missing" });
      continue;
    }
    if (deps.expectedScope && markers.scope !== deps.expectedScope) {
      leftAlone.push({ pid: candidate.pid, reason: "scope_mismatch", scope: markers.scope });
      continue;
    }
    if (deps.isRunActive(markers.runId)) {
      leftAlone.push({ pid: candidate.pid, reason: "run_active", ...(markers.scope ? { scope: markers.scope } : {}) });
      continue;
    }
    deps.kill(candidate.pid);
    const line = {
      run_id: markers.runId,
      task_id: markers.taskId,
      ...(markers.scope ? { worker_scope: markers.scope } : {}),
      pid: candidate.pid,
      cmdline: candidate.cmdline,
    };
    killed.push(line);
    deps.ledger(line);
  }
  return { killed, leftAlone };
}

/**
 * W1-T2407: name the third party BY ITS COMMAND LINE, from data the sweep already computed.
 *
 * THE GAP THIS CLOSES (plan/tasks.yaml W1-T2407 design part ii). `sweepOrphanWorkers`'s report
 * already carries `cmdline` for every process it killed — nothing new is fetched and nothing new
 * is signalled here. When the wiring assertion in test/{daemon,worker-containment}.test.ts's
 * "W1-T356 wiring" tests fails because a THIRD fixture's stray was misattributed and killed
 * instead of the one under test, this turns that failure from "a pid disappeared, cause unknown"
 * into a printed line naming exactly which process died and what it was running — read straight
 * off `report.killed`, never re-derived.
 *
 * `report.killed.length === 0` still returns an EXPLICIT, non-empty string rather than `""`: a
 * sweep that killed nothing must be legible as "read and empty", not indistinguishable from a
 * diagnostic nobody called. Synchronous and pure — no `ps`, no signal, no pacing, no `await`.
 */
export function describeOrphanSweepKills(report: Pick<OrphanSweepReport, "killed">): string {
  if (report.killed.length === 0) return "orphan sweep killed: (none)";
  const lines = report.killed.map(
    (k) => `  pid=${k.pid} run_id=${k.run_id} task_id=${k.task_id} cmdline=${k.cmdline}`,
  );
  return [`orphan sweep killed ${report.killed.length} process(es):`, ...lines].join("\n");
}

/**
 * Real-world candidate listing: every live pid + its command line (`ps -eo
 * pid=,command=`). Best-effort — a `ps` failure yields an empty list rather
 * than throwing, so a sweep hiccup costs one skipped cycle, never the
 * daemon's liveness (same discipline as `deps.sweep`'s own try/catch in
 * daemon.ts).
 */
export function defaultListCandidates(): OrphanCandidate[] {
  let out: string;
  try {
    out = execFileSync("ps", ["-eo", "pid=,command="], { encoding: "utf8" });
  } catch {
    return [];
  }
  const rows: OrphanCandidate[] = [];
  for (const raw of out.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^(\d+)\s+(.*)$/);
    if (m) rows.push({ pid: Number(m[1]), cmdline: m[2] });
  }
  return rows;
}

/** The marker shape from a per-name value reader: run AND task id required, scope optional. */
function orphanMarkersFrom(value: (name: string) => string | undefined): OrphanMarkers | undefined {
  const runId = value(RUN_ID_ENV);
  const taskId = value(TASK_ID_ENV);
  const scope = value(WORKER_SCOPE_ENV);
  return runId && taskId ? { runId, taskId, ...(scope ? { scope } : {}) } : undefined;
}

/** Markers from `ps eww` text: a `KEY=value` token after the line start or whitespace. */
function orphanMarkersFromPsText(text: string): OrphanMarkers | undefined {
  return orphanMarkersFrom((name) => text.match(new RegExp(`(?:^|\\s)${name}=(\\S+)`))?.[1]);
}

/** One environment read from `/proc`: markers, `undefined` (exited, not ours, or marker-less), or `unreadable`. */
export type ProcOrphanMarkers = OrphanMarkers | undefined | "unreadable";

/** A `/proc/<pid>/stat` line's state is zombie (`Z`) or dead (`X`); the state follows the LAST `)`. */
function procStatIsZombie(stat: string): boolean {
  const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
  return state === "Z" || state === "X";
}

/**
 * W1-T14087: a pid's markers from `/proc/<pid>/cmdline` and `/proc/<pid>/environ` (both
 * NUL-separated), with no child process. It builds the text `ps eww -o command=` prints, argv
 * then a space then the environment, each with NUL read as a space, and reads it with the ps
 * token parser itself. So the first match wins as at base, argv included, a repeated name picks
 * the entry base's regex picks (the first with a value) and every value is cut at its first
 * whitespace. A zombie or dead process (`/proc/<pid>/stat` state `Z` or `X`, read last) answers
 * `undefined`, as base's ps printed `[name] <defunct>` with no environment for it.
 * ENOENT/ESRCH (the pid exited) and EACCES/EPERM (not ours) answer `undefined`, never
 * attributable. Any other failure is `unreadable`, so the caller falls back to ps.
 * `readProcFile` is the fs seam.
 */
export function readOrphanMarkersFromProc(
  pid: number,
  readProcFile: (path: string) => Buffer = (path) => readFileSync(path),
): ProcOrphanMarkers {
  let text: string;
  try {
    const words = (name: string) => readProcFile(`/proc/${pid}/${name}`).toString("utf8").split("\0").join(" ");
    text = `${words("cmdline")} ${words("environ")}`;
    if (procStatIsZombie(readProcFile(`/proc/${pid}/stat`).toString("utf8"))) return undefined;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // Gone or not ours reads as unattributable, as base's ps did; anything else is a failure to say.
    if (code === "ENOENT" || code === "ESRCH" || code === "EACCES" || code === "EPERM") return undefined;
    return "unreadable";
  }
  return orphanMarkersFromPsText(text);
}

/** One row of the sweep's listing: its `command` column, and whether ps listed it as a zombie. */
interface MarkerListingRow { command: string; zombie: boolean }

/** The open sweep's single ps listing (pid -> its row), or `failed`; absent outside a sweep. */
let sweepMarkerListing: { listing?: Map<number, MarkerListingRow> | "failed" } | undefined;

/** Split a `ps eww -Ao pid=,stat=,command=` listing into each pid's state and command column. */
function parseMarkerListing(out: string): Map<number, MarkerListingRow> {
  const rows = new Map<number, MarkerListingRow>();
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\S+)\s(.*)$/);
    if (m) rows.set(Number(m[1]), { command: m[3], zombie: m[2].startsWith("Z") });
  }
  return rows;
}

/**
 * Real-world marker read. On Linux it reads `/proc/<pid>/{cmdline,environ,stat}` with no child
 * process ({@link readOrphanMarkersFromProc}, W1-T14087). Elsewhere, or when that read is
 * `unreadable`, it parses `ps eww` output for `KEY=value` tokens matching the marker env names:
 * macOS/Linux `ps eww` appends a process's environment after its argv for processes the caller
 * owns. Inside {@link sweepOrphanWorkers} that is ONE `ps eww -Ao pid=,stat=,command=` listing for
 * the whole sweep (`-A`, not `-e`: on macOS `-e` means "show environment", not "every process"),
 * never reused by a later sweep; a zombie row has no markers, and a row's markers count only while
 * its pid is still a live process that is ours to signal. A
 * direct call outside a sweep reads one pid with `ps eww -o command= -p <pid>` as before. A
 * process this cannot introspect (permission, already exited, or genuinely marker-less) yields
 * `undefined`, the safe never-guess default the blast-radius rule requires — this is deliberately
 * NOT a fail-open "assume attributable" default.
 * `platform` and `readProcFile` are test seams, appended so every `(pid)` caller is unchanged.
 */
export function defaultReadMarkers(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  readProcFile: (path: string) => Buffer = (path) => readFileSync(path),
): OrphanMarkers | undefined {
  if (platform === "linux") {
    const fromProc = readOrphanMarkersFromProc(pid, readProcFile);
    if (fromProc !== "unreadable") return fromProc;
  }
  const ps = (args: string[]) => execFileSync("ps", args, { encoding: "utf8", maxBuffer: Number.POSITIVE_INFINITY });
  const sweep = sweepMarkerListing;
  if (!sweep) {
    let out: string;
    try {
      out = ps(["eww", "-o", "command=", "-p", String(pid)]);
    } catch {
      return undefined;
    }
    return orphanMarkersFromPsText(out);
  }
  if (sweep.listing === undefined) {
    try {
      sweep.listing = parseMarkerListing(ps(["eww", "-Ao", "pid=,stat=,command="]));
    } catch {
      // Remembered for this sweep: every candidate reads unattributable, as base's failed per-pid ps did.
      sweep.listing = "failed";
    }
  }
  if (sweep.listing === "failed") return undefined;
  const row = sweep.listing.get(pid);
  // A zombie row has no markers, as base's per-pid ps printed `[name] <defunct>` for it.
  const listed = row === undefined || row.zombie ? undefined : orphanMarkersFromPsText(row.command);
  // The row is as old as the listing: markers it shows lead to a kill only while the pid is still ours.
  return listed && stillOursToSignal(pid, readProcFile) ? listed : undefined;
}

/**
 * W1-T14087: whether `pid` is, right now, a live process this daemon may signal — the check a
 * listed row's markers pass before they can lead to a kill. Base read each pid's markers at its
 * turn, so a pid that exited since the listing read undefined there; ESRCH answers false here for
 * the same verdict. EPERM means the pid now belongs to another user's process, whose environment
 * base's per-pid ps could not show (the listed row with markers was ours), so it answers false too.
 * Signal 0 succeeds on a zombie, so a pid that exited since the listing and is not yet waited for
 * is told by its `/proc/<pid>/stat` state (`Z` or `X`), where a /proc exists: base's ps showed
 * no markers for it. Where that read fails (no /proc), signal 0 alone decides.
 */
function stillOursToSignal(pid: number, readProcFile: (path: string) => Buffer): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    // ESRCH (exited), EPERM (pid reused by another user) or anything else: never attributable.
    return false;
  }
  let stat: string;
  try {
    stat = readProcFile(`/proc/${pid}/stat`).toString("utf8");
  } catch {
    // No /proc on this host (or the read failed): the signal-0 answer above stands, as before.
    return true;
  }
  return !procStatIsZombie(stat);
}
