import { fixedClock } from "./clock.js";

type Row = Readonly<Record<string, unknown>>;
type TimedRow = { row: Row; ms: number };
type AbandonedWork = Row & { age_ms: number | null };

/** W1-T15427: what ended the lifetime before a boot. `freshness` is the measured restart above. The others are the
 *  predecessor's other ends: its last end row (`memory`, `signal`, `stop`), or `unrecorded` when it wrote none (a kill,
 *  a crash, a container removed under it). `cold` is not reused: it names a freshness cycle that did not hand off. */
export type RestartCycleKind = "freshness" | "memory" | "signal" | "stop" | "unrecorded";

export interface RestartCycleRow {
  kind: "freshness";
  first_material_change_at: string | null;
  decided_at: string | null;
  exit_at: string;
  started_at: string;
  first_verdict_at: string | null;
  trigger: unknown;
  old_sha: unknown;
  new_sha: unknown;
  phases_ms: unknown;
  reviews_not_started: number;
  reviews_refused_after_finish: number;
  refused_review_ms: number | null;
  admissions_held: number;
  gave_up: { reviews: AbandonedWork[] | null; fix_rounds: AbandonedWork[] | null };
  gave_up_age_ms: number | null;
  verdicts_posted: number;
  verdict_gap_ms: number | null;
  /** Dispatch pause: yield to first tick on a handoff, exit to start on a cold cycle. */
  pause_ms: number | null;
  /** Dispatch pause plus verdict gap; unknown when either part is missing. */
  cost_ms: number | null;
  review_wait_ms: number | null;
  waiting_cost_ms: number | null;
  restart_cost_ms: number | null;
  missing_parts: string[];
  /** W1-T14547: the cycle yielded to a ready standby (daemon.handoff_yielded, then daemon.standby_promoted). */
  handed_off: boolean;
  /** Only on a handed-off cycle: the standby's read-only boot, from its own promoted row. */
  standby_ready_ms?: number | null;
  /** Only on a handed-off cycle: the yield to the successor's first loop tick, the gap a cold boot left dark. */
  yield_to_first_tick_ms?: number | null;
  /** W1-T15462: the union of this lifetime's {@link BLOCKED_ON_LOADED_CODE_STEP} intervals, clipped to the cycle from
   *  its first material change to the successor's start; 0 when none. RECORD ONLY: it enters neither cost. */
  blocked_on_loaded_code_ms: number;
}

/**
 * W1-T15462: the running daemon's row for a recurrence of an incident that a merged, not yet loaded fix declares it
 * ends (`ends_incidents` on the fix's task). since_ms is the fixing commit's first stale reading, until_ms the
 * recurrence. No review, dispatch, fix or arm decision is gated on the daemon's boot sha, so the recurrence is the
 * measurable blocked work.
 */
export const BLOCKED_ON_LOADED_CODE_STEP = "daemon.blocked_on_loaded_code";

/** One pending commit's declared incidents: the task that names it and the fingerprints that task ends. */
export interface PendingIncidentFix { sha: string; taskId: string; fingerprints: readonly string[] }

export interface BlockedOnLoadedCodeRow {
  what: "incident";
  fingerprint: string;
  incident_step: string;
  since_ms: number;
  until_ms: number;
  fix_task_ids: string[];
  fix_shas: string[];
}

/** The pending commits' tasks that declare incidents. A catalog that throws declares nothing for that task. */
export function pendingIncidentFixes(
  changes: readonly { sha: string; tasks?: readonly string[] }[] | undefined,
  endsIncidentsOf: (taskId: string) => readonly string[] | undefined,
): PendingIncidentFix[] {
  const fixes: PendingIncidentFix[] = [];
  for (const change of changes ?? []) {
    for (const taskId of change.tasks ?? []) {
      let fingerprints: readonly string[] | undefined;
      try {
        fingerprints = endsIncidentsOf(taskId);
      } catch (error) {
        // Fail closed: an unreadable catalog declares no incident, so no row claims blocked work.
        void error;
        continue;
      }
      if (fingerprints?.length) fixes.push({ sha: change.sha, taskId, fingerprints });
    }
  }
  return fixes;
}

