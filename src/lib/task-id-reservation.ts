import { execFile } from "node:child_process";
import { boundChildByLoopTime } from "./loop-bounded-child.js";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { defaultIsPidAlive } from "./drain-lock.js";
import { isAllocatableTaskId, MAX_ALLOCATABLE_TASK_ID } from "./task-id.js";
import { assertClaimRefPushAllowed, assertClaimRefPushAllowedAsync } from "./live-write-guard.js";
import { systemClock, type Clock } from "./clock.js";
import { GIT_FETCH_KILL_GRACE_MS } from "./git-fetch-retry.js";

/**
 * Atomic reservation of a minted task id — the piece {@link mintNextTaskIdWithHistory} skips. The
 * mint is a snapshot (plan/tasks.yaml, every shard, open plan PRs, plan history since #1051), so
 * two hosts that mint before either pushes derive the SAME id; since #1060 that collision merges
 * cleanly onto `main`, surfacing later as `loadPlan`'s "duplicate task id" rather than at merge
 * time. Reservation composes on top of the mint's answer and never changes what it computes (see
 * CLAUDE.md's "Plan and task hygiene" for why a contested reservation renumbers rather than being
 * deleted). Reservations live under `<root>/state/`, one file per id, atomic via `O_EXCL` —
 * discarding a torn write here IS the collision, unlike the mint's own history cache.
 * Why: docs/forensics/task-id-reservation.md#module-header. Falsifier: test/task-id-reservation.test.ts.
 */
/** W1-T13183: one reservation protocol, two drivers. Each git or reserver call is yielded as a thunk:
 *  {@link driveSync} calls it for the CLI and {@link driveAsync} awaits it for the daemon loop. A thunk that
 *  throws is thrown back into the protocol at its own `yield`, so both drivers take the same catch arms. */
type Effect = () => unknown;
export type Protocol<R> = Generator<Effect, R, unknown>;
export type AnyGitRun = (args: string[]) => GitAnswer | Promise<GitAnswer>;

export function* call<T>(effect: () => T | Promise<T>): Generator<Effect, T, unknown> {
  return (yield effect) as T;
}

export function driveSync<R>(protocol: Protocol<R>): R {
  let next = protocol.next();
  while (!next.done) {
    let value: unknown;
    try {
      value = next.value();
    } catch (error) {
      next = protocol.throw(error);
      continue;
    }
    next = protocol.next(value);
  }
  return next.value;
}

export async function driveAsync<R>(protocol: Protocol<R>): Promise<R> {
  let next = protocol.next();
  while (!next.done) {
    let value: unknown;
    try {
      value = await next.value();
    } catch (error) {
      next = protocol.throw(error);
      continue;
    }
    next = protocol.next(value);
  }
  return next.value;
}

export function taskIdReservationsDir(root: string): string {
  return join(root, "state", "task-id-reservations");
}

/** One reserved id's on-disk record. `purpose` is for an operator's `cat`, never parsed — a new caller never invalidates an existing reservation by adding one. */
export interface TaskIdReservationInfo {
  id: number;
  pid: number;
  host: string;
  startedAt: string;
  purpose: string;
}

/** Path of one id's reservation file. Zero-padded so `ls` sorts numerically for the operator. */
export function taskIdReservationPath(dir: string, id: number): string {
  return join(dir, `W1-T${String(id).padStart(5, "0")}.json`);
}

/** A reservation file's contents, or `null` when missing, unreadable, or garbage — mirroring
 *  {@link "./drain-lock.js".readDrainLock}: an unparseable holder is NO holder, so a half-written file can never wedge an id shut. */
export function readTaskIdReservation(path: string): TaskIdReservationInfo | null {
  try {
    const o = JSON.parse(readFileSync(path, "utf8"));
    if (typeof o?.pid === "number" && typeof o?.id === "number") return o as TaskIdReservationInfo;
    return null;
  } catch {
    return null;
  }
}

/** How a reservation failure is machine-classified: "unreachable" is a failed remote read/write
 *  (recoverable), "exhausted" means the scanned window was already fully held, "local" is a
 *  non-contention LOCAL store fault naming no remote id/ref. Ledgered as fields, never a string. */
export type ReservationFailureOutcome = "unreachable" | "exhausted" | "local" | "refused" | "unknown";

/**
 * Raised when a reservation fails for a reason that is NOT contention — an unwritable state
 * directory, a full disk, an unreachable remote, or an exhausted scan window. Loud on purpose:
 * `triageCommandLocked` reserves before spawning a paid worker, so a silent fallback to the
 * unreserved id would spend money AND still collide (the paid-worker trap). Carries the
 * id/ref/outcome it failed on directly, not only in the message, so a catching lane logs a
 * queryable row instead of re-parsing prose; a field is `undefined` only where none applies.
 * Why: docs/forensics/task-id-reservation.md#taskidreservationerror.
 */
export class TaskIdReservationError extends Error {
  /** The single id this failure concerns — the id a remote push was rejected for, or the first
   *  id a range-exhausted scan started from. `undefined` for a local directory failure, which
   *  concerns the store itself, not any one id. */
  readonly taskId?: string;
  /** The remote ref {@link taskId} would have occupied, mirroring it exactly — `undefined`
   *  wherever `taskId` is (an id-exhausted range names no single ref either). */
  readonly ref?: string;
  /** The machine-classified reason — see {@link ReservationFailureOutcome}. */
  readonly outcome?: ReservationFailureOutcome;
  constructor(message: string, info?: { taskId?: string; ref?: string; outcome?: ReservationFailureOutcome }) {
    super(message);
    this.name = "TaskIdReservationError";
    this.taskId = info?.taskId;
    this.ref = info?.ref;
    this.outcome = info?.outcome;
  }
}

/** Every id currently reserved by a LIVE holder, ascending. A reservation whose pid is dead or
 *  whose file is garbage is NOT reported — it is reclaimable, and treating it as held is the "phantom id" failure this module must not create. */
export function liveReservedIds(dir: string, opts: { isPidAlive?: (pid: number) => boolean } = {}): number[] {
  const isAlive = opts.isPidAlive ?? defaultIsPidAlive;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return []; // no directory yet ⇒ nothing reserved
  }
  const out: number[] = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const held = readTaskIdReservation(join(dir, name));
    if (held && isAlive(held.pid)) out.push(held.id);
  }
  return out.sort((a, b) => a - b);
}

/** A live reservation handle. `release()` is idempotent so a `finally` and a signal handler can
 *  both call it — the same contract {@link "./drain-lock.js".DrainLockHandle} offers. */
export interface TaskIdReservationHandle {
  readonly id: number;
  readonly path: string;
  readonly info: TaskIdReservationInfo;
  release(): void;
}

export interface ReserveTaskIdOpts {
  /** Injectable liveness probe (tests). Defaults to {@link "./drain-lock.js".defaultIsPidAlive}. */
  isPidAlive?: (pid: number) => boolean;
  /** Override the recorded holder identity (tests). */
  info?: Partial<Pick<TaskIdReservationInfo, "pid" | "host" | "startedAt" | "purpose">>;
  /** How far above `startId` to search before giving up — guards an unbounded loop if the
   *  directory somehow fills with live reservations; 1000 is far above any real fleet's in-flight count. */
  maxScan?: number;
}

/**
 * Reserve the first id at or above `startId` that no LIVE holder has claimed, and return a handle.
 * Contention advances rather than refusing: `O_EXCL` lets exactly one of two same-`startId`
 * callers create the file, and the loser retries at `startId + 1` — both get an id, neither
 * collides. A dead holder is reclaimed, never burned — the phantom-id trap the header names.
 * Why: docs/forensics/task-id-reservation.md#reservetaskidfrom.
 */
