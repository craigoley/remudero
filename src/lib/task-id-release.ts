import { assertClaimRefPushAllowed, assertClaimRefPushAllowedAsync } from "./live-write-guard.js";
import type { FiledIdVerdict } from "./filed-task-ids.js";
import {
  call, driveAsync, driveSync, taskIdReservationRef,
  type AnyGitRun, type AsyncRemoteRefReserver, type GitAnswer, type Protocol, type RemoteRefReserver,
} from "./task-id-reservation.js";

/**
 * Releases a `refs/rmd-id/<id>` reservation that THIS run pushed and then never filed, because a
 * gate refused the filing before any branch or PR could carry the id. Measured 2026-10-14: 3,885
 * of 7,130 reservations on origin had no shard, branch or PR, and the garden lanes leaked 99-100%
 * of what they reserved (scout 1,490, host-resource 512), each one a ref push that bought nothing.
 *
 * The doctrine that a contested reservation is never deleted still holds: this deletes only the
 * caller's own claim, leased on the exact sha it pushed, so a ref another writer has since taken
 * over or re-recorded is reported `foreign` and left alone. Idempotent: an absent ref is a no-op.
 *
 * INVARIANT filed-id-keeps-its-reservation (W1-T17987): the lease proves who pushed the ref, not who uses the id.
 * Between the read and the delete the protocol asks whether a task file names the id; one that does, or an answer
 * that cannot be read, keeps the ref (`kept_filed`, `unreadable`).
 *
 * INVARIANT no-unrecorded-release (W1-T17987): the row `task_id.reservation_releasing` names the id, the lane and
 * the reason BEFORE the delete is pushed, so a run that dies in the push still leaves it. A log that throws, or no
 * log, deletes nothing.
 */
export interface HeldTaskIdReservation {
  taskId: string;
  /** The sha this run left the ref at: its anchor, or the amended commit a takeover pushed. */
  sha: string;
}

export type ReservationReleaseOutcome = "released" | "already_absent" | "kept_filed" | "foreign" | "unreadable" | "failed";

export const RESERVATION_RELEASING_STEP = "task_id.reservation_releasing";
export const RESERVATION_RELEASED_STEP = "task_id.reservation_released";
export const RESERVATION_RELEASE_SKIPPED_STEP = "task_id.reservation_release_skipped";
export const RESERVATION_RETAKE_STEP = "task_id.reservation_retake";

type ReleaseLog = (step: string, fields: Record<string, unknown>) => void;

interface ReleaseOptions<Filed> {
  reason: string;
  lane: string;
  log: ReleaseLog;
  /** Does a task file name this id ({@link FiledIdVerdict})? Asked right before the delete. */
  filed: (taskId: string) => Filed;
}
export type ReservationReleaseOptions = ReleaseOptions<FiledIdVerdict>;
export type ReservationReleaseAsyncOptions = ReleaseOptions<Promise<FiledIdVerdict>>;

interface ReleaseVerdict {
  outcome: ReservationReleaseOutcome;
  detail?: string;
}

const OBJECT_NAME = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** The sha `ref` is at on origin, `undefined` when it is absent. Throws nothing: a failed read is its own answer. */
function* refAt(run: AnyGitRun, ref: string): Protocol<{ sha: string | undefined } | { unread: string }> {
  const listed = yield* call(() => run(["ls-remote", "origin", ref]));
  if (listed.status !== 0) return { unread: listed.stderr.trim() || `ls-remote exited ${listed.status}` };
  return { sha: listed.stdout.split("\n").map((l) => l.trim().split(/\s+/)).find(([, name]) => name === ref)?.[0] };
}