/** One row per incident.event or incident.sampled row that a pending fix declares, stamped after that fix's commit was
 *  first read stale. A 16-hex declaration matches the fingerprints it prefixes. */
export function blockedOnLoadedCodeRows(
  lines: readonly string[], fixes: readonly PendingIncidentFix[], firstReadMs: (sha: string) => number | undefined,
): BlockedOnLoadedCodeRow[] {
  if (fixes.length === 0) return [];
  const rows: BlockedOnLoadedCodeRow[] = [];
  for (const raw of lines) {
    if (!raw.includes('"incident.')) continue;
    let row: Row;
    try {
      row = JSON.parse(raw) as Row;
    } catch (error) {
      // A torn line is no recurrence; the rows around it are still read.
      void error;
      continue;
    }
    if ((row.step !== "incident.event" && row.step !== "incident.sampled") || typeof row.fingerprint !== "string") continue;
    const fingerprint = row.fingerprint;
    const atMs = time(row);
    if (!Number.isFinite(atMs)) continue;
    const ending = fixes.filter(fix => {
      const readMs = firstReadMs(fix.sha);
      return readMs !== undefined && atMs > readMs && fix.fingerprints.some(declared => fingerprint.startsWith(declared));
    });
    if (ending.length === 0) continue;
    rows.push({ what: "incident", fingerprint, incident_step: row.step, since_ms: Math.min(...ending.map(fix => firstReadMs(fix.sha)!)),
      until_ms: atMs, fix_task_ids: [...new Set(ending.map(fix => fix.taskId))], fix_shas: [...new Set(ending.map(fix => fix.sha))] });
  }
  return rows;
}