export function reserveTaskIdFrom(startId: number, dir: string, opts: ReserveTaskIdOpts = {}): TaskIdReservationHandle {
  const isAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const maxScan = opts.maxScan ?? 1000;
  try {
    mkdirSync(dir, { recursive: true });
  } catch (e) {
    throw new TaskIdReservationError(`cannot create the task-id reservation directory ${dir}: ${String(e)}`, {
      outcome: "local",
    });
  }

  for (let id = startId; id < startId + maxScan; ) {
    const path = taskIdReservationPath(dir, id);
    const info: TaskIdReservationInfo = {
      id,
      pid: opts.info?.pid ?? process.pid,
      host: opts.info?.host ?? hostname(),
      startedAt: opts.info?.startedAt ?? reservationNowIso(),
      purpose: opts.info?.purpose ?? "task-id reservation",
    };
    try {
      const fd = openSync(path, "wx"); // create-or-fail: no TOCTOU gap between check and claim
      writeSync(fd, JSON.stringify(info, null, 2));
      closeSync(fd);
      let released = false;
      return {
        id,
        path,
        info,
        release() {
          if (released) return;
          released = true;
          try {
            unlinkSync(path);
          } catch {
            // already gone — idempotent
          }
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
        // NOT contention — an unwritable dir, a full disk. Loud, so a paid caller never spends.
        throw new TaskIdReservationError(`cannot reserve task id W1-T${id} at ${path}: ${String(e)}`, {
          taskId: `W1-T${id}`,
          outcome: "local",
        });
      }
      const held = readTaskIdReservation(path);
      if (held && isAlive(held.pid)) {
        id++; // a LIVE holder owns this id — advance
        continue;
      }
      try {
        unlinkSync(path); // stale (dead pid / garbage) → reclaim and retry the SAME id
      } catch {
        // someone else cleared it first; retrying the same id is still correct
      }
    }
  }
  throw new TaskIdReservationError(
    `no free task id in W1-T${startId}..W1-T${startId + maxScan - 1} — ${dir} holds ${maxScan} live reservations`,
    { outcome: "exhausted" },
  );
}

/** What {@link firstUnreservedAtOrAbove} reports: an id, or `"unknown"` when a needed store could
 *  not be read — a first-class outcome, never an exception, and never folded into a false "nothing reserved". */
export type FirstUnreservedResult = number | "unknown";

export interface FirstUnreservedOpts {
  isPidAlive?: (pid: number) => boolean;
  /** Reads which ids are held on a store OTHER than `dir` — production's `refs/rmd-id/*`
   *  (W1-T509), which a worker sandbox's local `dir` does not share. Injected, never opened here,
   *  so omitting it is exactly today's local-only read.
   *  Why: docs/forensics/task-id-reservation.md#firstunreservedopts-readremoteheld. */
  readRemoteHeld?: () => Set<number> | "unknown";
}

/**
 * The first id at or above `startId` that no LIVE holder has claimed — WITHOUT reserving it. For
 * advisory readers (`rmd next-task-id`): reporting and claiming are different acts, and only the
 * caller that will actually FILE should claim. The two stores fail asymmetrically: `dir` missing
 * reads as free, but `readRemoteHeld` returning `"unknown"` must propagate as `"unknown"` rather
 * than fold into a free id — that fold-in is exactly the collision this function exists to close.
 * Why: docs/forensics/task-id-reservation.md#firstunreservedatorabove.
 */
export function firstUnreservedAtOrAbove(startId: number, dir: string, opts: FirstUnreservedOpts = {}): FirstUnreservedResult {
  const remoteHeld = opts.readRemoteHeld ? opts.readRemoteHeld() : new Set<number>();
  if (remoteHeld === "unknown") return "unknown";
  const held = new Set(liveReservedIds(dir, opts));
  for (const id of remoteHeld) held.add(id);
  let id = startId;
  while (held.has(id)) id++;
  return id;
}

/** A contiguous-in-intent set of reserved ids, released as a unit. */
export interface TaskIdReservationBlock {
  /** The reserved ids, ascending. Not necessarily contiguous — contention advances past a holder. */
  readonly ids: number[];
  /** The handles, in the same order as {@link ids}. */
  readonly handles: TaskIdReservationHandle[];
  /** Release EVERY handle. Idempotent, and never throws — a release failure must not mask the caller's own error. */
  releaseAll(): void;
}

/**
 * Reserve `count` ids at or above `startId`, as a block, released together — `rmd plan` must
 * reserve BEFORE a worker runs but doesn't know the count until it has (closes the gap #1075 left
 * for a second or third id). Every id is released, including ones nobody used — the phantom-id
 * trap the header names — via {@link TaskIdReservationBlock.releaseAll}, from the caller's `finally`.
 * Why: docs/forensics/task-id-reservation.md#reservetaskidblock.
 */
export function reserveTaskIdBlock(
  startId: number,
  count: number,
  dir: string,
  opts: ReserveTaskIdOpts = {},
): TaskIdReservationBlock {
  if (!Number.isInteger(count) || count < 1) {
    throw new TypeError(`reserveTaskIdBlock: count must be a positive integer, got ${String(count)}`);
  }
  const handles: TaskIdReservationHandle[] = [];
  const releaseAll = (): void => {
    for (const h of handles) {
      try {
        h.release();
      } catch {
        /* a release failure must never mask the caller's own error, nor stop the other releases */
      }
    }
  };
  try {
    let next = startId;
    for (let i = 0; i < count; i++) {
      const h = reserveTaskIdFrom(next, dir, opts);
      handles.push(h);
      next = h.id + 1; // ask ABOVE the one just taken, so a block never reserves the same id twice
    }
  } catch (err) {
    // a partial acquire must not strand: whatever was taken before the failure is released here,
    // so the only paths out of this function are "all of them held" or "none of them held".
    releaseAll();
    throw err;
  }
  return { ids: handles.map((h) => h.id), handles, releaseAll };
}

// ── REMOTE RESERVATION (W1-T509) — a substrate every writer can see ──────────────────────────
// Everything above is local-only, invisible across hosts: a worker sandbox's `dir` is discarded
// on exit. `refs/rmd-id/` is the shared substrate, and only ONE push shape actually locks — an
// ORPHAN commit (no parents) to the id's own ref, since two writers can never share that payload.
// A tag, an empty-value `--force-with-lease`, and a local-only `update-ref` all measured as NOT
// locking (see forensics). The namespace sits outside a default `git fetch` and outside
// `reapBranchesCommand`'s `refs/heads/`-only view.
// Why: docs/forensics/task-id-reservation.md#remote-reservation-w1-t509.

/** W1-T3640: THE MODULE'S SINGLE WALL-CLOCK CONSTRUCTION, consolidated so the clock census row
 *  fell rather than grew; the one seam a full migration onto src/lib/clock.ts replaces. W1-T5279's
 *  age read already goes through that port ({@link RemoteReserveDeps.clock}). */
function reservationNowIso(): string {
  return new Date().toISOString();
}

/** The ref a reserved id occupies. Suffix-aware by construction: the id is the whole token, so
 *  `W1-T1` and `W1-T1B` are different refs and neither folds onto the other. */
export function taskIdReservationRef(taskId: string): string {
  return `refs/rmd-id/${taskId}`;
}

/** The outcome of one remote reservation attempt. `taken` is contention (advance); `unreachable`
 *  is a failed READ of the world and must never be read as "free" — the fail-closed direction. */
export type RemoteReserveOutcome = "created" | "taken" | "unreachable" | "local" | "refused" | "unknown";

/** Matches a DEFAULT-FAMILY reservation ref and captures its number. Anchored at both ends so a
 *  suffixed id (`W1-T1B`) is NOT read as the bare number; `[0-9]` not `\d` since a POSIX engine drops the latter silently. */
export const RESERVATION_REF_RE = /(?:^|\s)refs\/rmd-id\/W1-T([0-9]+)$/;

/**
 * Every ALLOCATABLE id `refs/rmd-id/` already holds on origin, from ONE `ls-remote` — one round
 * trip against one failed push per taken id otherwise. The filter is load-bearing: this namespace
 * also holds refs far above {@link MAX_ALLOCATABLE_TASK_ID}, which a raw maximum would seed from
 * permanently. `"unknown"` on a read failure degrades to the slower walk instead of refusing —
 * deliberately the opposite of {@link RemoteRefReserver.attempt}'s fail-closed posture.
 * Why: docs/forensics/task-id-reservation.md#remotereservedtaskids.
 */
export function remoteReservedTaskIds(
  run: (args: string[]) => { status: number; stdout: string; stderr: string },
): number[] | "unknown" {
  return driveSync(remoteReservedTaskIdsSteps(run));
}

function* remoteReservedTaskIdsSteps(run: AnyGitRun): Protocol<number[] | "unknown"> {
  let res: GitAnswer;
  try {
    res = yield* call(() => run(["ls-remote", "origin", "refs/rmd-id/*"]));
  } catch {
    return "unknown"; // a thrown runner reads identically to a non-zero exit: both fall back to the walk
  }
  if (res.status !== 0) return "unknown";
  const ids: number[] = [];
  for (const line of (res.stdout ?? "").split("\n")) {
    const m = RESERVATION_REF_RE.exec(line.trimEnd());
    if (!m) continue;
    const n = Number(m[1]);
    if (isAllocatableTaskId(n)) ids.push(n);
  }
  return ids;
}

/** The lowest id no listed reservation holds. `"unknown"` when unreadable or empty — both mean "no
 *  floor to raise to", and neither may LOWER a caller's own start ({@link reserveTaskIdRemote}'s `Math.max`). */
export function reservationFloorFrom(ids: number[] | "unknown"): number | "unknown" {
  if (ids === "unknown" || ids.length === 0) return "unknown";
  return Math.max(...ids) + 1;
}

export interface RemoteRefReserver {
  /** A payload unique to THIS writer. Two writers must never produce the same value, or a
   *  shared-anchor remote (which treats a matching push as a no-op success) stops locking. */
  mintAnchor(): string;
  /** The branch that will file this reservation, when the reserver can determine one. `main`
   *  cannot ever be that filer, so {@link reserveTaskIdRemote} refuses before it writes a claim
   *  that a later branch could never match. */
  filingBranch?(): string;
  /** Create-if-absent of {@link taskIdReservationRef}. Never throws — an unreachable remote is an
   *  OUTCOME, because a thrown error at this seam reads identically to contention at the caller. */
  attempt(taskId: string, anchor: string): RemoteReserveOutcome;
  /** Takes over a `main` holder, or one whose branch is absent or unknown past {@link RESERVATION_PUSH_GRACE_MS}, from current
   *  code only (W1-T6026), as a child commit of the claim, never a delete. A live or fresh holder stays `taken`. */
  reclaim?(taskId: string): RemoteReserveOutcome;
  takeoverOf?(taskId: string): ReservationTakeover | undefined;
  /** Stderr from the latest failed attempt, retained so a refusal can name the evidence. */
  lastAttemptStderr?(): string | undefined;
  /** OPTIONAL, an optimisation only: the lowest id above every reservation this remote already
   *  holds, so {@link reserveTaskIdRemote} can start there instead of re-probing. Never a
   *  correctness input — a floor too LOW only costs attempts, one too HIGH only skips burned ids.
   *  `refresh` re-reads the namespace instead of answering from the cached read: {@link reserveTaskIdRemote}
   *  asks for it only after an id came back taken (W1-T17682). */
  reservedFloor?(refresh?: boolean): number | "unknown";
  /**
   * THE MINTER FIX (W1-T3640): re-records `taskId`'s reservation to name `branch` as its holder,
   * once that branch exists — the ordinary fleet-daemon case is a mint from a detached HEAD, where
   * `mintAnchor` could only ever write the literal `"unknown"`, which is why every id it reserved
   * needed a hand-written `unknown -> <itself>` note before `task-id-existence`'s holder check
   * would pass it (docs/forensics/task-id-existence-check.md's own comment on the gate names the
   * scale of it). The run branch that will actually FILE the id exists moments later, so calling
   * this once it does lets the reservation name its real filer and need no note at all.
   *
   * A no-op returning `false` when: `branch` is falsy or itself `"unknown"` (nothing NEW to
   * record — `unknown` stays representable, and the gate's own hand-off escape still covers it
   * unchanged); `taskId` was never won through THIS reserver instance (nothing safe to amend); or
   * the amending push itself fails. Never throws — a failed amendment leaves the original
   * reservation exactly as minted, which is the pre-existing, already-handled state.
   *
   * OPTIONAL: only {@link gitRemoteRefReserver}'s real, git-backed reserver implements it: a test
   * double may omit it entirely, exactly like {@link reservedFloor}.
   */
  recordFilingBranch?(taskId: string, branch: string): boolean;
  wonAnchor?(taskId: string): string | undefined;
}

/** Classifies the reservation push's actual evidence. Unknown errors remain fail-closed, but are
 *  not misreported as an unreachable origin. */
export function classifyReservationPushFailure(stderr: string): RemoteReserveOutcome {
  if (/pre-push\s+REFUSED\./i.test(stderr)) return "local";
  if (/non-fast-forward|already exists|fetch first|rejected/i.test(stderr)) return "taken";
  // W1-T3844: an HTTP client error at receive-pack is the SERVER DECLINING THE WRITE, not an
  // origin we could not reach -- the `info/refs?service=git-receive-pack` GET that precedes every
  // push had to succeed for the transport to get this far. This arm MUST precede `unreachable`:
  // git's usual spelling is `fatal: unable to access '<url>': The requested URL returned error:
  // 403`, and `unable to access` belongs to that pattern, so ordering the other way reports a
  // reachable origin as unreachable.
  if (/RPC failed[^\n]*HTTP 4\d\d|requested URL returned error: 4\d\d/i.test(stderr)) return "refused";
  if (/could not read from remote repository|could not resolve host|unable to access|connection (?:timed out|refused)|network is unreachable|no route to host|ssh: connect to host/i.test(stderr)) {
    return "unreachable";
  }
  return "unknown";
}

/** A rejected create can mean a protected remote refused a ref that was never created. The
 * follow-up fetch proves that distinct case: there is no holder to parse or reclaim, so preserve
 * the original contention outcome and let the bounded scan advance. Any other fetch failure stays
 * indeterminate rather than being mistaken for an absent reservation. */
function reservationRefIsConfirmedAbsent(stderr: string): boolean {
  return /couldn't find remote ref|remote ref .* not found/i.test(stderr);
}

/** Distinguishes CONTENTION from an unreachable remote for existing non-reservation claim callers. */
export function classifyPushFailure(stderr: string): "taken" | "unreachable" {
  return /non-fast-forward|already exists|fetch first|rejected/i.test(stderr) ? "taken" : "unreachable";
}

export interface RemoteReserveDeps {
  /** Runs a git argv; returns its exit status, stdout and stderr. Injected by tests. */
  run(args: string[]): { status: number; stdout: string; stderr: string };
  /** Overrides the anchor for a test that needs two writers to be distinguishable. */
  anchor?: () => string;
  /**
   * The branch that will file this reservation when the caller owns an explicit, isolated landing
   * branch rather than its current checkout's branch. `main` remains refused by
   * {@link reserveTaskIdRemote}; this only lets a caller name the real non-main filer before the
   * landing branch exists locally.
   */
  filingBranch?: string;
  /** W1-T3742: capture the takeover hand-off line; defaults to the real console. */
  say?: (line: string) => void;
  /** W1-T5279: the clock a holder's age is read against; defaults to {@link systemClock}. */
  clock?: Clock;
  /** W1-T6026: anything but `current` refuses a takeover; absent, ungated (next-task-id passes {@link reservationPolicyCurrency}). */
  policyCurrency?: () => ReservationPolicyCurrency;
}

export interface ReservationHolderLine {
  branch: string;
  pid?: number;
  host?: string;
  startedAt?: string;
  source?: string;
  takenOverFrom?: string;
}

export type ParsedReservationHolderLine =
  | { status: "known"; holder: ReservationHolderLine }
  | { status: "legacy" }
  | { status: "unreadable"; reason: string; readonly recorded?: ReservationHolderLine };

function holderValue(v: string): string {
  return encodeURIComponent(v).replace(/%20/g, "+");
}

function unholderValue(v: string): string {
  return decodeURIComponent(v.replace(/\+/g, "%20"));
}

/** The branch a filer is on RIGHT NOW, or the literal `"unknown"` when none can be resolved (a
 *  detached HEAD with no `GITHUB_HEAD_REF`) — the value {@link gitRemoteRefReserver.mintAnchor}
 *  records at mint time, and the value a later call to {@link RemoteRefReserver.recordFilingBranch}
 *  re-resolves once the run branch that will actually file the id exists. Exported so that later
 *  caller can ask "what branch am I on NOW" without duplicating the resolution order. */
export function currentBranch(run: RemoteReserveDeps["run"]): string {
  return driveSync(currentBranchSteps(run));
}

function* currentBranchSteps(run: AnyGitRun): Protocol<string> {
  if (process.env.GITHUB_HEAD_REF) return process.env.GITHUB_HEAD_REF;
  const symbolic = yield* call(() => run(["symbolic-ref", "--quiet", "--short", "HEAD"]));
  if (symbolic.status === 0 && symbolic.stdout.trim()) return symbolic.stdout.trim();
  const abbrev = yield* call(() => run(["rev-parse", "--abbrev-ref", "HEAD"]));
  if (abbrev.status === 0 && abbrev.stdout.trim() && abbrev.stdout.trim() !== "HEAD") return abbrev.stdout.trim();
  return "unknown";
}

export function formatReservationHolderLine(holder: ReservationHolderLine): string {
  const parts = [`branch=${holderValue(holder.branch)}`];
  if (holder.pid !== undefined) parts.push(`pid=${holder.pid}`);
  if (holder.host !== undefined) parts.push(`host=${holderValue(holder.host)}`);
  if (holder.startedAt !== undefined) parts.push(`started_at=${holderValue(holder.startedAt)}`);
  if (holder.source !== undefined) parts.push(`source=${holderValue(holder.source)}`);
  if (holder.takenOverFrom !== undefined) parts.push(`taken_over_from=${holderValue(holder.takenOverFrom)}`);
  return `rmd-id holder ${parts.join(" ")}`;
}

export function formatReservationAnchorMessage(holder: ReservationHolderLine): string {
  const who = holder.pid !== undefined && holder.host ? `${holder.pid}@${holder.host}` : holder.branch;
  return `rmd-id reservation ${who} ${holder.startedAt ?? reservationNowIso()}\n\n${formatReservationHolderLine(holder)}`;
}

export function formatHandMintReservationMessage(taskId: string, holder: ReservationHolderLine): string {
  return `reserve ${taskId} ${holder.branch}\n\n${formatReservationHolderLine({ ...holder, source: holder.source ?? "hand-mint" })}`;
}

// W1-T3742: the single pasteable hand-off line, shared by mint and its tests.
export function reservationHandoffNoteLine(holderBranch: string, filerBranch: string): string {
  return `reservation hand-off: ${holderBranch} -> ${filerBranch}`;
}

export function parseReservationHolderLine(message: string): ParsedReservationHolderLine {
  const line = message.split(/\r?\n/).find((l) => l.startsWith("rmd-id holder "));
  if (!line) return { status: "legacy" };
  const values = new Map<string, string>();
  for (const token of line.slice("rmd-id holder ".length).trim().split(/[ \t]+/)) {
    if (!token) continue;
    const eq = token.indexOf("=");
    if (eq < 1) return { status: "unreadable", reason: `malformed token ${token}` };
    const key = token.slice(0, eq);
    const value = token.slice(eq + 1);
    try {
      values.set(key, unholderValue(value));
    } catch {
      return { status: "unreadable", reason: `malformed value for ${key}` };
    }
  }
  const branch = values.get("branch");
  if (!branch || branch === "unknown") return missingBranchHolder(values);
  const pidRaw = values.get("pid");
  const pid = pidRaw === undefined ? undefined : Number(pidRaw);
  if (pidRaw !== undefined && !Number.isInteger(pid)) return { status: "unreadable", reason: "malformed pid" };
  return {
    status: "known",
    holder: {
      branch,
      pid,
      host: values.get("host"),
      startedAt: values.get("started_at"),
      source: values.get("source"),
      takenOverFrom: values.get("taken_over_from"),
    },
  };
}

/** W1-T6026: keeps a branch=unknown holder's started_at, NON-enumerably so the pinned `{ status, reason }` shape holds. */
function missingBranchHolder(values: Map<string, string>): ParsedReservationHolderLine {
  const pid = Number(values.get("pid"));
  const recorded: ReservationHolderLine = { branch: "unknown", pid: Number.isInteger(pid) ? pid : undefined, host: values.get("host"), startedAt: values.get("started_at") };
  const parsed: ParsedReservationHolderLine = { status: "unreadable", reason: "missing branch" };
  Object.defineProperty(parsed, "recorded", { value: recorded, enumerable: false });
  return parsed;
}

/** The one condition behind repairable reservations. `unreadable` is deliberately separate from
 * `unattributable`: the latter is an explicit `unknown` or `main` holder, while the former lacks
 * enough evidence to take over safely. */
export type ReservationHolderDrift = "reclaimable" | "held" | "unattributable" | "unreadable";

/** Whether the remote could prove the named holder branch is still present. */
export type ReservationHolderBranchPresence = "present" | "absent" | "unreadable";

/**
 * W1-T5279: every filer reserves BEFORE it pushes its branch, so an absent branch on a fresh
 * reservation is a filer mid-flight, not an abandoned one (W1-T5209 was taken over 21s after it
 * was reserved). Sized from the reservation refs numbered 5000-5299 against each holder branch's first PR
 * open (2026-10-02): of 171 reservations, 167 opened within 30 min and 168 within 2 h; p50 34s.
 */
export const RESERVATION_PUSH_GRACE_MS = 2 * 60 * 60 * 1000;

function reservationIsFresh(startedAt: string | undefined, clock: Clock): boolean {
  const started = startedAt === undefined ? Number.NaN : Date.parse(startedAt);
  return Number.isFinite(started) && Math.abs(clock.now() - started) < RESERVATION_PUSH_GRACE_MS;
}

export function reservationHolderDrift(
  parsed: ParsedReservationHolderLine,
  branchPresence: ReservationHolderBranchPresence,
  clock: Clock = systemClock,
): ReservationHolderDrift {
  if (parsed.status === "known") {
    if (parsed.holder.branch === "main") return "unattributable";
    if (branchPresence === "present") return "held";
    if (branchPresence === "absent") return reservationIsFresh(parsed.holder.startedAt, clock) ? "held" : "reclaimable";
    return "unreadable";
  }
  if (parsed.status === "unreadable" && parsed.reason === "missing branch") {
    return reservationIsFresh(parsed.recorded?.startedAt, clock) ? "held" : "unattributable";
  }
  return "unreadable";
}

export interface ReservationTakeover {
  from: string;
  pid?: number;
  host?: string;
  startedAt?: string;
  ageMs?: number;
}

function reservationTakeover(from: string, parsed: ParsedReservationHolderLine, clock: Clock): ReservationTakeover {
  const prior = parsed.status === "known" ? parsed.holder : parsed.status === "unreadable" ? parsed.recorded : undefined;
  const started = prior?.startedAt === undefined ? Number.NaN : Date.parse(prior.startedAt);
  return { from, pid: prior?.pid, host: prior?.host, startedAt: prior?.startedAt, ageMs: Number.isFinite(started) ? clock.now() - started : undefined };
}

function reservationAge(ms: number): string {
  if (ms < 120_000) return `${Math.floor(ms / 1000)}s`;
  if (ms < 2 * 3_600_000) return `${Math.floor(ms / 60_000)}m`;
  return `${Math.floor(ms / 3_600_000)}h`;
}

/** The suffix next-task-id prints ON its RESERVED line, so `| grep RESERVED` cannot drop a takeover. */
export function describeReservationTakeover(t: ReservationTakeover): string {
  const age = t.ageMs === undefined ? "age unknown" : `${reservationAge(t.ageMs)} old`;
  return `TAKEN OVER from ${t.from} (${t.pid ?? "?"}@${t.host ?? "?"}, reserved ${t.startedAt ?? "?"}, ${age})`;
}

export const RESERVATION_POLICY_PATH = "src/lib/task-id-reservation.ts";

export type ReservationPolicyCurrency =
  | { status: "current" }
  | { status: "differs"; loaded: string; main: string }
  | { status: "unprovable"; reason: string };

/** W1-T6026: is the LOADED module origin/main's blob? W1-T5997 was taken over by code 687 commits behind. */
export function reservationPolicyCurrency(modulePath: string = fileURLToPath(import.meta.url)): ReservationPolicyCurrency {
  const git = (args: string[]) => spawnSync("git", ["-C", dirname(modulePath), ...args], { encoding: "utf8" });
  return driveSync(policyCurrencySteps(modulePath, git));
}

/** {@link reservationPolicyCurrency} off the daemon loop, through {@link gitReservationRunnerAsync}. */
export function reservationPolicyCurrencyAsync(modulePath: string = fileURLToPath(import.meta.url)): Promise<ReservationPolicyCurrency> {
  return driveAsync(policyCurrencySteps(modulePath, gitReservationRunnerAsync(dirname(modulePath))));
}

function* policyCurrencySteps(
  modulePath: string,
  git: (args: string[]) => { status: number | null; stdout: string; stderr: string } | Promise<GitAnswer>,
): Protocol<ReservationPolicyCurrency> {
  const loaded = yield* call(() => git(["hash-object", modulePath]));
  if (loaded.status !== 0) return { status: "unprovable", reason: `git hash-object ${modulePath} failed: ${String(loaded.stderr).trim()}` };
  const main = yield* call(() => git(["rev-parse", "--verify", "--quiet", `origin/main:${RESERVATION_POLICY_PATH}`]));
  if (main.status !== 0) return { status: "unprovable", reason: `origin/main:${RESERVATION_POLICY_PATH} is unreadable` };
  const [l, m] = [loaded.stdout.trim(), main.stdout.trim()];
  return l === m ? { status: "current" } : { status: "differs", loaded: l, main: m };
}

function staleTakeoverRefusal(taskId: string, c: Exclude<ReservationPolicyCurrency, { status: "current" }>): string {
  const why = c.status === "differs"
    ? `this reservation module (blob ${c.loaded}) differs from origin/main's (${c.main})`
    : `this reservation module cannot be proven current (${c.reason})`;
  return `not taking over ${taskId}: ${why}; advancing to the next id`;
}

type RemoteHolderBranchRead = { presence: ReservationHolderBranchPresence; reason?: string };

function* remoteHolderBranchPresenceSteps(branch: string, run: AnyGitRun): Protocol<RemoteHolderBranchRead> {
  let result: GitAnswer;
  try {
    result = yield* call(() => run(["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`]));
  } catch (error) {
    return { presence: "unreadable", reason: `holder branch read threw: ${String(error)}` };
  }
  if (result.status === 0 && result.stdout.trim()) return { presence: "present" };
  if (result.status === 2) return { presence: "absent" };
  return { presence: "unreadable", reason: result.stderr || `holder branch read exited ${result.status}` };
}

/** W1-T8915: why an anchor may not reach `<anchor>:<ref>` (empty = ref DELETE, `+` = force,
 *  `-` = option), else `undefined`. Syntactic only: the push itself resolves the name. */
export function reservationAnchorProblem(anchor: unknown): string | undefined {
  if (typeof anchor !== "string") return `anchor is ${typeof anchor}, not an object name`;
  if (anchor.trim() === "") return "anchor is empty, and `:<ref>` is git's ref-DELETE syntax";
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(anchor)) return `anchor ${JSON.stringify(anchor.slice(0, 80))} is not one object name`;
  return undefined;
}

const ANCHOR_REFUSAL = "invalid reservation anchor";

function anchorGitFailure(step: string, res: { status: number; stderr: string }): string {
  const said = String(res.stderr ?? "").trim() || "(no stderr was emitted)";
  const cause = /insufficient permission|unable to create temporary file|permission denied|read-only file system/i.test(said)
    ? "the local object database is not writable"
    : /author identity unknown|empty ident|auto-detect|tell me who you are|no email was given/i.test(said)
      ? "no git identity is configured"
      : step === "hash-object" ? "the empty tree could not be hashed" : "the anchor commit could not be written";
  return `git ${step} exited ${res.status}: ${cause}. git said:\n${said}`;
}

/** W1-T8915: the anchor commit, BOTH git statuses and outputs checked; never a network diagnosis.
 *  `message` runs after the tree is hashed and may itself read git (the filing branch). */
function* commitReservationAnchorSteps(
  run: AnyGitRun,
  message: () => Protocol<string>,
  parent?: string,
): Protocol<{ sha: string } | { reason: string }> {
  const tree = yield* call(() => run(["hash-object", "-t", "tree", "/dev/null"]));
  if (tree.status !== 0) return { reason: anchorGitFailure("hash-object", tree) };
  const treeSha = String(tree.stdout ?? "").trim();
  const treeProblem = reservationAnchorProblem(treeSha);
  if (treeProblem) return { reason: `git hash-object exited 0 but printed no usable tree id (${treeProblem})` };
  const msg = yield* message();
  const commit = yield* call(() => run(parent ? ["commit-tree", treeSha, "-p", parent, "-m", msg] : ["commit-tree", treeSha, "-m", msg]));
  if (commit.status !== 0) return { reason: anchorGitFailure("commit-tree", commit) };
  const sha = String(commit.stdout ?? "").trim();
  const shaProblem = reservationAnchorProblem(sha);
  if (shaProblem) return { reason: `git commit-tree exited 0 but printed no usable commit id (${shaProblem})` };
  return { sha };
}

/** A protocol step that reads no git: the anchor message once its holder fields are known. */
function* computed<T>(value: () => T): Protocol<T> {
  return yield* call(value);
}

/** What {@link reserverProtocol} runs over: the caller's git and claim-ref guard, sync or awaited. */
type ReserverProtocolInput = Omit<RemoteReserveDeps, "run" | "policyCurrency"> & {
  run: AnyGitRun;
  guard: (ref: string) => void | Promise<void>;
  policyCurrency?: () => ReservationPolicyCurrency | Promise<ReservationPolicyCurrency>;
  /** A value unique to one mint, added to the anchor message. Two awaited mints in ONE process can share pid,
   *  host and millisecond; without it their anchors are the same commit and both pushes succeed. */
  writerToken?: () => string;
};

/** The reserver's methods as protocols; {@link gitRemoteRefReserver} drives them sync, {@link gitRemoteRefReserverAsync} awaited. */
interface ReserverProtocol {
  filingBranch(): Protocol<string>;
  reservedFloor(refresh?: boolean): Protocol<number | "unknown">;
  mintAnchor(): Protocol<string>;
  attempt(taskId: string, anchor: string): Protocol<RemoteReserveOutcome>;
  reclaim(taskId: string): Protocol<RemoteReserveOutcome>;
  recordFilingBranch(taskId: string, branch: string): Protocol<boolean>;
  lastAttemptStderr(): string | undefined;
  takeoverOf(taskId: string): ReservationTakeover | undefined;
  wonAnchor(taskId: string): string | undefined;
}

function reserverProtocol(deps: ReserverProtocolInput): ReserverProtocol {
  // Cached once per reserver INSTANCE, not per attempt — a block makes N calls, and the push
  // staying the claim means a stale floor only costs attempts, never a wrong id.
  let floor: number | "unknown" | undefined;
  let lastStderr: string | undefined;
  // The anchor THIS instance most recently WON for a given id, populated only by a successful
  // `attempt()` below. `recordFilingBranch` amends only off an anchor recorded here, never off a
  // caller-supplied sha — the only anchors it is safe to fast-forward past are ones this instance
  // itself confirmed it holds.
  const wonAnchors = new Map<string, string>();
  const takeovers = new Map<string, ReservationTakeover>();
  const run = deps.run;
  function* filingBranch(): Protocol<string> {
    return deps.filingBranch ?? (yield* currentBranchSteps(run));
  }
  return {
    filingBranch,
    lastAttemptStderr() {
      return lastStderr;
    },
    *reservedFloor(refresh = false) {
      if (floor === undefined || refresh) floor = reservationFloorFrom(yield* remoteReservedTaskIdsSteps(run));
      return floor;
    },
    *mintAnchor() {
      const made = deps.anchor
        ? { sha: deps.anchor() }
        : yield* commitReservationAnchorSteps(run, function* () {
          const branch = yield* filingBranch();
          const message = yield* computed(() => formatReservationAnchorMessage({
            branch,
            pid: process.pid,
            host: hostname(),
            startedAt: reservationNowIso(),
            source: "automatic",
          }));
          return deps.writerToken ? `${message}\n\nrmd-id writer ${deps.writerToken()}` : message;
        });
      const reason = "reason" in made ? made.reason : reservationAnchorProblem(made.sha);
      if (reason !== undefined || "reason" in made) {
        throw new TaskIdReservationError(
          `cannot create a reservation anchor locally — ${reason}\n` +
            "Refused before any push: nothing was claimed and no remote ref was touched.",
          { outcome: "local" },
        );
      }
      return made.sha;
    },
    *attempt(taskId, anchor) {
      const problem = reservationAnchorProblem(anchor);
      if (problem) {
        lastStderr = `${ANCHOR_REFUSAL}: ${problem}; refused before any push`;
        return "local";
      }
      yield* call(() => deps.guard(taskIdReservationRef(taskId)));
      const res = yield* call(() => run(["push", "origin", `${anchor}:${taskIdReservationRef(taskId)}`]));
      if (res.status === 0) {
        lastStderr = undefined;
        wonAnchors.set(taskId, anchor);
        return "created";
      }
      lastStderr = res.stderr;
      return classifyReservationPushFailure(res.stderr);
    },
    *reclaim(taskId) {
      const branch = yield* filingBranch();
      if (branch === "unknown" || branch === "main") {
        lastStderr = `cannot reclaim ${taskId} without a filing branch`;
        return "unknown";
      }
      const ref = taskIdReservationRef(taskId);
      const fetched = yield* call(() => run(["fetch", "origin", ref]));
      if (fetched.status !== 0) {
        lastStderr = fetched.stderr;
        if (classifyReservationPushFailure(fetched.stderr) === "unreachable") return "unreachable";
        // `attempt` already observed a contention-style rejection. When fetch confirms the ref
        // does not exist, that rejection was a protected write rather than a holder, so there is
        // nothing to repair and the caller must continue its bounded scan.
        if (reservationRefIsConfirmedAbsent(fetched.stderr)) return "taken";
        return "unknown";
      }
      const body = yield* call(() => run(["log", "-1", "--format=%B", "FETCH_HEAD"]));
      if (body.status !== 0 || !body.stdout.trim()) {
        lastStderr = body.stderr || "reservation holder is unreadable";
        return "unknown";
      }
      const parsed = parseReservationHolderLine(body.stdout);
      let branchRead: RemoteHolderBranchRead = { presence: "unreadable" };
      if (parsed.status === "known") branchRead = yield* remoteHolderBranchPresenceSteps(parsed.holder.branch, run);
      const drift = reservationHolderDrift(parsed, branchRead.presence, deps.clock);
      if (drift === "held") return "taken";
      if (drift === "unreadable") {
        lastStderr = branchRead.reason ?? "reservation holder is unreadable; refusing takeover";
        return "unknown";
      }
      const policyCurrency = deps.policyCurrency;
      const currency = policyCurrency === undefined ? undefined : yield* call(() => policyCurrency());
      if (currency && currency.status !== "current") {
        (deps.say ?? console.log)(staleTakeoverRefusal(taskId, currency));
        return "taken";
      }
      const takenOverFrom = parsed.status === "known" ? parsed.holder.branch : "unknown";
      const made = yield* commitReservationAnchorSteps(run, () => computed(() => formatReservationAnchorMessage({
        branch,
        pid: process.pid,
        host: hostname(),
        startedAt: reservationNowIso(),
        source: "reclaimed",
        takenOverFrom,
      })), "FETCH_HEAD");
      // W1-T8915: an empty amend here would DELETE the foreign holder's ref, not take it over.
      if ("reason" in made) {
        lastStderr = `${ANCHOR_REFUSAL}: ${made.reason}`;
        return "local";
      }
      const amended = made.sha;
      yield* call(() => deps.guard(ref));
      const pushed = yield* call(() => run(["push", "origin", `${amended}:${ref}`]));
      if (pushed.status !== 0) {
        lastStderr = pushed.stderr;
        return classifyReservationPushFailure(pushed.stderr);
      }
      lastStderr = undefined;
      wonAnchors.set(taskId, amended);
      // W1-T3742: print only when the recorded holder differs from the filer.
      if (takenOverFrom !== branch) {
        takeovers.set(taskId, reservationTakeover(takenOverFrom, parsed, deps.clock ?? systemClock));
        (deps.say ?? console.log)(reservationHandoffNoteLine(takenOverFrom, branch));
      }
      return "created";
    },
    takeoverOf(taskId) {
      return takeovers.get(taskId);
    },
    wonAnchor(taskId) {
      return wonAnchors.get(taskId);
    },
    *recordFilingBranch(taskId, branch) {
      if (!branch || branch === "unknown") return false;
      const previousAnchor = wonAnchors.get(taskId);
      if (!previousAnchor) return false;
      const msg = () => computed(() => formatReservationAnchorMessage({ branch, pid: process.pid, host: hostname(), startedAt: reservationNowIso(), source: "automatic" }));
      const made = yield* commitReservationAnchorSteps(run, msg, previousAnchor);
      if ("reason" in made) {
        lastStderr = `${ANCHOR_REFUSAL}: ${made.reason}`;
        return false;
      }
      const amended = made.sha;
      yield* call(() => deps.guard(taskIdReservationRef(taskId)));
      const res = yield* call(() => run(["push", "origin", `${amended}:${taskIdReservationRef(taskId)}`]));
      if (res.status !== 0) {
        lastStderr = res.stderr;
        return false;
      }
      lastStderr = undefined;
      wonAnchors.set(taskId, amended);
      return true;
    },
  };
}

/** The real reserver: an orphan commit over the empty tree, pushed to the id's own ref. `commit-tree`
 *  with NO `-p` is what makes the payload unrelated to every other writer's (see the module-level
 *  note above); the message carries pid+host+time plus a parseable holder line, so an operator can
 *  see which branch or lane owns a stuck reservation. */
export function gitRemoteRefReserver(deps: RemoteReserveDeps): RemoteRefReserver {
  const p = reserverProtocol({ ...deps, guard: (ref) => assertClaimRefPushAllowed(deps.run, ref) });
  return {
    filingBranch: () => driveSync(p.filingBranch()),
    lastAttemptStderr: p.lastAttemptStderr,
    reservedFloor: (refresh?: boolean) => driveSync(p.reservedFloor(refresh)),
    mintAnchor: () => driveSync(p.mintAnchor()),
    attempt: (taskId, anchor) => driveSync(p.attempt(taskId, anchor)),
    reclaim: (taskId) => driveSync(p.reclaim(taskId)),
    takeoverOf: p.takeoverOf,
    wonAnchor: p.wonAnchor,
    recordFilingBranch: (taskId, branch) => driveSync(p.recordFilingBranch(taskId, branch)),
  };
}

/** {@link RemoteRefReserver} with its git awaited: the daemon loop's reserver (W1-T13183). */
export interface AsyncRemoteRefReserver {
  mintAnchor(): Promise<string>;
  filingBranch?(): Promise<string>;
  attempt(taskId: string, anchor: string): Promise<RemoteReserveOutcome>;
  reclaim?(taskId: string): Promise<RemoteReserveOutcome>;
  takeoverOf?(taskId: string): ReservationTakeover | undefined;
  lastAttemptStderr?(): string | undefined;
  reservedFloor?(refresh?: boolean): Promise<number | "unknown">;
  recordFilingBranch?(taskId: string, branch: string): Promise<boolean>;
  wonAnchor?(taskId: string): string | undefined;
}

/** {@link RemoteReserveDeps} with an awaited git runner and policy read. */
export type RemoteReserveAsyncInput = Omit<RemoteReserveDeps, "run" | "policyCurrency"> & {
  run: (args: string[]) => Promise<GitAnswer>;
  policyCurrency?: () => Promise<ReservationPolicyCurrency>;
};

/** {@link gitRemoteRefReserver} for the daemon loop: the same protocol, every git call awaited. The
 *  create-if-absent push to `refs/rmd-id/<id>` stays the one lock, so two writers still get one holder. */
export function gitRemoteRefReserverAsync(deps: RemoteReserveAsyncInput): AsyncRemoteRefReserver {
  const p = reserverProtocol({
    ...deps,
    guard: (ref) => assertClaimRefPushAllowedAsync(deps.run, ref),
    writerToken: () => randomBytes(8).toString("hex"),
  });
  return {
    filingBranch: () => driveAsync(p.filingBranch()),
    lastAttemptStderr: p.lastAttemptStderr,
    reservedFloor: (refresh?: boolean) => driveAsync(p.reservedFloor(refresh)),
    mintAnchor: () => driveAsync(p.mintAnchor()),
    attempt: (taskId, anchor) => driveAsync(p.attempt(taskId, anchor)),
    reclaim: (taskId) => driveAsync(p.reclaim(taskId)),
    takeoverOf: p.takeoverOf,
    wonAnchor: p.wonAnchor,
    recordFilingBranch: (taskId, branch) => driveAsync(p.recordFilingBranch(taskId, branch)),
  };
}

export interface ReserveRemoteOpts {
  /** How far above `startId` to advance before refusing. Bounded and LOUD: an unbounded retry
   *  against a network service risks exhausting a shared rate limit this same host shares with
   *  other callers (docs/forensics/task-id-reservation.md#reserveremoteopts-maxscan). */
  maxScan?: number;
  /** Renders `W1-T<n>`; injected only so a test can drive a different workstream prefix. */
  idFor?: (n: number) => string;
}

export interface RemoteReservationHandle {
  readonly id: number;
  readonly taskId: string;
  readonly ref: string;
  readonly anchor: string;
  readonly attempts: number;
  readonly takenOver?: ReservationTakeover;
}

/** The machine-readable fields a {@link TaskIdReservationError} contributes to a ledger row, so an
 *  operator can tell an unreachable origin from an exhausted range from a local fault. `null` keeps the key PRESENT for a later `zgrep`. */
export function idReservationFailureFields(e: TaskIdReservationError): Record<string, unknown> {
  return { id: e.taskId ?? null, ref: e.ref ?? null, outcome: e.outcome ?? null, error: e.message };
}

export function reservationTakeoverFields(h: Pick<RemoteReservationHandle, "taskId" | "ref">, t: ReservationTakeover): Record<string, unknown> {
  return { task_id: h.taskId, ref: h.ref, taken_over_from: t.from, holder_pid: t.pid ?? null, holder_host: t.host ?? null, holder_started_at: t.startedAt ?? null, age_ms: t.ageMs ?? null };
}

type ReservationLaneLog = { lane: string; log?: (step: string, fields: Record<string, unknown>) => void };

/** The `reservation.taken_over` row a gated reserver writes when a reclaim took a holder over. */
function logTakeover(deps: ReservationLaneLog, taskId: string, outcome: RemoteReserveOutcome, takeover: ReservationTakeover | undefined): void {
  if (outcome === "created" && takeover) {
    deps.log?.("reservation.taken_over", {
      lane: deps.lane,
      ...reservationTakeoverFields({ taskId, ref: taskIdReservationRef(taskId) }, takeover),
    });
  }
}

export function gatedRemoteRefReserver(deps: RemoteReserveDeps & ReservationLaneLog): RemoteRefReserver {
  const base = gitRemoteRefReserver({ ...deps, policyCurrency: deps.policyCurrency ?? reservationPolicyCurrency });
  return {
    ...base,
    reclaim(taskId) {
      const outcome = base.reclaim!(taskId);
      logTakeover(deps, taskId, outcome, base.takeoverOf!(taskId));
      return outcome;
    },
  };
}

/** {@link gatedRemoteRefReserver} for the daemon loop: git and the policy read awaited (W1-T13183). */
export function gatedRemoteRefReserverAsync(deps: RemoteReserveAsyncInput & ReservationLaneLog): AsyncRemoteRefReserver {
  const base = gitRemoteRefReserverAsync({ ...deps, policyCurrency: deps.policyCurrency ?? (() => reservationPolicyCurrencyAsync()) });
  return {
    ...base,
    async reclaim(taskId) {
      const outcome = await base.reclaim!(taskId);
      logTakeover(deps, taskId, outcome, base.takeoverOf!(taskId));
      return outcome;
    },
  };
}

/**
 * Run `body`; on a {@link TaskIdReservationError} emit ONE durable ledger row under `step` before
 * rethrowing UNCHANGED. Any other error passes through untouched and unlogged — one policy
 * instead of three lane-local `catch` blocks (triage, plan, approve) that had drifted. `extra` is
 * spread FIRST so a lane-specific key leads without shadowing {@link idReservationFailureFields}.
 * Why: docs/forensics/task-id-reservation.md#withidreservationlogging.
 */
export function withIdReservationLogging<T>(
  log: (step: string, extra?: Record<string, unknown>) => void,
  step: string,
  body: () => T,
  extra: Record<string, unknown> = {},
): T {
  try {
    return body();
  } catch (e) {
    if (e instanceof TaskIdReservationError) log(step, { ...extra, ...idReservationFailureFields(e) });
    throw e;
  }
}

/** {@link withIdReservationLogging} for an awaited reservation. */
export async function withIdReservationLoggingAsync<T>(
  log: (step: string, extra?: Record<string, unknown>) => void,
  step: string,
  body: () => Promise<T>,
  extra: Record<string, unknown> = {},
): Promise<T> {
  try {
    return await body();
  } catch (e) {
    if (e instanceof TaskIdReservationError) log(step, { ...extra, ...idReservationFailureFields(e) });
    throw e;
  }
}

/**
 * Reserve the first id at or above `startId` no other writer holds ON THE REMOTE. Same policy as
 * {@link reserveTaskIdFrom}: contention advances rather than refusing. An unreachable remote
 * refuses to mint rather than reconciling optimistically later, which is what took `origin/main`
 * down twice before this existed. Only a filer refused before any push releases its OWN claim,
 * leased on its sha (task-id-release.ts); nothing releases on merge or another writer's claim.
 * A hole is not a defect; a collision is.
 * Why: docs/forensics/task-id-reservation.md#reservetaskidremote.
 */
export function reserveTaskIdRemote(
  startId: number,
  reserver: RemoteRefReserver,
  opts: ReserveRemoteOpts = {},
): RemoteReservationHandle {
  return driveSync(reserveRemoteSteps(startId, reserver, opts));
}

function* reserveRemoteSteps(
  startId: number,
  reserver: RemoteRefReserver | AsyncRemoteRefReserver,
  opts: ReserveRemoteOpts,
): Protocol<RemoteReservationHandle> {
  const maxScan = opts.maxScan ?? 50;
  const idFor = opts.idFor ?? ((n: number) => `W1-T${n}`);
  // Reject before reading the remote or minting an anchor: the sentinel range is never reservable.
  if (!isAllocatableTaskId(startId)) {
    throw new TaskIdReservationError("task-id allocation range exhausted or invalid — refusing to reserve", { outcome: "exhausted" });
  }
  if (!Number.isSafeInteger(maxScan) || maxScan < 1) {
    throw new TypeError("reserveTaskIdRemote: maxScan must be a positive safe integer");
  }
  // Seeds from the namespace THIS function owns, invisible to the mint's own surfaces — without it
  // the loop rediscovers every prior reservation one failed push at a time (forensics: #reservetaskidremote-seeding).
  // `Math.max` only ever moves the floor UP, and only for the default id family.
  const floor = opts.idFor ? "unknown" : ((yield* call(() => reserver.reservedFloor?.())) ?? "unknown");
  const from = floor === "unknown" ? startId : Math.max(startId, floor);
  if (!isAllocatableTaskId(from)) {
    throw new TaskIdReservationError("task-id allocation range exhausted or invalid — refusing to reserve", { outcome: "exhausted" });
  }
  if ((yield* call(() => reserver.filingBranch?.())) === "main") {
    throw new TaskIdReservationError(
      "cannot reserve a task id from main — main can never be the filing branch, so this claim would be unmatchable",
      { taskId: idFor(from), ref: taskIdReservationRef(idFor(from)), outcome: "local" },
    );
  }
  const anchor = yield* call(() => reserver.mintAnchor());
  const anchorProblem = reservationAnchorProblem(anchor);
  if (anchorProblem) {
    throw new TaskIdReservationError(
      `${ANCHOR_REFUSAL} (${anchorProblem}) — refusing before any push; nothing was claimed`,
      { outcome: "local" },
    );
  }
  let attempts = 0;
  let last = from;
  // W1-T17682: `maxScan` bounds ATTEMPTS, not the id span — a taken id re-reads the namespace and the
  // next attempt jumps above every id it now holds, so under contention the walk stops replaying the
  // fleet's mints one push at a time. The create-if-absent push stays the one lock: a stale floor
  // only costs attempts, never a wrong id.
  for (let n = from; attempts < maxScan && n <= MAX_ALLOCATABLE_TASK_ID; ) {
    attempts++;
    last = n;
    let outcome = yield* call(() => reserver.attempt(idFor(n), anchor));
    if (outcome === "taken" && reserver.reclaim) outcome = yield* call(() => reserver.reclaim!(idFor(n)));
    if (outcome === "created") {
      const takenOver = reserver.takeoverOf?.(idFor(n));
      return { id: n, taskId: idFor(n), ref: taskIdReservationRef(idFor(n)), anchor, attempts, ...(takenOver ? { takenOver } : {}) };
    }
    if (outcome === "unreachable") {
      throw new TaskIdReservationError(
        `cannot reach origin to reserve ${idFor(n)} — refusing to mint rather than minting optimistically, ` +
          "which is the behaviour that has already refused loadPlan on origin/main twice",
        { taskId: idFor(n), ref: taskIdReservationRef(idFor(n)), outcome: "unreachable" },
      );
    }
    if (outcome === "local") {
      const stderr = reserver.lastAttemptStderr?.() ?? "pre-push REFUSED.";
      const refuser = stderr.startsWith(ANCHOR_REFUSAL) ? "a local reservation-anchor check" : "local pre-push gate";
      throw new TaskIdReservationError(
        `${refuser} refused reservation of ${idFor(n)} — refusing to mint. git said:\n${stderr}`,
        { taskId: idFor(n), ref: taskIdReservationRef(idFor(n)), outcome: "local" },
      );
    }
    if (outcome === "refused") {
      const stderr = reserver.lastAttemptStderr?.() ?? "(no stderr was emitted)";
      throw new TaskIdReservationError(
        `origin REFUSED the reservation write for ${idFor(n)} — refusing to mint. The origin is ` +
          "reachable (the receive-pack advertisement succeeded); it is the ref write itself that " +
          "was declined, which an egress policy that permits `refs/heads/*` and no other namespace " +
          "produces. Nothing was claimed. `--no-reserve still yields an id`, as a FLOOR that may " +
          "collide upward — so treat the number as unheld and confirm it before building. " +
          `git said:\n${stderr}`,
        { taskId: idFor(n), ref: taskIdReservationRef(idFor(n)), outcome: "refused" },
      );
    }
    if (outcome === "unknown") {
      const stderr = reserver.lastAttemptStderr?.() ?? "(no stderr was emitted)";
      throw new TaskIdReservationError(
        `UNKNOWN push failure while reserving ${idFor(n)} — refusing to mint. git said:\n${stderr}`,
        { taskId: idFor(n), ref: taskIdReservationRef(idFor(n)), outcome: "unknown" },
      );
    }
    // Taken: only now is a second read worth its cost. Without contention none happens (one read per reserver).
    const fresh = opts.idFor ? "unknown" : ((yield* call(() => reserver.reservedFloor?.(true))) ?? "unknown");
    n = fresh === "unknown" ? n + 1 : Math.max(n + 1, fresh);
  }
  throw new TaskIdReservationError(
    `no free task id in ${idFor(from)}..${idFor(last)} — ` +
      `every one of ${attempts} attempted ids is reserved on origin (attempted ${attempts})`,
    { taskId: idFor(from), outcome: "exhausted" },
  );
}

/** A block of ids reserved on the remote, one ref each — the remote twin of
 *  {@link TaskIdReservationBlock}, with no `releaseAll`: only task-id-release.ts gives back a
 *  refused filer's own claim (see {@link reserveTaskIdRemote}'s own doc). */
export interface RemoteReservationBlock {
  /** The reserved ids, ascending — mirrors {@link TaskIdReservationBlock.ids}. */
  readonly ids: number[];
  /** `idFor` applied to each of {@link ids}, in the same order. */
  readonly taskIds: string[];
  /** {@link taskIdReservationRef} applied to each of {@link taskIds}, in the same order. */
  readonly refs: string[];
  /** The handles, in the same order as {@link ids}. */
  readonly handles: RemoteReservationHandle[];
}

/**
 * Reserve `count` ids at or above `startId`, EACH on the remote — the remote twin of
 * {@link reserveTaskIdBlock}, for a filing that mints N ids needing N refs pushed to the shared
 * store. Chains the same way: each reservation asks above the id the previous one won. Partial
 * acquire throws rather than returning a short block — refs already pushed before a failure stay
 * pushed (see {@link reserveTaskIdRemote}'s own doctrine).
 * Why: docs/forensics/task-id-reservation.md#reservetaskidblockremote.
 */
export function reserveTaskIdBlockRemote(
  startId: number,
  count: number,
  reserver: RemoteRefReserver,
  opts: ReserveRemoteOpts = {},
): RemoteReservationBlock {
  return driveSync(reserveBlockRemoteSteps(startId, count, reserver, opts));
}

/** {@link reserveTaskIdBlockRemote} over an awaited reserver: triage's block, off the daemon loop. */
export function reserveTaskIdBlockRemoteAsync(
  startId: number,
  count: number,
  reserver: AsyncRemoteRefReserver,
  opts: ReserveRemoteOpts = {},
): Promise<RemoteReservationBlock> {
  return driveAsync(reserveBlockRemoteSteps(startId, count, reserver, opts));
}

function* reserveBlockRemoteSteps(
  startId: number,
  count: number,
  reserver: RemoteRefReserver | AsyncRemoteRefReserver,
  opts: ReserveRemoteOpts,
): Protocol<RemoteReservationBlock> {
  if (!Number.isInteger(count) || count < 1) {
    throw new TypeError(`reserveTaskIdBlockRemote: count must be a positive integer, got ${String(count)}`);
  }
  const handles: RemoteReservationHandle[] = [];
  let next = startId;
  for (let i = 0; i < count; i++) {
    const h = yield* reserveRemoteSteps(next, reserver, opts);
    handles.push(h);
    next = h.id + 1; // ask ABOVE the one just taken, so a block never reserves the same id twice
  }
  return {
    ids: handles.map((h) => h.id),
    taskIds: handles.map((h) => h.taskId),
    refs: handles.map((h) => h.ref),
    handles,
  };
}

export function parseTaskIdCount(rest: readonly string[]): { count: number; explicit: boolean } | { error: string } {
  if (!rest.includes("--count")) return { count: 1, explicit: false };
  const raw = rest[rest.indexOf("--count") + 1];
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw)))
    return { error: `### rmd next-task-id: --count needs a positive whole number, got ${raw === undefined ? "nothing" : JSON.stringify(raw)}` };
  const clash = ["--offline", "--no-reserve", "--audit", "--prefix", "--repo"].find((f) => rest.includes(f));
  if (clash) return { error: `### rmd next-task-id: --count and ${clash} are contradictory — --count reserves ids on this repo's origin` };
  return { count: Number(raw), explicit: true };
}

