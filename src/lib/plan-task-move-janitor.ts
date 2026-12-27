/**
 * W1-T13681 — the daemon's move janitor: one `rmd move-task` step per converged tick.
 *
 * Each daemon iteration may start one tick, detached as the `plan-task-move` action, and none while one is in flight.
 * A tick reads, in order, and stands down at the first gate that is closed:
 *
 *   1. the switch: `move_public_tasks` in the host's plan-destination.json. Absent or false: nothing, no row.
 *      `dispatch_ops_tasks` off stands the tick down too, since a moved task would then never dispatch;
 *   2. both mains, pinned: the ref listings of both repositories and their head commits;
 *   3. the step this janitor opened last: until GitHub reads its pull request merged into the pinned main, or closed,
 *      the janitor holds the step gate; GitHub's search can lag a new pull request, so it reads the pull directly.
 *      While that step holds the gate, the read-only stall observer may report an in-flight move;
 *   4. the mover's dry run at those heads (`movePlanTask` without --apply): WAIT, HELD, UNKNOWN or nothing to move
 *      stands down. A dry-run answer is kept until a ref of either repository moves, so a quiet pair of mains
 *      costs no repeated catalog read; an UNKNOWN answer is never kept. W1-T18481: a "nothing to move" answer that
 *      names what it rests on, open pull requests included, is kept until one of those changes, since either repository moves some ref about
 *      once a minute and each dry run reads both whole catalogs;
 *   5. a converging step (REMOVE, ROLLBACK, RESTORE) runs even while the pick gates below are closed, so a
 *      stranded transient is repaired as soon as it can be. A new pick (COPY) also needs the daemon's ops dispatch
 *      unheld and the ops catalog read the claim path uses answering `ok`;
 *   6. the one effect: `movePlanTask --apply` at the same heads.
 *
 * No timer, interval or count: a closed gate reopens on the first tick after its condition clears, and the rate of
 * steps follows the merge latency of the two repositories. A stand-down writes one `plan.move.stand_down` row per
 * change of reason. The janitor acts on the remote catalogs through the mover, which only ever converges.
 * The public head read can fast-forward the code root's local origin/main tracking ref to the pinned head.
 *
 * W1-T14345: a step may carry a batch (the mover's preview fills it with open records, oldest filing first, as far as
 * the ops catalog's daily growth allows); the step row then names every task the step carried.
 */
import { createHash } from "node:crypto";
import { execFileRouted } from "./spawn-helper.js";
import { ghJsonAsync } from "./github-transport.js";
import { gitReservationRunnerAsync } from "./task-id-reservation.js";
import type { AnswerRestsOn, OwningPull } from "./plan-task-migration.js";
import { openPrsRestArgs } from "./open-prs-rest.js";
import { taskIdsNamedByPull } from "./untasked-review.js";

export const PLAN_TASK_MOVE_ACTION = "plan-task-move";
export const PLAN_MOVE_STAND_DOWN = "plan.move.stand_down";
export const PLAN_MOVE_JANITOR_STEP = "plan.move.janitor_step";

/**
 * W1-T14870: refusals that only record where a record already is (landed, retired, moved, closed, or bound to another
 * repository) are counted by reason in the stand-down row, never listed. On the real plan they are about 5,300 of
 * 5,400 refusals, and listing each made one row about 225 KB, enough for rotation's byte shed to evict other steps'
 * rows. Every other refusal is listed by id with its reason, so a record that could move and does not is named. The
 * mover's own none answer still lists every refusal.
 */
export const COUNTED_ONLY_REFUSALS: ReadonlySet<string> = new Set(["merged", "retired", "already_moved", "not_open", "target_not_bound"]);

/** The stand-down row's refusal fields: the listed refusals and every refusal's count by reason, in reason order. */
export function standDownRefusals(refusals: unknown): Json {
  if (!Array.isArray(refusals)) return {};
  const counts = new Map<string, number>();
  const listed: Json[] = [];
  for (const refusal of refusals) {
    const reason = refusal !== null && typeof refusal === "object" && typeof (refusal as Json).reason === "string" ? String((refusal as Json).reason) : "unknown";
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
    if (!COUNTED_ONLY_REFUSALS.has(reason)) listed.push(refusal as Json);
  }
  return { refusals: listed, refused_by_reason: Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b))) };
}
/** BACKSTOP: a mover child that never answers is killed, so the in-flight guard frees; the next step converges. */
export const PLAN_TASK_MOVE_CHILD_TIMEOUT_MS = 30 * 60_000;

