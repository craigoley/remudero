/**
 * lib/review-precedence.ts — W1-T12712: a green pull request waiting for review gets the next free worker before a
 * new fix or build worker starts.
 *
 * The host worker budget is one pool. Fix rounds (sweep.ts) and build lanes (daemon.ts) took it first come, first
 * served, so a green head one review away from merge waited behind them. While the review width is held at
 * host-worker-budget and a green head has waited longer than one sweep cadence, a NEW fix round or build lane yields.
 *
 * W1-T17747: every shortage of host workers, CPU or memory holds a new build this way ({@link WIDTH_REASON_YIELDS}); a fix
 * round for a queued pull request waits only under the two reasons it did before ({@link FIX_WIDTH_REASONS}). The build
 * dispatch decides on the whole review queue for as long as the sweep's own pace says that reading stands.
 *
 * - no-starvation: the hold lasts only while such a head waits; the first pass with none starts the held work.
 * - in-flight-untouched: this module only answers "start or wait". It never stops or pauses a running worker.
 * - The budget value does not change. This orders who starts next; it adds no limit.
 * - W1-T17142 (operator 2026-12-16 18:47Z, "Reviews first, same bound"): a CPU shed (`cpu-pressure`) holds a new
 *   fix or build the same way, because the lanes already running fill the host's measured CPU and a new build would take
 *   what a waiting review needs. The CPU bound does not change.
 *
 * W1-T15291: the next free worker goes to the oldest waiter, by wait alone. A green head outranks build demand only if it
 * began waiting no later than the build did (a tie goes to the review); a NEW fix round yields to build demand that began
 * before its pull request's wait. The daemon records when build demand began; with none, every answer is W1-T12712's.
 *
 * W1-T15456 (operator 2026-11-30 20:55Z: "slow builders to create more room for reviewers and fixers"): a green head
 * past one cadence now holds a new build however long the build has waited, so reviews always go before builds. Fix
 * rounds and builds still take turns by wait (the fix-side mirror above), so neither starves the other.
 *
 * W1-T15455: a hosted fix round waits for the work host's memory admission and then starts a run child whose own claim
 * never sees the review queue, so a round the pass had not claimed started past waiting reviews. The work host asks
 * {@link fixChildPrecedenceHold} after that admission and before the child starts; a yield keeps the round queued.
 *
 * W1-T18796: a review can fit the width and still be stood down because its container has no room under memory.high
 * ({@link recordReviewMemoryHold}). A new build would take the room it waits for, so that hold yields for builds too.
 *
 * W1-T17943: the hold above needs a width that is already short, so builds could fill the pool first and make it short.
 * {@link reviewRoomHold} asks before each new build whether the reviews that want a worker still fit beside it.
 */
import { fixedClock } from "./clock.js";
import { priorBlockersFromLedger } from "./pr-blocker.js";
import { DEFAULT_POLL_INTERVAL_MS } from "./poll-interval.js";
import type { ReviewCapacityReason } from "./review-capacity.js";

export type ReviewPrecedence = "yield" | "proceed";
/** The lane that yields: the sweep's fix dispatch or the daemon's build dispatch. */
export type PrecedenceLane = "fix" | "build";
export interface WaitingGreenHead { prNumber: number; sinceMs: number }

/** The width reason under which a waiting review takes the next free worker. */
export const PRECEDENCE_WIDTH_REASON = "host-worker-budget";

/** Whether a waiting review takes the next free worker under each width reason (operator 2026-12-16: "Reviews first, same
 *  bound"). A shortage of host CPU, memory or workers yields, because a new build would deepen it. Every other reason is
 *  about demand, the provider, telemetry or review health, which holding a build cannot help. The map is total, so a new
 *  width reason does not compile until its precedence is decided. The bounds are unchanged; this only orders who starts. */
export const WIDTH_REASON_YIELDS: Readonly<Record<ReviewCapacityReason, boolean>> = {
  "host-worker-budget": true,
  "cpu-pressure": true,
  "cpu-pressure-not-review": true,
  "memory-pressure": true,
  "memory-reserve": true,
  "flow-allocation": false,
  "provider-refused": false,
  "provider-headroom": false,
  "provider-telemetry-unavailable": false,
  "telemetry-unavailable": false,
  "review-unhealthy": false,
  "review-latency-expanded": false,
  "review-latency-uncorroborated": false,
  "review-history-insufficient": false,
  "backlog-not-sustained": false,
  "healthy-window": false,
};