export function reserveTaskIdsKeepingHeld(
  startId: number,
  count: number,
  reserveOne: (from: number) => RemoteReservationHandle,
): { held: RemoteReservationHandle[]; error?: unknown } {
  const held: RemoteReservationHandle[] = [];
  for (let next = startId; held.length < count; next = held[held.length - 1].id + 1) {
    try {
      held.push(reserveOne(next));
    } catch (e) {
      return { held, error: e };
    }
  }
  return { held };
}

export function describeHeldTaskIds(held: readonly { taskId: string }[], count: number): { held: string; partial?: string } {
  const line = `HELD ${held.length} of ${count}: ${held.map((h) => h.taskId).join(" ") || "(none)"}`;
  if (held.length >= count || held.length === 0) return { held: line };
  return { held: line, partial: `### rmd next-task-id --count: PARTIAL — holds ${held.length} of ${count}; could not reserve the other ${count - held.length}` };
}

// ── CONSUMER-REPO PREFIXES (W1-T4388): CONSOLE-T, PORTAL-T and W1-T alike, on each repo's own origin.

/** `CONSOLE-T58` → `{ prefix: "CONSOLE", n: 58 }`; `null` for anything else, a suffixed `W1-T1B` included. */
export function parsePrefixedTaskId(id: string): { prefix: string; n: number } | null {
  const m = /^([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*)-T([0-9]+)$/.exec(id);
  return m ? { prefix: m[1], n: Number(m[2]) } : null;
}

/** Mentions strictly below the bound; sentinel prose starts AT the bound.
 * Keep this exclusion local to mention scanning: reserveRemoteSteps still permits the final
 * allocatable id and checks collisions against its ref before claiming it.
 * `prefix` comes from {@link parsePrefixedTaskId}, so holds no regex metacharacter. */
export function prefixedTaskIdsIn(texts: readonly string[], prefix: string): number[] {
  const re = new RegExp(`(?<![A-Za-z0-9])${prefix}-T([0-9]+)(?![A-Za-z0-9])`, "g");
  return texts.flatMap((t) => [...t.matchAll(re)].map((m) => Number(m[1])))
    .filter((n) => isAllocatableTaskId(n) && n < MAX_ALLOCATABLE_TASK_ID);
}

/** The walk starts above the target's plan and refs/rmd-id/ texts; `idFor` skips the default reservedFloor. */
export function nextPrefixedTaskIdStart(texts: readonly string[], prefix: string): number {
  const ids = prefixedTaskIdsIn(texts, prefix);
  const next = ids.length ? Math.max(...ids) + 1 : 1;
  if (!isAllocatableTaskId(next)) {
    throw new TaskIdReservationError(`${prefix} task-id allocation range exhausted — refusing to mint`, { outcome: "exhausted" });
  }
  return next;
}

/** W1-T14735 — the prefix a product's plan files new tasks under: the non-W1 prefix its task records declare most
 *  (a tie goes to the first by name), else one named for the repository. Never `W1`, whose ids belong to core's
 *  refs/rmd-id namespace, where a product's own reservations are never seen. W1-T17004: never a prefix the plan lint's
 *  minted-id shape refuses either — a hyphen in a repository name (`oley-arcade`) is dropped, not kept. */
export function productTaskIdPrefix(planTexts: readonly string[], repoName: string): string {
  const counts = new Map<string, number>();
  for (const text of planTexts) {
    for (const m of text.matchAll(/^[ \t-]*id:[ \t]*["']?([A-Z][A-Z0-9-]*-T[0-9]+)\b/gm)) {
      const parsed = parsePrefixedTaskId(m[1]);
      if (parsed && parsed.prefix !== "W1" && /^[A-Z][A-Z0-9]*$/.test(parsed.prefix) /* MINTED_TASK_ID_RE's prefix half */) {
        counts.set(parsed.prefix, (counts.get(parsed.prefix) ?? 0) + 1);
      }
    }
  }
  const [declared] = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (declared) return declared[0];
  const named = repoName.toUpperCase().replace(/[^A-Z0-9]+/g, "");
  return /^[A-Z]/.test(named) && named !== "W1" ? named : `R${named}`;
}

// ── COLLISION DETECTION AT REVIEW TIME (W1-T4389) ─────────────────────────────────────────────
// Everything above MINTS an id; this catches a PR that never minted (a hand filing, an offline mint,
// a worker ignoring its brief). MEASURED 2026-09-23: remudero-console #1695 added CONSOLE-T58 in a
// file named unlike the one #1699 had merged it in, so git reported MERGEABLE, and its run-<ID>
// branch would have credited #1699's task as built.

/** One task id declared in one plan file, by a diff's lines or by the base's committed content. */
export interface TaskIdDeclaration {
  id: string;
  file: string;
}

/** `id` is ADDED in `addedFile` while the base already declares it in `baseFile`, a DIFFERENT file. */
export interface TaskIdCollision {
  id: string;
  addedFile: string;
  baseFile: string;
}

/** Every added declaration whose id the base declares ONLY in other files. Editing the base's OWN
 *  shard is never a collision, and a base declaration `removedDecls` deletes (a move to a new file)
 *  no longer counts. Pure, so it is prefix-agnostic: W1-T, CONSOLE-T, PORTAL-T alike. */
export function taskIdCollisions(
  addedDecls: readonly TaskIdDeclaration[],
  baseDecls: readonly TaskIdDeclaration[],
  removedDecls: readonly TaskIdDeclaration[] = [],
): TaskIdCollision[] {
  const removed = new Set(removedDecls.map((d) => `${d.id}\u0000${d.file}`));
  const baseFilesById = new Map<string, string[]>();
  for (const d of baseDecls) {
    if (removed.has(`${d.id}\u0000${d.file}`)) continue;
    baseFilesById.set(d.id, [...(baseFilesById.get(d.id) ?? []), d.file]);
  }
  const collisions: TaskIdCollision[] = [];
  const seen = new Set<string>();
  for (const d of addedDecls) {
    const baseFiles = baseFilesById.get(d.id);
    if (baseFiles === undefined || baseFiles.includes(d.file) || seen.has(`${d.id}\u0000${d.file}`)) continue;
    seen.add(`${d.id}\u0000${d.file}`);
    collisions.push({ id: d.id, addedFile: d.file, baseFile: baseFiles[0] });
  }
  return collisions;
}

// ── OWNERSHIP AT REVIEW TIME (W1-T4414): two OPEN PRs can file one id; only the atomic ref's holder arbitrates.

/** The percent-decoded `branch=` of an anchor's holder line; `undefined` for a legacy anchor with
 *  no holder line, a malformed one, or the literal `unknown` a detached-HEAD mint records. */
export function reservationHolderBranch(anchorMessage: string): string | undefined {
  const parsed = parseReservationHolderLine(anchorMessage);
  return parsed.status === "known" ? parsed.holder.branch : undefined;
}

/** One id's reservation as read from origin: its anchor message, provably no ref, or UNKNOWN. */
export type ReservationAnchorRead =
  | { status: "present"; message: string; chain?: string[] }
  | { status: "absent" }
  | { status: "unknown"; reason: string };

export type GitAnswer = { status: number; stdout: string; stderr: string };

const anchorReadFailure = (verb: string, answer: GitAnswer): ReservationAnchorRead =>
  ({ status: "unknown", reason: `${verb} failed: ${answer.stderr.trim() || `exited ${answer.status}`}` });

function unreadAnchorListing(ids: readonly string[], listed: GitAnswer): Map<string, ReservationAnchorRead> | undefined {
  if (listed.status === 0) return undefined;
  return new Map(ids.map((id) => [id, anchorReadFailure("ls-remote", listed)]));
}

function anchorShaByRef(listed: GitAnswer): Map<string, string> {
  return new Map(listed.stdout.split("\n").filter(Boolean).map((l) => [l.split("\t")[1], l.split("\t")[0]]));
}

const anchorListArgs = (ids: readonly string[]): string[] => ["ls-remote", "origin", ...ids.map(taskIdReservationRef)];
const anchorFetchArgs = (id: string): string[] => ["fetch", "--quiet", "--no-tags", "origin", taskIdReservationRef(id)];
const anchorLogArgs = (sha: string): string[] => ["log", "--first-parent", "-n", "16", "--format=%B%x00", sha];

function anchorReadFrom(body: GitAnswer): ReservationAnchorRead {
  if (body.status !== 0) return anchorReadFailure("log", body);
  const messages = body.stdout.includes("\0") ? body.stdout.split("\0").slice(0, -1) : [body.stdout];
  const chain = messages.map((message, index) => index === 0 ? message : message.replace(/^\n/, ""));
  const message = body.stdout.includes("\0") ? `${chain[0] ?? ""}\n` : body.stdout;
  return { status: "present", message, chain };
}

/** Reads refs/rmd-id/<id> per id from origin; a failed listing makes EVERY id unknown, never absent. */
export function readReservationAnchors(
  ids: readonly string[],
  run: RemoteReserveDeps["run"],
): Map<string, ReservationAnchorRead> {
  const reads = new Map<string, ReservationAnchorRead>();
  if (ids.length === 0) return reads;
  const listed = run(anchorListArgs(ids));
  const unread = unreadAnchorListing(ids, listed);
  if (unread) return unread;
  const shaByRef = anchorShaByRef(listed);
  for (const id of ids) {
    const sha = shaByRef.get(taskIdReservationRef(id));
    if (sha === undefined) {
      reads.set(id, { status: "absent" });
      continue;
    }
    const fetched = run(anchorFetchArgs(id));
    reads.set(id, fetched.status === 0 ? anchorReadFrom(run(anchorLogArgs(sha))) : anchorReadFailure("fetch", fetched));
  }
  return reads;
}

/** {@link readReservationAnchors}, awaited: its sync ls-remote/fetch held the daemon loop up to 322 s. */
export async function readReservationAnchorsAsync(
  ids: readonly string[],
  run: (args: string[]) => Promise<GitAnswer>,
): Promise<Map<string, ReservationAnchorRead>> {
  const reads = new Map<string, ReservationAnchorRead>();
  if (ids.length === 0) return reads;
  const listed = await run(anchorListArgs(ids));
  const unread = unreadAnchorListing(ids, listed);
  if (unread) return unread;
  const shaByRef = anchorShaByRef(listed);
  for (const id of ids) {
    const sha = shaByRef.get(taskIdReservationRef(id));
    if (sha === undefined) {
      reads.set(id, { status: "absent" });
      continue;
    }
    const fetched = await run(anchorFetchArgs(id));
    reads.set(id, fetched.status === 0 ? anchorReadFrom(await run(anchorLogArgs(sha))) : anchorReadFailure("fetch", fetched));
  }
  return reads;
}

/** BACKSTOP per git call, above the slowest measured anchor spawn (322 s, 2026-10-06). */
export const RESERVATION_ANCHOR_GIT_TIMEOUT_MS = 600_000;

/** Resolves on every outcome; killed at the bound (SIGTERM→SIGKILL) → 1, stderr NAMING the timeout. */
export function gitReservationRunnerAsync(
  repoDir: string,
  opts: { timeoutMs?: number; graceMs?: number; gitBin?: string } = {},
): (args: string[]) => Promise<GitAnswer> {
  const timeoutMs = opts.timeoutMs ?? RESERVATION_ANCHOR_GIT_TIMEOUT_MS;
  return (args) =>
    new Promise((resolve) => {
      const child = execFile(opts.gitBin ?? "git", ["-C", repoDir, ...args], { encoding: "utf8", maxBuffer: 1 << 26 }, (err, stdout, stderr) => {
        bound.cancel();
        if (bound.timedOut) {
          const said = stderr.trim() ? ` git said: ${stderr.trim()}` : "";
          return resolve({ status: 1, stdout, stderr: `git ${args[0]} timed out after ${timeoutMs}ms and was killed.${said}` });
        }
        if (!err) return resolve({ status: 0, stdout, stderr });
        const code = (err as { code?: unknown }).code;
        return resolve({ status: typeof code === "number" ? code : 1, stdout, stderr: stderr || err.message });
      });
      const bound = boundChildByLoopTime(child, timeoutMs, { escalateAfterMs: opts.graceMs ?? GIT_FETCH_KILL_GRACE_MS });
    });
}