type Json = Record<string, unknown>;
export type Side = "public" | "ops";
/** One flag of the selection file, read with the canonical repository validation and changed-file refusal. */
export type PlanTaskMoveFlag = { outcome: "off" } | { outcome: "on"; repository: string; checkoutDir: string }
  | { outcome: "unavailable"; reason: string };
export interface PlanTaskMoveSwitch { move: PlanTaskMoveFlag; dispatch: PlanTaskMoveFlag }
export interface OpsTarget { repository: string; checkoutDir: string }
/** Both mains as one tick pins them; `key` changes whenever any ref of either repository moves. */
export interface MovePin { ops: OpsTarget; publicRepository: string; publicCommit: string; opsCommit: string; key: string;
  /** W1-T18481: the names of the public refs this pin was read from. */
  publicRefs?: ReadonlySet<string> }
export interface MoveRun { status: number; out: Json }
export type MoverPull = { state: "OPEN" } | { state: "CLOSED" } | { state: "MERGED"; mergeCommit: string };
/** W1-T16038: what a completed stall observation saw: the epoch ms the earliest in-flight move crosses its bound. */
export interface StallObservation { dueAtMs: number | undefined }
/** The mover answer's own stall fields: a failed observation is unknown, else the crossing still ahead, if any. */
export function stallObservationOf(out: Json): StallObservation | undefined {
  if (out.stallObservation === "failed") return undefined;
  const due = out.stallDueAtMs;
  if (due === undefined) return { dueAtMs: undefined };
  return typeof due === "number" && Number.isFinite(due) ? { dueAtMs: due } : undefined;
}

export interface PlanTaskMovePorts {
  readSwitch(): PlanTaskMoveSwitch;
  /** The outcome of the ops catalog read the claim path uses (`ok`, `ref_moved`, `stale`, ...); undefined: none yet. */
  readOpsCatalog(): string | undefined;
  readHeads(ops: OpsTarget): Promise<MovePin>;
  /** movePlanTask at the pinned heads; `apply` false is the dry run. The janitor's only write to either remote. */
  move(pin: MovePin, apply: boolean): Promise<MoveRun>;
  /** Read-only stall observation at the same pin, independent of the mover's step gate. It answers when the
   *  earliest in-flight move it saw will cross its bound, or undefined when no move still has a crossing ahead. */
  observeStalls?(pin: MovePin): Promise<StallObservation>;
  /** A direct read of one pull request (never a search), so one just opened is never missed. */
  readPull(pin: MovePin, side: Side, number: number): Promise<MoverPull>;
  /** W1-T18481: does a kept "nothing to move" answer still hold at this pin? Absent: any moved ref ends the answer. */
  stillHolds?(settled: SettledAnswer, pin: MovePin): Promise<boolean>;
  /** Is `commit` on the pinned main of that side? */
  onMain(pin: MovePin, side: Side, commit: string): Promise<boolean>;
  /** W1-T14448: the live ledger's lines, read once when a janitor is created, to seed the step it waits on. */
  readLedgerLines?: () => readonly string[];
}

/** W1-T18481: a kept "nothing to move" answer: both commits it was last found to hold at, and what it rests on. */
export interface SettledAnswer { publicCommit: string; opsCommit: string; restsOn: AnswerRestsOn;
  /** W1-T19379: the newest public pull request at that pin; a later one may be for a public record. */
  newestPull?: number }

/** What the mover said its answer rests on, or undefined when it said nothing usable: then any moved ref ends it. */
function restsOnOf(out: Json): AnswerRestsOn | undefined {
  const value = out.restsOn as Json | undefined;
  if (value === null || typeof value !== "object") return undefined;
  const lists = [value.publicPaths, value.opsPaths, value.owners, value.reservations, value.openIds];
  const strings = (list: unknown) => Array.isArray(list) && list.every(item => typeof item === "string");
  const pull = (item: unknown) => item !== null && typeof item === "object" && Number.isSafeInteger((item as Json).number) &&
    typeof (item as Json).head === "string" && strings((item as Json).names);
  return lists.every(strings) && Array.isArray(value.pulls) && value.pulls.every(pull) ? value as unknown as AnswerRestsOn : undefined;
}