/** W1-T17943: whether waiting reviews could use a worker that a build leaves free, under each width reason. A refused or unread
 *  provider, an unhealthy reviewer or a flow share holds the width whatever the host has free, so no room is kept then. The map
 *  is total, as {@link WIDTH_REASON_YIELDS} is. */
export const WIDTH_REASON_KEEPS_ROOM: Readonly<Record<ReviewCapacityReason, boolean>> = {
  "host-worker-budget": true,
  "cpu-pressure": true,
  "cpu-pressure-not-review": true,
  "memory-pressure": true,
  "memory-reserve": true,
  "flow-allocation": false,
  "provider-refused": false,
  "provider-headroom": false,
  "provider-telemetry-unavailable": false,
  "telemetry-unavailable": false,
  "review-unhealthy": false,
  "review-latency-expanded": true,
  "review-latency-uncorroborated": true,
  "review-history-insufficient": true,
  "backlog-not-sustained": true,
  "healthy-window": true,
};

/** The width reasons under which a new fix round waits. A fix round repairs a pull request that is already queued, so W1-T17761
 *  leaves the shortages W1-T17747 added to builds alone. */
const FIX_WIDTH_REASONS: ReadonlySet<string> = new Set([PRECEDENCE_WIDTH_REASON, "cpu-pressure"]);

/** Whether a width decision's reason lets a waiting review take the next free worker. */
const precedenceReason = (reason: string | undefined): reason is string => reason !== undefined && Object.hasOwn(WIDTH_REASON_YIELDS, reason) && WIDTH_REASON_YIELDS[reason as ReviewCapacityReason];

/** W1-T15291: build demand that began strictly before `waiterSinceMs` has waited longer than that waiter. */
const buildWaitedLonger = (waiterSinceMs: number, buildWaitingSinceMs: number | undefined): boolean =>
  buildWaitingSinceMs !== undefined && Number.isFinite(buildWaitingSinceMs) && buildWaitingSinceMs < waiterSinceMs;

/** W1-T15456: the heads that take the next free worker before a build: every head past one cadence, whatever the build waited. */
const outrankingHeads = (heads: readonly WaitingGreenHead[], nowMs: number, cadenceMs: number): WaitingGreenHead[] =>
  heads.filter((head) => nowMs - head.sinceMs > cadenceMs);

/** Pure. `yield` when the width decision's reason is one of {@link WIDTH_REASON_YIELDS} and a green head has waited for review longer
 *  than one cadence, however long build demand (`buildWaitingSinceMs`) has waited (W1-T15456); `proceed` otherwise (and
 *  for a cadence that is not positive). */
export function reviewPrecedence(input: {
  waitingGreenHeads: readonly WaitingGreenHead[]; cadenceMs: number; nowMs: number; widthReason: string | undefined;
  buildWaitingSinceMs?: number;
}): ReviewPrecedence {
  if (!precedenceReason(input.widthReason) || !(input.cadenceMs > 0)) return "proceed";
  return outrankingHeads(input.waitingGreenHeads, input.nowMs, input.cadenceMs).length > 0 ? "yield" : "proceed";
}

type Row = Record<string, unknown>;
type Log = (step: string, extra?: Record<string, unknown>) => void;
type HeadView = { prNumber: number; headSha: string; checksState: string; checksGreenSince?: string };

/** The green heads in `prs` that wait for review, with the time each wait began. A head whose newest `sweep.disposed` row
 *  names `awaiting-review` at this head waits since that row's `blocker_since`. Any other green head waits since its last
 *  required check passed (`checksGreenSince`): a pass writes that row only when its walk of the pull request ends, so on
 *  2026-12-21 #23086 was green at 21:08:59Z and had no such row until 21:28:57Z. A head with neither time is left out. */
export function waitingGreenHeadsFromLedger(lines: readonly Row[], prs: readonly HeadView[]): WaitingGreenHead[] {
  if (prs.length === 0) return [];
  const prior = priorBlockersFromLedger(lines);
  const heads: WaitingGreenHead[] = [];
  for (const pr of prs) {
    if (pr.checksState !== "green") continue;
    const blocker = prior.get(pr.prNumber);
    const recorded = blocker?.blocker === "awaiting-review" && (blocker.headSha === undefined || blocker.headSha === pr.headSha)
      ? blocker.since : undefined;
    const sinceMs = Date.parse(recorded ?? pr.checksGreenSince ?? "");
    if (Number.isFinite(sinceMs)) heads.push({ prNumber: pr.prNumber, sinceMs });
  }
  return heads;
}