/** The protocol both drivers run: read the ref, ask whether the id is filed, then delete it only under a lease on `held.sha`. */
function* releaseSteps(
  run: AnyGitRun, held: HeldTaskIdReservation, guard: (ref: string) => void | Promise<void>, opts: ReleaseOptions<FiledIdVerdict | Promise<FiledIdVerdict>>,
): Protocol<ReleaseVerdict> {
  const ref = taskIdReservationRef(held.taskId);
  if (!OBJECT_NAME.test(held.sha)) return { outcome: "failed", detail: `not a full object name: ${JSON.stringify(held.sha)}` };
  const at = yield* refAt(run, ref);
  if ("unread" in at) return { outcome: "unreadable", detail: at.unread };
  if (at.sha === undefined) return { outcome: "already_absent" };
  if (at.sha !== held.sha) return { outcome: "foreign", detail: `the ref is at ${at.sha}, not the ${held.sha} this run pushed` };
  const filed = yield* call(() => opts.filed(held.taskId));
  if (filed.filed === true) return { outcome: "kept_filed", detail: filed.where };
  if (filed.filed !== false) return { outcome: "unreadable", detail: `cannot tell whether the id is filed: ${filed.reason}` };
  yield* call(() => guard(ref));
  yield* call(() => opts.log(RESERVATION_RELEASING_STEP, { reserved_id: held.taskId, ref, sha: held.sha, lane: opts.lane, reason: opts.reason }));
  const pushed = yield* call(() => run(["push", `--force-with-lease=${ref}:${held.sha}`, "origin", `:${ref}`]));
  if (pushed.status === 0) return { outcome: "released" };
  const said = pushed.stderr.trim();
  return { outcome: /stale info|rejected/i.test(said) ? "foreign" : "failed", detail: said || `push exited ${pushed.status}` };
}

/** deliberate: a release must never throw over the refusal it follows; the reason is ledgered by {@link record}. */
const threw = (e: unknown): ReleaseVerdict => ({ outcome: "failed", detail: String((e as Error)?.message ?? e) });

function record(held: HeldTaskIdReservation, opts: ReleaseOptions<unknown>, verdict: ReleaseVerdict): ReservationReleaseOutcome {
  const released = verdict.outcome === "released" || verdict.outcome === "already_absent";
  opts.log(released ? RESERVATION_RELEASED_STEP : RESERVATION_RELEASE_SKIPPED_STEP, {
    reserved_id: held.taskId, ref: taskIdReservationRef(held.taskId), sha: held.sha, lane: opts.lane, reason: opts.reason, outcome: verdict.outcome,
    ...(verdict.detail === undefined ? {} : { detail: verdict.detail }),
  });
  return verdict.outcome;
}

/** A release that cannot complete leaves the reservation exactly as it was, and says why. */
export function releaseTaskIdReservation(
  run: (args: string[]) => GitAnswer, held: HeldTaskIdReservation, opts: ReservationReleaseOptions,
): ReservationReleaseOutcome {
  let verdict: ReleaseVerdict;
  try {
    verdict = driveSync(releaseSteps(run, held, (ref) => assertClaimRefPushAllowed(run, ref), opts));
  } catch (e) {
    // a failed release keeps the ref; record() below writes the reason
    verdict = threw(e);
  }
  return record(held, opts, verdict);
}

/** {@link releaseTaskIdReservation} over an awaited git runner, for the daemon loop. */
export async function releaseTaskIdReservationAsync(
  run: (args: string[]) => Promise<GitAnswer>, held: HeldTaskIdReservation, opts: ReservationReleaseAsyncOptions,
): Promise<ReservationReleaseOutcome> {
  let verdict: ReleaseVerdict;
  try {
    verdict = await driveAsync(releaseSteps(run, held, (ref) => assertClaimRefPushAllowedAsync(run, ref), opts));
  } catch (e) {
    // a failed release keeps the ref; record() below writes the reason
    verdict = threw(e);
  }
  return record(held, opts, verdict);
}

/** An id a refused filing remembers for its retry, with the sha its ref was left at when that is known. */
export interface RememberedTaskId {
  taskId: string;
  sha?: string;
}