/** The newest pull request the pin's public listing names. */
function newestPullOf(pin: MovePin): number {
  let newest = 0;
  for (const ref of pin.publicRefs ?? []) newest = Math.max(newest, Number(/^refs\/pull\/(\d+)\/head$/.exec(ref)?.[1] ?? 0));
  return newest;
}

/** GitHub's page size for one listing. A full page may leave a pull request out, so it settles nothing. */
const OPEN_PULLS_PAGE = 100;
/**
 * W1-T19379: is every pull request the answer rests on still open at the same head, naming the same tasks, and is none
 * after `newest` for an open public record? Anything the listing does not show whole is a change.
 */
export function pullsUnchanged(listing: unknown, restsOn: Pick<AnswerRestsOn, "pulls" | "openIds">, newest: number): boolean {
  if (!Array.isArray(listing) || listing.length >= OPEN_PULLS_PAGE) return false;
  const open = new Map<number, OwningPull>();
  for (const row of listing as Array<{ number?: unknown; body?: unknown; head?: { ref?: unknown; sha?: unknown } } | null>) {
    const at = row?.head;
    if (!row || !Number.isSafeInteger(row.number) || !at || typeof at.ref !== "string" || typeof at.sha !== "string") return false;
    open.set(row.number as number, { number: row.number as number, head: at.sha, names: taskIdsNamedByPull(at.ref, text(row.body) ?? "") });
  }
  for (const was of restsOn.pulls) {
    const now = open.get(was.number);
    if (now === undefined || now.head !== was.head || now.names.join() !== was.names.join()) return false;
    open.delete(was.number);
  }
  const records = new Set(restsOn.openIds);
  return ![...open.values()].some(pull => pull.number > newest && pull.names.some(id => records.has(id)));
}

/** What a janitor keeps between ticks in one daemon process. */
export interface PlanTaskMoveMemory {
  standDown?: string;
  /** Ticks the held stand-down reason has answered; the row that replaces it names them as previous_ticks. */
  standDownTicks?: number;
  lastStep?: { side: Side; number: number };
  /** W1-T15569: the task ids the preview carries during apply, then those carried by `lastStep`. */
  activeIds?: readonly string[];
  /** W1-T16038: the last completed stall observation while `lastStep` holds the gate: the pin it read and the crossing
   *  it saw ahead. The run that opened the step observed too, so this survives into every tick the step holds. */
  stallObserved?: { key: string; dueAtMs: number | undefined };
  answer?: { key: string; run: MoveRun; settled?: SettledAnswer };
  /** W1-T14536: the tick in flight: the phase it is in, set before each awaited port, and when it started; cleared
   *  when it settles. The daemon's plan.move.tick_in_flight row names the phase. */
  inFlight?: { phase: PlanTaskMovePhase; startedAtMs?: number };
}
/** Where a tick is: reading the switch, both heads, the last step's pull request, the dry run, or the apply. */
export type PlanTaskMovePhase = "switch" | "heads" | "last_step" | "dry_run" | "apply";
export interface PlanTaskMover { ports: PlanTaskMovePorts; memory: PlanTaskMoveMemory }
export interface PlanTaskMoveTickInputs {
  /** The daemon's own ops dispatch hold this iteration, or undefined while ops dispatch is not held. */
  opsDispatchHold: string | undefined;
  log: (step: string, fields: Json) => void;
  /** W1-T14536: the daemon clock's reading as it starts this tick; the in-flight row's age counts from it. */
  startedAtMs?: number;
  /** Publish before apply can change either catalog, and again when the tick settles. */
  publishActiveIds?: (ids: readonly string[]) => void;
}
export type PlanTaskMoveTickOutcome = { outcome: "off" } | { outcome: "stand_down"; reason: string; detail?: string }
  | { outcome: "step"; step: string };

const CONVERGING = new Set(["remove", "rollback", "restore"]);
/** Answers that change only when a ref moves; an UNKNOWN answer (an API blip, a moved head) is read again next tick. */
const KEPT = new Set(["wait", "held", "none", "complete", "copy"]);
const text = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
/** The failure a stand-down names: a one-token message (a port's own code, an errno, a status) as it is, else the
 *  error's class, so a message that varies per call never writes a new row per tick. */
const failureOf = (error: unknown): string => error instanceof Error ? (/^[\w.-]{1,64}$/.test(error.message) ? error.message : error.name) : typeof error;