/** The reason of the newest `review.capacity` row: the last width decision. */
export function lastWidthReasonFromLedger(lines: readonly Row[]): string | undefined {
  const row = lines.findLast((line) => line.step === "review.capacity" && typeof line.reason === "string");
  return row?.reason as string | undefined;
}

interface PrecedenceReading { atMs: number; heads: readonly WaitingGreenHead[]; widthReason: string | undefined;
  /** W1-T18562: the green heads the pass gave a review lane whose review has not started since. They are not in `heads`. */
  laneHeads?: readonly WaitingGreenHead[] }

// One process holds one daemon and its sweep passes. The fix claim decides on its own batch's reading, kept here; the build
// dispatch decides on it only when no pass as new recorded the whole queue.
let latestReading: PrecedenceReading | undefined;
/** W1-T18796: the green head whose review a pass last stood down for its container's memory.high, until a review passes that check. */
let reviewMemoryHold: (WaitingGreenHead & { atMs: number }) | undefined;
const heldSpells = new Map<PrecedenceLane | "build-room", { sinceMs: number; writtenMs: number }>();
/** W1-T18562: a hold that lasts writes its row again this often. One row per spell read the same as a loop that had stopped. */
const HELD_ROW_EVERY_MS = 10 * 60_000;

/** The held row is due: at the start of a spell, with no fields, and then every {@link HELD_ROW_EVERY_MS}, with the time held so far. */
function heldRowDue(spell: PrecedenceLane | "build-room", nowMs: number): { held_ms?: number } | undefined {
  const held = heldSpells.get(spell);
  if (held === undefined) {
    heldSpells.set(spell, { sinceMs: nowMs, writtenMs: nowMs });
    return {};
  }
  if (nowMs - held.writtenMs < HELD_ROW_EVERY_MS) return undefined;
  held.writtenMs = nowMs;
  return { held_ms: nowMs - held.sinceMs };
}

// W1-T15291: when the daemon's build demand began; the fix-side mirror reads it in the same process.
let buildDemandSinceMs: number | undefined;
// W1-T15455: the daemon's configured cadence (its --poll-ms); the child-admission check uses it, never a fixed 60 s.
let daemonCadenceMs: number | undefined;
// W1-T15455: the newest pass's reading of the WHOLE review queue under that pass's own width decision. The child-admission
// check reads it, and since W1-T17747 the build dispatch does too: a batch of fixes alone reads no waiting head, so its
// reading let a build start past a full queue.
let childAdmissionReading: PrecedenceReading | undefined;
// W1-T17747: the time between the newest whole-queue readings. A pass often outlasts two cadences (p90 409 s against
// 120 s on 2026-12-21), so a fixed age called a standing queue "no evidence" while the next pass still ran.
const READING_GAPS_KEPT = 5;
let readingGapsMs: readonly number[] = [];
/** BACKSTOP — W1-T17761: no reading holds a build for longer than this, however slow the sweep has been: one long stall must not double itself. */
export const BUILD_HOLD_MAX_READING_AGE_MS = 30 * 60_000;

/** W1-T17747: how old a whole-queue reading may be and still hold a build: twice the longest of the newest gaps between
 *  readings, never under two cadences and never over {@link BUILD_HOLD_MAX_READING_AGE_MS}. A sweep that stops recording
 *  outlives it, so a build is never held for good. */
const readingValidMs = (cadenceMs: number): number => Math.min(BUILD_HOLD_MAX_READING_AGE_MS, 2 * Math.max(cadenceMs, ...readingGapsMs));

/** W1-T15455: the daemon records its configured cadence at start, before its first sweep; `undefined` clears it. */
export function recordDaemonPrecedenceCadence(cadenceMs: number | undefined): void {
  daemonCadenceMs = cadenceMs !== undefined && cadenceMs > 0 ? cadenceMs : undefined;
}

/** W1-T15291: the daemon records when its build demand was stamped, or `undefined` when none is. */
export function recordBuildDemandSince(sinceMs: number | undefined): void {
  buildDemandSinceMs = sinceMs;
}

/** W1-T18796: the reason a build's hold names when the waiting review fits the width but not its container's memory. */
export const REVIEW_MEMORY_HOLD_REASON = "container-memory-high";