/** The union of `spans`, as sorted disjoint [from, to] pairs; an empty or inverted span covers nothing. */
export function unionIntervals(spans: readonly (readonly [number, number])[]): [number, number][] {
  const merged: [number, number][] = [];
  for (const [from, to] of spans.filter(([from, to]) => to > from).toSorted((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

/** A blocked row's own since..until span, and the lifetime's union so far that the daemon carries on it. */
function blockedSpans(row: Row): (readonly [number, number])[] {
  const own = finite(row.since_ms) && finite(row.until_ms) ? [[row.since_ms, row.until_ms] as const] : [];
  const carried = Array.isArray(row.lifetime_blocked_intervals) ? row.lifetime_blocked_intervals.filter((span): span is [number, number] =>
    Array.isArray(span) && span.length === 2 && finite(span[0]) && finite(span[1])) : [];
  return [...own, ...carried];
}

/** The time covered by the rows' since..until intervals inside [fromMs, toMs]: a union, since one fix's rows share
 *  since_ms. Each row also carries its lifetime's union so far (`lifetime_blocked_intervals`), so the newest kept row
 *  covers the older ones a rotation dropped: the per-step cap keeps only the newest rows of this step. W1-T15477 is the
 *  general retention fix for a lifetime's rows; this one does not depend on it. */
export function blockedOnLoadedCodeMs(rows: readonly Row[], fromMs: number, toMs: number): number {
  const spans = rows.filter(row => row.step === BLOCKED_ON_LOADED_CODE_STEP).flatMap(blockedSpans)
    .map(([from, to]) => [Math.max(fromMs, from), Math.min(toMs, to)] as const);
  return unionIntervals(spans).reduce((total, [from, to]) => total + (to - from), 0);
}

const time = (row: Row): number => typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const iso = (ms: number | undefined): string | null => ms === undefined ? null : fixedClock(ms).iso();
const sum = (parts: readonly (number | null)[]): number | null =>
  parts.some(part => part === null) ? null : parts.reduce<number>((total, part) => total + part!, 0);

function prKey(row: Row): string | undefined {
  if (typeof row.pr_url === "string") return /\/pull\/(\d+)$/.exec(row.pr_url)?.[1];
  const pr = row.pr ?? row.pr_number;
  if (typeof pr === "number") return String(pr);
  return typeof pr === "string" ? /\/pull\/(\d+)$/.exec(pr)?.[1] ?? (/^[0-9]+$/.test(pr) ? pr : undefined) : undefined;
}

export function restartCycleLedgerRows(lines: readonly string[]): { rows: Row[]; errors: string[] } {
  const rows: Row[] = [], errors: string[] = [];
  for (const raw of lines) {
    try {
      const row: unknown = JSON.parse(raw);
      if (row && typeof row === "object" && !Array.isArray(row)) rows.push(row as Row);
      else errors.push("ledger row is not an object");
    } catch (error) {
      const reason = `ledger row parse failed: ${String(error)}`;
      errors.push(reason);
    }
  }
  return { rows, errors };
}

const EXIT_KIND: Readonly<Record<string, Exclude<RestartCycleKind, "freshness" | "unrecorded">>> = {
  "daemon.memory_exit": "memory", "daemon.signal_exit": "signal", "daemon.stop": "stop",
};
const EXIT_STEPS = ["daemon.freshness_exit", ...Object.keys(EXIT_KIND)];

/** W1-T15427: a boot whose predecessor ended other than by a freshness exit. No restart cost is priced here, so the row
 *  has neither `handed_off` nor `first_verdict_at`, and the readers that price freshness restarts leave it out. */
export interface StoppedCycleRow {
  kind: Exclude<RestartCycleKind, "freshness">;
  /** The predecessor's end row; null on an `unrecorded` cycle, which has none. */
  exit_at: string | null;
  started_at: string;
  /** The predecessor's last row of any step: where an `unrecorded` lifetime went dark. */
  predecessor_last_row_at: string | null;
  predecessor_run_id: unknown;
  old_sha: unknown;
  new_sha: unknown;
  head_changed: boolean | null;
  /** Only on a `signal` cycle: the signal the predecessor received. */
  signal?: unknown;
  /** Only on a `signal` cycle (W1-T15427): how its drain went. `cut_short` started and never completed: the process was
   *  killed inside it. `not_run` wrote no drain: a signal before or after the loop, an older daemon, or a SIGINT. */
  drain?: SignalDrainOutcome;
  /** Only on a `signal` cycle: the reviews in flight when its drain began, and those its bound gave up; null unknown. */
  in_flight_reviews?: number | null;
  abandoned_in_flight_reviews?: number | null;
  drain_ms?: number | null;
}

export type SignalDrainOutcome = "completed" | "cut_short" | "nothing_in_flight" | "not_run";

const count = (n: unknown): number | null => typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;

/** W1-T15427: the drain a SIGTERM ran, from the rows daemon.signal_exit and drainForSignal (daemon.ts) wrote after it. */
function signalDrainFields(exit: TimedRow, after: readonly TimedRow[]): Pick<StoppedCycleRow,
  "drain" | "in_flight_reviews" | "abandoned_in_flight_reviews" | "drain_ms"> {
  const started = after.find(r => r.row.step === "daemon.signal_drain.started");
  const completed = after.find(r => r.row.step === "daemon.signal_drain.completed");
  // No started row after a begun drain: drainBeforeRestart writes none when nothing is in flight.
  const drain: SignalDrainOutcome = completed ? "completed" : started ? "cut_short"
    : exit.row.drain === "begun" ? "nothing_in_flight" : "not_run";
  const none = drain === "nothing_in_flight" ? 0 : null;
  return { drain, in_flight_reviews: count((started ?? completed)?.row.in_flight_reviews) ?? none,
    abandoned_in_flight_reviews: count(completed?.row.abandoned_in_flight_reviews) ?? none,
    drain_ms: count(completed?.row.duration_ms) ?? none };
}

const headSha = (row: Row | undefined): string | undefined =>
  typeof row?.head_sha === "string" && row.head_sha !== "" ? row.head_sha : undefined;

/** W1-T15427: the cycle of a boot whose predecessor left no freshness exit, so no boot after the first is a silent gap.
 *  Null with no earlier boot in `rows`, or when the predecessor's end was a freshness exit ({@link restartCycleRow}). */
export function stoppedCycleRow(rows: readonly Row[], startAtMs: number): StoppedCycleRow | null {
  const ordered: TimedRow[] = rows.map(row => ({ row, ms: time(row) })).filter(r => Number.isFinite(r.ms)).sort((a, b) => a.ms - b.ms);
  const priorBoot = ordered.findLast(r => r.row.step === "daemon.boot" && r.ms < startAtMs);
  if (priorBoot === undefined) return null;
  const before = ordered.filter(r => r.ms < startAtMs && r.ms >= priorBoot.ms);
  const end = before.findLast(r => EXIT_STEPS.includes(String(r.row.step)));
  if (end?.row.step === "daemon.freshness_exit") return null;
  const kind = end === undefined ? "unrecorded" : EXIT_KIND[String(end.row.step)]!;
  const successorBoot = ordered.find(r => r.row.step === "daemon.boot" && r.ms === startAtMs);
  const oldSha = headSha(priorBoot.row), newSha = headSha(successorBoot?.row);
  // The successor writes rows of its own before its daemon.boot row; the predecessor's are the ones under its run id.
  const runId = priorBoot.row.run_id;
  const own = typeof runId === "string" ? before.filter(r => r.row.run_id === runId) : before;
  return {
    kind, exit_at: end ? iso(end.ms) : null, started_at: iso(startAtMs)!,
    predecessor_last_row_at: iso(own.at(-1)?.ms), predecessor_run_id: priorBoot.row.run_id ?? null,
    old_sha: oldSha ?? null, new_sha: newSha ?? null,
    head_changed: oldSha !== undefined && newSha !== undefined ? oldSha !== newSha : null,
    ...(kind === "signal" ? { signal: end!.row.signal ?? null, ...signalDrainFields(end!, before.filter(r => r.ms >= end!.ms)) } : {}),
  };
}

/** Join one freshness exit to the following lifetime; a later boot closes an unfinished cycle. */
export function restartCycleRow(rows: readonly Row[], startAtMs: number): RestartCycleRow | null {
  const ordered: TimedRow[] = rows.map(row => ({ row, ms: time(row) })).filter(r => Number.isFinite(r.ms)).sort((a, b) => a.ms - b.ms);
  const priorBoot = ordered.findLast(r => r.row.step === "daemon.boot" && r.ms < startAtMs);
  const before = ordered.filter(r => r.ms < startAtMs && (priorBoot === undefined || r.ms >= priorBoot.ms));
  const end = before.findLast(r => EXIT_STEPS.includes(String(r.row.step)));
  if (end?.row.step !== "daemon.freshness_exit") return null;
  const exit = end;
  const decisions = before.filter(r => r.row.step === "daemon.freshness_decision" && r.ms <= exit.ms);
  const decision = decisions.find(r => r.row.action === "restart");
  const marker = before.findLast(r => r.row.step === "daemon_selfrestart_for_freshness" && r.ms >= exit.ms);
  const materialTimes = [...decisions, ...(marker ? [marker] : [])].map(r => r.row.stale_since_ms).filter(finite);
  const materialMs = materialTimes.length ? Math.min(...materialTimes) : undefined;
  const nextBoot = ordered.find(r => r.row.step === "daemon.boot" && r.ms > startAtMs);
  // The successor's own boot row names the code it runs. A handoff's standby checks out main when it is spawned, so
  // the decision's new_sha (origin as the old daemon last read it) can name an older commit than the one that booted.
  const successorBoot = ordered.find(r => r.row.step === "daemon.boot" && r.ms === startAtMs);
  const successorHeadSha = typeof successorBoot?.row.head_sha === "string" && successorBoot.row.head_sha !== ""
    ? successorBoot.row.head_sha : undefined;
  const first = ordered.find(r => r.row.step === "review.posted" && r.ms > startAtMs && (!nextBoot || r.ms < nextBoot.ms));
  const windowStart = materialMs ?? priorBoot?.ms ?? decision?.ms ?? exit.ms;
  const windowEnd = first?.ms ?? nextBoot?.ms ?? startAtMs;
  const window = ordered.filter(r => r.ms >= windowStart && r.ms <= windowEnd && (!nextBoot || r.ms < nextBoot.ms));
  const stops = window.filter(r => r.row.step === "review.skipped_stale_reviewer_code" ||
    r.row.step === "review.post_refused" && r.row.reviewer_code_freshness === "stale");
  const refused = stops.filter(r => r.row.step === "review.post_refused");
  const refusedMs = sum(refused.map(refusal => {
    const calls = ordered.filter(r => r.row.step === "review.reviewer" && typeof refusal.row.run_id === "string" &&
      r.row.run_id === refusal.row.run_id && r.ms <= refusal.ms);
    return calls.length ? sum(calls.map(r => finite(r.row.worker_duration_ms) ? r.row.worker_duration_ms : null)) : null;
  }));
  const waits = new Map<string, number | null>();
  for (const stopped of stops) {
    const key = prKey(stopped.row);
    if (key === undefined) { waits.set(`unknown:${stopped.ms}`, null); continue; }
    if (waits.has(key)) continue;
    const verdict = ordered.find(r => r.row.step === "review.posted" && r.ms > stopped.ms && prKey(r.row) === key);
    waits.set(key, verdict ? verdict.ms - stopped.ms : null);
  }
  const waitMs = sum([...waits.values()]);
  const drain = before.findLast(r => r.row.step === "daemon.freshness_drain.completed" && r.ms <= exit.ms);
  const inventory = Array.isArray(drain?.row.waited_on) ? drain.row.waited_on.filter((item): item is Record<string, unknown> =>
    item !== null && typeof item === "object") : undefined;
  const abandoned = inventory?.filter(item => item.abandoned === true).map((item): AbandonedWork => ({ ...item,
    age_ms: finite(item.admitted_at_ms) && item.admitted_at_ms <= drain!.ms ? drain!.ms - item.admitted_at_ms : null }));
  const reviewsByKey = new Map<string, AbandonedWork>();
  for (const item of abandoned?.filter(item => item.what === "review") ?? []) {
    const key = typeof item.pr === "number" ? `pr:${item.pr}` : typeof item.task_id === "string" ? `task:${item.task_id}` : `unknown:${reviewsByKey.size}`;
    reviewsByKey.set(key, item);
  }
  // A review aborts at the drain bound and can settle/remove itself before the completion inventory is written.
  // Its pre-abort event carries the exact identity and age captured while it was still registered.
  for (const event of before.filter(r => r.row.step === "daemon.in_flight_review_abandoned")) {
    const row = event.row;
    const key = typeof row.pr === "number" ? `pr:${row.pr}` : typeof row.task_id === "string" ? `task:${row.task_id}` : `unknown:${reviewsByKey.size}`;
    reviewsByKey.set(key, { what: "review", kind: typeof row.kind === "string" ? row.kind : "review",
      ...(row.pr === undefined ? {} : { pr: row.pr }), ...(row.task_id === undefined ? {} : { task_id: row.task_id }),
      ...(row.admitted_at_ms === undefined ? {} : { admitted_at_ms: row.admitted_at_ms }), age_ms: finite(row.age_ms) ? row.age_ms : null });
  }
  const reportedAbandonedReviews = drain?.row.abandoned_in_flight_reviews;
  if (typeof reportedAbandonedReviews === "number" && Number.isInteger(reportedAbandonedReviews)) {
    while (reviewsByKey.size < reportedAbandonedReviews) {
      reviewsByKey.set(`unknown:${reviewsByKey.size}`, { what: "review", kind: "review", age_ms: null });
    }
  }
  const reviews = abandoned || before.some(r => r.row.step === "daemon.in_flight_review_abandoned") ||
    reportedAbandonedReviews === 0 ? [...reviewsByKey.values()] : null;
  const fixesByTask = new Map<string, AbandonedWork>();
  for (const item of abandoned?.filter(item => item.what === "detached" && item.kind === "fix-dispatch") ?? []) {
    const key = typeof item.task_id === "string" ? item.task_id : `unknown:${fixesByTask.size}`;
    fixesByTask.set(key, item);
  }
  // Admission cancellation settles and removes a fix action after the drain hits its bound.
  // The completion snapshot then calls it `released`, although the explicit abandonment row
  // still carries the age at the bound. Prefer that row and recover it if the snapshot omitted it.
  for (const event of before.filter(r => r.row.step === "daemon.detached_action_abandoned" &&
    r.row.action_kind === "fix-dispatch" && finite(r.row.age_ms))) {
    const task = typeof event.row.task_id === "string" ? event.row.task_id : `unknown:${fixesByTask.size}`;
    const prior = fixesByTask.get(task);
    fixesByTask.set(task, { ...(prior ?? { what: "detached", kind: "fix-dispatch", task_id: event.row.task_id }),
      age_ms: event.row.age_ms as number });
  }
  const fixes = abandoned || fixesByTask.size ? [...fixesByTask.values()] : null;
  const gaveUpMs = reviews && fixes ? sum([...reviews, ...fixes].map(item => item.age_ms)) : null;
  const last = ordered.findLast(r => r.row.step === "review.posted" && r.ms < exit.ms);
  const gapMs = last && first ? first.ms - last.ms : null;
  // W1-T14547: a handoff is the yielded row after the exit and the standby's promotion after that. The successor writes
  // the promoted row at its first loop tick, after its own daemon.boot, so it is read up to the next boot, not this one.
  const yielded = before.find(r => r.row.step === "daemon.handoff_yielded" && r.ms >= exit.ms);
  const promoted = yielded && ordered.find(r => r.row.step === "daemon.standby_promoted" && r.ms >= yielded.ms &&
    (!nextBoot || r.ms < nextBoot.ms));
  // daemon.boot_phases is written once, at the successor's first loop tick (startBootPhases.firstTick).
  const firstTick = promoted && ordered.find(r => r.row.step === "daemon.boot_phases" && r.ms >= startAtMs &&
    (!nextBoot || r.ms < nextBoot.ms));
  const handoff = yielded && promoted ? { handed_off: true, standby_ready_ms: finite(promoted.row.prepare_ms) ? promoted.row.prepare_ms : null,
    yield_to_first_tick_ms: firstTick ? firstTick.ms - yielded.ms : null } : { handed_off: false };
  const pauseMs = handoff.handed_off ? handoff.yield_to_first_tick_ms ?? null : startAtMs - exit.ms;
  const missing: string[] = [];
  for (const [name, value] of Object.entries({ first_material_change_at: materialMs, decided_at: decision?.ms,
    first_verdict_at: first?.ms, refused_review_ms: refusedMs, review_wait_ms: waitMs, gave_up_age_ms: gaveUpMs, verdict_gap_ms: gapMs })) {
    if (value === null || value === undefined) missing.push(name);
  }
  return {
    kind: "freshness",
    first_material_change_at: iso(materialMs), decided_at: iso(decision?.ms), exit_at: iso(exit.ms)!, started_at: iso(startAtMs)!,
    first_verdict_at: iso(first?.ms), trigger: decision?.row.reason ?? (exit.row.restart_request as Row | undefined)?.origin ?? null,
    old_sha: marker?.row.old_sha ?? decision?.row.old_sha ?? null,
    new_sha: successorHeadSha ?? marker?.row.new_sha ?? decision?.row.new_sha ?? null,
    phases_ms: exit.row.phases_ms ?? null,
    reviews_not_started: stops.length - refused.length, reviews_refused_after_finish: refused.length, refused_review_ms: refusedMs,
    admissions_held: window.filter(r => r.row.step === "daemon.admission_held" &&
      (r.row.reason === "restart latched" || r.row.reason === "restart decided")).length,
    gave_up: { reviews, fix_rounds: fixes }, gave_up_age_ms: gaveUpMs,
    verdicts_posted: window.filter(r => r.row.step === "review.posted").length, verdict_gap_ms: gapMs, review_wait_ms: waitMs,
    pause_ms: pauseMs, cost_ms: sum([pauseMs, gapMs]),
    waiting_cost_ms: sum([refusedMs, waitMs]), restart_cost_ms: sum([gapMs, gaveUpMs]), missing_parts: missing, ...handoff,
    blocked_on_loaded_code_ms: blockedOnLoadedCodeMs(before.map(r => r.row), windowStart, startAtMs),
  };
}