/** W1-T14448: the step pull request a previous process opened last, from the newest plan.move.janitor_step row. Only
 *  that row decides: the janitor applies a step only after its last one landed or closed, so a newest row with applied
 *  false leaves nothing pending. An unparsable newest row, or one naming no side and pull request, seeds nothing. */
export function lastStepFromLedger(lines: readonly string[]): { side: Side; number: number } | undefined {
  const row = newestStepRow(lines);
  return row === undefined ? undefined : openedStep(row);
}

/** The newest plan.move.janitor_step row, or undefined when there is none or the newest one is unparsable. */
function newestStepRow(lines: readonly string[]): Json | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.includes(PLAN_MOVE_JANITOR_STEP)) continue;
    let row: unknown;
    try { row = JSON.parse(lines[i]!); }
    catch (error) { void error; return undefined; /* The newest row is unreadable: no seed, never an older row. */ }
    if (row === null || typeof row !== "object" || (row as Json).step !== PLAN_MOVE_JANITOR_STEP) continue;
    return row as Json;
  }
  return undefined;
}

/** The step a janitor_step row opened: a row with applied false, or naming no side and pull request, opened none. */
function openedStep(row: Json): { side: Side; number: number } | undefined {
  const { applied, side, pull_request: number } = row;
  const opened = applied === true && (side === "public" || side === "ops") && Number.isSafeInteger(number) && (number as number) > 0;
  return opened ? { side, number: number as number } : undefined;
}

/** W1-T15569: the task ids a step's answer or row names: its `ids` batch, else its one `id` (`task_ids` / `task_id` on a row). */
function carriedIds(source: Json, many: string, one: string): readonly string[] {
  const list = source[many];
  if (Array.isArray(list)) return list.map(String);
  return typeof source[one] === "string" ? [source[one] as string] : [];
}

/** W1-T15569: the task ids the step the newest row opened carries; none when that row opened no step. */
export function lastStepIdsFromLedger(lines: readonly string[]): readonly string[] {
  const row = newestStepRow(lines);
  return row === undefined || openedStep(row) === undefined ? [] : carriedIds(row, "task_ids", "task_id");
}

/** A janitor for one daemon process. Given a ledger reader, it resumes the wait on the step the last process opened
 *  (GitHub's search can lag a pull request just opened, so a restart must not forget it). */
export function createPlanTaskMover(ports: PlanTaskMovePorts): PlanTaskMover {
  const memory: PlanTaskMoveMemory = {};
  let lines: readonly string[] = [];
  try { lines = ports.readLedgerLines?.() ?? []; }
  catch (error) { void error; /* An unreadable ledger seeds nothing; the mover's own WAIT still reads GitHub. */ }
  const last = lastStepFromLedger(lines);
  if (last) { memory.lastStep = last; memory.activeIds = lastStepIdsFromLedger(lines); }
  return { ports, memory };
}

/** Has the step this janitor opened last landed on its main? Anything but `landed` or `closed` holds every step. */
async function lastStepState(ports: PlanTaskMovePorts, pin: MovePin, last: { side: Side; number: number }): Promise<{ state: string; detail?: string }> {
  let pull: MoverPull;
  try { pull = await ports.readPull(pin, last.side, last.number); }
  catch (error) { const failed = failureOf(error); return { state: "last_step_unreadable", detail: failed }; }
  if (pull.state === "OPEN") return { state: "mover_pull_request_open" };
  if (pull.state === "CLOSED") return { state: "closed" };
  try { return { state: await ports.onMain(pin, last.side, pull.mergeCommit) ? "landed" : "last_step_unverified" }; }
  catch (error) { const failed = failureOf(error); return { state: "last_step_unreadable", detail: failed }; }
}