/** W1-T18796: what the memory.high check said of the review a pass was about to start: the head it stood down, or `undefined` once one
 *  is let in. It names the head itself, because that head already had a review lane, so no queue reading counts it as waiting. */
export function recordReviewMemoryHold(hold: (WaitingGreenHead & { atMs: number }) | undefined): void {
  reviewMemoryHold = hold;
}

/** The recorded hold while it stands: as long as a queue reading does ({@link readingValidMs}), and each pass that asks renews it. */
const standingMemoryHold = (nowMs: number, cadenceMs: number): WaitingGreenHead | undefined =>
  reviewMemoryHold !== undefined && nowMs - reviewMemoryHold.atMs <= readingValidMs(cadenceMs) ? reviewMemoryHold : undefined;

/** `heads` and the head held for memory, each head once. */
const withHeldHead = (heads: readonly WaitingGreenHead[], held: WaitingGreenHead | undefined): readonly WaitingGreenHead[] =>
  held === undefined ? heads : [...heads.filter((head) => head.prNumber !== held.prNumber), { prNumber: held.prNumber, sinceMs: held.sinceMs }];

/** Decide for one lane and write one `sweep.budget_yield` row when a held spell begins; a proceed ends the spell. A head held for its
 *  container's memory (`memoryHeld`, W1-T18796) yields at once: a pass already tried to start its review, so no cadence has to pass. */
function decideReviewPrecedence(lane: PrecedenceLane, surface: string, reading: PrecedenceReading, nowMs: number, cadenceMs: number,
  log: Log | undefined, claimant?: number, buildWaitingSinceMs?: number, memoryHeld?: WaitingGreenHead): { decision: ReviewPrecedence; waiting: readonly WaitingGreenHead[] } {
  const heads = reading.heads.filter((head) => head.prNumber !== claimant);
  const widthReason = lane === "fix" && !FIX_WIDTH_REASONS.has(reading.widthReason ?? "") ? undefined : reading.widthReason;
  const outranked = reviewPrecedence({ waitingGreenHeads: heads, cadenceMs, nowMs, widthReason, buildWaitingSinceMs });
  const decision = memoryHeld === undefined ? outranked : "yield";
  if (decision === "proceed") {
    heldSpells.delete(lane);
    return { decision, waiting: [] };
  }
  // W1-T15456: every head past one cadence holds the build, so the hold names them all, as W1-T12712 did.
  const waiting = withHeldHead(outranked === "yield" ? outrankingHeads(heads, nowMs, cadenceMs) : [], memoryHeld);
  const due = heldRowDue(lane, nowMs);
  if (due !== undefined) {
    log?.("sweep.budget_yield", {
      lane, surface, width_reason: reading.widthReason, cadence_ms: cadenceMs, ...(memoryHeld !== undefined ? { hold: REVIEW_MEMORY_HOLD_REASON } : {}),
      waiting_heads: waiting.map((head) => head.prNumber),
      oldest_wait_ms: Math.max(...waiting.map((head) => nowMs - head.sinceMs)),
      ...(buildWaitingSinceMs === undefined ? {} : { build_waiting_since: fixedClock(buildWaitingSinceMs).iso() }), ...due,
    });
  }
  return { decision, waiting };
}

const waitingText = (waiting: readonly WaitingGreenHead[], widthReason: string | undefined): string =>
  `${waiting.length} green head(s) wait for review longer than one cadence (${waiting.map((head) => `#${head.prNumber}`).join(", ")})` +
  ` and the review width is held by ${widthReason}`;

/** W1-T18796: the same for a hold that one head's container memory causes; `waiting` may name more heads than that one. */
const memoryHeldText = (waiting: readonly WaitingGreenHead[], held: WaitingGreenHead): string =>
  `${waiting.length} green head(s) wait for review (${waiting.map((head) => `#${head.prNumber}`).join(", ")})` +
  ` and the review of #${held.prNumber} is held by ${REVIEW_MEMORY_HOLD_REASON}`;

const buildWaitText = (sinceMs: number, nowMs: number): string =>
  `build demand has waited ${Math.max(0, Math.floor((nowMs - sinceMs) / 60_000))} min (since ${fixedClock(sinceMs).iso()})`;

/** W1-T15455: the work host's question after a fix child's memory admission: the reason it waits, or `undefined` to start.
 *  It answers on the newest sweep reading, as the build dispatch does; a reading two cadences old or older, or none yet,
 *  holds nothing (no evidence that a review waits). The round's own pull request never holds it. The cadence defaults to the
 *  daemon's configured one ({@link recordDaemonPrecedenceCadence}, its --poll-ms); with none recorded it holds nothing. */