/**
 * W1-T17987, INVARIANT retry-reuses-only-a-held-id: may a retry file under an id it remembers? The refusal that made
 * it a retry may have released the ref, and the number is then free for any writer. No task file may name
 * it either way. `held`: the ref is still at the remembered sha. `retaken`: the ref was gone, and the create-if-absent
 * push won it again.
 * Any other answer means the id is not this caller's, and it mints another. A failed read is one of those.
 */
export type ReservationRetakeOutcome = "held" | "retaken" | "taken" | "filed" | "unreadable";

/** A retake asks what a release asks, over the same git; it deletes nothing, so its log may be absent. */
interface RetakeOptions<Run, Reserver, Filed> extends Pick<ReleaseOptions<Filed>, "filed" | "lane">, Partial<Pick<ReleaseOptions<Filed>, "log">> {
  run: Run;
  reserver: Reserver;
}

function* retakeSteps(
  kept: RememberedTaskId, opts: RetakeOptions<AnyGitRun, RemoteRefReserver | AsyncRemoteRefReserver, FiledIdVerdict | Promise<FiledIdVerdict>>,
): Protocol<{ outcome: ReservationRetakeOutcome; sha?: string; detail?: string }> {
  const at = yield* refAt(opts.run, taskIdReservationRef(kept.taskId));
  if ("unread" in at) return { outcome: "unreadable", detail: at.unread };
  if (at.sha !== undefined && at.sha !== kept.sha) return { outcome: "taken", detail: `the ref is at ${at.sha}` };
  // Asked of a ref still held too: a release keeps the ref of a filed id, so holding it does not make the id free.
  const filed = yield* call(() => opts.filed(kept.taskId));
  if (filed.filed === true) return { outcome: "filed", detail: filed.where };
  if (filed.filed !== false) return { outcome: "unreadable", detail: filed.reason };
  if (at.sha !== undefined) return { outcome: "held", sha: at.sha };
  const anchor = yield* call(() => opts.reserver.mintAnchor());
  const pushed = yield* call(() => opts.reserver.attempt(kept.taskId, anchor));
  if (pushed === "created") return { outcome: "retaken", sha: anchor };
  return { outcome: pushed === "taken" ? "taken" : "unreadable", detail: opts.reserver.lastAttemptStderr?.() ?? `the reservation push answered ${pushed}` };
}

type Retake = { outcome: ReservationRetakeOutcome; sha?: string; detail?: string };
const retakeFailed = (e: unknown): Retake => ({ outcome: "unreadable", detail: String((e as Error)?.message ?? e) });

/** The sha that now holds the id, or undefined when the caller must mint another. */
function recordRetake(kept: RememberedTaskId, opts: Pick<RetakeOptions<unknown, unknown, unknown>, "lane" | "log">, taken: Retake): string | undefined {
  opts.log?.(RESERVATION_RETAKE_STEP, {
    reserved_id: kept.taskId, ref: taskIdReservationRef(kept.taskId), lane: opts.lane, ...taken,
  });
  return taken.sha;
}

export function retakeTaskIdReservation(
  kept: RememberedTaskId, opts: RetakeOptions<(args: string[]) => GitAnswer, RemoteRefReserver, FiledIdVerdict>,
): string | undefined {
  let taken: Retake;
  try {
    taken = driveSync(retakeSteps(kept, opts));
  } catch (e) {
    // a failed read is not a held id; recordRetake() below writes the reason
    taken = retakeFailed(e);
  }
  return recordRetake(kept, opts, taken);
}

/** {@link retakeTaskIdReservation} with its git awaited, for the daemon loop. */
export async function retakeTaskIdReservationAsync(
  kept: RememberedTaskId, opts: RetakeOptions<(args: string[]) => Promise<GitAnswer>, AsyncRemoteRefReserver, Promise<FiledIdVerdict>>,
): Promise<string | undefined> {
  let taken: Retake;
  try {
    taken = await driveAsync(retakeSteps(kept, opts));
  } catch (e) {
    // a failed read is not a held id; recordRetake() below writes the reason
    taken = retakeFailed(e);
  }
  return recordRetake(kept, opts, taken);
}