/** One tick. It never throws: any failure is a stand-down, and the next tick reads everything again. */
export async function runPlanTaskMoveTick(inputs: PlanTaskMoveTickInputs, mover: PlanTaskMover): Promise<PlanTaskMoveTickOutcome> {
  const { ports, memory } = mover;
  const standDown = (reason: string, detail?: string, extra: Record<string, unknown> = {}): PlanTaskMoveTickOutcome => {
    const signature = JSON.stringify([reason, detail ?? null, extra]);
    if (memory.standDown === signature) memory.standDownTicks = (memory.standDownTicks ?? 0) + 1;
    else {
      // W1-T14448: the row names how long the reason it replaces held; after a reset (off, a step) none is held.
      const previous = memory.standDown === undefined ? {} : { previous_ticks: memory.standDownTicks ?? 0 };
      memory.standDown = signature;
      memory.standDownTicks = 1;
      try { inputs.log(PLAN_MOVE_STAND_DOWN, { reason, ...(detail === undefined ? {} : { detail }), ...extra, ...previous }); }
      catch (error) { void error; /* A row that cannot be written never takes a step. */ }
    }
    return { outcome: "stand_down", reason, ...(detail === undefined ? {} : { detail }) };
  };
  const inFlight: NonNullable<PlanTaskMoveMemory["inFlight"]> = { phase: "switch",
    ...(inputs.startedAtMs === undefined ? {} : { startedAtMs: inputs.startedAtMs }) };
  memory.inFlight = inFlight;
  const enter = (phase: PlanTaskMovePhase) => { inFlight.phase = phase; };
  try {
    const sw = ports.readSwitch();
    if (sw.move.outcome === "off") { memory.standDown = undefined; return { outcome: "off" }; }
    if (sw.move.outcome === "unavailable") return standDown("move_switch_unavailable", sw.move.reason);
    if (sw.dispatch.outcome === "off") return standDown("ops_dispatch_off");
    if (sw.dispatch.outcome === "unavailable") return standDown("ops_dispatch_unavailable", sw.dispatch.reason);
    if (sw.dispatch.repository !== sw.move.repository) return standDown("move_switch_unavailable", "selection_changed");
    let pin: MovePin;
    enter("heads");
    try { pin = await ports.readHeads({ repository: sw.move.repository, checkoutDir: sw.move.checkoutDir }); }
    catch (error) { const failed = failureOf(error); return standDown("heads_unreadable", failed); }
    if (memory.lastStep) {
      enter("last_step");
      const last = await lastStepState(ports, pin, memory.lastStep);
      if (last.state !== "landed" && last.state !== "closed") {
        // W1-T16038: the step still holds the gate (open, unreadable or unverified) and the reconcile its ids, and this
        // return skips the dry run whose read observes stalls. Observe first, read-only; never preview or apply here.
        // A completed observation at this pin that saw no crossing ahead, or one the tick's clock has not passed, already
        // answers for this tick; anything else (a new pin, a crossing passed, no clock, no record) observes again.
        const seen = memory.stallObserved, now = inputs.startedAtMs;
        const covered = seen !== undefined && seen.key === pin.key && (seen.dueAtMs === undefined || (now !== undefined && now <= seen.dueAtMs));
        if (!covered && ports.observeStalls) {
          memory.stallObserved = undefined;
          try { memory.stallObserved = { key: pin.key, dueAtMs: (await ports.observeStalls(pin)).dueAtMs }; }
          catch (error) { void error; /* Observation cannot change the held-step stand-down; the next tick observes again. */ }
        }
        return standDown(last.state, last.detail);
      }
      memory.lastStep = undefined;
      memory.activeIds = undefined;
      memory.stallObserved = undefined;
      memory.answer = undefined;
    }
    const kept = memory.answer;
    if (kept?.settled && kept.key !== pin.key && ports.stillHolds) {
      let holds = false;
      try { holds = await ports.stillHolds(kept.settled, pin); }
      catch (error) { void error; /* An unread change is a change: the dry run below reads everything again. */ }
      if (holds) memory.answer = { ...kept, key: pin.key, settled: { ...kept.settled, publicCommit: pin.publicCommit, opsCommit: pin.opsCommit, newestPull: newestPullOf(pin) } };
    }
    let dry = memory.answer?.key === pin.key ? memory.answer.run : undefined;
    if (dry === undefined) {
      enter("dry_run");
      dry = await ports.move(pin, false);
      const restsOn = dry.out.step === "none" || dry.out.step === "complete" ? restsOnOf(dry.out) : undefined;
      memory.answer = KEPT.has(String(dry.out.step)) ? { key: pin.key, run: dry,
        ...(restsOn ? { settled: { publicCommit: pin.publicCommit, opsCommit: pin.opsCommit, newestPull: newestPullOf(pin), restsOn } } : {}) } : undefined;
    }
    const step = text(dry.out.step) ?? "unknown";
    if (step === "wait") return standDown("mover_pull_request_open");
    if (step === "held") return standDown("move_held", text(dry.out.reason));
    // W1-T14870: the row names each record selection refused and why; a change in that list writes a new row.
    if (step === "none" || step === "complete") return standDown("nothing_to_move", undefined, standDownRefusals(dry.out.refusals));
    if (step !== "copy" && !CONVERGING.has(step)) return standDown("preview_unknown", text(dry.out.reason));
    if (step === "copy") {
      if (inputs.opsDispatchHold !== undefined) return standDown("ops_dispatch_held", inputs.opsDispatchHold);
      const catalog = ports.readOpsCatalog();
      if (catalog !== "ok") return standDown("ops_catalog_unavailable", catalog ?? "pending");
    }
    memory.answer = undefined;
    memory.standDown = undefined;
    enter("apply");
    memory.activeIds = carriedIds(dry.out, "ids", "id");
    inputs.publishActiveIds?.(memory.activeIds);
    const ran = await ports.move(pin, true);
    const repository = text(ran.out.repository);
    const opened = ran.out.applied === true && typeof ran.out.pullRequest === "number" && repository !== undefined;
    if (opened) {
      memory.lastStep = { side: repository === pin.publicRepository ? "public" : "ops", number: ran.out.pullRequest as number };
      memory.activeIds = carriedIds(ran.out, "ids", "id");
      // W1-T16038: the applying run observed at this pin before it opened the step; its answer is the first record.
      const observed = stallObservationOf(ran.out);
      memory.stallObserved = observed === undefined ? undefined : { key: pin.key, dueAtMs: observed.dueAtMs };
    }
    try {
      inputs.log(PLAN_MOVE_JANITOR_STEP, { move_step: text(ran.out.step) ?? null, applied: opened, task_id: text(ran.out.id) ?? null,
        ...(Array.isArray(ran.out.ids) ? { task_ids: ran.out.ids.map(String) } : {}),
        side: memory.lastStep?.side ?? null, pull_request: opened ? ran.out.pullRequest : null, exit: ran.status });
    } catch (error) { void error; /* The mover's own plan.move.step row is the record of the write. */ }
    if (!opened) return standDown("step_not_applied", text(ran.out.outcome) ?? text(ran.out.reason) ?? text(ran.out.step));
    return { outcome: "step", step: text(ran.out.step)! };
  } catch (error) {
    const failed = failureOf(error);
    return standDown("tick_failed", failed);
  } finally {
    if (memory.lastStep === undefined) memory.activeIds = undefined;
    inputs.publishActiveIds?.(planTaskMoveActiveIds(mover));
    if (memory.inFlight === inFlight) memory.inFlight = undefined;
  }
}