export function fixChildPrecedenceHold(prNumber: number, nowMs: number, cadenceMs: number | undefined = daemonCadenceMs,
  log?: Log): string | undefined {
  // No known cadence is no evidence of a wait. Strictly under two cadences old: a reading exactly two cadences old holds nothing.
  const reading = childAdmissionReading;
  if (reading === undefined || cadenceMs === undefined || !(cadenceMs > 0) || nowMs - reading.atMs >= 2 * cadenceMs) {
    return undefined;
  }
  const precedence = decideReviewPrecedence("fix", "child-admission", reading, nowMs, cadenceMs, log, prNumber);
  if (precedence.decision === "proceed") return undefined;
  return `review precedence: ${waitingText(precedence.waiting, reading.widthReason)} — the fix round stays queued and will be re-derived next pass`;
}

/** Forgets every sweep reading, the pace between them, the held spells and the daemon's cadence, as a fresh process has none. For tests. */
export function resetPrecedenceReadings(): void {
  latestReading = undefined;
  reviewMemoryHold = undefined;
  childAdmissionReading = undefined;
  readingGapsMs = [];
  heldSpells.clear();
  daemonCadenceMs = undefined;
}

/** W1-T15455: the review width decision the pass itself made. Its `reason` is undefined when the pass's width selector
 *  failed and fell back to the base width: no shortage was decided, so nothing yields. Absent (a pass with no
 *  adaptive selector), the newest `review.capacity` row in the pass's ledger read decides. */
export interface PassWidthDecision { reason: string | undefined }

/** W1-T15455: a sweep pass records the reading the child-admission check decides on: `waiting`, the heads eligible for
 *  review across the whole open set, less `admitted` (those holding a review lane), under the pass's own width decision.
 *  The build dispatch decides on it too (W1-T17747). The claim-time fix decision reads the claim's own batch, as before. */
export function recordChildAdmissionReading(nowMs: number, lines: readonly Row[], waiting: readonly HeadView[],
  admitted: readonly { prNumber: number }[] = [], decidedWidth?: PassWidthDecision): void {
  const lanes = new Set(admitted.map((pr) => pr.prNumber));
  const gapMs = childAdmissionReading === undefined ? 0 : nowMs - childAdmissionReading.atMs;
  if (gapMs > 0) readingGapsMs = [...readingGapsMs, gapMs].slice(-READING_GAPS_KEPT);
  childAdmissionReading = {
    atMs: nowMs,
    heads: waitingGreenHeadsFromLedger(lines, waiting.filter((pr) => !lanes.has(pr.prNumber))),
    laneHeads: waitingGreenHeadsFromLedger(lines, waiting.filter((pr) => lanes.has(pr.prNumber))),
    widthReason: decidedWidth === undefined ? lastWidthReasonFromLedger(lines) : decidedWidth.reason,
  };
}

/** W1-T18562: a review of this pull request started, so it counts as running and no longer as one with a lane that has not begun. */
export function recordReviewStarted(prNumber: number): void {
  if (childAdmissionReading?.laneHeads?.some((head) => head.prNumber === prNumber) !== true) return;
  childAdmissionReading = { ...childAdmissionReading, laneHeads: childAdmissionReading.laneHeads.filter((head) => head.prNumber !== prNumber) };
}

type FixClaim<P> = (pr: P) => { admitted: true; release?: () => void } | { admitted: false; reason: string };

/**
 * The sweep's fix admission with review precedence in front of it. `waiting` is the pass's review queue (the heads
 * eligible for review); `admitted` are those this pass already gave a review lane, so they do not wait. Each call
 * records the pass's reading for the build dispatch. A yield refuses only the NEW round: the claim is not consulted,
 * so a reservation already granted is never touched, and the repair re-derives next pass. No claim: no change.
 */
export function yieldingFixClaim<P extends { prNumber: number }>(surface: string, claim: FixClaim<P>, lines: readonly Row[],
  nowMs: number, log: Log | undefined, waiting: readonly HeadView[], admitted?: readonly { prNumber: number }[]): FixClaim<P>;
export function yieldingFixClaim<P extends { prNumber: number }>(surface: string, claim: FixClaim<P> | undefined,
  lines: readonly Row[], nowMs: number, log: Log | undefined, waiting: readonly HeadView[],
  admitted?: readonly { prNumber: number }[]): FixClaim<P> | undefined;
export function yieldingFixClaim<P extends { prNumber: number }>(surface: string, claim: FixClaim<P> | undefined,
  lines: readonly Row[], nowMs: number, log: Log | undefined, waiting: readonly HeadView[],
  admitted: readonly { prNumber: number }[] = []): FixClaim<P> | undefined {
  if (claim === undefined) return undefined;
  const lanes = new Set(admitted.map((pr) => pr.prNumber));
  const reading: PrecedenceReading = {
    atMs: nowMs,
    heads: waitingGreenHeadsFromLedger(lines, waiting.filter((pr) => !lanes.has(pr.prNumber))),
    widthReason: lastWidthReasonFromLedger(lines),
  };
  latestReading = reading;
  let prior: ReturnType<typeof priorBlockersFromLedger> | undefined;
  return (pr) => {
    const precedence = decideReviewPrecedence("fix", surface, reading, nowMs, DEFAULT_POLL_INTERVAL_MS, log, pr.prNumber);
    if (precedence.decision !== "proceed") {
      return { admitted: false, reason: `review precedence: ${waitingText(precedence.waiting, reading.widthReason)} — repair remains queued and will be re-derived next pass` };
    }
    // W1-T15291: the fix-side mirror. Under the same width reason, build demand older than this round's wait goes first.
    // Read when the round is decided, not when the claim was built: a pass awaits between, and demand may have ended.
    const buildSinceMs = buildDemandSinceMs;
    if (buildSinceMs !== undefined && FIX_WIDTH_REASONS.has(reading.widthReason ?? "")) {
      prior ??= priorBlockersFromLedger(lines);
      const since = prior.get(pr.prNumber)?.since;
      const sinceMs = since === undefined ? Number.NaN : Date.parse(since);
      if (Number.isFinite(sinceMs) && buildWaitedLonger(sinceMs, buildSinceMs)) {
        return { admitted: false, reason: `review precedence: ${buildWaitText(buildSinceMs, nowMs)}, longer than #${pr.prNumber} has waited` +
          ` (since ${since}) and the review width is held by ${reading.widthReason} — repair remains queued and will be re-derived next pass` };
      }
    }
    return claim(pr);
  };
}

/** The newest sweep reading a decision about the whole review queue uses, and how long it stands. One pass records both readings at one time; the claim's own stands alone, for two cadences, only when a later
 *  pass recorded no whole queue. */
function newestQueueReading(): { reading: PrecedenceReading; validMs: (cadenceMs: number) => number } | undefined {
  const wholeQueue = childAdmissionReading !== undefined && (latestReading === undefined || childAdmissionReading.atMs >= latestReading.atMs);
  const reading = wholeQueue ? childAdmissionReading : latestReading;
  return reading && { reading, validMs: wholeQueue ? readingValidMs : (cadenceMs) => 2 * cadenceMs };
}

/** W1-T17764: how many green heads wait for review in the reading that holds a build, or undefined when no reading is
 *  current. The daemon's idle restart asks it. Every waiting head counts, whatever its wait or the width reason. */
export function greenHeadsWaitingForReview(nowMs: number, cadenceMs: number): number | undefined {
  const newest = newestQueueReading();
  return newest === undefined || nowMs - newest.reading.atMs > newest.validMs(cadenceMs) ? undefined : newest.reading.heads.length;
}

/** The daemon's build dispatch: a `REVIEW` hold for a new batch or lane refill while the newest sweep reading yields.
 *  It decides on the whole queue's reading, for as long as {@link readingValidMs} allows; when no pass as new recorded one,
 *  on the claim's, up to two cadences old. An older reading is no evidence of a wait. Other surfaces are never held.
 *  W1-T15291: `buildWaitingSinceMs` is when the daemon's build demand began; W1-T15456: the held row carries it as evidence,
 *  and it no longer lets a build pass a waiting head. */