/** W1-T14536: the phase of the tick in flight, read by the daemon's plan.move.tick_in_flight row; undefined once it
 *  settles. It only reads the tick's memory. */
export function planTaskMoveTickPhase(mover: PlanTaskMover): PlanTaskMovePhase | undefined {
  return mover.memory.inFlight?.phase;
}

/** W1-T15569: the task ids being applied or carried by the open step; cleared when the step settles. */
export function planTaskMoveActiveIds(mover: PlanTaskMover): readonly string[] {
  return mover.memory.activeIds ?? [];
}

/** The daemon's ops catalog feed, read for its outcome only: the private plan never reaches the janitor. */
export function opsCatalogOutcomeReader(feed: { forDispatch(): { outcome: string } | undefined } | undefined): () => string | undefined {
  return () => feed?.forDispatch()?.outcome;
}

type GitRunner = (args: string[]) => Promise<{ status: number; stdout: string; stderr: string }>;
type RoutedExec = (file: string, args: readonly string[], options: { cwd?: string; encoding: "utf8"; timeout: number; killSignal: "SIGKILL"; maxBuffer: number }) =>
  Promise<{ stdout: string; stderr: string }>;
export interface PlanTaskMoveHost {
  publicRoot: string;
  publicRepository: string;
  readSwitch: () => PlanTaskMoveSwitch;
  readOpsCatalog: () => string | undefined;
  /** W1-T14448: the daemon's live ledger reader; the janitor created over these ports seeds its last step from it. */
  readLedgerLines?: () => readonly string[];
  /** The rmd CLI entry the step runs in: its own process, so the catalog read never holds the daemon loop. */
  cliEntry: string;
  execArgv?: readonly string[];
  git?: (root: string) => GitRunner;
  exec?: RoutedExec;
  gh?: (args: string[]) => Promise<unknown>;
  /** W1-T19379: the public repository's open pull requests, in one REST read that no cache answers unchecked. */
  openPulls?: (args: string[]) => Promise<unknown>;
}