export function reviewPrecedenceHold(surface: string, now: number | (() => number), cadenceMs: number, log?: Log,
  buildWaitingSinceMs?: number):
  { control: "REVIEW"; detail: string; reason: string } | undefined {
  if (surface !== "dispatch" && surface !== "lane-refill") return undefined;
  // No sweep reading yet: nothing waits, and the injected clock is not advanced by a question that has no answer.
  const newest = newestQueueReading();
  if (newest === undefined && reviewMemoryHold === undefined) return undefined;
  const nowMs = typeof now === "function" ? now() : now;
  const counted: PrecedenceReading = newest !== undefined && nowMs - newest.reading.atMs <= newest.validMs(cadenceMs) ? newest.reading
    : { atMs: nowMs, heads: [], widthReason: undefined };
  const held = standingMemoryHold(nowMs, cadenceMs);
  const precedence = decideReviewPrecedence("build", surface, counted, nowMs, cadenceMs, log, undefined, buildWaitingSinceMs, held);
  if (precedence.decision === "proceed") return undefined;
  const detail = held === undefined ? waitingText(precedence.waiting, counted.widthReason) : memoryHeldText(precedence.waiting, held);
  return { control: "REVIEW", detail, reason: `review precedence hold: ${detail}` };
}

/** The shared worker pool as a build start sees it: its size, the review lanes in it, the workers running now, how many of
 *  those are reviews (`reviewWorkers`), the reviews running with or without a worker (`reviewRuns`: one that still sets up or
 *  runs its proofs has none yet), and the builds already let in that have no worker yet (`startingBuilds`). */
export interface WorkerPlaces { budget: number; reviewLanes: number; active: number; reviewWorkers: number; reviewRuns: number; startingBuilds: number }

/** What the room rule reads for one build start. `keepsRoom` is false when no review could use a place, so nothing is held. */
interface ReviewRoom { keepsRoom: boolean; unread: boolean; reason: string | undefined; heads: readonly WaitingGreenHead[]; starting: number }

function readReviewRoom(nowMs: number, cadenceMs: number, startedAtMs: number | undefined, lightLanesNotStarted: number): ReviewRoom {
  const newest = newestQueueReading();
  const counted = newest !== undefined && nowMs - newest.reading.atMs <= newest.validMs(cadenceMs) ? newest.reading : undefined;
  const unread = newest === undefined && startedAtMs !== undefined && nowMs - startedAtMs <= BUILD_HOLD_MAX_READING_AGE_MS;
  const reason = counted?.widthReason;
  const usable = reason === undefined || !Object.hasOwn(WIDTH_REASON_KEEPS_ROOM, reason) || WIDTH_REASON_KEEPS_ROOM[reason as ReviewCapacityReason];
  const heads = counted?.heads ?? [];
  const starting = (counted?.laneHeads?.length ?? 0) + lightLanesNotStarted;
  return { keepsRoom: unread || (usable && heads.length + starting > 0), unread, reason, heads, starting };
}

/** How many reviews want a worker, and how many workers do other work, as the room rule counts them. */
function countReviewRoom(room: ReviewRoom, places: WorkerPlaces): { reviews: number; wanted: number; others: number } {
  const reviewWorkers = Math.min(places.active, places.reviewWorkers);
  const reviews = Math.max(reviewWorkers, places.reviewRuns);
  return { reviews, others: places.active - reviewWorkers + places.startingBuilds,
    wanted: room.unread ? places.reviewLanes : Math.min(places.reviewLanes, reviews + room.starting + room.heads.length) };
}

/** W1-T17943 (operator 2026-12-16: "Reviews first, same bound"): a `REVIEW` hold when one more build would take a worker that a
 *  review wants. The reviews that want one are those running, those with a lane that have not begun, and those waiting in the
 *  newest sweep reading, up to the review lanes. No limit changes: with no review waiting nothing is held, and builds always have
 *  the pool's other workers. On 2026-12-22 six builds started together one minute after a start, with 16 pull requests queued,
 *  and reviews ran one at a time from then on.
 *
 *  W1-T18562: `lightLanesNotStarted` are the heads a light pass gave a lane whose review has not begun; a full pass's are in its
 *  reading. On 2026-12-23 at 10:26:11Z a pass gave out four lanes, its first review began at 10:27:35Z, and two builds started in
 *  between, because a head with a lane counted neither as waiting nor as running.
 *
 *  Before the first reading after `startedAtMs`, every review lane counts as wanted, so the first builds still start at once.
 *  That guess ends after {@link BUILD_HOLD_MAX_READING_AGE_MS}, so a sweep that never reads the queue holds nothing for good.
 *  `readPlaces` is asked only when a review may want a worker. */
export function reviewRoomHold(surface: string, nowMs: number, cadenceMs: number, startedAtMs: number | undefined,
  readPlaces: () => WorkerPlaces, log?: Log, lightLanesNotStarted = 0): { control: "REVIEW"; detail: string; reason: string } | undefined {
  // Only a build start keeps room: intake, the retro and the daemon's other admissions are held as before.
  if (surface !== "dispatch" && surface !== "lane-refill") return undefined;
  const room = readReviewRoom(nowMs, cadenceMs, startedAtMs, lightLanesNotStarted);
  if (!room.keepsRoom) {
    heldSpells.delete("build-room");
    return undefined;
  }
  const places = readPlaces();
  const { reviews, wanted, others } = countReviewRoom(room, places);
  if (others + 1 + wanted <= places.budget) {
    heldSpells.delete("build-room");
    return undefined;
  }
  const waiting = room.unread ? "the review queue is not counted yet" : `${room.heads.length} green head(s) wait for review` +
    (room.starting > 0 ? `, ${room.starting} more have a lane and have not started` : "");
  const detail = `${waiting}, ${wanted} review(s) want a worker and ${others} of ${places.budget} do other work`;
  const due = heldRowDue("build-room", nowMs);
  if (due !== undefined) {
    log?.("sweep.budget_yield", {
      lane: "build", surface, hold: "review-room", width_reason: room.reason, cadence_ms: cadenceMs,
      waiting_heads: room.heads.map((head) => head.prNumber), reviews_wanted: wanted, other_workers: others,
      reviews_running: reviews, starting_builds: places.startingBuilds, host_worker_budget: places.budget,
      ...(room.starting > 0 ? { reviews_starting: room.starting } : {}), ...due,
    });
  }
  return { control: "REVIEW", detail, reason: `review room hold: ${detail}` };
}

/** W1-T18562: the counts the room rule reads as a build starts, for that start's own row, so a build that took a wanted place
 *  is read from the ledger and not inferred. `places` leaves the starting build out. */
export function reviewRoomAtStart(nowMs: number, cadenceMs: number, startedAtMs: number | undefined, places: WorkerPlaces,
  lightLanesNotStarted: number): Record<string, unknown> {
  const room = readReviewRoom(nowMs, cadenceMs, startedAtMs, lightLanesNotStarted);
  const { reviews, wanted, others } = countReviewRoom(room, places);
  return { room_kept: room.keepsRoom, room_queue_counted: !room.unread, width_reason: room.reason, reviews_waiting: room.heads.length,
    reviews_starting: room.starting, reviews_running: reviews, reviews_wanted: wanted, other_workers: others,
    host_worker_budget: places.budget };
}

/** W1-T18702: a build's comparison copies take a worker of their own, for longer than the build they copy, and publish nothing. So
 *  none starts unless a worker is free beside the build that starts now, all other work and every review that wants one: the
 *  reason, or undefined. Unlike a build, a pair also counts the places while no head waits, because it still runs when the next
 *  heads turn green. `places` leaves the starting build out, as in {@link reviewRoomAtStart}. */
export function comparisonBuildHold(nowMs: number, cadenceMs: number, startedAtMs: number | undefined, places: WorkerPlaces,
  lightLanesNotStarted: number): string | undefined {
  const { wanted, others } = countReviewRoom(readReviewRoom(nowMs, cadenceMs, startedAtMs, lightLanesNotStarted), places);
  return others + 2 + wanted <= places.budget ? undefined
    : `no worker is free for a copy: ${wanted} review(s) want one, and ${others + 1} of ${places.budget} do other work`;
}

/** W1-T17811: a comparison review publishes nothing and takes a worker, so none starts while another pull request's green
 *  head waits for its review: the reason, or undefined. It reads the newest pass's whole-queue reading for as long as that
 *  stands ({@link readingValidMs}); with none, nothing is known to wait. W1-T18796: a head held for memory waits too. */
export function comparisonReviewHold(prNumber: number | undefined, nowMs: number): string | undefined {
  const reading = childAdmissionReading;
  const cadenceMs = daemonCadenceMs ?? DEFAULT_POLL_INTERVAL_MS;
  const heads = reading === undefined || nowMs - reading.atMs > readingValidMs(cadenceMs) ? [] : reading.heads;
  const waiting = withHeldHead(heads, standingMemoryHold(nowMs, cadenceMs)).filter((head) => head.prNumber !== prNumber);
  return waiting.length === 0 ? undefined : `${waiting.length} green pull request(s) wait for a review, and a comparison review publishes nothing`;
}