const url = (repository: string) => `https://github.com/${repository}.git`;
const TRACKING_REF = "refs/remotes/origin/main";

/** Fast-forward the code root's origin/main to `commit`, the head ls-remote named in `listing`, so the task-id gate's
 *  moved_from proof sees the commit the mover pins. Any doubt changes nothing: a missing or unreadable ref, a listing
 *  whose main is not that head, or a ref that is not an ancestor of it. update-ref with the old value refuses a ref
 *  that moved in between. */
async function advancePublicTrackingRef(run: GitRunner, commit: string, listing: string): Promise<"advanced" | "unchanged"> {
  if (/^([0-9a-f]{40})\trefs\/heads\/main$/m.exec(listing)?.[1] !== commit) return "unchanged";
  const current = await run(["rev-parse", "--verify", "--quiet", `${TRACKING_REF}^{commit}`]);
  const old = current.stdout.trim();
  if (current.status !== 0 || !/^[0-9a-f]{40}$/.test(old) || old === commit) return "unchanged";
  if ((await run(["merge-base", "--is-ancestor", old, commit])).status !== 0) return "unchanged";
  return (await run(["update-ref", "-m", "plan-task-move: fast-forward to the live head", TRACKING_REF, commit, old])).status === 0 ? "advanced" : "unchanged";
}
/** The last JSON line a mover run printed; an unparsable answer reads as unknown, naming why. */
function lastLine(stdout: string): Json {
  const line = stdout.trim().split("\n").at(-1) ?? "";
  let value: unknown;
  try { value = JSON.parse(line); }
  catch (error) { const failed = failureOf(error); return { reason: "answer_unparsable", detail: failed }; }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : { reason: "answer_not_an_object" };
}

/** W1-T18481: can this ops catalog patch give the mover work? Only when a record leaves (a removed id line) or a moved
 *  record comes, goes or changes (its moved_from line). A record filed or revised in ops alone never does. */
export function opsPatchCanFree(patch: string): boolean {
  return /^-(?!--).*\bid["']?\s*:/m.test(patch) || /^[+-].*\bmoved_from["']?\s*:/m.test(patch);
}

/** The host's ports: bounded git reads off the loop, GitHub's REST pull read, and the verb in its own process. */
export function planTaskMovePorts(host: PlanTaskMoveHost): PlanTaskMovePorts {
  const git = host.git ?? ((root: string) => gitReservationRunnerAsync(root));
  const exec: RoutedExec = host.exec ?? execFileRouted;
  const gh = host.gh ?? ((args: string[]) => ghJsonAsync(args));
  const openPulls = host.openPulls ?? ((args: string[]) => ghJsonAsync(args, undefined, undefined, { fresh: true }));
  const head = async (root: string, repository: string): Promise<{ commit: string; listing: string }> => {
    const run = git(root);
    const listed = await run(["ls-remote", url(repository)]);
    const commit = /^([0-9a-f]{40})\tHEAD$/m.exec(listed.stdout)?.[1];
    if (listed.status !== 0 || commit === undefined) throw new Error("ls_remote_unreadable");
    // The mover reads its catalog at this commit from the local checkout: fetch its objects, and write no ref.
    if ((await run(["cat-file", "-e", `${commit}^{commit}`])).status !== 0) {
      await run(["fetch", "--quiet", "--no-write-fetch-head", url(repository), "HEAD"]);
      if ((await run(["cat-file", "-e", `${commit}^{commit}`])).status !== 0) throw new Error("head_unfetched");
    }
    return { commit, listing: listed.stdout };
  };
  const rootOf = (pin: MovePin, side: Side) => side === "public" ? host.publicRoot : pin.ops.checkoutDir;
  /** `rmd move-task` at the pin in its own process, so the catalog read never holds the daemon loop. */
  const runVerb = async (pin: MovePin, extra: readonly string[]): Promise<MoveRun> => {
    const args = [...(host.execArgv ?? process.execArgv), host.cliEntry, "move-task",
      "--public-root", host.publicRoot, "--public-commit", pin.publicCommit, "--public-repo", pin.publicRepository,
      "--ops-root", pin.ops.checkoutDir, "--ops-commit", pin.opsCommit, "--ops-repo", pin.ops.repository, ...extra];
    try {
      const out = await exec(process.execPath, args, { cwd: host.publicRoot, encoding: "utf8", timeout: PLAN_TASK_MOVE_CHILD_TIMEOUT_MS,
        killSignal: "SIGKILL", maxBuffer: 1 << 24 });
      return { status: 0, out: lastLine(out.stdout) };
    } catch (error) {
      // The verb exits 1 on unknown evidence or a failed write and still prints its one line: that line is the answer.
      const failed = error as { code?: unknown; stdout?: unknown };
      return { status: typeof failed.code === "number" ? failed.code : 1, out: lastLine(typeof failed.stdout === "string" ? failed.stdout : "") };
    }
  };
  return {
    readSwitch: host.readSwitch,
    readOpsCatalog: host.readOpsCatalog,
    ...(host.readLedgerLines ? { readLedgerLines: host.readLedgerLines } : {}),
    readHeads: async ops => {
      // Both sides settle before either refusal is raised, so no git read of this pin outlives the call.
      const [pubRead, opsRead] = await Promise.allSettled([head(host.publicRoot, host.publicRepository), head(ops.checkoutDir, ops.repository)]);
      if (pubRead.status === "rejected") throw pubRead.reason;
      if (opsRead.status === "rejected") throw opsRead.reason;
      const pub = pubRead.value, opsHead = opsRead.value;
      // The public side only: the gate reads the code root's origin/main. The ops side writes no ref.
      await advancePublicTrackingRef(git(host.publicRoot), pub.commit, pub.listing);
      const key = createHash("sha256").update(pub.listing).update("\0").update(opsHead.listing).digest("hex");
      return { ops, publicRepository: host.publicRepository, publicCommit: pub.commit, opsCommit: opsHead.commit, key,
        publicRefs: new Set(pub.listing.split("\n").map(line => line.slice(line.indexOf("\t") + 1))) };
    },
    stillHolds: async ({ publicCommit, opsCommit, restsOn, newestPull = 0 }, pin) => {
      const refs = pin.publicRefs;
      if (!refs || restsOn.owners.some(ref => !refs.has(ref)) || restsOn.reservations.some(ref => refs.has(ref))) return false;
      const plan = await git(host.publicRoot)(["diff", "--quiet", "--no-ext-diff", publicCommit, pin.publicCommit, "--", ...restsOn.publicPaths]);
      if (plan.status !== 0) return false;
      const patch = await git(pin.ops.checkoutDir)(["diff", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "-U0",
        opsCommit, pin.opsCommit, "--", ...restsOn.opsPaths]);
      if (patch.status !== 0 || opsPatchCanFree(patch.stdout)) return false;
      // One read answers for every pull request, and none is made while no pull request can matter.
      if (restsOn.pulls.length === 0 && newestPullOf(pin) <= newestPull) return true;
      const [owner, name] = host.publicRepository.split("/");
      return pullsUnchanged(await openPulls(openPrsRestArgs(owner!, name!)), restsOn, newestPull);
    },
    move: async (pin, apply) => await runVerb(pin, apply ? ["--apply"] : []),
    // W1-T16038: the observation parses both catalogs, so it runs in its own process like a step, never on the daemon
    // loop. `--observe-stalls` previews and applies nothing, so the last-step gate still holds every step.
    observeStalls: async pin => {
      const run = await runVerb(pin, ["--observe-stalls"]);
      if (run.status !== 0) throw new Error(text(run.out.reason) ?? "observation_failed");
      const observed = stallObservationOf(run.out);
      if (observed === undefined) throw new Error("observation_unparsable");
      return observed;
    },
    readPull: async (pin, side, number) => {
      const row = await gh(["api", `repos/${side === "public" ? pin.publicRepository : pin.ops.repository}/pulls/${number}`]) as
        { state?: unknown; merged?: unknown; merge_commit_sha?: unknown } | null;
      if (row?.merged === true && typeof row.merge_commit_sha === "string") return { state: "MERGED", mergeCommit: row.merge_commit_sha };
      if (row?.state === "open") return { state: "OPEN" };
      if (row?.state === "closed" && row.merged === false) return { state: "CLOSED" };
      throw new Error("pull_request_unreadable");
    },
    onMain: async (pin, side, commit) => {
      const ancestor = await git(rootOf(pin, side))(["merge-base", "--is-ancestor", commit, side === "public" ? pin.publicCommit : pin.opsCommit]);
      if (ancestor.status === 0 || ancestor.status === 1) return ancestor.status === 0;
      throw new Error("ancestry_unreadable");
    },
  };
}
