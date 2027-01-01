import { DISK_FAIL_BYTES, DISK_WARN_BYTES, humanBytes } from "./doctor.js";
import type { DispatchFilterReason, IdleReasonBucket } from "./drain.js";
import { ghRateLimitWindow, type GhRateLimitProvenance } from "./daemon-health.js";
import { quantileOf } from "./daemon-memory-policy.js";
import { ledgerLineDigests, ledgerRowsFor, readLedgerUnionRecords, rotationStampIso } from "./ledger-union.js";
import { ghIssueGateway, ghIssueGatewayAsync, ghIssueGatewayGraphql, issueGatewayUnfiled, NEEDS_HUMAN_LABEL, renderIssueBody, tryEscalate, tryEscalateAsync, type AsyncIssueGateway, type Escalation, type IssueGateway } from "./escalate.js";
import { confirmEscalation, ESCALATION_CONFIRMATION_PENDING_STEP, heldDueAtMs, heldNoticeReason, readStarvationEpisodes, starvationEpisodes, type EpisodeHistory, type HeldAttempt } from "./escalation-debounce.js";
import { appendLedger, matchesRepoScopedTask, heldDispatchRunStarts } from "./ledger.js";
import type { ReplayStranded } from "./inbox-replay.js";
import type { Plan, Task } from "./plan.js";
import { DEFAULT_MAX_TASK_LIFETIME_DISPATCHES, readLedgerLines } from "./status.js";
import type { EscalationTriageSlice, OpenPrView, PostReviewStallVerdict } from "./sweep.js";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { readdirSync, readFileSync } from "node:fs";
import { readFile, readlink } from "node:fs/promises";
import { execFileRouted } from "./spawn-helper.js";
import { readReviewHostObservation } from "./review-capacity.js";
import { hostname } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { clockFromMillisFn, systemClock, type Clock } from "./clock.js";
import {
  crashLoopStatusSpoolKey, deliveredEscalationUrl, spoolIssueAction, withdrawSpooledEscalation, withdrawSpooledIssueAction,
} from "./host-escalation-spool.js";

/**
 * P29(ii)'s escalation side — called once `nextRunnable`'s `isCircuitTripped` (status.ts's
 * `evaluateDispatchBreaker`, via `breakerGateFor`) reports a task dispatched the policy-capped
 * number of times with no new owned PR since — never merely on "indeterminate" (an absent/rotated
 * ledger read is a skip-and-retry via `isIndeterminate`). DEDUPED: a task escalates AT MOST ONCE,
 * checked via this module's OWN `dispatch.circuit_broken.escalated` line (never
 * `escalation.issue_opened` alone, which a genuine_blocker escalation could also have written);
 * mirrors ops.ts's ledger-line dedup, never a second store.
 */

/**
 * THE DEDUP KEY IS WRITTEN WHETHER OR NOT DELIVERY SUCCEEDS. The marker was once recorded only
 * AFTER `escalate()` returned, so a THROWING `gh` wrote nothing and every boot retried — a
 * transport failure became an unbounded relaunch loop (1 marker against 460 boots).
 *
 * The trade-off is deliberate: a failed escalation is not retried automatically. For a BACKSTOP
 * NOTIFICATION an undelivered notice shows as an `escalation.failed` line and costs one operator
 * read, whereas retry-until-success costs the fleet.
 */
export function escalateCircuitBreak(
  task: Task,
  ctx: { owner: string; repo: string; ledgerPath: string; runId: string; issues?: IssueGateway },
): void {
  // W1-T429: repo-scoped dedup — a same-id task in ANOTHER repo must never dedup off (or be
  // dedup'd off by) this task's own escalation marker. `matchesRepoScopedTask` also honors a
  // marker ledgered before this task existed (no `repo` field at all) as still matching.
  const already = readLedgerLines(ctx.ledgerPath).some(
    (l) => l.step === "dispatch.circuit_broken.escalated" && matchesRepoScopedTask(l, ctx.repo, task.id),
  );
  if (already) return;
  const issueUrl = tryEscalate(
    {
      class: "BLOCKED",
      taskId: task.id,
      runId: ctx.runId,
      summary: `${task.id}: dispatch circuit breaker tripped — repeated dispatch with no new owned PR`,
      detail:
        `MASTER-PLAN P29(ii): ${task.id} has been dispatched with no new owned PR appearing since — the ` +
        `W1-T1/W1-T29 redispatch-storm shape (~130 dispatches / ~$130 / ~10h on one task, five hours of it ` +
        `AFTER the task's own PR had already merged under a sibling run). Dispatch is now HALTED for this ` +
        `task until a human resolves the underlying block; this is the backstop, not a diagnosis of WHY.`,
      options: [
        {
          label: "fix and resume",
          detail: `Resolve ${task.id}'s underlying block (a manual patch or \`rmd fix\`), then \`rmd drain\`/\`rmd daemon\` to continue.`,
        },
        {
          label: "correct the credit",
          detail: `If ${task.id} actually landed under a PR the ownership-assert rejected, \`rmd correct\` it (P9/W1-T75).`,
        },
      ],
      recommendation: "fix and resume",
    },
    {
      issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo),
      ledgerPath: ctx.ledgerPath,
      runId: ctx.runId,
    },
  );
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: task.id,
    // W1-T429: the repo dimension the dedup read above (and any future one) matches against —
    // see repoScopedTaskKey's doc for why this rides alongside `task_id` rather than folding
    // into it.
    repo: ctx.repo,
    step: "dispatch.circuit_broken.escalated",
    issue_url: issueUrl,
    delivered: issueUrl !== null,
  });
}

/**
 * W1-T316's escalation side — `escalateCircuitBreak`'s twin for the LIFETIME dispatch cap
 * (W1-T271): fires once `nextRunnable`'s `isLifetimeCapExceeded` reports a task dispatched
 * (`run.start`) at least `DEFAULT_MAX_TASK_LIFETIME_DISPATCHES` times across its WHOLE history — a
 * count `pr.opened` never resets, so it catches what the streak breaker misses (W1-T254: five
 * dispatches in eighty minutes, each merging its own no-op PR).
 *
 * DEDUP + ORDERING mirror `escalateCircuitBreak` on the sibling step
 * `dispatch.lifetime_capped.escalated` (DECISION_RELEVANT, so rotation never re-arms it); the marker
 * is written whether or not delivery succeeds.
 */
export function escalateLifetimeCapExceeded(
  task: Task,
  ctx: { owner: string; repo: string; ledgerPath: string; runId: string; issues?: IssueGateway },
): void {
  // W1-T429: repo-scoped dedup — see escalateCircuitBreak's identical comment above.
  const already = readLedgerLines(ctx.ledgerPath).some(
    (l) => l.step === "dispatch.lifetime_capped.escalated" && matchesRepoScopedTask(l, ctx.repo, task.id),
  );
  if (already) return;
  const issueUrl = tryEscalate(
    {
      class: "BLOCKED",
      taskId: task.id,
      runId: ctx.runId,
      summary: `${task.id}: lifetime dispatch cap exceeded — dispatched ${DEFAULT_MAX_TASK_LIFETIME_DISPATCHES}+ times, ever`,
      detail:
        `W1-T271: ${task.id} has been dispatched (\`run.start\`) at least ${DEFAULT_MAX_TASK_LIFETIME_DISPATCHES} ` +
        `times across its whole recorded ledger history. UNLIKE the per-task circuit breaker above, this count is ` +
        `NEVER reset by a \`pr.opened\` line — so a task that merges a genuine no-op PR every cycle (the W1-T254 ` +
        `shape: five dispatches in eighty minutes, each one opening and merging its own PR) still trips this ` +
        `backstop even though the streak breaker alone never would. Dispatch is now HALTED for this task until a ` +
        `human resolves the underlying loop; this is the backstop, not a diagnosis of WHY.`,
      options: [
        {
          label: "fix and resume",
          detail: `Resolve ${task.id}'s underlying loop (a manual patch, a task re-scope, or \`rmd fix\`), then \`rmd drain\`/\`rmd daemon\` to continue.`,
        },
        {
          label: "correct the credit",
          detail: `If ${task.id} actually landed under a PR the ownership-assert rejected, \`rmd correct\` it (P9/W1-T75).`,
        },
      ],
      recommendation: "fix and resume",
    },
    {
      issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo),
      ledgerPath: ctx.ledgerPath,
      runId: ctx.runId,
    },
  );
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: task.id,
    // W1-T429: see escalateCircuitBreak's identical field for why this rides alongside `task_id`.
    repo: ctx.repo,
    step: "dispatch.lifetime_capped.escalated",
    issue_url: issueUrl,
    delivered: issueUrl !== null,
  });
}

/** The two choices every crash-loop incident offers, in the container's terms (W1-T11421 design 5). */
const CRASHLOOP_OPTIONS = [
  {
    label: "read the last boot's failure and fix the cause",
    detail:
      "The crash is whatever kills the process between `daemon.boot` and its next clean-exit row. On the host, " +
      "`docker events --filter container=<name> --filter event=die` gives each exit code (134 is a V8 heap abort) " +
      "and `docker logs` the heap-limit line; compare the last `daemon.memory` sample with the heap ceiling in " +
      "force. The entrypoint records that same wait status and heap-limit line before its crash throttle and exit. " +
      "Freshness (75), blocked (76) and environmental (77) exits instead take its in-container sync/restart path. " +
      "Disk-full, a thrown ledger write, a whole-ledger reader and a bad deploy are the observed causes.",
  },
  {
    label: "pause the fleet while diagnosing",
    detail: "Run `rmd pause --instance <name> --reason crash-loop` in the container: the daemon idles in-process, so the " +
      "restart loop stops costing in-flight work, until `rmd resume --instance <name>`.",
  },
];

/** W1-T11421's incident rows. `escalated` is the existing crash-loop marker, carrying `basis: "learned"`. */
export const DAEMON_CRASHLOOP_ESCALATED_STEP = "daemon.crashloop.escalated";
export const DAEMON_CRASHLOOP_UPDATED_STEP = "daemon.crashloop.updated";
export const DAEMON_CRASHLOOP_CLEARED_STEP = "daemon.crashloop.cleared";
/** The incident's title. It names no count, so every later exit in the run reads as the same incident. */
export const LEARNED_CRASHLOOP_SUMMARY = "daemon crash-loop: abnormal exits shorter than its learned clean lifetime";
const EXIT_CODE_SOURCE = "no supervisor exit row in this ledger tail";

/** PRIMARY CONTROL (GitHub's, not ours): GitHub refuses an issue title longer than 256 characters. */
export const GITHUB_ISSUE_TITLE_LIMIT = 256;
/** W1-T14733: the hidden line that keys an incident's one status comment to its run, so each boot edits it in place. */
export const CRASHLOOP_STATUS_MARKER = (runFirst: string): string => `<!-- rmd-crashloop-status:${runFirst} -->`;

/**
 * W1-T14733: a learned incident's summary names what its exits stopped on, so the title says what is failing and a new
 * cause is a new incident. An exit with no summary keeps the causeless summary. The cause is cut only where the whole
 * title would pass GitHub's own title limit.
 */
export function learnedCrashLoopSummary(cause: string | null): string {
  if (cause === null) return LEARNED_CRASHLOOP_SUMMARY;
  const room = GITHUB_ISSUE_TITLE_LIMIT - "[BLOCKED] DAEMON: ".length - `${LEARNED_CRASHLOOP_SUMMARY} — `.length;
  const oneLine = cause.replace(/\s+/g, " ").trim();
  return `${LEARNED_CRASHLOOP_SUMMARY} — ${oneLine.length > room ? `${oneLine.slice(0, room - 1)}…` : oneLine}`;
}

/** An open learned crash-loop incident, keyed by the first process of its run. */
export interface CrashLoopIncident {
  runFirst: string;
  issueUrl: string | null;
  p90Ms?: number;
  /** W1-T14733: the stopDetail it was raised for; null for exits that said none, undefined for an incident raised before. */
  cause?: string | null;
  /** W1-T14733: its escalation summary, which is its identity in the spool. */
  summary?: string;
  /** W1-T14733: when it was raised, the earliest its status comment can be. */
  escalatedTs?: string;
}

export interface CrashSentinelCtx {
  owner: string;
  repo: string;
  ledgerPath: string;
  runId: string;
  issues?: IssueGateway;
}

const minutes = (ms: number): number => Math.round(ms / 60_000);
const mib = (bytes: number): number => Math.round(bytes / (1024 * 1024));

/** The breach verdict, carrying its own evidence — the densest window's boot timestamps and the threshold breached —
 * so surfacing it never sends a human back to raw ledger timestamps, which is the exact labour this replaces. */
export interface CrashLoopVerdict {
  breached: boolean;
  /** The densest `windowMs`-wide run of boots found, oldest first. */
  windowBoots: string[];
  windowMs: number;
  maxBoots: number;
}

/** W1-T11421: the rows a daemon process writes when it ends on purpose. A fatal summary is not a clean exit, and a
 *  supervisor's explicit failed exit overrides a summary. A process with no clean end before the next boot ended
 *  abnormally: a heap abort (exit 134), a kill, or a crash. */
export const DAEMON_CLEAN_EXIT_STEPS: ReadonlySet<string> = new Set([
  "daemon.stop", "daemon.stop_drain.completed", "daemon.freshness_exit",
  "daemon.freshness_drain.completed", "daemon.memory_exit", "daemon.memory_drain.completed", "daemon.signal_exit",
]);
/** One row per ended process, written by the boot after it. Both are retained across rotation: the live tail keeps only
 *  the newest boot, so these rows are the instance's lifetime history. */
export const DAEMON_ABNORMAL_EXIT_STEP = "daemon.crash.abnormal_exit";
export const DAEMON_CLEAN_EXIT_OBSERVED_STEP = "daemon.clean_exit.observed";
/** An idle product daemon parks on purpose: it writes this row and this summary, and the entrypoint records exit 78.
 *  The code alone proves nothing, so a 78 without that record stays an abnormal exit. */
export const DAEMON_PARK_STEP = "daemon.idle_starved.enter";
export const DAEMON_PARK_EXIT_CODE = 78;
export const DAEMON_PARK_STOP_DETAIL = "confirmed empty PR board and no task that can start";

/** W1-T17385: the row a daemon process writes as an exception nothing caught ends it. It sits beside
 *  `cli.unhandled_rejection` and, like it, carries a `CLI-` run id: the listener cannot know the daemon's own run id, so
 *  {@link classifyEndedDaemonProcesses} ties the row to its process by the `host` and `actor_pid` every row is stamped with. */
export const CLI_UNCAUGHT_EXCEPTION_STEP = "cli.uncaught_exception";
/** Row-size bounds, not gates: the message as an issue title can show it, and the top frames of the stack. */
export const UNCAUGHT_EXCEPTION_MESSAGE_CHARS = GITHUB_ISSUE_TITLE_LIMIT;
export const UNCAUGHT_EXCEPTION_STACK_FRAMES = 8;
export const UNCAUGHT_EXCEPTION_STACK_CHARS = 2_000;

const cut = (text: string, chars: number): string => (text.length > chars ? `${text.slice(0, chars - 1)}…` : text);

/** Pure: the error's message and the top of its stack, each cut to its bound. A thrown non-Error has no stack. */
export function uncaughtExceptionFields(error: unknown): { error: string; stack: string | null } {
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error && typeof error.stack === "string" ? error.stack : null;
  let frames = 0;
  const top = stack?.split("\n").filter((line) => !/^\s+at /.test(line) || ++frames <= UNCAUGHT_EXCEPTION_STACK_FRAMES).join("\n");
  return { error: cut(message, UNCAUGHT_EXCEPTION_MESSAGE_CHARS), stack: top === undefined ? null : cut(top, UNCAUGHT_EXCEPTION_STACK_CHARS) };
}

/** Set once the process carries the listener, so a second install does not write a second row. */
let uncaughtExceptionLedgered = false;

/**
 * W1-T17385 — an exception no code catches ends Node with exit code 1 and only a stack on stderr. A fleet daemon's
 * stderr is the container's, so the next boot's crash row read exit code 1 and stop_detail null with nothing to say why.
 * This registers an `uncaughtExceptionMonitor` listener on the process, which only OBSERVES: Node still prints the stack
 * and exits as it did. The listener appends one row, synchronously, naming the error and the top of its stack, and never
 * the process environment. A row that cannot be written is said on stderr and never replaces the exception being reported.
 * `step` is the step the row is written under (the daemon's install in src/run-task.ts names it); `ledgerPath` is
 * resolved when the exception comes.
 *
 * @returns whether this call installed the listener — `false` when the process already has it.
 */
export function installUncaughtExceptionLedger(row: { step: string; ledgerPath: () => string }): boolean {
  if (uncaughtExceptionLedgered) return false;
  uncaughtExceptionLedgered = true;
  process.on("uncaughtExceptionMonitor", (error: unknown, origin: string) => {
    try {
      appendLedger(row.ledgerPath(), {
        run_id: `CLI-${systemClock.now()}`, task_id: "CLI", step: row.step, verb: process.argv[2] ?? "(none)", origin, ...uncaughtExceptionFields(error),
      });
    } catch (failure) {
      process.stderr.write(`rmd: the uncaught exception was not ledgered -- ${String((failure as Error)?.message ?? failure)}\n`);
    }
  });
  return true;
}

/** The last `daemon.memory` sample an ended process wrote. */
export interface DaemonMemoryEvidence {
  ts: string;
  heapUsedBytes?: number;
  heapLimitBytes?: number;
  rssBytes?: number;
}

/** How one prior daemon process ended, derived from the boot-ledger tail. */
export interface DaemonProcessEnd {
  runId: string;
  bootTs: string;
  endedTs: string;
  lifetimeMs: number;
  /** Even a boot-only process ends at its own last row, never at a later restart. */
  endedBasis: "last_row";
  /** The clean-exit row it wrote, or undefined for an abnormal exit. */
  cleanStep?: string;
  lastMemory?: DaemonMemoryEvidence;
  /** A heap-limit message from one of its rows, when the ledger holds one. V8's fatal stderr line is not one. */
  heapLimitLine?: string;
  exitCode?: number;
  heapLimitBytes?: number;
  /** W1-T14733: the stopDetail of the process's own daemon.summary, when it wrote one: what it stopped on. W1-T17385:
   *  without one, the error of the {@link CLI_UNCAUGHT_EXCEPTION_STEP} row the process wrote as it died. */
  stopDetail?: string;
}

const finiteNumber = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

function memoryEvidenceOf(row: Record<string, unknown>): DaemonMemoryEvidence {
  const heap = (row.heap ?? {}) as Record<string, unknown>;
  const used = finiteNumber(heap.used_bytes);
  const limit = finiteNumber(heap.limit_bytes);
  const rss = finiteNumber(row.rss_bytes);
  return {
    ts: String(row.ts),
    ...(used === undefined ? {} : { heapUsedBytes: used }),
    ...(limit === undefined ? {} : { heapLimitBytes: limit }),
    ...(rss === undefined ? {} : { rssBytes: rss }),
  };
}

function heapLimitLineOf(row: Record<string, unknown>): string | undefined {
  for (const value of Object.values(row)) {
    if (typeof value === "string" && /heap limit/i.test(value)) return value.slice(0, 240);
  }
  return undefined;
}

/** Pure: every prior daemon process in `rows` that has ended and has no lifetime row yet, oldest first. Its lifetime
 *  runs from its boot to its own newest row, including the boot itself. `currentBootTs` is the boot
 *  doing the judging, so the newest prior process has a next boot too. Unparseable timestamps are dropped. */
export function classifyEndedDaemonProcesses(
  rows: ReadonlyArray<Record<string, unknown>>,
  currentBootTs: string,
): DaemonProcessEnd[] {
  const judged = new Set<string>();
  const boots: { runId: string; ts: string; ms: number; process?: string }[] = [];
  const perRun = new Map<string, { ms: number; row: Record<string, unknown> }[]>();
  // W1-T17385: an uncaught-exception row carries a CLI- run id, so it is tied to its process by host and pid.
  const processKey = (row: Record<string, unknown>): string | undefined =>
    typeof row.host === "string" && finiteNumber(row.actor_pid) !== undefined ? `${row.host}\u0000${row.actor_pid}` : undefined;
  const uncaught = new Map<string, { ms: number; error: string }[]>();
  for (const row of rows) {
    const step = row.step;
    if ((step === DAEMON_ABNORMAL_EXIT_STEP || step === DAEMON_CLEAN_EXIT_OBSERVED_STEP) && typeof row.prior_run_id === "string") {
      judged.add(row.prior_run_id);
    }
    const runId = row.run_id;
    const ms = Date.parse(String(row.ts ?? ""));
    const key = processKey(row);
    if (step === CLI_UNCAUGHT_EXCEPTION_STEP && key !== undefined && Number.isFinite(ms) && typeof row.error === "string") {
      uncaught.set(key, [...(uncaught.get(key) ?? []), { ms, error: row.error }]);
    }
    if (typeof runId !== "string" || !runId.startsWith("DAEMON-") || !Number.isFinite(ms)) continue;
    if (step === "daemon.boot") boots.push({ runId, ts: String(row.ts), ms, ...(key === undefined ? {} : { process: key }) });
    const seen = perRun.get(runId) ?? [];
    seen.push({ ms, row });
    perRun.set(runId, seen);
  }
  const currentMs = Date.parse(currentBootTs);
  boots.sort((a, b) => a.ms - b.ms);
  const ended: DaemonProcessEnd[] = [];
  boots.forEach((boot, i) => {
    if (judged.has(boot.runId)) return;
    judged.add(boot.runId);
    const nextBoot = boots.slice(i + 1).find((b) => b.runId !== boot.runId);
    const nextMs = nextBoot?.ms ?? currentMs;
    if (!Number.isFinite(nextMs) || nextMs < boot.ms) return;
    const own = (perRun.get(boot.runId) ?? []).filter((r) => r.ms >= boot.ms && r.ms <= nextMs).sort((a, b) => a.ms - b.ms);
    const last = own[own.length - 1];
    const exit = own.find(({ row }) => row.step === "daemon.process.exit")?.row;
    const summary = own.find(({ row }) => row.step === "daemon.summary")?.row;
    // When present, the supervisor receipt is authoritative regardless of summary or launcher rows.
    // Without it, only stop reasons whose exit mapping is clean may teach clean lifetime history.
    const cleanSummary = summary && ["stopped", "max_reached", "stale", "heap_pressure"].includes(String(summary.stopReason))
      ? { row: summary } : undefined;
    const parked = (exit === undefined || exit.exit_code === DAEMON_PARK_EXIT_CODE) &&
      (summary?.stopReason === "idle_starved" || own.some(({ row }) => row.step === DAEMON_PARK_STEP));
    const clean = parked ? { row: { step: DAEMON_PARK_STEP } } : exit
      ? (exit.clean_exit === true ? { row: exit } : undefined)
      : (own.find(({ row }) => DAEMON_CLEAN_EXIT_STEPS.has(String(row.step))) ?? cleanSummary);
    const memory = own.filter(({ row }) => row.step === "daemon.memory").at(-1)?.row;
    const policy = (perRun.get(boot.runId) ?? []).filter(({ ms, row }) => ms <= nextMs && row.step === "daemon.memory_policy").at(-1)?.row;
    const heapLine = own.filter(({ row }) => row.step !== DAEMON_ABNORMAL_EXIT_STEP)
      .map(({ row }) => heapLimitLineOf(row)).filter(Boolean).at(-1);
    const freshnessMarker = rows.find((r) => r.step === "daemon.boot" && r.run_id === nextBoot?.runId)?.priorExitReason === "freshness";
    const freshness = freshnessMarker && (!exit || exit.clean_exit === true);
    const died = boot.process === undefined ? undefined
      : (uncaught.get(boot.process) ?? []).filter((r) => r.ms >= boot.ms && r.ms <= nextMs).at(-1);
    const stopDetail = typeof summary?.stopDetail === "string" ? summary.stopDetail : died?.error;
    ended.push({
      runId: boot.runId,
      bootTs: boot.ts,
      endedTs: String(last.row.ts),
      lifetimeMs: last.ms - boot.ms,
      endedBasis: "last_row",
      ...(clean || freshness ? { cleanStep: freshness ? "daemon.freshness_exit" : String(clean!.row.step) } : {}),
      ...(memory ? { lastMemory: memoryEvidenceOf(memory) } : {}),
      ...(heapLine ? { heapLimitLine: heapLine } : {}),
      exitCode: finiteNumber(exit?.exit_code),
      heapLimitBytes: finiteNumber(policy?.heap_size_limit),
      ...(stopDetail === undefined ? {} : { stopDetail }),
    });
  });
  return ended;
}

/** The instance's learned clean lifetime: the median and p90 of how long its cleanly-ended processes lived. */
export interface LearnedCleanLifetime {
  medianMs: number;
  p90Ms: number;
  samples: number;
}

/** Pure: undefined below two clean lifetimes. One sample has no spread to learn from, so the caller keeps the window. */
export function learnedCleanLifetime(cleanLifetimesMs: readonly number[]): LearnedCleanLifetime | undefined {
  const usable = cleanLifetimesMs.filter((ms) => Number.isFinite(ms) && ms >= 0);
  if (usable.length < 2) return undefined;
  return { medianMs: quantileOf(usable, 0.5) as number, p90Ms: quantileOf(usable, 0.9) as number, samples: usable.length };
}

/** One ended process as the lifetime history records it. */
export interface DaemonLifetimeRecord {
  runId: string;
  endedTs: string;
  lifetimeMs: number;
  clean: boolean;
  /** An idle park. It ends a run of crashes, but how long it lived says nothing about how long a busy daemon lives. */
  parked?: boolean;
  /** W1-T14733: what an abnormal exit stopped on, when its summary said; null when it said nothing. */
  stopDetail?: string | null;
}

/** Pure: the trailing run of abnormal exits, oldest first, each shorter than the learned median. A clean exit or a
 *  process that lived the median or longer ends the run. A loop repeats, so a lone short exit is not yet one. */
export function crashLoopRunOf(history: readonly DaemonLifetimeRecord[], learned: LearnedCleanLifetime): DaemonLifetimeRecord[] {
  const ordered = [...history].sort((a, b) => Date.parse(a.endedTs) - Date.parse(b.endedTs));
  const run: DaemonLifetimeRecord[] = [];
  for (let i = ordered.length - 1; i >= 0; i--) {
    const exit = ordered[i];
    if (exit.clean || exit.lifetimeMs >= learned.medianMs) break;
    run.unshift(exit);
  }
  return run;
}

/** What the boot's crash-loop sentinel decided, logged on `daemon.crashloop_check`. */
export interface LearnedCrashLoopSummary {
  basis: "learned";
  learned: LearnedCleanLifetime;
  runLength: number;
  abnormalExits: number;
  incident: "none" | "opened" | "updated" | "cleared" | "open" | "reescalated";
}

function lifetimeRowOf(end: DaemonProcessEnd, runId: string): Record<string, unknown> & { step: string; run_id: string; task_id: string } {
  const base = {
    run_id: runId, task_id: "DAEMON", prior_run_id: end.runId, boot_ts: end.bootTs, ended_ts: end.endedTs,
    ended_basis: end.endedBasis, lifetime_ms: end.lifetimeMs,
  };
  if (end.cleanStep) return { ...base, step: DAEMON_CLEAN_EXIT_OBSERVED_STEP, clean_step: end.cleanStep };
  const memory = end.lastMemory;
  return {
    ...base,
    step: DAEMON_ABNORMAL_EXIT_STEP,
    stop_detail: end.stopDetail ?? null,
    exit_code: end.exitCode ?? null,
    exit_code_source: end.exitCode === undefined ? EXIT_CODE_SOURCE : "entrypoint wait (container die status)",
    heap_limit_bytes: memory?.heapLimitBytes ?? end.heapLimitBytes ?? null,
    last_memory: memory === undefined ? null : {
      ts: memory.ts,
      heap_used_bytes: memory.heapUsedBytes ?? null,
      heap_limit_bytes: memory.heapLimitBytes ?? null,
      rss_bytes: memory.rssBytes ?? null,
    },
    heap_limit_line: end.heapLimitLine ?? null,
  };
}

function lifetimeRecordOf(row: Record<string, unknown>): DaemonLifetimeRecord | undefined {
  if (row.step !== DAEMON_ABNORMAL_EXIT_STEP && row.step !== DAEMON_CLEAN_EXIT_OBSERVED_STEP) return undefined;
  const lifetimeMs = row.lifetime_ms;
  if (typeof row.prior_run_id !== "string" || typeof row.ended_ts !== "string" || typeof lifetimeMs !== "number") return undefined;
  // Rows written before parks were told apart hold a park as an abnormal exit; its code and detail still name it.
  const parked = row.clean_step === DAEMON_PARK_STEP ||
    (row.exit_code === DAEMON_PARK_EXIT_CODE && row.stop_detail === DAEMON_PARK_STOP_DETAIL);
  if (parked) return { runId: row.prior_run_id, endedTs: row.ended_ts, lifetimeMs, clean: true, parked };
  return { runId: row.prior_run_id, endedTs: row.ended_ts, lifetimeMs, clean: row.step === DAEMON_CLEAN_EXIT_OBSERVED_STEP,
    ...(row.step === DAEMON_ABNORMAL_EXIT_STEP ? { stopDetail: typeof row.stop_detail === "string" ? row.stop_detail : null } : {}) };
}

/** One exit's evidence line: lifetime, exit code, last memory sample and heap-limit line, as far as the ledger knows. */
function exitEvidence(row: Record<string, unknown>): string {
  const memory = row.last_memory as { ts?: string; heap_used_bytes?: number | null; heap_limit_bytes?: number | null; rss_bytes?: number | null } | null | undefined;
  const used = memory?.heap_used_bytes ?? undefined;
  const limit = memory?.heap_limit_bytes ?? (typeof row.heap_limit_bytes === "number" ? row.heap_limit_bytes : undefined);
  const heap = used === undefined ? "no heap reading"
    : limit === undefined ? `heap ${mib(used)} MiB`
    : `heap ${mib(used)} of ${mib(limit)} MiB in force (${Math.round((100 * used) / limit)}%)`;
  const rss = memory?.rss_bytes == null ? "" : `, rss ${mib(memory.rss_bytes)} MiB`;
  const sample = memory ? `last daemon.memory sample ${memory.ts}: ${heap}${rss}`
    : `no daemon.memory sample${limit === undefined ? "" : `; heap ceiling ${mib(limit)} MiB in force`}`;
  return `- ${String(row.prior_run_id)}: booted ${String(row.boot_ts)}, lived ${minutes(Number(row.lifetime_ms))} min (to its last row); ` +
    `exit code ${typeof row.exit_code === "number" ? row.exit_code : `unknown (${EXIT_CODE_SOURCE})`}; ${sample}; ` +
    `heap-limit line: ${typeof row.heap_limit_line === "string" ? row.heap_limit_line : "none in the ledger"}`;
}

function learnedLine(learned: LearnedCleanLifetime): string {
  return `median ${minutes(learned.medianMs)} min, p90 ${minutes(learned.p90Ms)} min, from ${learned.samples} cleanly-ended processes`;
}

function learnedCrashLoopEscalation(run: DaemonLifetimeRecord[], allRows: Record<string, unknown>[], learned: LearnedCleanLifetime, runId: string, cause: string | null) {
  const runIds = new Set(run.map((r) => r.runId));
  const evidence = allRows.filter((row) => row.step === DAEMON_ABNORMAL_EXIT_STEP && runIds.has(String(row.prior_run_id))).map(exitEvidence);
  return {
    class: "BLOCKED" as const,
    taskId: "DAEMON",
    runId,
    summary: learnedCrashLoopSummary(cause),
    detail:
      `${cause === null ? "" : `Stopped on: ${cause}\n\n`}W1-T11421: ${run.length} consecutive daemon processes ended with no clean-exit row before the next boot, ` +
      `each living less than this instance's learned clean lifetime (${learnedLine(learned)}). In the container an ` +
      `abnormal exit is a heap abort (exit 134), a kill or a crash: the entrypoint records its wait status and ` +
      `heap-limit stderr line, then exits the container with that status and ` +
      `docker's restart policy starts the daemon again, so the loop runs until its cause is fixed. No ten-minute ` +
      `window needs to hold six boots for this to fire. This issue is updated with each further exit and closes ` +
      `itself once a process outlives the p90. Exits, oldest first:\n${evidence.join("\n")}`,
    options: CRASHLOOP_OPTIONS,
    recommendation: "read the last boot's failure and fix the cause",
  };
}

/** The newest learned incident with no cleared row after it, and every run already escalated. */
function incidentState(lines: ReadonlyArray<Record<string, unknown>>): { open?: CrashLoopIncident; escalatedRuns: Set<string> } {
  const escalatedRuns = new Set<string>();
  const cleared = new Set<string>();
  let open: CrashLoopIncident | undefined;
  for (const line of lines) {
    if (typeof line.run_first !== "string") continue;
    if (line.step === DAEMON_CRASHLOOP_ESCALATED_STEP && line.basis === "learned") {
      escalatedRuns.add(line.run_first);
      open = { runFirst: line.run_first, issueUrl: typeof line.issue_url === "string" ? line.issue_url : null,
        ...(typeof line.clean_lifetime_p90_ms === "number" ? { p90Ms: line.clean_lifetime_p90_ms } : {}),
        ...(line.cause === null || typeof line.cause === "string" ? { cause: line.cause } : {}),
        ...(typeof line.summary === "string" ? { summary: line.summary } : {}),
        ...(typeof line.ts === "string" ? { escalatedTs: line.ts } : {}) };
    } else if (line.step === DAEMON_CRASHLOOP_CLEARED_STEP) {
      cleared.add(line.run_first);
    }
  }
  return { open: open && !cleared.has(open.runFirst) ? open : undefined, escalatedRuns };
}

/** Hand recovery to the launcher's durable withdraw-or-close path before clearing the incident. */
export function clearDaemonCrashLoopIncident(incident: CrashLoopIncident, reason: string, ctx: CrashSentinelCtx, ended?: string): void {
  const stateDir = dirname(ctx.ledgerPath);
  const identity = { taskId: "DAEMON", summary: incident.summary ?? LEARNED_CRASHLOOP_SUMMARY };
  const meta = { source: "daemon-crashloop", host: hostname(), clock: systemClock };
  const comment = `W1-T11421: ${reason}, so ${ended ?? "the crash loop has ended"} — closing.`;
  const deliveredUrl = deliveredEscalationUrl(stateDir, identity);
  withdrawSpooledEscalation(stateDir, identity, comment, meta);
  // Older incidents were posted directly rather than through the spool; retain their known URL.
  if (incident.issueUrl && incident.issueUrl !== deliveredUrl) {
    spoolIssueAction(stateDir, { kind: "close", url: incident.issueUrl, body: comment }, meta);
  }
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId, task_id: "DAEMON", step: DAEMON_CRASHLOOP_CLEARED_STEP,
    run_first: incident.runFirst, issue_url: incident.issueUrl, reason, close_queued: Boolean(incident.issueUrl || deliveredUrl),
  });
}

/**
 * W1-T14733: write an incident's one status comment. A gateway that can list and edit comments edits the comment its
 * marker names; one that cannot, or a list or edit that fails, posts it as a new comment; a refused post is spooled
 * for the daemon's host-spool drain under ONE key per incident, so a later refusal replaces the spooled status rather
 * than queuing a comment per exit, and a later direct write withdraws it. The outcome names which, and the error that
 * forced a fallback.
 */
export function writeCrashLoopStatus(issues: IssueGateway, open: CrashLoopIncident, body: string, ctx: CrashSentinelCtx):
  { delivered: boolean; queued: boolean; outcome: "edited" | "posted" | "spooled" | "unwritten"; error?: string } {
  const url = open.issueUrl!;
  const stateDir = dirname(ctx.ledgerPath);
  const key = crashLoopStatusSpoolKey(url, open.runFirst);
  let error: string | undefined;
  if (issues.listCommentsSince && issues.editComment) {
    try {
      const prior = issues.listCommentsSince(url, open.escalatedTs ?? "1970-01-01T00:00:00.000Z")
        .filter((comment) => comment.body.includes(CRASHLOOP_STATUS_MARKER(open.runFirst))).at(-1);
      if (prior) {
        issues.editComment(prior.id, body);
        withdrawSpooledIssueAction(stateDir, key);
        return { delivered: true, queued: false, outcome: "edited" };
      }
    } catch (failure) {
      // deliberate: an unreadable or refused edit falls back to posting the status as a new comment, and the
      // updated row names this error, so the fallback is countable rather than silent.
      error = `status edit: ${String((failure as Error)?.message ?? failure)}`.slice(0, 240);
    }
  }
  try {
    if (issues.comment) {
      issues.comment(url, body);
      withdrawSpooledIssueAction(stateDir, key);
      return { delivered: true, queued: false, outcome: "posted", ...(error ? { error } : {}) };
    }
  } catch (failure) {
    // deliberate: a refused post is spooled for the host-spool drain below, and the updated row names this error.
    error = `status post: ${String((failure as Error)?.message ?? failure)}`.slice(0, 240);
  }
  try {
    spoolIssueAction(stateDir, { kind: "comment", url, body, key }, { source: "daemon-crashloop", host: hostname(), clock: systemClock });
    return { delivered: false, queued: true, outcome: "spooled", ...(error ? { error } : {}) };
  } catch (failure) {
    return { delivered: false, queued: false, outcome: "unwritten", error: `status spool: ${String((failure as Error)?.message ?? failure)}`.slice(0, 240) };
  }
}

/**
 * W1-T11421 — the slow crash-loop sentinel, run once per boot over the boot-ledger tail. 2026-11-05: core aborted 29
 * times in 9 h at its heap limit, 15-28 minutes apart. No ten-minute window held six boots, so nothing alerted.
 *
 * TIERS. Every ended prior process gets one lifetime row: `daemon.crash.abnormal_exit`, with its evidence, or
 * `daemon.clean_exit.observed`. The clean lifetimes teach the instance's median and p90. A trailing run of abnormal
 * exits, each shorter than the median, raises ONE incident with a summary that names no count. Each further abnormal
 * exit is appended to that incident, never a second issue. The incident closes when a process outlives the p90: at
 * the next boot if it already has, else by the timer the caller arms. A lone abnormal exit after a long life only
 * ledgers its row. With fewer than two clean lifetimes it returns no summary, and the ten-minute window decides.
 */
export function runDaemonCrashSentinel(
  lines: ReadonlyArray<Record<string, unknown>>,
  nowIso: string,
  ctx: CrashSentinelCtx,
): { summary?: LearnedCrashLoopSummary; incident?: CrashLoopIncident } {
  const ended = classifyEndedDaemonProcesses(lines, nowIso);
  const newRows = ended.map((end) => lifetimeRowOf(end, ctx.runId));
  for (const row of newRows) appendLedger(ctx.ledgerPath, row);
  const allRows = [...lines.filter((l) => lifetimeRecordOf(l) !== undefined), ...newRows];
  const history = allRows.map(lifetimeRecordOf).filter((r): r is DaemonLifetimeRecord => r !== undefined);
  const learned = learnedCleanLifetime(history.filter((r) => r.clean && !r.parked).map((r) => r.lifetimeMs));
  if (!learned) return {};
  const abnormalRows = newRows.filter((row) => row.step === DAEMON_ABNORMAL_EXIT_STEP);
  const state = incidentState(lines);
  let open = state.open;
  let incident: LearnedCrashLoopSummary["incident"] = open ? "open" : "none";
  const newestEnd = ended.at(-1);
  const recoveryP90 = open?.p90Ms ?? learned.p90Ms;
  const outlived = newestEnd?.cleanStep && newestEnd.lifetimeMs > recoveryP90 ? newestEnd : undefined;
  if (open && outlived) {
    clearDaemonCrashLoopIncident(open, `${outlived.runId} lived ${minutes(outlived.lifetimeMs)} min, past the learned p90 (${learnedLine(learned)})`, ctx);
    open = undefined;
    incident = "cleared";
  }
  const openedOn = open?.runFirst;
  if (open && history.some((r) => r.runId === openedOn && r.parked)) {
    clearDaemonCrashLoopIncident(open, `${openedOn} stopped on purpose because it had no work`, ctx, "there was no crash loop");
    open = undefined;
    incident = "cleared";
  }
  const run = crashLoopRunOf(history, learned);
  /** Raise one incident for `causeRun`, the trailing exits that share `cause`, and ledger it. */
  const escalateRun = (causeRun: DaemonLifetimeRecord[], cause: string | null): CrashLoopIncident => {
    const summary = learnedCrashLoopSummary(cause);
    const issueUrl = tryEscalate(learnedCrashLoopEscalation(causeRun, allRows, learned, ctx.runId, cause),
      { issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo), ledgerPath: ctx.ledgerPath, runId: ctx.runId });
    appendLedger(ctx.ledgerPath, {
      run_id: ctx.runId, task_id: "DAEMON", step: DAEMON_CRASHLOOP_ESCALATED_STEP, basis: "learned",
      run_first: causeRun[0].runId, run_newest: causeRun[causeRun.length - 1].runId, run_length: run.length,
      clean_lifetime_median_ms: learned.medianMs, clean_lifetime_p90_ms: learned.p90Ms,
      issue_url: issueUrl, delivered: issueUrl !== null, cause, summary,
    });
    return { runFirst: causeRun[0].runId, issueUrl, p90Ms: learned.p90Ms, cause, summary, escalatedTs: nowIso };
  };
  // W1-T14733: the newest exit in the run names what the loop stops on now. An open incident raised for another cause
  // is closed naming the new one, and the new cause is raised as its own incident, so its title tells the operator.
  const newest = run.at(-1);
  const newestCause = newest?.stopDetail ?? null;
  if (open && newest && abnormalRows.some((row) => row.prior_run_id === newest.runId) && newestCause !== (open.cause ?? null)) {
    let first = run.length - 1;
    while (first > 0 && (run[first - 1].stopDetail ?? null) === newestCause) first--;
    clearDaemonCrashLoopIncident(open, `the stop cause changed to ${newestCause === null ? "an exit that named none" : JSON.stringify(newestCause)}`, ctx,
      "this incident's cause has ended and the new one is raised as its own incident");
    open = escalateRun(run.slice(first), newestCause);
    incident = "reescalated";
  } else if (open) {
    if (!open.issueUrl && run.length >= 2) {
      const issueUrl = tryEscalate(learnedCrashLoopEscalation(run, allRows, learned, ctx.runId, open.cause ?? null),
        { issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo), ledgerPath: ctx.ledgerPath, runId: ctx.runId });
      appendLedger(ctx.ledgerPath, {
        run_id: ctx.runId, task_id: "DAEMON", step: DAEMON_CRASHLOOP_ESCALATED_STEP, basis: "learned",
        run_first: open.runFirst, run_newest: run[run.length - 1].runId, run_length: run.length,
        clean_lifetime_median_ms: learned.medianMs, clean_lifetime_p90_ms: open.p90Ms ?? learned.p90Ms,
        issue_url: issueUrl, delivered: issueUrl !== null, cause: open.cause ?? null, summary: open.summary ?? learnedCrashLoopSummary(open.cause ?? null),
      });
      if (issueUrl) open = { ...open, issueUrl };
    }
    const updates = lines.filter((line) => line.step === DAEMON_CRASHLOOP_UPDATED_STEP && line.run_first === open?.runFirst);
    const latestByRun = new Map<string, Record<string, unknown>>();
    for (const update of updates) if (typeof update.prior_run_id === "string") latestByRun.set(update.prior_run_id, update);
    const pendingIds = new Set([...latestByRun]
      .filter(([, update]) => update.delivered === false && update.queued !== true).map(([id]) => id));
    // Pending exits first, then this boot's, so the map's last row is the newest exit the status names.
    const rowsToUpdate = new Map<string, Record<string, unknown>>();
    for (const row of allRows) {
      if (row.step === DAEMON_ABNORMAL_EXIT_STEP && pendingIds.has(String(row.prior_run_id))) rowsToUpdate.set(String(row.prior_run_id), row);
    }
    for (const row of abnormalRows) { rowsToUpdate.delete(String(row.prior_run_id)); rowsToUpdate.set(String(row.prior_run_id), row); }
    // W1-T14733: every pending exit is folded into ONE status comment, edited in place each boot, never a comment per
    // exit: the newest exit's evidence and the run's length say what the incident needs to.
    const statusRow = [...rowsToUpdate.values()].at(-1);
    if (statusRow && open.issueUrl) {
      const body = `${CRASHLOOP_STATUS_MARKER(open.runFirst)}\nCrash-loop status, edited in place at each boot (W1-T14733): ` +
        `${run.length} short exits in the trailing run, first ${run[0]?.runId ?? open.runFirst}, newest ${String(statusRow.prior_run_id)}; ` +
        `stopped on: ${open.cause ?? "no stop detail"}; ${learnedLine(learned)}.\nNewest exit:\n${exitEvidence(statusRow)}`;
      const status = writeCrashLoopStatus(ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo), open, body, ctx);
      for (const row of rowsToUpdate.values()) {
        appendLedger(ctx.ledgerPath, {
          run_id: ctx.runId, task_id: "DAEMON", step: DAEMON_CRASHLOOP_UPDATED_STEP,
          run_first: open.runFirst, prior_run_id: row.prior_run_id, run_length: run.length, issue_url: open.issueUrl,
          delivered: status.delivered, queued: status.queued, status_comment: status.outcome, ...(status.error ? { error: status.error } : {}),
        });
      }
      incident = "updated";
    }
  } else if (run.length >= 2 && !state.escalatedRuns.has(run[0].runId)) {
    open = escalateRun(run, newestCause);
    incident = "opened";
  }
  return {
    summary: { basis: "learned", learned, runLength: run.length, abnormalExits: abnormalRows.length, incident },
    ...(open ? { incident: open } : {}),
  };
}

/** Node fires a longer timer at once, so a longer wait re-arms in pieces this size. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** The boot's sentinel as `daemonBoot`'s `crashLoopCheck.sentinel`: it runs {@link runDaemonCrashSentinel} and, while an
 *  incident is open, arms the clear for when this process outlives the p90. A throw is ledgered and the window decides. */
export function daemonCrashSentinel(
  lines: ReadonlyArray<Record<string, unknown>>,
  ctx: CrashSentinelCtx,
  timers: {
    setTimer?: (fn: () => void, ms: number) => { unref?: () => unknown };
    clearTimer?: (handle: unknown) => void;
    onArmed?: (cancel: () => void) => void;
  } = {},
): (nowIso: string) => LearnedCrashLoopSummary | undefined {
  const setTimer = timers.setTimer ?? setTimeout;
  const clearTimer = timers.clearTimer ?? ((handle: unknown) => clearTimeout(handle as NodeJS.Timeout));
  return (nowIso) => {
    try {
      const { summary, incident } = runDaemonCrashSentinel(lines, nowIso, ctx);
      if (summary && incident) {
        let remaining = summary.learned.p90Ms + 1;
        const knownExits = new Set(readLedgerLines(ctx.ledgerPath)
          .filter((r) => r.step === DAEMON_ABNORMAL_EXIT_STEP).map((r) => r.prior_run_id));
        let handle: unknown;
        const arm = (): void => {
          const wait = Math.min(remaining, MAX_TIMER_DELAY_MS);
          remaining -= wait;
          const timer = setTimer(() => {
            if (remaining > 0) return arm();
            if (readLedgerLines(ctx.ledgerPath).some((r) => r.step === DAEMON_ABNORMAL_EXIT_STEP && !knownExits.has(r.prior_run_id))) return;
            try {
              clearDaemonCrashLoopIncident(incident, `${ctx.runId} outlived the learned p90 (${learnedLine(summary.learned)})`, ctx);
            } catch (error) {
              appendLedger(ctx.ledgerPath, {
                run_id: ctx.runId, task_id: "DAEMON", step: "daemon.crashloop_sentinel_failed",
                error: `queue recovery close: ${String((error as Error)?.message ?? error)}`.slice(0, 240),
              });
              remaining = summary.learned.p90Ms + 1;
              arm();
            }
          }, wait);
          timer.unref?.();
          handle = timer;
        };
        arm();
        timers.onArmed?.(() => clearTimer(handle));
      }
      return summary;
    } catch (error) {
      appendLedger(ctx.ledgerPath, {
        run_id: ctx.runId, task_id: "DAEMON", step: "daemon.crashloop_sentinel_failed",
        error: String((error as Error)?.message ?? error).slice(0, 240),
      });
      return undefined;
    }
  };
}

/**
 * W1-T215's escalation side — `escalateCircuitBreak`'s sibling for the daemon BOOT-RATE invariant:
 * called by `daemonBoot`'s `crashLoopCheck.onBreach` (lib/daemon.ts) when `detectDaemonCrashLoop`
 * finds MORE than `maxBoots` boots inside one rolling `windowMs`. The 2026-08-03 ENOSPC storm
 * relaunched the daemon ten times with ZERO escalation; this opens a needs-human issue carrying the
 * densest window's boot timestamps.
 *
 * CROSS-BOOT DEDUP keyed on the STORM (no task, and a process flag would open one issue per boot):
 * skip iff a prior `daemon.crashloop.escalated` marker's `window_newest` falls within `windowMs` of
 * THIS verdict's newest boot; a new storm after a quiet gap escalates again. The marker is written
 * whether or not delivery succeeds (`escalateCircuitBreak`'s reason). The step is in
 * DECISION_RELEVANT_LEDGER_STEPS (ledger.ts) — a rotation archiving it would re-open a duplicate
 * issue per boot (the #977 class).
 *
 * DELIBERATELY NOT A BOOT BLOCKER: `daemon.crashloop_check` is logged either way and boot continues;
 * `state/PAUSE` remains the stop. Since W1-T11421 it decides only while the instance has no learned
 * clean lifetime; {@link runDaemonCrashSentinel} decides after that.
 */
export function escalateCrashLoop(
  verdict: CrashLoopVerdict,
  ctx: { owner: string; repo: string; ledgerPath: string; runId: string; issues?: IssueGateway },
): void {
  const newest = verdict.windowBoots[verdict.windowBoots.length - 1];
  const newestMs = Date.parse(newest ?? "");
  if (!verdict.breached || !Number.isFinite(newestMs)) return;
  const tail = readLedgerLines(ctx.ledgerPath);
  const already = tail.some((l) => {
    if (l.step !== "daemon.crashloop.escalated") return false;
    const priorMs = Date.parse(String(l.window_newest ?? ""));
    return Number.isFinite(priorMs) && newestMs - priorMs <= verdict.windowMs;
  });
  if (already) return;
  const issueUrl = tryEscalate(
    {
      class: "BLOCKED",
      taskId: "DAEMON",
      runId: ctx.runId,
      summary: `daemon crash-loop: ${verdict.windowBoots.length} boots inside ${Math.round(verdict.windowMs / 60_000)} minutes`,
      detail:
        `W1-T215: detectDaemonCrashLoop found ${verdict.windowBoots.length} daemon boots inside one rolling ` +
        `${Math.round(verdict.windowMs / 60_000)}-minute window (threshold: more than ${verdict.maxBoots}). ` +
        `This instance has no learned clean lifetime yet, so the ten-minute window decides (W1-T11421). In the ` +
        `container a daemon that exits outside the entrypoint's freshness, blocked and environmental arms ends the ` +
        `container, and docker's restart policy starts it again, so a boot rate like this means the daemon is ` +
        `DYING during or shortly after boot, being restarted, and dying again — the 2026-08-03 shape, where an ` +
        `ENOSPC write in the boot path crash-looped ten boots with no signal. The densest window's boots, oldest ` +
        `first: ${verdict.windowBoots.join(", ")}. Boot itself is NOT blocked by this notice; the loop is still ` +
        `running until acted on. Exit evidence:\n` +
        tail.filter((r) => r.step === DAEMON_ABNORMAL_EXIT_STEP).map(exitEvidence).join("\n"),
      options: CRASHLOOP_OPTIONS,
      recommendation: "read the last boot's failure and fix the cause",
    },
    {
      issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo),
      ledgerPath: ctx.ledgerPath,
      runId: ctx.runId,
    },
  );
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: "DAEMON",
    step: "daemon.crashloop.escalated",
    window_newest: newest,
    window_boots: verdict.windowBoots.length,
    window_ms: verdict.windowMs,
    max_boots: verdict.maxBoots,
    issue_url: issueUrl,
    delivered: issueUrl !== null,
  });
}

/**
 * The post-review STALL notice: the sweep's `postReview` path has failed {@link
 * POST_REVIEW_STALL_THRESHOLD} times in a row with no success between.
 *
 * THE DEFECT, MEASURED. `sweep.post_review.failed` fired 91 times in a week (each a GraphQL
 * rate-limit) with NO operator-visible signal while green PRs sat unreviewed. A transport fix
 * removes this CAUSE; only a signal removes the CLASS.
 */

/**
 * WHY A NEW CLASS. A decision-authority audit found the escalation funnel INVERTED (of 369
 * needs-human issues ~80% were machine-resolved, never retracted), so noise is the failure mode.
 * This qualifies because the machine CANNOT resolve it: it is fleet-wide, blocks EVERY green PR,
 * and its observed cause, an exhausted API quota, is outside the fleet's power. Reusing
 * `daemon.crashloop` would misname it; a per-task class would file one issue per stuck PR.
 */

/**
 * DEDUP IS THE WHOLE DESIGN. `escalate()` gates its dedup block on `if (prRef && deps.issues.listOpen)`,
 * so an escalation naming no PR opens a FRESH issue every call (the eight-identical-"dispatch queue
 * starved" shape). This one is fleet-wide, so it dedups on an EPISODE key in the ledger: skip iff a
 * prior `sweep.post_review.stalled.escalated` marker's `episode_newest` is within `episodeMs` of
 * THIS verdict's newest failure. The marker is written whether or not delivery succeeded
 * (`escalateCircuitBreak`'s reason); the step is in DECISION_RELEVANT_LEDGER_STEPS (ledger.ts)
 * because THIS function reads it back.
 */
export const POST_REVIEW_STALL_EPISODE_MS = 60 * 60 * 1000;

export async function escalateOwnerMergeWait(
  pr: Pick<OpenPrView, "prNumber" | "prUrl" | "headSha">,
  ctx: { owner: string; repo: string; ledgerPath: string; runId: string; issues?: IssueGateway },
): Promise<void> {
  const rows = (await ledgerRowsFor(dirname(ctx.ledgerPath), { steps: ["sweep.owner_merge_wait.escalated"] })).rows;
  const already = rows.some(row =>
    row.step === "sweep.owner_merge_wait.escalated" && row.pr_url === pr.prUrl &&
    row.head_sha === pr.headSha && row.delivered === true);
  if (already) return;
  const taskId = `PR-${pr.prNumber}`;
  const issueUrl = tryEscalate({
    class: "MANUAL", taskId, runId: ctx.runId, headSha: pr.headSha, headDedup: "dependent",
    summary: `owner merge needed for ${pr.prUrl} at ${pr.headSha}`,
    detail: `Review passed and checks are green for ${pr.prUrl} at head ${pr.headSha}. ` +
      "Only the owner can merge this pull request; the sweep is waiting for that decision.",
    options: [
      { label: "merge the pull request on GitHub", detail: `The owner can merge ${pr.prUrl} after reading the field note.`,
        kind: { type: "operator-only" } },
      { label: "leave it for the next day's import", detail: "Keep the pull request open for the next import to refresh it.",
        kind: { type: "operator-only" } },
    ],
    recommendation: "merge the pull request on GitHub",
  }, { issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo), ledgerPath: ctx.ledgerPath, runId: ctx.runId });
  appendLedger(ctx.ledgerPath, { run_id: ctx.runId, task_id: taskId, step: "sweep.owner_merge_wait.escalated",
    pr_url: pr.prUrl, head_sha: pr.headSha, issue_url: issueUrl, delivered: issueUrl !== null });
}

export function escalatePostReviewStall(
  verdict: PostReviewStallVerdict,
  ctx: { owner: string; repo: string; ledgerPath: string; runId: string; issues?: IssueGateway; episodeMs?: number },
): void {
  const newestMs = Date.parse(verdict.newestFailureTs ?? "");
  if (!verdict.stalled || !Number.isFinite(newestMs)) return;
  const episodeMs = ctx.episodeMs ?? POST_REVIEW_STALL_EPISODE_MS;
  const already = readLedgerLines(ctx.ledgerPath).some((l) => {
    if (l.step !== "sweep.post_review.stalled.escalated") return false;
    const priorMs = Date.parse(String(l.episode_newest ?? ""));
    return Number.isFinite(priorMs) && newestMs - priorMs <= episodeMs;
  });
  if (already) return;
  const quota = verdict.rateLimited
    ? " Every failure in the run is an API quota exhaustion, which is fleet-stopping but self-clearing at the " +
      "bucket's reset — check `gh api rate_limit` before assuming a code fault."
    : "";
  const issueUrl = tryEscalate(
    {
      class: "BLOCKED",
      taskId: "DAEMON",
      runId: ctx.runId,
      summary: `post-review stalled: ${verdict.consecutiveFailures} consecutive failures, no review posted`,
      detail:
        `The sweep's post-review path has failed ${verdict.consecutiveFailures} times in a row with no success ` +
        `between (first ${verdict.oldestFailureTs}, newest ${verdict.newestFailureTs}). While this holds, a PR ` +
        `whose checks are green never receives its remudero-review status, so it cannot merge and the sweep ` +
        `re-attempts it every tick — silently, which is why this notice exists.${quota} The failing call, with ` +
        `digits normalised so one stall does not read as many: ${verdict.normalisedError}`,
      options: [
        {
          label: "clear the cause, then let the next sweep tick post the reviews",
          detail:
            "No manual re-drive is needed — the sweep re-attempts every tick, so the backlog clears itself once " +
            "the cause is gone." +
            // Only offered when it actually applies: naming a quota remedy on a stall that is not a
            // quota problem sends the operator to the wrong instrument, which is the failure mode
            // this whole notice exists to avoid.
            (verdict.rateLimited ? " `gh api rate_limit` shows the reset." : ""),
        },
        {
          label: "post the blocked reviews by hand",
          detail: "`rmd review <pr>` per stuck PR — the same deterministic verb the sweep calls.",
        },
      ],
      recommendation: "clear the cause, then let the next sweep tick post the reviews",
    },
    { issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo), ledgerPath: ctx.ledgerPath, runId: ctx.runId },
  );
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: "DAEMON",
    step: "sweep.post_review.stalled.escalated",
    episode_newest: verdict.newestFailureTs,
    consecutive_failures: verdict.consecutiveFailures,
    rate_limited: verdict.rateLimited,
    issue_url: issueUrl,
    delivered: issueUrl !== null,
  });
}

/**
 * P34 clause (c), W1-T249: the daemon's `onHeadroomBreach` hook, called when a weekly (or session)
 * window first crosses the operator reserve. Dispatch is ALREADY paused (`runDaemon`'s in-process
 * idle) — a pure notification.
 *
 * CROSS-BOOT DEDUP keyed on `resetsAt`, not task id (the breach belongs to the account) and not a
 * per-process flag (a restart forgets it). `resets_at` is unchanged while the breach persists and
 * new once the window resets, so a later breach escalates again. The marker is written whether or
 * not delivery succeeded (`escalateCircuitBreak`'s discipline).
 */
export function escalateHeadroomReserve(
  info: { window: string; percentUsed: number; limitPct: number; resetsAt: string },
  ctx: { owner: string; repo: string; ledgerPath: string; runId: string; issues?: IssueGateway },
): void {
  const already = readLedgerLines(ctx.ledgerPath).some(
    (l) => l.step === "daemon.headroom_reserve.escalated" && l.resets_at === info.resetsAt,
  );
  if (already) return;
  const issueUrl = tryEscalate(
    {
      class: "HARD_STOP",
      taskId: "daemon",
      runId: ctx.runId,
      // THE WINDOW IS DATA, NEVER A LITERAL. This summary hardcoded "weekly" while the detail
      // below has always interpolated `info.window` correctly, so every session exhaustion opened
      // an issue TITLED weekly with a BODY reading `session (5h)`. MEASURED on #3483: the title
      // said "weekly headroom reserve reached — dispatch paused until 2026-09-01T12:00:00.000Z"
      // while its own body said "session (5h) is at 100% used", and the daemon telemetry for that
      // episode named `session (5h)` throughout. The daemon could always tell the two apart
      // (`resolveHeadroomWindows` labels them separately); only this line could not.
      summary: `${info.window} headroom reserve reached — dispatch paused until ${info.resetsAt}`,
      detail:
        `P34 clause (c): ${info.window} is at ${info.percentUsed}% used (>= the ${info.limitPct}% operator ` +
        `reserve ceiling). Dispatch is paused — drain-and-hold, in-flight work finishes, no new spawn — until ` +
        `the window resets at ${info.resetsAt}; imputed ledger dollar figures never gate this decision, only ` +
        `the subscription window itself does.`,
      options: [
        {
          label: "wait for reset",
          effect: "none",
          detail: `Dispatch resumes on its own once the window resets at ${info.resetsAt} — no action needed.`,
        },
        {
          label: "raise the reserve",
          detail: "If 5% is too conservative for this account, retune the HEADROOM_LIMIT_PCT policy curve.",
        },
      ],
      recommendation: "wait for reset",
    },
    {
      issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo),
      ledgerPath: ctx.ledgerPath,
      runId: ctx.runId,
    },
  );
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: "daemon",
    step: "daemon.headroom_reserve.escalated",
    // W1-T2603: the window this escalation was raised FOR, so a later recovery reading can be
    // matched against the SAME window rather than merely the same class. Absent on every row this
    // repo wrote before this task — `buildHeadroomRecoveryCandidates` below treats that as
    // unmatchable (never a false match), so the pre-existing #3334/#3384/#3483-shaped issues stay
    // exactly what they already are: manually closed, not silently retired on a guess.
    window: info.window,
    resets_at: info.resetsAt,
    issue_url: issueUrl,
    delivered: issueUrl !== null,
  });
}

/**
 * W1-T1082 (THE DAEMON NEVER READS ITS OWN FREE SPACE): the daemon's `onDiskHeadroomBreach` hook —
 * free space read off `startInFlightTicker`'s cadence (`daemon.ts`) crossed below WARN
 * (`DISK_WARN_BYTES`, 2 GiB) or FAIL (`DISK_FAIL_BYTES`, 512 MiB), judged by the SAME
 * `judgeDiskHeadroom` `rmd doctor` uses (doctor.ts), imported never re-derived.
 *
 * ESCALATES AT WARN, NOT ONLY FAIL (design (iv)): by FAIL, the issue body and this function's
 * own dedup marker may lose to the same ENOSPC. This fires while writes still succeed.
 *
 * DEDUP IS TWO LAYERS. `runDaemon`'s in-process `diskHeadroomLatch` calls this at most once per
 * continuous breach; this function's ledger read covers a mid-episode daemon RESTART (the
 * 2026-08-03 shape), which resets that latch. Skip iff a prior `daemon.disk_headroom.escalated`
 * marker's own `ts` is within `episodeMs` of THIS reading's `ts` (the `escalatePostReviewStall`
 * shape, for a condition with no natural reset boundary). The marker is written whether or not
 * delivery succeeds (`escalateCircuitBreak`'s reason). The step is in
 * `DECISION_RELEVANT_LEDGER_STEPS` (ledger.ts) because THIS function reads it back.
 */
export const DISK_HEADROOM_EPISODE_MS = 60 * 60 * 1000;

export function escalateDiskHeadroomBreach(
  info: { freeBytes: number; verdict: "WARN" | "FAIL"; ts: string },
  ctx: { owner: string; repo: string; ledgerPath: string; runId: string; issues?: IssueGateway; episodeMs?: number },
): void {
  const newestMs = Date.parse(info.ts);
  if (!Number.isFinite(newestMs)) return;
  const episodeMs = ctx.episodeMs ?? DISK_HEADROOM_EPISODE_MS;
  const already = readLedgerLines(ctx.ledgerPath).some((l) => {
    if (l.step !== "daemon.disk_headroom.escalated") return false;
    const priorMs = Date.parse(String(l.ts ?? ""));
    return Number.isFinite(priorMs) && newestMs - priorMs <= episodeMs;
  });
  if (already) return;
  const issueUrl = tryEscalate(
    {
      class: "BLOCKED",
      taskId: "DAEMON",
      runId: ctx.runId,
      summary: `disk headroom ${info.verdict}: ${humanBytes(info.freeBytes)} free`,
      detail:
        `W1-T1082: the daemon's own poll path read ${humanBytes(info.freeBytes)} free on its own filesystem, ` +
        `below the ${humanBytes(DISK_WARN_BYTES)} WARN threshold ` +
        `\`rmd doctor\` also judges against (\`doctor.ts\`'s \`judgeDiskHeadroom\`, one shared definition — the ` +
        `two surfaces cannot disagree). This escalates at WARN rather than waiting for FAIL ` +
        `(${humanBytes(DISK_FAIL_BYTES)}) because by FAIL the ledger this very notice writes to may itself fail ` +
        `to append — the 2026-08-03 ENOSPC storm's own shape, where the first signal anyone had was ` +
        `\`appendLedger\` throwing.`,
      options: [
        {
          label: "reclaim disk space",
          detail:
            "`rmd doctor` names every other measured source on this host; scratch reaping, worker-home reaping " +
            "and the tmp backstop are the usual owners (each has its own task — this notice only surfaces).",
        },
        {
          label: "grow the volume",
          detail: "If this host is routinely this close to full, the ceiling itself may be too small for its workload.",
        },
      ],
      recommendation: "reclaim disk space",
    },
    { issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo), ledgerPath: ctx.ledgerPath, runId: ctx.runId },
  );
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: "DAEMON",
    step: "daemon.disk_headroom.escalated",
    free_bytes: info.freeBytes,
    verdict: info.verdict,
    issue_url: issueUrl,
    delivered: issueUrl !== null,
  });
}

/**
 * The daemon's `onHeadroomParkCeiling` hook: the headroom park outlived its ceiling, so the fleet
 * dispatched BLIND for one tick rather than idling forever.
 *
 * DEDUPED ACROSS BOOTS on "has the governor SEEN anything since we last paged?": skip when an
 * `.escalated` row is NEWER than the newest `daemon.headroom` row (written by a READABLE probe).
 * One page per blind stretch; a restart-looping blind daemon stays quiet, and a recovered probe
 * re-arms the next stretch. Both rows are in {@link DECISION_RELEVANT_LEDGER_STEPS}; if the
 * readable row vanished first, the comparison fails QUIET, the right direction for a notification.
 */
export function escalateHeadroomParkCeiling(
  info: { consecutiveUnreadable: number; parkedMs: number; ceilingMs: number },
  ctx: { owner: string; repo: string; ledgerPath: string; runId: string; issues?: IssueGateway },
): void {
  // BOTH READS COMPARE AGAINST A STRING LITERAL INLINE, DELIBERATELY, rather than through a
  // helper taking the step name as a parameter. `test/ledger-rotation.test.ts` discovers
  // decision-relevant steps by scanning consumer source for that exact comparison form, so a
  // parameterised helper is INVISIBLE to it — and the rotation-set membership this dedup depends
  // on stops being self-enforcing. Measured: with the loop factored into a generic helper,
  // deleting either entry from DECISION_RELEVANT_LEDGER_STEPS left that test green.
  const lines = readLedgerLines(ctx.ledgerPath);
  let lastReadable: string | undefined;
  let lastEscalated: string | undefined;
  for (const l of lines) {
    const ts = typeof l.ts === "string" ? l.ts : undefined;
    if (!ts) continue;
    if (l.step === "daemon.headroom" && (lastReadable === undefined || ts > lastReadable)) lastReadable = ts;
    if (l.step === "daemon.headroom.park_ceiling.escalated" && (lastEscalated === undefined || ts > lastEscalated)) {
      lastEscalated = ts;
    }
  }
  // Already paged for THIS blind stretch: no readable row at all since, or none newer.
  if (lastEscalated !== undefined && (lastReadable === undefined || lastEscalated > lastReadable)) return;

  const minutes = Math.round(info.ceilingMs / 60_000);
  const issueUrl = tryEscalate(
    {
      // MANUAL, not HARD_STOP: dispatch is NOT paused here — it is proceeding riskily, which is
      // the opposite posture from `escalateHeadroomReserve`'s breach and needs saying.
      class: "MANUAL",
      taskId: "daemon",
      runId: ctx.runId,
      summary: `headroom unreadable for ${minutes}m — dispatching BLIND past the park ceiling`,
      detail:
        `The usage probe has failed ${info.consecutiveUnreadable} consecutive times and the park ` +
        `outlived its ${minutes}-minute ceiling, so the daemon dispatched with NO headroom reading ` +
        `rather than idling forever. The spend bound this bypasses is deliberately accepted, not ` +
        `satisfied: the fleet may now be spending against an exhausted account. The ceiling re-arms, ` +
        `so exposure is one blind dispatch per ${minutes} minutes until a probe succeeds — but the ` +
        `probe itself is the thing to fix. Check the usage.probe_failed rows for the stage and ` +
        `reason, and the worker-home grant rows for a lost .claude slot.`,
      options: [
        {
          label: "fix the probe",
          detail: "Read the usage.probe_failed stage: spawn, parse or grant each point somewhere different.",
        },
        {
          label: "disable the governor",
          detail: "Setting headroom.enabled false skips the park entirely — dispatch stops being gated on a read that cannot succeed.",
        },
      ],
      recommendation: "fix the probe",
    },
    { issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo), ledgerPath: ctx.ledgerPath, runId: ctx.runId },
  );
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: "daemon",
    step: "daemon.headroom.park_ceiling.escalated",
    consecutive_unreadable: info.consecutiveUnreadable,
    parked_ms: info.parkedMs,
    ceiling_ms: info.ceilingMs,
    // Forensics: the moment the governor last saw anything, which is also this dedup's key.
    blind_since: lastReadable ?? "never",
    issue_url: issueUrl,
    delivered: issueUrl !== null,
  });
}

/**
/**
 * W1-T372: the daemon's `onQuotaExhausted` hook, called when a `gh api rate_limit` bucket (REST/core
 * or GraphQL, read independently) first crosses from having budget to having none. UNLIKE
 * `escalateHeadroomReserve`, dispatch is NOT paused: observe-and-surface only, so an operator is
 * not the one who discovers exhaustion when `gh pr create` dies at a push boundary (W1-T333 lost
 * ~40 minutes of completed work that way, per recon a2b904d).
 */

/**
 * CROSS-BOOT DEDUP keyed on (bucket, resetsAt), the window's own reset instant, kept PER BUCKET so
 * a core and a GraphQL exhaustion each get a notice and a later exhaustion escalates again.
 *
 * SELF-CLEARING, STATED IN THE BODY (design (v)): the notice names its own expiry (`resetsAt`)
 * rather than asking for a human close; W1-T345 is the filed retraction mechanism it does not
 * depend on.
 */

/**
/**
 * W1-T2305 — `deps.provenanceBracket` is THE BRACKET RULE (design (ii)): when a caller HAS two
 * provenanced readings (same actor, same resource), this checks via {@link ghRateLimitWindow}
 * (lib/daemon-health.ts) that they agree on actor AND reset epoch before escalating; a mismatched
 * bracket is DISCARDED (ledgered, never escalated). Optional and omitted by every call site today
 * — an omitted bracket escalates as before, and "dispatch is NOT paused by this hook" still holds.
 */
export function escalateQuotaExhaustion(
  info: { bucket: "core" | "graphql"; remaining: number; resetsAt: string },
  ctx: { owner: string; repo: string; ledgerPath: string; runId: string; issues?: IssueGateway },
  deps: { provenanceBracket?: { start: GhRateLimitProvenance; end: GhRateLimitProvenance } } = {},
): void | Promise<void> {
  if (deps.provenanceBracket && !ghRateLimitWindow(deps.provenanceBracket.start, deps.provenanceBracket.end)) {
    appendLedger(ctx.ledgerPath, {
      run_id: ctx.runId,
      task_id: "daemon",
      step: "daemon.quota_exhausted.provenance_discarded",
      bucket: info.bucket,
      resets_at: info.resetsAt,
    });
    return;
  }
  const already = readLedgerLines(ctx.ledgerPath).some(
    (l) => l.step === "daemon.quota_exhausted.escalated" && l.bucket === info.bucket && l.resets_at === info.resetsAt,
  );
  if (already) return;
  const escalated = (issueUrl: string | null): void => appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: "daemon",
    step: "daemon.quota_exhausted.escalated",
    bucket: info.bucket,
    resets_at: info.resetsAt,
    issue_url: issueUrl,
    delivered: issueUrl !== null,
  });
  const notice = quotaExhaustionNotice(info, ctx.runId);
  // W1-T13690: a core exhaustion reads and opens its issue through GraphQL, which spends none of core.
  if (info.bucket === "core" && ctx.issues === undefined) {
    return tryEscalateAsync(notice, { issues: ghIssueGatewayGraphql(ctx.owner, ctx.repo), ledgerPath: ctx.ledgerPath, runId: ctx.runId })
      .then(escalated);
  }
  escalated(tryEscalate(notice, { issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo), ledgerPath: ctx.ledgerPath, runId: ctx.runId }));
}

/** The quota notice. `late`, when set, is the window a notice sent after the reset names (W1-T13690). */
function quotaExhaustionNotice(
  info: { bucket: "core" | "graphql"; remaining: number; resetsAt: string },
  runId: string,
  late?: { firstSeenAt: string },
): Escalation {
  const spent =
    info.bucket === "graphql"
      ? "`gh pr create`, `gh pr view --json`, and therefore `rmd review` — a run that finishes its work and " +
        "then cannot open or update its own PR at this bucket's exhaustion loses that work silently, exactly " +
        "as W1-T333 did"
      : "the board's own `gh pr view`/`pr list`/`issue view` reads (status.ts's `ghGateway`/`buildBatchedGithub`)";
  return {
    class: "HARD_STOP",
    taskId: "daemon",
    runId,
    summary: late
      ? `gh api rate_limit ${info.bucket} bucket was exhausted from ${late.firstSeenAt} to ${info.resetsAt} — sent after the reset`
      : `gh api rate_limit ${info.bucket} bucket exhausted — resets ${info.resetsAt}`,
    detail:
      `W1-T372: the daemon's tick observed the ${info.bucket} bucket cross from having budget to ${info.remaining} ` +
      `remaining. This bucket backs ${spent}. This is a NOTICE, not a hold: dispatch is not paused and no ` +
      `existing consumer's behavior changed — the bucket refills on its own at ${info.resetsAt}, and this notice ` +
      `is self-clearing at that instant with no action required; a human reading this after that time can close ` +
      `it on sight.`,
    options: [
      {
        label: "wait for reset",
        effect: "none",
        detail: `The bucket refills on its own at ${info.resetsAt} — no action needed.`,
      },
      {
        label: "check what spent it",
        detail: "`gh api rate_limit` shows the live figure; a runaway caller against this bucket is the thing worth finding, not this notice.",
      },
    ],
    recommendation: "wait for reset",
  };
}

/** The live ledger's quota notice rows. Both steps are kept across a rotation, so the live file holds them. */
async function quotaNoticeRows(ledgerPath: string): Promise<Record<string, unknown>[]> {
  let text: string;
  try {
    text = await readFile(ledgerPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const rows: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes("daemon.quota_exhausted.")) continue;
    try {
      rows.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // deliberate: a torn line is no row, as readLedgerLines reads it.
    }
  }
  return rows;
}

/**
 * W1-T13690: the daemon's `onQuotaRecovered` hook, called on the tick a bucket reads positive after it read 0
 * in this process. When the newest `daemon.quota_exhausted.escalated` row for the bucket says the notice was
 * not delivered, and no `daemon.quota_exhausted.delivered_late` row has the same bucket and reset, it sends
 * the notice once, naming the window, through the same gateway choice as {@link escalateQuotaExhaustion}.
 * It writes the `delivered_late` row whatever the outcome, so a later tick or a restart sends nothing.
 */
export async function deliverQuotaExhaustionLate(
  info: { bucket: "core" | "graphql" },
  ctx: { owner: string; repo: string; ledgerPath: string; runId: string; issues?: IssueGateway },
): Promise<void> {
  const rows = await quotaNoticeRows(ctx.ledgerPath);
  const newest = rows.filter((l) => l.step === "daemon.quota_exhausted.escalated" && l.bucket === info.bucket).at(-1);
  if (newest === undefined || newest.delivered !== false || typeof newest.resets_at !== "string") return;
  const resetsAt = newest.resets_at;
  if (rows.some((l) => l.step === "daemon.quota_exhausted.delivered_late" && l.bucket === info.bucket && l.resets_at === resetsAt)) return;
  const firstSeenAt = typeof newest.ts === "string" ? newest.ts : "an unrecorded time";
  const notice = quotaExhaustionNotice({ bucket: info.bucket, remaining: 0, resetsAt }, ctx.runId, { firstSeenAt });
  const issues = ctx.issues ?? (info.bucket === "core" ? ghIssueGatewayGraphql(ctx.owner, ctx.repo) : ghIssueGateway(ctx.owner, ctx.repo));
  const issueUrl = await tryEscalateAsync(notice, { issues, ledgerPath: ctx.ledgerPath, runId: ctx.runId });
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: "daemon",
    step: "daemon.quota_exhausted.delivered_late",
    bucket: info.bucket,
    resets_at: resetsAt,
    issue_url: issueUrl,
    delivered: issueUrl !== null,
  });
}

/** The recoverable-class subset of an idle tick's dispatch-filter tally: the classes that could clear
 *  on their own, as opposed to already-merged, where the plan is done, or verify-not-auto, where
 *  waiting never helps. `retired` is carried but excluded from the starved verdict, since a retired
 *  task will never be built; it stays on the census so the count is legible (W1-T2474). Forensics: docs/forensics/daemon.md. */
export interface StarvationCensus {
  circuitBroken: IdleReasonBucket;
  blocked: IdleReasonBucket;
  unmetDeps: IdleReasonBucket;
  retired: IdleReasonBucket;
}

/** The cleared half of a starvation episode: which of the two sites in `runDaemon` ended it, so the escalation can be
 * closed with a reason rather than a bare "resolved". Only a dispatchable-task clear has a task to name. */
export interface StarvationClearedInfo {
  reason: "no-recoverable-blockers" | "dispatchable-task";
  /** Present only for `reason: "dispatchable-task"` — the task whose eligibility ended the episode. */
  taskId?: string;
}

/** W1-T13248: a fleet whose free slots went only to runs refused before spend, past the claim-silence bound. */
export interface ClaimStallInfo {
  taskId: string;
  ref: string;
  /** `pid@host` from the claim's anchor (the silence judge's report), or the held-by sha when only that is known. */
  holder: string;
  holderHost?: string;
  /** The refusing claim's age: now minus its newest sign of life (fallback: minus its first refusal). */
  claimAgeMs: number;
  boundMs: number;
  /** Which bound fired: the fleet's claim-to-verdict window, or the p90 of gaps between claim-passing runs. */
  boundSource: "claim-silence-window" | "claim-pass-gap-p90";
  samples: number;
  lastSignOfLife?: string;
  /** Consecutive refused-only ticks seen when the condition opened. */
  refusedTicks: number;
}

/** W1-T14600: how long a managed-target job may wait for a lane of the core daemon before the operator is paged. A
 *  BACKSTOP: the lane reservation admits the job; this fires only when that has not happened for an hour. */
export const TARGET_JOB_STALL_BOUND_MS = 60 * 60_000;

/** W1-T14600: a managed-target job deferred for capacity past {@link TARGET_JOB_STALL_BOUND_MS}, from its first deferral
 *  in this process. `reason` is the deferral's own: no free lane, the enforced lane target, or the WIP budget. */
export interface TargetJobStallInfo {
  taskId: string;
  origin: string;
  repo: string;
  deferredForMs: number;
  reason: "no free lane" | "lane target" | "wip budget" | "lane reserved by another job" | "flow allocation";
  inFlight: number;
  /** The enforced lane target the deferral read; `null` when no lane governor enforces one. */
  laneTarget: number | null;
  wipBudget: number;
}

/** A claim-passing run (a `dispatch.claim` `created` row) is what ends a stall; the clear names it when known. */
export interface ClaimStallClearedInfo {
  taskId?: string;
  runId?: string;
}

/** W1-T14608: the measured bound a no-start episode is judged by, and which rule gave it. */
export interface NoTaskStartedBound {
  boundMs: number;
  source: "pick-gap-p90" | "claim-silence-window";
  samples: number;
}

/** W1-T14608: what the no-start page reports, including the step that ended the newest tick. */
export interface NoTaskStartedInfo extends NoTaskStartedBound {
  ticksWithoutStart: number;
  sinceLastStartMs: number;
  lastStartAt: string;
  freeLanes: number;
  dispatchable: number;
  endStep: string | null;
  /** W1-T19777: rounds in a row, up to now, in which no lane could start the worker program. */
  failedStarts?: number;
}

/** W1-T14608: the first task started after a no-start page. */
export interface NoTaskStartedClearedInfo {
  taskId: string;
  sinceLastStartMs: number;
}

/**
/**
 * Recon oper#queue-starvation-2026-08-03: the daemon's `onStarvation` hook, called on an idle tick
 * whose dispatch-filter census names a RECOVERABLE-class blocker (circuit-broken, blocked, unmet
 * deps). A failing run already escalates, but a queue out of dispatchable work was
 * indistinguishable from a quietly healthy one — both logged only `daemon.idle`. Dispatch is
 * already idle when this fires: a pure notification.
 */

/** `mode` is the instance's mode (W1-T18950); absent reads as live. */
type StarvationCtx = { owner: string; repo: string; ledgerPath: string; runId: string; issues?: IssueGateway; mode?: "shadow" | "live" };

/** W1-T18950: what a shadow trial's page says, so its waiting pull requests do not read as a fault. */
const SHADOW_STARVATION_NOTE = "This instance is a shadow trial: the fleet merges nothing here, so pull requests waiting for a merge are expected.";

/** W1-T19232: the longest quoted verdict reason; a refused opening's names its proof well inside this. */
const BLOCKED_REASON_MAX = 300;

/** A verdict's reason as one quoted line. A page is matched and settled by the pull request its text names, so a reason
 *  that names one is reworded: it must not tie this page to that pull request. */
function quotedReason(reason: string): string {
  const line = stripVTControlCharacters(reason).replace(/`/g, "'").replace(/\s+/g, " ").trim()
    .replace(/\/pull\/(?=\d)/g, "/pull-").replace(/\bPR(?:\s*#|\s+)(?=\d)/gi, "PR-");
  return `\`${line.length > BLOCKED_REASON_MAX ? `${line.slice(0, BLOCKED_REASON_MAX)}…` : line}\``;
}

/** W1-T19232: one line per blocked task with its latest verdict's reason, stage and branch, or that none was found.
 *  `rows` is undefined when the ledger could not be read. */
export function blockedTaskReasons(ids: readonly string[], rows: ReadonlyArray<Record<string, unknown>> | undefined): string {
  if (ids.length === 0) return "";
  const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() !== "" ? value : undefined;
  const why = (id: string): string => {
    if (rows === undefined) return "the ledger could not be read, so its reason is unknown";
    const verdict = rows.findLast((row) => row.step === "verdict" && row.task_id === id);
    if (verdict === undefined) return "no verdict row was found, so its reason is unknown";
    const kept = rows.findLast((row) => row.run_id === verdict.run_id && row.task_id === id &&
      (row.step === "implement.refused_head_kept" || row.step === "implement.checkpoint_kept"));
    const stage = text(verdict.stage);
    const branch = text(kept?.source_branch) ?? text(verdict.branch);
    const reason = text(verdict.reason);
    const where = [`verdict ${String(verdict.verdict)}`, ...(stage ? [`stage ${stage}`] : []), ...(branch ? [`branch ${branch}`] : [])];
    return `${reason ? quotedReason(reason) : "its latest verdict gives no reason"} (${where.join(", ")})`;
  };
  return `\n\nWhy each blocked task stopped:\n${ids.map((id) => `- ${id}: ${why(id)}`).join("\n")}`;
}

function starvationEscalation(census: StarvationCensus, runId: string, heldMs?: number, mode?: "shadow" | "live", why = ""): Escalation {
  const shadow = mode === "shadow";
  const name = (label: string, bucket: { count: number; ids: readonly string[]; truncated: number }): string | null =>
    bucket.count === 0
      ? null
      : `${label}: ${bucket.count} (${bucket.ids.join(", ")}${bucket.truncated > 0 ? `, +${bucket.truncated} more` : ""})`;
  const parts = [
    name("circuit-broken", census.circuitBroken),
    name("blocked", census.blocked),
    name("unmet-deps", census.unmetDeps),
  ].filter((p): p is string => p !== null);
  return {
    class: "BLOCKED",
    taskId: "daemon",
    runId,
    summary: `dispatch queue starved — zero dispatchable, ${parts.length} recoverable class(es) blocking`,
    detail:
      `oper#queue-starvation-2026-08-03: the queue has nothing dispatchable, but this is NOT ` +
      `every task being done or needing a human — at least one RECOVERABLE-class blocker is ` +
      `holding it back: ${parts.join("; ")}. The fleet has headroom to spend and is sitting idle ` +
      `instead; the only prior symptom was a bare \`daemon.idle\` line every poll.` +
      (heldMs === undefined ? "" : ` The queue has been starved for ${minutes(heldMs)} min, longer than most past episodes took to clear.`)
      + (shadow ? ` ${SHADOW_STARVATION_NOTE}` : "") + why,
    options: [
      {
        label: "resolve the blockers",
        detail:
          "Fix the named ids: a circuit-broken task needs a manual patch or `rmd fix` (then a " +
          "fresh owned PR clears the breaker); a `blocked:` task needs the plan mark lifted; an " +
          "unmet-deps task clears itself once its dependency merges.",
      },
      {
        label: "acknowledge and wait",
        detail: "If the blockers are already being worked, no action is needed — the daemon keeps polling and re-arms this notice once it next dispatches.",
      },
    ],
    recommendation: shadow && census.circuitBroken.count === 0 ? "acknowledge and wait" : "resolve the blockers",
  };
}

function starvationReopenComment(mode?: "shadow" | "live", why = ""): string {
  return "oper#queue-starvation-2026-08-03: the queue is starved again by the tasks this page already named, so it is reopened." +
    (mode === "shadow" ? ` ${SHADOW_STARVATION_NOTE}` : "") + why;
}

/** W1-T18950: the page the fleet closed last, when every task of this census was already named by it. A truncated id list,
 *  on either side, names nothing. Reads the ledger rows only: the newest `dispatch.starvation.escalated` row that a later
 *  `dispatch.starvation.cleared` row (not a pending one) closed, with no close failure. */
function pageNamingEveryTask(census: StarvationCensus, lines: ReadonlyArray<Record<string, unknown>>): string | undefined {
  let page: Record<string, unknown> | undefined;
  let closed: Record<string, unknown> | undefined;
  for (const l of lines) {
    if (l.step === "dispatch.starvation.escalated" && (l.stage === undefined || l.stage === "page") && typeof l.issue_url === "string") page = l;
    else if (l.step === "dispatch.starvation.cleared" && l.stage !== "pending" && page !== undefined) {
      closed = l.failure === undefined && l.issue_url === page.issue_url ? page : undefined;
      page = undefined;
    }
  }
  if (closed === undefined) return undefined;
  const named = new Set<string>();
  for (const key of ["circuit_broken", "blocked", "unmet_deps"]) {
    const ids = closed[`${key}_ids`];
    if (!Array.isArray(ids) || closed[key] !== ids.length) return undefined;
    for (const id of ids) named.add(String(id));
  }
  const buckets = [census.circuitBroken, census.blocked, census.unmetDeps];
  const wanted = buckets.flatMap((b) => b.ids);
  if (wanted.length === 0 || buckets.some((b) => b.truncated > 0 || b.count !== b.ids.length)) return undefined;
  return wanted.every((id) => named.has(id)) ? String(closed.issue_url) : undefined;
}

/** `stage` is absent on a page filed at the first observation. */
function starvationRow(census: StarvationCensus, runId: string, issueUrl: string | null, extra: Record<string, unknown> = {}) {
  return {
    run_id: runId,
    task_id: "daemon",
    step: "dispatch.starvation.escalated",
    circuit_broken: census.circuitBroken.count,
    blocked: census.blocked.count,
    unmet_deps: census.unmetDeps.count,
    circuit_broken_ids: census.circuitBroken.ids,
    blocked_ids: census.blocked.ids,
    unmet_deps_ids: census.unmetDeps.ids,
    issue_url: issueUrl,
    delivered: issueUrl !== null,
    ...extra,
  };
}

/** W1-T4069: the daemon calls each starvation hook once per edge, so whatever a hook defers lives here until a later
 *  {@link starvationSettler} call acts on it. No entry for a ledger means nothing runs again: the hooks act at once. */
interface StarvationSettling {
  clock: Clock;
  settle: () => Promise<void>;
  running?: Promise<void>;
  /** The last finished call since `inherited` was last reopened. */
  attempt?: HeldAttempt;
  open?: { census: StarvationCensus; sinceMs: number; noticed: boolean; mode?: "shadow" | "live";
    /** W1-T18950: the closed page that already named every task of `census`; it is reopened instead of a new one. */
    named?: string;
    /** {@link blockedTaskReasons} for `census`, read when the queue was found starved: a build that starts later ends the episode. */
    why: string };
  close?: { info: StarvationClearedInfo; sinceMs: number };
  /** Whether an earlier process left an episode open that this one has not judged yet. */
  inherited: "unread" | "open" | "none";
  /** When this daemon first found its queue not starved while an inherited episode was open. */
  endedAtMs?: number;
  /** The ledger's episodes at the last read. */
  live?: EpisodeHistory;
  /** Every past episode, archives included, once that read has finished. */
  past?: EpisodeHistory;
  loading?: Promise<void>;
}

/** The live file's open episode, judged by whichever source knows more past ones. */
function withPastEpisodes(history: EpisodeHistory, past: EpisodeHistory | undefined): EpisodeHistory {
  return past && past.recoveries.length > history.recoveries.length ? { ...history, recoveries: past.recoveries, gaps: past.gaps } : history;
}
const starvationSettling = new Map<string, StarvationSettling>();

/**
 * CROSS-BOOT DEDUP keyed on "has anything dispatched since this last escalated" — never the census
 * contents, which churn within one episode. If the newest page row postdates the newest `run.start`,
 * the episode was already reported: no-op. Otherwise escalate and write the marker whether or not
 * delivery succeeded (`escalateCircuitBreak`'s discipline).
 *
 * W1-T4069: with enough past episodes the queue is first a fleet notice; {@link starvationSettler} pages it if it lasts.
 */
export function escalateStarvation(census: StarvationCensus, ctx: StarvationCtx): void | Promise<void> {
  const settling = starvationSettling.get(ctx.ledgerPath);
  if (settling?.running) return settling.running.then(() => escalateStarvation(census, ctx));
  let lines: Array<Record<string, unknown>> | undefined;
  try {
    lines = readLedgerLines(ctx.ledgerPath);
  } catch (error) {
    // Fail open: with no readable history this pages now, and the open-issue lookup still stops a second issue.
    console.error(`starvation history unreadable, so paging now: ${String(error)}`);
  }
  const why = blockedTaskReasons(census.blocked.ids, lines);
  const history = lines && withPastEpisodes(starvationEpisodes(lines), settling?.past);
  if (settling && history) {
    settling.inherited = "none";
    settling.endedAtMs = settling.close = undefined;
    settling.live = history;
    const now = settling.clock.now();
    if (history.clearedAtMs !== undefined) {
      // The clear did not last: the same episode goes on, in the issue it already has.
      appendLedger(ctx.ledgerPath, starvationRow(census, ctx.runId, history.pageUrl ?? history.noticeUrl ?? null,
        { stage: "reopened", started_at_ms: history.openedAtMs, at_ms: now }));
      if (history.pagedAtMs !== undefined) return;
    }
    const waiting = history.openedAtMs !== undefined && history.pagedAtMs === undefined;
    const sinceMs = waiting ? history.openedAtMs! : now;
    if (waiting || (history.openedAtMs === undefined &&
      !confirmEscalation("dispatch-starvation", { edge: "open", sinceMs, nowMs: now, history }).confirmed)) {
      settling.open = { census, sinceMs, noticed: typeof history.noticeUrl === "string", mode: ctx.mode, named: pageNamingEveryTask(census, lines!), why };
      return settling.settle();
    }
  }
  let lastEscalatedIdx = -1;
  let lastDispatchIdx = -1;
  lines?.forEach((l, i) => {
    if (l.step === "dispatch.starvation.escalated" && (l.stage === undefined || l.stage === "page")) lastEscalatedIdx = i;
    if (l.step === "run.start") lastDispatchIdx = i;
  });
  const heldPage = history?.openedAtMs !== undefined && history.pagedAtMs === undefined;
  if (lastEscalatedIdx !== -1 && lastEscalatedIdx > lastDispatchIdx && !heldPage) return;

  const issues = ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo);
  // W1-T18950: the same tasks holding the queue again are the page the fleet closed last, reopened rather than a new one.
  const named = lines && issues.reopenWithComment ? pageNamingEveryTask(census, lines) : undefined;
  if (named !== undefined) {
    try {
      issues.reopenWithComment!(named, starvationReopenComment(ctx.mode, why));
      appendLedger(ctx.ledgerPath, starvationRow(census, ctx.runId, named, { reopened: true }));
      return;
    } catch (error) {
      // A page that cannot be reopened is replaced by a new one below, so the operator is always told.
      console.error(`starvation page ${named} could not be reopened, so opening a new one: ${String((error as Error)?.message ?? error)}`);
    }
  }
  const issueUrl = tryEscalate(starvationEscalation(census, ctx.runId, undefined, ctx.mode, why), {
    issues,
    ledgerPath: ctx.ledgerPath,
    runId: ctx.runId,
  });
  appendLedger(ctx.ledgerPath, starvationRow(census, ctx.runId, issueUrl));
}

/**
 * THE CLEARED HALF — `escalateStarvation` opens an issue and this closes it, fired from
 * `runDaemon`'s `onStarvationCleared` hook on the same edge that resets `starvationEscalated`.
 * `info.reason` and `info.taskId` say why, so the closing comment is never a bare "resolved".
 *
 * THE REFERENT IS THE LEDGER, NEVER A LOOKUP: the issue closed is the one the newest
 * `dispatch.starvation.escalated` row named (unless a later `dispatch.starvation.cleared` row
 * already closed it), so no other class's issue is touched. Absent ⇒ silent no-op.
 *
 * CANNOT-OBSERVE MEANS WAIT (W1-T130): a gateway without `closeWithComment`, or whose close
 * throws, leaves the issue OPEN and costs one `delivered: false` row — never a throw into the
 * daemon loop. The marker is written on every call that found an issue to close.
 *
 * W1-T4069: a clear no longer than past false clears is recorded as pending; {@link starvationSettler} closes it.
 */
export function escalateStarvationCleared(info: StarvationClearedInfo, ctx: StarvationCtx): void | Promise<void> {
  const settling = starvationSettling.get(ctx.ledgerPath);
  if (settling?.running) return settling.running.then(() => escalateStarvationCleared(info, ctx));
  if (settling) {
    // The queue is no longer starved, so no later call may page it; if the read below fails, a later call finds what is open.
    settling.open = undefined;
    settling.inherited = "unread";
    settling.attempt = undefined;
  }
  const history = withPastEpisodes(starvationEpisodes(readLedgerLines(ctx.ledgerPath)), settling?.past);
  if (settling) {
    settling.inherited = "none";
    settling.live = history;
  }
  if (!history.pageUrl && history.noticeUrl === undefined) return;
  if (settling) {
    const now = settling.clock.now();
    if (!confirmEscalation("dispatch-starvation", { edge: "close", sinceMs: now, nowMs: now, history }).confirmed) {
      settling.close = { info, sinceMs: now };
      appendLedger(ctx.ledgerPath, starvationPendingClear(settling.close, ctx.runId, history));
      return;
    }
  }
  const issues = ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo);
  let failure: string | undefined;
  for (const url of [history.pageUrl, history.noticeUrl]) {
    if (!url) continue;
    if (!issues.closeWithComment) {
      failure = "issue gateway cannot close issues";
      continue;
    }
    try {
      issues.closeWithComment(url, starvationClosingComment(info));
    } catch (e) {
      // CANNOT-OBSERVE MEANS WAIT (W1-T130): never rethrown into the daemon loop -- the
      // ledger row appended below carries this as its own `failure` field instead.
      failure = String((e as Error)?.message ?? e);
    }
  }
  appendLedger(ctx.ledgerPath, starvationClearedRow(info, ctx.runId, history.pageUrl ?? history.noticeUrl ?? null, failure));
}

function starvationPendingClear(close: NonNullable<StarvationSettling["close"]>, runId: string, history: EpisodeHistory) {
  return { run_id: runId, task_id: close.info.taskId ?? "daemon", step: "dispatch.starvation.cleared", stage: "pending",
    reason: close.info.reason, issue_url: history.pageUrl ?? history.noticeUrl ?? null, cleared_at_ms: close.sinceMs };
}

function starvationClosingComment(info: StarvationClearedInfo): string {
  const reasonText =
    info.reason === "no-recoverable-blockers"
      ? "nothing recoverable is blocking the queue anymore"
      : `a dispatchable task appeared${info.taskId ? ` (${info.taskId})` : ""} and ended the episode`;
  return `oper#queue-starvation-2026-08-03: this starvation episode has ended — ${reasonText}. ` +
    `Closing automatically; a fresh episode opens its own issue if the queue starves again.`;
}

function starvationClearedRow(info: StarvationClearedInfo, runId: string, issueUrl: string | null, failure: string | undefined) {
  return {
    run_id: runId,
    task_id: info.taskId ?? "daemon",
    step: "dispatch.starvation.cleared",
    reason: info.reason,
    issue_url: issueUrl,
    delivered: issueUrl !== null && failure === undefined,
    ...(failure ? { failure } : {}),
  };
}

/**
 * W1-T4069: the call that runs again. Registers this ledger's starvation episodes as confirmable and returns the step that
 * pages or closes them once their wait has passed. The caller must keep calling it (the main-health rung does, on every
 * full sweep and light pass), which is what makes a deferred page safe. A parked daemon calls nothing, so before it parks
 * it asks `dueAtMs` for the time to wake at, and the next process finds what is held in the ledger.
 */
export function starvationSettler(ctx: {
  owner: string; repo: string; ledgerPath: string; runId: string; issues: AsyncIssueGateway; clock: Clock;
  log: (step: string, extra?: Record<string, unknown>) => void;
}): { settle: () => Promise<void>; dueAtMs: (minRetryMs: number) => number | undefined } {
  const deps = { issues: ctx.issues, ledgerPath: ctx.ledgerPath, runId: ctx.runId };
  const pending = (verdict: ReturnType<typeof confirmEscalation>): void =>
    appendLedger(ctx.ledgerPath, { run_id: ctx.runId, task_id: "daemon", step: ESCALATION_CONFIRMATION_PENDING_STEP, ...verdict });
  const close = async (url: string | null | undefined, comment: string): Promise<string | undefined> => {
    if (!url) return undefined;
    try {
      if (!ctx.issues.closeWithComment) return "issue gateway cannot close issues";
      await ctx.issues.closeWithComment(url, comment);
      return undefined;
    } catch (error) {
      // The failure text is the answer: only undefined means closed, and the caller records the text.
      return String((error as Error)?.message ?? error);
    }
  };
  /** Whether the closed page that already named these tasks is open again. False files a new page, so the operator is always told. */
  const reopened = async (open: NonNullable<StarvationSettling["open"]>): Promise<boolean> => {
    if (open.named === undefined || !ctx.issues.reopenWithComment) return false;
    try {
      await ctx.issues.reopenWithComment(open.named, starvationReopenComment(open.mode, open.why));
      return true;
    } catch (error) {
      ctx.log("daemon.escalation.failed", { reason: "starvation page not reopened", issue_url: open.named, error: String(error) });
      return false;
    }
  };
  const page = async (open: NonNullable<StarvationSettling["open"]>, now: number, noticeUrl: string | null | undefined): Promise<void> => {
    const again = await reopened(open);
    // No judge or executor: a worker can wait minutes for host memory while a starvation hook waits for this call.
    const issueUrl = again ? open.named! : await tryEscalateAsync(starvationEscalation(open.census, ctx.runId, now - open.sinceMs, open.mode, open.why), { ...deps, triage: { judge: undefined, execute: {} } });
    // An undelivered page stays owed, and the next call files it. A host with nowhere to file it has recorded that instead.
    if (issueUrl === null && issueGatewayUnfiled(ctx.issues) === undefined) return;
    entry.open = undefined;
    const failure = await close(noticeUrl, `This starvation outlasted most past episodes, so it is now a page: ${issueUrl ?? "not filed"}.`);
    appendLedger(ctx.ledgerPath, starvationRow(open.census, ctx.runId, issueUrl, { stage: "page", started_at_ms: open.sinceMs, at_ms: now,
      ...(again ? { reopened: true } : {}),
      notice_closed: !!noticeUrl && failure === undefined, ...(failure === undefined ? {} : { failure }) }));
  };
  const step = async (): Promise<void> => {
    if (!entry.open && !entry.close && entry.inherited === "none") return;
    const now = ctx.clock.now();
    let history: EpisodeHistory;
    try {
      const text = await readFile(ctx.ledgerPath, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      history = withPastEpisodes(starvationEpisodes(text.split("\n").flatMap((line) => {
        if (!line.includes('"dispatch.starvation.') && !line.includes('"run.start"')) return [];
        try {
          return [JSON.parse(line) as Record<string, unknown>];
        } catch (error) {
          void error; // deliberate: a torn line is no row, as in every ledger reader.
          return [];
        }
      })), entry.past);
    } catch (error) {
      ctx.log("daemon.escalation.failed", { reason: "starvation history unreadable", error: String(error) });
      if (entry.open) await page(entry.open, now, undefined);
      return;
    }
    entry.live = history;
    if (entry.inherited !== "none" && !entry.open && !entry.close) {
      // An episode an earlier process left open has ended if its clear was pending, if a build has started since, or if
      // this daemon found its queue not starved.
      const { clearedAtMs, dispatchedAtMs } = history;
      const sinceMs = clearedAtMs ?? dispatchedAtMs ?? entry.endedAtMs;
      entry.inherited = history.openedAtMs === undefined ? "none" : "open";
      if (entry.inherited === "open" && sinceMs !== undefined) {
        entry.close = { info: { reason: (clearedAtMs ?? dispatchedAtMs) === undefined ? "no-recoverable-blockers" : "dispatchable-task" }, sinceMs };
        entry.inherited = "none";
        if (clearedAtMs === undefined) appendLedger(ctx.ledgerPath, starvationPendingClear(entry.close, ctx.runId, history));
      }
    }
    if (entry.close) {
      const { info, sinceMs } = entry.close;
      const verdict = confirmEscalation("dispatch-starvation", { edge: "close", sinceMs, nowMs: now, history });
      if (!verdict.confirmed) return pending(verdict);
      const comment = starvationClosingComment(info);
      const failures = [await close(history.pageUrl, comment), await close(history.noticeUrl, comment)].filter((f) => f !== undefined);
      appendLedger(ctx.ledgerPath, { ...starvationClearedRow(info, ctx.runId, history.pageUrl ?? history.noticeUrl ?? null, failures[0]),
        cleared_at_ms: sinceMs });
      entry.close = undefined;
      return;
    }
    const open = entry.open;
    if (!open) return;
    const verdict = confirmEscalation("dispatch-starvation", { edge: "open", sinceMs: open.sinceMs, nowMs: now, history });
    if (verdict.confirmed) return page(open, now, history.noticeUrl);
    if (!open.noticed) {
      const noticeUrl = await tryEscalateAsync(starvationEscalation(open.census, ctx.runId, undefined, open.mode, open.why), { ...deps, heldNotice: heldNoticeReason(verdict) });
      appendLedger(ctx.ledgerPath, starvationRow(open.census, ctx.runId, noticeUrl, { stage: "notice", started_at_ms: open.sinceMs, at_ms: now }));
      open.noticed = true;
    }
    pending(verdict);
  };
  const entry: StarvationSettling = {
    clock: ctx.clock,
    inherited: "unread",
    settle: () => entry.running ??= attempt(ctx.clock.now()),
  };
  const attempt = (startedAtMs: number): Promise<void> => step()
      .catch(async (error: unknown) => {
        ctx.log("daemon.escalation.failed", { reason: "starvation confirmation failed", error: String(error) });
        // What cannot be recorded cannot be held, so page now.
        if (entry.open) await page(entry.open, ctx.clock.now(), undefined);
      })
      .catch((error: unknown) => ctx.log("daemon.escalation.failed", { reason: "starvation page failed", error: String(error) }))
      .finally(() => {
        entry.running = undefined;
        entry.attempt = { startedAtMs, endedAtMs: ctx.clock.now() };
      });
  starvationSettling.set(ctx.ledgerPath, entry);
  return {
    settle: async () => {
      // The hooks never wait for this read: until it ends they judge by the live file, and page if that knows too little.
      entry.loading ??= readStarvationEpisodes(ctx.ledgerPath).then((past) => { entry.past = past; }, (error: unknown) =>
        ctx.log("daemon.escalation.failed", { reason: "starvation archives unreadable", error: String(error) }));
      await Promise.all([entry.settle(), entry.loading]);
    },
    // The daemon asks after it has judged this tick's queue, so an inherited episode its hook did not report has ended.
    // The answer `now` keeps it up for the call that is running, or for the first one that can read what is held.
    dueAtMs: (minRetryMs) => {
      const now = ctx.clock.now();
      if (entry.inherited === "open" && entry.endedAtMs === undefined) {
        entry.endedAtMs = now;
        entry.attempt = undefined;
      }
      if (entry.running || !entry.attempt) return now;
      if (entry.inherited !== "none") return entry.attempt.endedAtMs + minRetryMs;
      const held = entry.open ?? entry.close;
      return held && heldDueAtMs(confirmEscalation("dispatch-starvation", { edge: entry.open ? "open" : "close", sinceMs: held.sinceMs,
        nowMs: now, history: entry.live && withPastEpisodes(entry.live, entry.past) }), entry.attempt, now, minRetryMs);
    },
  };
}

const HOST_HEADROOM_RECOVERED = "dispatch.host_headroom.recovered";
const HOST_HEADROOM_ESCALATED = "dispatch.host_headroom.escalated";
const HOST_HEADROOM_CLEARED = "dispatch.host_headroom.cleared";
/** The page's own record of its holds, and the steps that stand in for holds older than that record. */
const HOST_HEADROOM_STEPS = [HOST_HEADROOM_RECOVERED, HOST_HEADROOM_ESCALATED, HOST_HEADROOM_CLEARED];
const LEGACY_HEADROOM_STEPS = ["run.start", "daemon.target", "daemon.iteration", "lane.idle_changed", "dispatch.lane_target",
  "dispatch.lane_target_held", "daemon.memory_governor", "daemon.queue_governor"];
const HEADROOM_HISTORY_MS = 30 * 24 * 60 * 60_000;
const HEADROOM_MIN_SAMPLES = 5;
// BACKSTOP: the broad pre-change capacity checkpoint sample topped out at 34 minutes.
const HEADROOM_FALLBACK_MS = 60 * 60_000;

export interface HostHeadroomObservation {
  reason: string;
  freeLanes: number;
  dispatchable: number;
  evidence: Record<string, unknown>;
}

type CpuConsumer = { command: string; cwd?: string; cpu: number };

export interface HostHeadroomPagePorts {
  issues?: AsyncIssueGateway;
  readHost?: typeof readReviewHostObservation;
  readProcesses?: () => Promise<readonly CpuConsumer[]>;
  /** The 30-day history read, made once per process and never waited for by a dispatch tick. */
  readHistory?: typeof ledgerRowsFor;
}

/** One snapshot, using comm rather than args. Cwd may disappear or be private by the time it is read. */
export async function readHeadroomCpuConsumers(
  stateDir: string,
  ps = async () => (await execFileRouted("ps", ["-eo", "pid=,ppid=,pcpu=,comm="], {
    timeout: 5_000, maxBuffer: 2 * 1024 * 1024,
  })).stdout,
  cwdOf = (pid: number) => readlink(`/proc/${pid}/cwd`),
): Promise<CpuConsumer[]> {
  const table = new Map<number, CpuConsumer & { parent: number }>();
  for (const line of (await ps()).split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+(?:\.\d+)?)\s+(.+)$/.exec(line);
    if (match) table.set(Number(match[1]), { parent: Number(match[2]), cpu: Number(match[3]), command: match[4]! });
  }
  const root = dirname(stateDir);
  const fleetTree = (pid: number): boolean => {
    for (const seen = new Set<number>(); pid > 0 && !seen.has(pid); pid = table.get(pid)?.parent ?? 0) {
      if (pid === process.pid) return true;
      seen.add(pid);
    }
    return false;
  };
  const consumers: CpuConsumer[] = [];
  for (const [pid, { command, cpu }] of [...table].sort((a, b) => b[1].cpu - a[1].cpu)) {
    if (cpu <= 0 || fleetTree(pid)) continue;
    const cwd = await cwdOf(pid).catch((error: unknown) => {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EACCES" || code === "EPERM" || code === "ENOENT" || code === "ESRCH") return undefined;
      throw error;
    });
    if (cwd === root || cwd?.startsWith(root + "/")) continue;
    consumers.push({ command, cwd, cpu });
    if (consumers.length === 5) break;
  }
  return consumers;
}

type HeadroomRow = Record<string, unknown>;
type HeadroomSample = { ended: number; duration: number };
/** A settled history read, and the close of a restored page it started: whoever started the read follows that close. */
type HeadroomHistoryRead = { closing?: Promise<void> };

function headroomAt(row: HeadroomRow): number {
  return typeof row.at_ms === "number" ? row.at_ms : Date.parse(String(row.ts));
}

function headroomRunStart(row: HeadroomRow, repo: string): boolean {
  return row.step === "run.start" && row.lane === "run-task" && row.repo === repo &&
    (row.actor === "daemon" || row.actor === "run_child") &&
    typeof row.run_id === "string" && typeof row.task_id === "string";
}

/** Legacy checkpoints borrow the cause from every matching log step. Corroborate with a measured
 * admission refusal, and end the sample only when the same daemon offers a run that actually starts. */
function legacyHeadroomSamples(rows: readonly HeadroomRow[], repository: string, repo: string): HeadroomSample[] {
  const ownRuns = new Set<string>();
  const targetBinding = new Set<unknown>();
  const refusedAt = new Map<unknown, number>();
  const holds = new Map<unknown, number>();
  const offers = new Map<unknown, number>();
  const samples: HeadroomSample[] = [];
  for (const row of rows) {
    const run = row.run_id;
    const at = headroomAt(row);
    if (row.step === "daemon.target" && row.gateway === repository && typeof run === "string") ownRuns.add(run);
    if (headroomRunStart(row, repo)) {
      const since = offers.get(row.task_id);
      offers.delete(row.task_id);
      if (since !== undefined && at > since) samples.push({ ended: at, duration: at - since });
    }
    if (typeof run !== "string" || !ownRuns.has(run)) continue;
    if (row.step === "dispatch.lane_target") {
      if (row.mode === "enforce" && ["host", "pressure", "cpu", "container"].includes(String(row.binding))) targetBinding.add(run);
      else targetBinding.delete(run);
    }
    if ((row.step === "dispatch.lane_target_held" && targetBinding.has(run)) ||
      (row.step === "daemon.memory_governor" && Number(row.observed_available_mib) < Number(row.memory_floor_mib)) ||
      (row.step === "daemon.queue_governor" && row.held_by === "memory")) refusedAt.set(run, at);
    if (row.step === "lane.idle_changed") {
      if (Number(row.dispatchable) > 0 && Number(row.idle_slots) > 0 &&
        Math.abs(at - (refusedAt.get(run) ?? -Infinity)) <= 1_000) {
        if (!holds.has(run)) holds.set(run, at);
      } else {
        holds.delete(run);
      }
    }
    if (row.step === "daemon.iteration") {
      const since = holds.get(run);
      holds.delete(run);
      if (since !== undefined) offers.set(row.task, since);
    }
  }
  return samples;
}

function firstHeadroomStart(rows: readonly HeadroomRow[], repo: string, since: number): HeadroomRow | undefined {
  return rows.reduce<HeadroomRow | undefined>((first, row) => {
    const at = headroomAt(row);
    return headroomRunStart(row, repo) && at > since && (first === undefined || at < headroomAt(first)) ? row : first;
  }, undefined);
}

/** Compose from the daemon's existing target and ledger. Only a held tick can request a page. */
export function createHostHeadroomPage(
  ctx: { repository: string; ledgerPath: string; clock?: Pick<Clock, "now"> },
  ports: HostHeadroomPagePorts = {},
) {
  const [owner, repo] = ctx.repository.split("/") as [string, string];
  const stateDir = dirname(ctx.ledgerPath);
  const marker = (step: string, at: number, fields: HeadroomRow, taskId = "daemon") =>
    appendLedger(ctx.ledgerPath, {
      run_id: `DAEMON-host-headroom-${at}`, task_id: taskId,
      repository: ctx.repository, step, at_ms: at, ...fields,
    });
  let episode: { since: number } | undefined;
  let pending: { since: number; at: number; url: string | null } | undefined;
  let history: HeadroomSample[] | undefined;
  let closing: Promise<void> | undefined;
  let reading: Promise<HeadroomHistoryRead> | undefined;
  let retryAt = -Infinity;
  /** Holds that ended before the history was read. Whether they close an open page is not known until it is. */
  const ended: Array<{ since: number; start: HeadroomRow }> = [];
  const stopped = new AbortController();
  const gateway = () => ports.issues ?? ghIssueGatewayAsync(owner, repo);

  const recordRecovery = (since: number, start: HeadroomRow): void => {
    const at = headroomAt(start);
    history?.push({ ended: at, duration: at - since });
    marker(HOST_HEADROOM_RECOVERED, at, { duration_ms: at - since, started_run_id: start.run_id });
  };

  const recover = (rows: readonly HeadroomRow[]): Promise<void> | undefined => {
    if (closing && pending !== undefined) return closing; // one close at a time; an unpaged hold needs none
    const opened = pending;
    const since = opened?.at ?? episode?.since;
    if (since === undefined) return closing;
    const start = firstHeadroomStart(rows, repo, since);
    if (start === undefined) return closing;
    const at = headroomAt(start);
    // A hold that began after this start is not the one it ended.
    if (episode !== undefined && episode.since < at) episode = undefined;
    if (opened === undefined) {
      if (history === undefined) ended.push({ since, start });
      else recordRecovery(since, start);
      return closing;
    }
    const taskId = String(start.task_id);
    history?.push({ ended: at, duration: at - opened.since });
    pending = undefined;
    const url = opened.url;
    if (url === null) {
      marker(HOST_HEADROOM_CLEARED, at, {
        issue_url: null, delivered: false, failure: "issue delivery failed", hold_started_at_ms: opened.since,
        started_run_id: start.run_id,
      }, taskId);
      return undefined;
    }
    closing = (async () => {
      let failure: string | undefined;
      try {
        const issues = gateway();
        if (!issues.closeWithComment) throw new Error("issue gateway cannot close issues");
        await issues.closeWithComment(url, `Dispatch resumed with ${taskId} (run ${start.run_id}). Closing this host headroom issue.`);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        failure = reason;
      }
      marker(HOST_HEADROOM_CLEARED, at, {
        issue_url: url, delivered: failure === undefined, hold_started_at_ms: opened.since,
        started_run_id: start.run_id, ...(failure === undefined ? {} : { failure }),
      }, taskId);
    })().finally(() => { closing = undefined; });
    return closing;
  };

  const readRows = async (since: number, steps: readonly string[]): Promise<readonly HeadroomRow[]> => {
    const read = await (ports.readHistory ?? ledgerRowsFor)(stateDir, { since: clockFromMillisFn(() => since).iso(), steps },
      { refuseIncomplete: true, signal: stopped.signal,
        // W1-T18008: the page's own rows are kept per archive. The older steps are the ledger's commonest rows: never copied.
        ...(steps === HOST_HEADROOM_STEPS ? { rotationLines: ledgerLineDigests(stateDir, { holder: "host-headroom", version: "1", steps }) } : {}) });
    if (!read.ok) throw new Error(`host headroom history unreadable (${read.unread.length} ledger sources)`);
    return read.rows;
  };

  /** The live file is read without yielding, so a page is filed on the tick that judged it. Archives are opened only
   *  when the ledger rotated during the hold; the read is bounded by the hold's start, and is not the history port. */
  const runStartsSince = async (since: number): Promise<{ rows: readonly HeadroomRow[]; unread: number }> => {
    const sinceIso = clockFromMillisFn(() => since).iso();
    if (readdirSync(stateDir).some(name => (rotationStampIso(name) ?? "") >= sinceIso)) {
      const read = await ledgerRowsFor(stateDir, { since: sinceIso, steps: ["run.start"] });
      return { rows: read.rows, unread: read.unread.length };
    }
    const rows = readFileSync(ctx.ledgerPath, "utf8").split("\n").flatMap(line => {
      if (!line.includes('"run.start"')) return [];
      try {
        return [JSON.parse(line) as HeadroomRow];
      } catch (error) {
        void error; // deliberate: a torn line is no row, so it is no evidence of a start.
        return [];
      }
    });
    return { rows, unread: 0 };
  };

  /** The page's own steps first: the older ones are 30 days of the ledger's commonest rows, and only stand in for holds
   *  the page has not recorded. Nothing is applied until every read has answered. */
  const loadHistory = async (now: number): Promise<HeadroomHistoryRead> => {
    const own = (await readRows(now - HEADROOM_HISTORY_MS, HOST_HEADROOM_STEPS)).filter(row => row.repository === ctx.repository);
    const samples: HeadroomSample[] = [];
    let open: typeof pending;
    for (const row of own) {
      const at = headroomAt(row);
      if (row.step === HOST_HEADROOM_RECOVERED && typeof row.duration_ms === "number" && row.duration_ms > 0) {
        samples.push({ ended: at, duration: row.duration_ms });
      } else if (row.step === HOST_HEADROOM_ESCALATED && typeof row.hold_started_at_ms === "number") {
        open = { since: row.hold_started_at_ms, at, url: typeof row.issue_url === "string" ? row.issue_url : null };
      } else if (row.step === HOST_HEADROOM_CLEARED) {
        const since = row.hold_started_at_ms;
        if (typeof since === "number" && at > since) samples.push({ ended: at, duration: at - since });
        open = undefined;
      }
    }
    let starts: readonly HeadroomRow[] = [];
    if (samples.length < HEADROOM_MIN_SAMPLES) {
      starts = await readRows(now - HEADROOM_HISTORY_MS, LEGACY_HEADROOM_STEPS);
      const recorded = own.find(row => row.step === HOST_HEADROOM_RECOVERED || row.step === HOST_HEADROOM_ESCALATED);
      // Rows written while this read ran are this process's own holds, which it records itself.
      const before = Math.min(now + 1, recorded === undefined ? Infinity : headroomAt(recorded));
      samples.unshift(...legacyHeadroomSamples(starts.filter(row => headroomAt(row) < before), ctx.repository, repo));
    } else if (open !== undefined) {
      starts = await readRows(open.at, ["run.start"]);
    }
    if (stopped.signal.aborted) return {};
    history = samples;
    pending = open;
    const held = ended.splice(0);
    starts = [...starts, ...held.map(hold => hold.start)];
    const closedBy = open && firstHeadroomStart(starts, repo, open.at);
    const close = open && recover(starts);
    for (const { since, start } of held) {
      if (open === undefined || (closedBy !== undefined && since >= headroomAt(closedBy))) recordRecovery(since, start);
    }
    return { closing: close };
  };

  /** A read that failed is retried after as long again as it took, so a slow failing one cannot run back to back. */
  const read = (now: number): Promise<HeadroomHistoryRead> => reading ??= (async () => {
    const clock = ctx.clock ?? systemClock;
    const began = clock.now();
    try { return await loadHistory(now); }
    catch (error) {
      if (stopped.signal.aborted) return {};
      const failed = clock.now();
      retryAt = failed + (failed - began);
      throw error;
    }
  })().finally(() => { reading = undefined; });

  /** True from the decision to page until the page is recorded: a hold observed meanwhile owes no second page. */
  let raising = false;
  /** Files the page for a hold past its bound and records it. */
  const deliver = async (at: number, observation: HostHeadroomObservation,
    hold: { since: number; duration: number; bound: number; samples: number; learned: boolean }): Promise<void> => {
    const { since, duration, bound, samples, learned } = hold;
    // W1-T18728: the live-ledger scan runs only between passes and can miss a start, so a page first asks every source.
    let unverified = "";
    try {
      const { rows, unread } = await runStartsSince(since);
      // A start in a readable source proves recovery even when another rotation cannot be read.
      const start = firstHeadroomStart(rows.filter(row => headroomAt(row) <= at), repo, since);
      if (start !== undefined) {
        if (episode !== undefined && episode.since < headroomAt(start)) episode = undefined;
        recordRecovery(since, start);
        return;
      }
      if (unread > 0) throw new Error(`${unread} ledger source(s) unread`);
    } catch (error) {
      // An unreadable ledger is no evidence of a start: the page is still filed and says what was not checked.
      const reason = error instanceof Error ? error.message : String(error);
      unverified = ` Build starts since the hold began could not be verified (${reason}).`;
    }
    const host = (ports.readHost ?? readReviewHostObservation)();
    const value = (reading: number | undefined): string => reading === undefined ? "unavailable" : String(reading);
    const minutes = (ms: number): string => `${Number((ms / 60_000).toFixed(2))} min`;
    let processes: string;
    try {
      const top = await (ports.readProcesses?.() ?? readHeadroomCpuConsumers(stateDir));
      const cell = (s: string) => `\`${s.replace(/[\x00-\x1f\x7f`]/g, "?")}\``;
      processes = top.map(process => `- ${cell(process.command)} (${process.cpu}% CPU), cwd ${process.cwd ? cell(process.cwd) : "unavailable"}`).join("\n")
        || "No attributable consumers were visible.";
    } catch (error) {
      const reason = error instanceof Error ? error.name : "unknown error";
      processes = `Process table read failed (${reason}).`;
    }
    const runId = `DAEMON-host-headroom-${at}`;
    const issueUrl = await tryEscalateAsync({
      class: "BLOCKED", taskId: `daemon-host-headroom-${since}`, runId,
      summary: "Build lanes held for host headroom while tasks wait",
      detail: `${observation.reason} has held all ${observation.freeLanes} free lanes for ${minutes(duration)} with ` +
        `${observation.dispatchable} dispatchable task(s) waiting. Bound ${minutes(bound)} (${learned
          ? `p90 of ${samples} holds that ended with a build start over the last 30 days`
          : `fallback with ${samples} of ${HEADROOM_MIN_SAMPLES} required samples over 30 days`}).${unverified}\n\n` +
        `Admission evidence: ${JSON.stringify(observation.evidence)}.\n` +
        `Host load (1 min) ${value(host.hostLoad1)} on ${value(host.hostCpuCount)} CPUs. ` +
        `CPU PSI avg10 some ${value(host.cpuPsiSomeAvg10Pct)}%, full ${value(host.cpuPsiFullAvg10Pct)}%. ` +
        `Memory PSI avg10 some ${value(host.memoryPsiSomeAvg10Pct)}%, MemAvailable ${value(host.memAvailableMib)} MiB.\n\n` +
        `Top CPU consumers outside this fleet's process tree in the daemon's visible process table:\n${processes}`,
      options: [
        { label: "inspect the reported workload", detail: "Check the listed working directories and confirm which work can yield CPU." },
        { label: "wait for dispatch to resume", detail: "The first subsequent build start closes this issue." },
      ],
      recommendation: "inspect the reported workload",
      consequence: "Queued builds continue to wait while admission is held.",
    }, { issues: gateway(), ledgerPath: ctx.ledgerPath, runId, triage: { mode: "shadow" } });
    pending = { since, at, url: issueUrl };
    marker(HOST_HEADROOM_ESCALATED, at, {
      reason: observation.reason, hold_started_at_ms: since, duration_ms: duration,
      free_lanes: observation.freeLanes, dispatchable: observation.dispatchable,
      bound_ms: bound, bound_source: learned ? "p90" : "fallback", samples,
      issue_url: issueUrl, delivered: issueUrl !== null,
    });
  };

  return {
    loaded: () => history !== undefined,
    /** Starts the history read unless it is made, running, stopped or just failed. */
    load: (now: number): Promise<HeadroomHistoryRead> | undefined =>
      history !== undefined || reading || stopped.signal.aborted || (ctx.clock ?? systemClock).now() < retryAt ? undefined : read(now),
    /** Keeps the first time of a hold the page cannot judge yet. */
    hold: (at: number): void => { episode ??= { since: at }; },
    /** Drops an unsettled history read, records the holds that were waiting for it, and returns a close still under way. */
    stop: (): Promise<void> | undefined => {
      stopped.abort();
      for (const { since, start } of ended.splice(0)) recordRecovery(since, start);
      return closing;
    },
    /** Ends the current hold. Given the time the hold was found interrupted, a hold that began after it survives. */
    interrupt: (at?: number) => { if (episode !== undefined && (at === undefined || episode.since <= at)) episode = undefined; },
    armed: () => episode !== undefined || pending !== undefined,
    recover,
    /** Judges the hold at `at`. Waits for the history when it is unread; the daemon calls {@link hold} and `load` then.
     *  W1-T18130: a page it owes is returned as `delivering`, never awaited here: before it is filed a judge worker runs,
     *  and that worker waits for the very memory whose shortage the page reports. An open page's close is `closing`, likewise. */
    async observe(at: number, observation: HostHeadroomObservation): Promise<{ delivering?: Promise<void>; closing?: Promise<void> }> {
      if (observation.dispatchable <= 0 || observation.freeLanes <= 0) {
        const ending = episode;
        if (ending === undefined) return {};
        // W1-T17047: the build that left nothing waiting may have started since the last scan. Its start is read before the hold goes.
        try {
          const { rows, unread } = await runStartsSince(Math.min(ending.since, pending?.at ?? Infinity));
          if (unread > 0) throw new Error(`${unread} ledger source(s) unread`);
          let close = recover(rows);
          if (episode === ending) close = recover(rows); // the page closed on an earlier start than this hold's own
          return close === undefined ? {} : { closing: close };
        } finally {
          if (episode === ending) episode = undefined;
        }
      }
      const active = episode ??= { since: at };
      if (history === undefined) await (await read(at)).closing;
      if (raising || pending !== undefined || episode !== active) return {};
      const { since } = active;
      history = history!.filter(sample => sample.ended >= at - HEADROOM_HISTORY_MS && sample.ended <= at);
      const samples = history.length;
      const learned = samples >= HEADROOM_MIN_SAMPLES;
      const bound = learned ? quantileOf(history.map(sample => sample.duration), 0.9)! : HEADROOM_FALLBACK_MS;
      const duration = at - since;
      if (duration <= bound) return {};
      raising = true;
      return { delivering: deliver(at, observation, { since, duration, bound, samples, learned }).finally(() => { raising = false; }) };
    },
  };
}

/** W1-T13248: the ledger markers of the claim-stall page — one per open, one per clear. */
export const CLAIM_STALL_ESCALATED_STEP = "dispatch.claim_stall.escalated";
export const CLAIM_STALL_CLEARED_STEP = "dispatch.claim_stall.cleared";

type ClaimStallCtx = { owner: string; repo: string; ledgerPath: string; runId: string; issues?: IssueGateway };

/** The page's own rows, read off the event loop from the ledger union (live file and rotations). W1-T15633: through the
 *  key manifests, so only rotations holding one of `steps` are opened; a boot's page had streamed every rotation.
 *  W1-T18634: every task start asks for the page markers, so those few rows are kept per archive and each archive is
 *  opened once. A read that also asks for a common step (`run.start`, `dispatch.claim`) runs only to open a page. */
async function claimStallRows(ctx: ClaimStallCtx, steps: readonly string[]): Promise<Array<Record<string, unknown>>> {
  const stateDir = dirname(ctx.ledgerPath);
  return (await ledgerRowsFor(stateDir, { steps: [...steps] }, steps.every((step) => PAGE_MARKER_STEPS.includes(step))
    ? { rotationLines: ledgerLineDigests(stateDir, { holder: "dispatch-pages", version: "1", steps: PAGE_MARKER_STEPS }) } : {})).rows;
}

/**
 * W1-T13248: the page for a fleet whose free slots went only to runs refused before spend (2026-11-16: 14:42Z to
 * 20:30Z, nothing alerted). DEDUP IS ON THE NEWEST CLAIM-PASSING RUN, never `run.start`: a refused run writes a
 * fresh `run.start` every tick, so keying on it re-armed the page each tick. If the newest
 * `dispatch.claim_stall.escalated` row postdates the newest `dispatch.claim` `created` row, the stall was already
 * reported. The marker is written whether or not delivery succeeded (`escalateStarvation`'s discipline).
 */
export async function escalateClaimStall(
  info: ClaimStallInfo,
  ctx: ClaimStallCtx,
): Promise<void> {
  const lines = await claimStallRows(ctx, [CLAIM_STALL_ESCALATED_STEP, "dispatch.claim"]);
  let lastEscalatedIdx = -1;
  let lastPassedIdx = -1;
  lines.forEach((l, i) => {
    if (l.step === CLAIM_STALL_ESCALATED_STEP) lastEscalatedIdx = i;
    if (l.step === "dispatch.claim" && l.outcome === "created") lastPassedIdx = i;
  });
  if (lastEscalatedIdx !== -1 && lastEscalatedIdx > lastPassedIdx) return;

  const minutes = (ms: number): string => `${Math.round(ms / 60_000)} min`;
  const bound = info.boundSource === "claim-silence-window"
    ? `the fleet's claim-silence window (p90 of ${info.samples} measured claim-to-verdict builds, floored at two renewal intervals)`
    : `the p90 of ${info.samples} gaps between runs that passed their claim (no claim-to-verdict sample yet)`;
  const release = `rmd claim ${info.taskId} --drop`;
  const where = info.holderHost !== undefined ? ` on ${info.holderHost}` : " on the holder's host";
  const issueUrl = tryEscalate(
    {
      class: "BLOCKED",
      taskId: info.taskId,
      runId: ctx.runId,
      summary: `fleet is starting no work — ${info.taskId}'s dispatch claim (held by ${info.holder}) refuses every run`,
      detail:
        `W1-T13248: for ${info.refusedTicks} consecutive ticks every admitted run was refused before spend and none passed ` +
        `its dispatch claim, so the free slots are going to refused runs and no work is starting. ${info.taskId}'s claim ` +
        `${info.ref} is held by ${info.holder}; its newest sign of life is ${minutes(info.claimAgeMs)} old` +
        `${info.lastSignOfLife !== undefined ? ` (${info.lastSignOfLife})` : ""}, past ${minutes(info.boundMs)} — ` +
        `bound: ${bound}. The daemon is live; it will close this issue when a run next passes its claim.`,
      options: [
        {
          label: "release the claim",
          detail: `If the holder is gone, drop the claim from its host: \`${release}\`${where}.`,
        },
        {
          label: "acknowledge and wait",
          detail: "If the holder is working, no action is needed — the issue closes itself when a run next passes its claim.",
        },
      ],
      recommendation: "release the claim",
    },
    {
      issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo),
      ledgerPath: ctx.ledgerPath,
      runId: ctx.runId,
    },
  );
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: info.taskId,
    step: CLAIM_STALL_ESCALATED_STEP,
    ref: info.ref,
    holder: info.holder,
    claim_age_ms: info.claimAgeMs,
    bound_ms: info.boundMs,
    bound_source: info.boundSource,
    samples: info.samples,
    refused_ticks: info.refusedTicks,
    release_command: release,
    issue_url: issueUrl,
    delivered: issueUrl !== null,
  });
}

/** W1-T14600: the ledger marker of the page for a managed-target job the core daemon deferred past its bound. */
export const TARGET_JOB_STALL_ESCALATED_STEP = "target_job.stall_escalated";

/**
 * W1-T14600: the page for a managed-target job the core daemon kept deferring for capacity (2026-11-23: WRECK-T1 waited
 * past three hours, and nothing alerted). DEDUP IS PER ORIGIN, on the job's own progress: if the newest
 * `target_job.stall_escalated` row for this origin postdates its newest `console.kick_dispatched` or `target_job.ended`
 * row, the stall was already reported, by this process or an earlier one. The marker is written whether or not delivery
 * succeeded (`escalateStarvation`'s discipline). The issue is closed by hand once the job ran.
 */
export async function escalateTargetJobStalled(
  info: TargetJobStallInfo,
  ctx: ClaimStallCtx,
): Promise<void> {
  const rows = await readLedgerUnionRecords(dirname(ctx.ledgerPath),
    { step: [TARGET_JOB_STALL_ESCALATED_STEP, "console.kick_dispatched", "target_job.ended"] });
  let lastEscalatedIdx = -1;
  let lastProgressIdx = -1;
  rows.forEach((row, i) => {
    if (row.origin !== info.origin) return;
    if (row.step === TARGET_JOB_STALL_ESCALATED_STEP) lastEscalatedIdx = i;
    else lastProgressIdx = i;
  });
  if (lastEscalatedIdx !== -1 && lastEscalatedIdx > lastProgressIdx) return;

  const waited = `${Math.round(info.deferredForMs / 60_000)} min`;
  const numbers = `${info.inFlight} core run(s) in flight, lane target ${info.laneTarget ?? "unbounded"}, WIP budget ${info.wipBudget}`;
  const options = [
    {
      label: "acknowledge and wait",
      detail: "The core daemon holds the next free lane for this job and runs it when one frees. Close this issue by hand once it ran.",
    },
    ...(info.reason === "wip budget" ? [{
      label: "free WIP room",
      detail: "The shared WIP budget is full: merging or closing an open pull request gives the job room to start.",
    }] : []),
  ];
  const issueUrl = tryEscalate(
    {
      class: "BLOCKED",
      taskId: info.taskId,
      runId: ctx.runId,
      summary: `${info.taskId} for ${info.repo} has waited ${waited} for a core daemon lane`,
      detail:
        `W1-T14600: the core daemon has deferred the managed-target job ${info.taskId} (repository ${info.repo}, request ` +
        `${info.origin}) for capacity for ${waited}. Reason: ${info.reason}; ${numbers}. A job waiting for a free lane has ` +
        "one reserved for it; one held by the lane target or the WIP budget waits until that reading has room.",
      options,
      recommendation: info.reason === "wip budget" ? "free WIP room" : "acknowledge and wait",
    },
    {
      issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo),
      ledgerPath: ctx.ledgerPath,
      runId: ctx.runId,
    },
  );
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: info.taskId,
    step: TARGET_JOB_STALL_ESCALATED_STEP,
    origin: info.origin,
    repo: info.repo,
    deferred_for_ms: info.deferredForMs,
    reason: info.reason,
    issue_url: issueUrl,
    delivered: issueUrl !== null,
  });
}

/**
 * W1-T13248: the cleared half — closes the issue the newest `dispatch.claim_stall.escalated` row named, unless a later
 * cleared row already did. The referent is the ledger, never a lookup; absent means a silent no-op. CANNOT-OBSERVE
 * MEANS WAIT (W1-T130): a gateway that cannot close, or whose close throws, leaves the issue open and costs one
 * `delivered: false` row.
 */
export async function escalateClaimStallCleared(
  info: ClaimStallClearedInfo,
  ctx: ClaimStallCtx,
): Promise<void> {
  let issueUrl: string | null = null;
  for (const l of await claimStallRows(ctx, [CLAIM_STALL_ESCALATED_STEP, CLAIM_STALL_CLEARED_STEP])) {
    if (l.step === CLAIM_STALL_ESCALATED_STEP) issueUrl = typeof l.issue_url === "string" ? l.issue_url : null;
    else if (l.step === CLAIM_STALL_CLEARED_STEP) issueUrl = null;
  }
  if (!issueUrl) return;
  const comment =
    `W1-T13248: a run${info.runId !== undefined ? ` (${info.runId})` : ""} passed its dispatch claim` +
    `${info.taskId !== undefined ? ` for ${info.taskId}` : ""}, so the fleet is starting work again. Closing automatically; ` +
    `a fresh stall opens its own issue.`;
  const issues = ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo);
  let delivered = false;
  let failure: string | undefined;
  if (!issues.closeWithComment) {
    failure = "issue gateway cannot close issues";
  } else {
    try {
      issues.closeWithComment(issueUrl, comment);
      delivered = true;
    } catch (e) {
      // CANNOT-OBSERVE MEANS WAIT (W1-T130): never rethrown into the daemon loop; the row below carries it as `failure`.
      failure = String((e as Error)?.message ?? e);
    }
  }
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: info.taskId ?? "daemon",
    step: CLAIM_STALL_CLEARED_STEP,
    issue_url: issueUrl,
    delivered,
    ...(failure ? { failure } : {}),
  });
}

/** W1-T14608: the ledger markers of the no-start page — one per open, one per clear. */
const NO_START_ESCALATED_STEP = "dispatch.no_start.escalated";
const NO_START_CLEARED_STEP = "dispatch.no_start.cleared";

/** W1-T16768: the newest start in `starts` (the shared `heldDispatchRunStarts` rows) strictly after `afterMs`, by `ts`: the
 *  issue garden's `newestQueueDispatchStartAfter` test, so the two modules answer one question one way. */
function newestStartAfter(starts: ReadonlySet<Record<string, unknown>>, afterMs: number): Record<string, unknown> | undefined {
  if (!Number.isFinite(afterMs)) return undefined;
  let newest: Record<string, unknown> | undefined;
  let newestAt = afterMs;
  for (const row of starts) {
    const at = typeof row.run_id === "string" && typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
    if (Number.isFinite(at) && at > newestAt) { newest = row; newestAt = at; }
  }
  return newest;
}

/**
 * W1-T14608: the page for a fleet that started no task past its measured pick gap while a lane was free and a task was
 * dispatchable. DEDUP IS ON THE NEWEST STARTED RUN (W1-T13249's rule), never on the `run.start` of a refused run: if the
 * newest escalated row postdates it, the episode was already reported. The marker is written whether or not delivery
 * succeeded.
 */
export async function escalateNoTaskStarted(info: NoTaskStartedInfo, ctx: ClaimStallCtx): Promise<void> {
  const rows = await claimStallRows(ctx, [NO_START_ESCALATED_STEP, NO_START_CLEARED_STEP, "run.start", "dispatch.claim", "daemon.spawn_infra_blocked"]);
  const starts = new Set(heldDispatchRunStarts(rows));
  let lastEscalatedIdx = -1;
  let lastStartIdx = -1;
  rows.forEach((row, i) => {
    if (row.step === NO_START_ESCALATED_STEP) lastEscalatedIdx = i;
    else if (starts.has(row)) lastStartIdx = i;
  });
  if (lastEscalatedIdx !== -1 && lastEscalatedIdx > lastStartIdx) {
    // W1-T16768: a queue dispatch can start AFTER the start the page names yet BEFORE the page's own row (an operator
    // `run-task` during the stall). The issue garden resolves such a page by timestamp, so the catalogue closes it by the
    // same test; the episode is then over, so no new page opens on this call.
    const later = newestStartAfter(starts, Date.parse(String(rows[lastEscalatedIdx]!.last_start_at)));
    if (later === undefined) return;
    closeNoStartPages(openNoStartPages(rows), typeof later.task_id === "string" ? later.task_id : "daemon", undefined, ctx);
    return;
  }

  // W1-T16313: a start followed an open page this process never saw (a restart, or a start the daemon's in-memory
  // clock missed), so close it before the new episode opens its own: at most one no-start page is open.
  const open = openNoStartPages(rows);
  if (open.length > 0) {
    const startedId = rows[lastStartIdx]?.task_id;
    closeNoStartPages(open, typeof startedId === "string" ? startedId : "daemon", undefined, ctx);
  }

  const minutes = (ms: number): string => `${Math.round(ms / 60_000)} min`;
  const bound = info.source === "pick-gap-p90"
    ? `the p90 of the fleet's newest ${info.samples} gaps between started tasks`
    : `the fleet's claim-silence window (${info.samples} measured claim-to-verdict builds; fewer than 8 gaps between started tasks)`;
  const ended = info.endStep ?? "no recorded step";
  const failed = info.failedStarts ?? 0;
  // The reason itself stays in the log: the issue can be public, and the reason names paths of the host.
  const cause = failed === 0 ? "" : ` The worker program could not start in the newest ${failed} round(s) of tries. Each ` +
    "`daemon.spawn_infra_blocked` row holds the reason.";
  const issueUrl = tryEscalate(
    {
      class: "BLOCKED",
      taskId: "daemon",
      runId: ctx.runId,
      summary: `fleet has started no task for ${minutes(info.sinceLastStartMs)} with ${info.freeLanes} free lane(s) and ` +
        `${info.dispatchable} dispatchable task(s); ${failed === 0 ? `the newest tick ended on ${ended}` : "its worker program can't start"}`,
      detail:
        `W1-T14608: the newest task started at ${info.lastStartAt}, ${minutes(info.sinceLastStartMs)} ago, past the bound of ` +
        `${minutes(info.boundMs)} (${info.source}: ${bound}). For ${info.ticksWithoutStart} ticks in a row past that bound, ` +
        `${info.freeLanes} lane(s) were free and ${info.dispatchable} task(s) were dispatchable, and no task started. The newest ` +
        `tick ended on \`${ended}\`.${cause} The ${ctx.repo} daemon is live; it closes this issue when a task next starts.`,
      options: [
        {
          label: "inspect the stalled path",
          detail: `Read the ${ctx.repo} daemon's rows for \`${ended}\` and the branch that writes them: each tick ended there before a task started.`,
        },
        {
          label: "acknowledge and wait",
          detail: "If the stall is expected, no action is needed: the issue closes itself when a task next starts.",
        },
      ],
      recommendation: "inspect the stalled path",
    },
    {
      issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo),
      ledgerPath: ctx.ledgerPath,
      runId: ctx.runId,
    },
  );
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: "daemon",
    step: NO_START_ESCALATED_STEP,
    ticks_without_start: info.ticksWithoutStart,
    since_last_start_ms: info.sinceLastStartMs,
    last_start_at: info.lastStartAt,
    bound_ms: info.boundMs,
    bound_source: info.source,
    samples: info.samples,
    free_lanes: info.freeLanes,
    dispatchable: info.dispatchable,
    failed_starts: failed,
    end_step: info.endStep,
    issue_url: issueUrl,
    delivered: issueUrl !== null,
  });
}

/**
 * W1-T16313: the no-start pages the ledger holds open, oldest first. Pure fold, rows oldest first: each escalated row's
 * `issue_url` stays open until a LATER cleared row with `delivered: true` names it. A cleared row that failed to close
 * leaves its page open, so the next call retries it; an escalated row with no issue (delivery failed) opens nothing.
 */
export function openNoStartPages(rows: ReadonlyArray<Record<string, unknown>>): string[] {
  const open = new Set<string>();
  for (const row of rows) {
    if (typeof row.issue_url !== "string" || row.issue_url === "") continue;
    if (row.step === NO_START_ESCALATED_STEP) open.add(row.issue_url);
    else if (row.step === NO_START_CLEARED_STEP && row.delivered === true) open.delete(row.issue_url);
  }
  return [...open];
}

/**
 * W1-T16313: close each page, one cleared row per URL. A close that fails leaves the issue open and costs one
 * `delivered: false` row for that URL; it is never rethrown into the daemon loop, and the next fold retries it.
 */
function closeNoStartPages(urls: readonly string[], taskId: string, sinceLastStartMs: number | undefined, ctx: ClaimStallCtx): void {
  const comment = `W1-T14608: ${taskId} started, so the fleet is starting tasks again. Closing automatically; ` +
    "a fresh stall opens its own issue.";
  const issues = ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo);
  for (const issueUrl of urls) {
    let delivered = false;
    let failure: string | undefined;
    if (!issues.closeWithComment) {
      failure = "issue gateway cannot close issues";
    } else {
      try {
        issues.closeWithComment(issueUrl, comment);
        delivered = true;
      } catch (e) {
        // Never rethrown into the daemon loop; the row below carries it as `failure`.
        failure = String((e as Error)?.message ?? e);
      }
    }
    appendLedger(ctx.ledgerPath, {
      run_id: ctx.runId,
      task_id: taskId,
      step: NO_START_CLEARED_STEP,
      ...(sinceLastStartMs !== undefined ? { since_last_start_ms: sinceLastStartMs } : {}),
      issue_url: issueUrl,
      delivered,
      ...(failure ? { failure } : {}),
    });
  }
}

/**
 * W1-T14608, W1-T16313: the cleared half. It closes EVERY page the ledger holds open (`openNoStartPages`), whether this
 * process paged it or an earlier daemon run did, and writes one cleared row per URL; with none open it makes no gateway
 * call and writes nothing. A close that fails leaves the issue open and costs one `delivered: false` row.
 */
export async function escalateNoTaskStartedCleared(info: NoTaskStartedClearedInfo, ctx: ClaimStallCtx): Promise<void> {
  const open = openNoStartPages(await claimStallRows(ctx, [NO_START_ESCALATED_STEP, NO_START_CLEARED_STEP]));
  if (open.length === 0) return;
  closeNoStartPages(open, info.taskId, info.sinceLastStartMs, ctx);
}

/**
 * W1-T13255's rows, each carrying its `stage`. `failed` is one failing pass. `recovered` ends a streak that has no
 * issue to close, and its `passes` is a sample for the bound. `escalated` and `cleared` are the issue's open and close.
 */
export const SWEEP_STAGE_FAILED_STEP = "sweep.stage.failed";
export const SWEEP_STAGE_RECOVERED_STEP = "sweep.stage.recovered";
export const SWEEP_STAGE_ESCALATED_STEP = "sweep.stage_failing.escalated";
export const SWEEP_STAGE_CLEARED_STEP = "sweep.stage_failing.cleared";
/** Those four steps as one ledger slice: every rotation and the live file, so a streak outlives a restart. */
export const SWEEP_STAGE_STREAK_SLICE: EscalationTriageSlice = {
  holder: "sweep.stage-failure-streaks",
  steps: [SWEEP_STAGE_FAILED_STEP, SWEEP_STAGE_RECOVERED_STEP, SWEEP_STAGE_ESCALATED_STEP, SWEEP_STAGE_CLEARED_STEP],
};
/** How long a recovered streak goes on teaching the bound. */
export const SWEEP_STAGE_STREAK_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** With fewer recovered streaks than this inside the window, the fallback is the bound. */
export const SWEEP_STAGE_STREAK_MIN_SAMPLES = 5;
/** The bound before a stage has taught one, in consecutive failing passes. A full pass starts about every quarter
 *  of an hour, so the fifth failure in a row comes about an hour after the first. */
export const SWEEP_STAGE_STREAK_FALLBACK_PASSES = 4;

/** One stage's failure streak, as its own rows tell it. */
export interface SweepStageStreakState {
  /** Failing passes since the stage last recovered; 0 when it is not failing. */
  passes: number;
  firstFailureTs?: string;
  lastError?: string;
  /** The issue an `escalated` row opened and no `cleared` row has closed. */
  issueUrl?: string;
  /** Lengths of the streaks that recovered inside the window without a page being tried. */
  recovered: number[];
}

/** Pure: fold one stage's rows, oldest first (the order the ledger union returns them in). */
export function sweepStageStreakState(rows: ReadonlyArray<Record<string, unknown>>, stage: string, nowMs: number): SweepStageStreakState {
  let state: SweepStageStreakState = { passes: 0, recovered: [] };
  let pageTried = false;
  const endStreak = (issueUrl: string | undefined): void => {
    state = { passes: 0, recovered: state.recovered, ...(issueUrl === undefined ? {} : { issueUrl }) };
    pageTried = false;
  };
  for (const row of rows) {
    if (row.stage !== stage) continue;
    if (row.step === SWEEP_STAGE_FAILED_STEP) {
      if (state.passes === 0) state.firstFailureTs = String(row.ts);
      state.passes++;
      state.lastError = String(row.error);
    } else if (row.step === SWEEP_STAGE_ESCALATED_STEP) {
      pageTried = true;
      if (typeof row.issue_url === "string") state.issueUrl = row.issue_url;
    } else if (row.step === SWEEP_STAGE_RECOVERED_STEP) {
      const inWindow = nowMs - Date.parse(String(row.ts)) <= SWEEP_STAGE_STREAK_WINDOW_MS;
      if (!pageTried && inWindow && typeof row.passes === "number") state.recovered.push(row.passes);
      endStreak(state.issueUrl);
    } else if (row.step === SWEEP_STAGE_CLEARED_STEP) {
      endStreak(undefined);
    }
  }
  return state;
}

/** Pure: the streak length a stage must outlast before it pages, and where that length came from. */
export function sweepStageStreakBound(recovered: readonly number[]): { passes: number; basis: "p90" | "fallback"; samples: number } {
  if (recovered.length < SWEEP_STAGE_STREAK_MIN_SAMPLES) {
    return { passes: SWEEP_STAGE_STREAK_FALLBACK_PASSES, basis: "fallback", samples: recovered.length };
  }
  return { passes: quantileOf(recovered, 0.9) as number, basis: "p90", samples: recovered.length };
}

function sweepStageEscalation(
  stage: string, state: SweepStageStreakState, bound: ReturnType<typeof sweepStageStreakBound>, historyRead: boolean, runId: string,
): Escalation {
  const days = SWEEP_STAGE_STREAK_WINDOW_MS / (24 * 60 * 60 * 1000);
  const fallbackWhy = historyRead
    ? `this stage recovered on its own from ${bound.samples} failure streak(s) in the last ${days} days and a learned bound needs ${SWEEP_STAGE_STREAK_MIN_SAMPLES}`
    : "the stage's streak history could not be read, so the count is only the passes this daemon process saw";
  const boundText = bound.basis === "p90"
    ? `the p90 length (${bound.passes} passes) of the ${bound.samples} failure streaks this stage recovered from on its own in the last ${days} days`
    : `the fallback of ${bound.passes} passes (SWEEP_STAGE_STREAK_FALLBACK_PASSES), which applies because ${fallbackWhy}`;
  return {
    // HARD_STOP, not BLOCKED: the triage may move a BLOCKED issue to the fleet-notice digest or answer it by default.
    class: "HARD_STOP",
    taskId: "daemon",
    runId,
    // No count and no error in the title, so a later pass of the same streak never reads as a second incident.
    summary: `sweep stage ${stage} fails on every pass`,
    detail:
      `W1-T13255: the full sweep's ${stage} stage has failed on ${state.passes} passes since ${state.firstFailureTs}, and no ` +
      `pass in that time completed cleanly. Its last error: ${state.lastError}. That outlasts ` +
      `${boundText}. The sweep carries on past a failing stage, so until now the only sign was one ledger row per pass, ` +
      `and the stage's own work is not being done (for escalation_answers: no operator reply on an escalation is applied). ` +
      `This issue closes itself on the stage's next clean pass.`,
    options: [
      {
        label: "read the failures and fix the cause",
        detail:
          `Run \`rmd ledger-grep ${SWEEP_STAGE_FAILED_STEP}\` for the error on each pass, then build or file the fix. ` +
          `Nothing retries differently in the meantime: the stage runs again, and fails again, on every full pass.`,
      },
      {
        label: "acknowledge and wait",
        detail: "If the fix is already merging, no action is needed: the issue closes itself on the stage's next clean pass.",
      },
    ],
    recommendation: "read the failures and fix the cause",
    consequence: `The ${stage} stage keeps failing on every full sweep pass and its work stays undone.`,
  };
}

/** What one full pass saw of a stage: it threw, it completed (`clean`), or it did not run or could not read everything. */
export type SweepStageOutcome = { error: string } | { clean: boolean };

/**
 * W1-T13255 — a sweep stage that fails on every pass. 2026-11-10 to 11-16: the escalation-answers stage threw on every
 * full pass, no operator answer was applied for six days, and the sweep's `catch` wrote one row per pass that nobody
 * read. Built once per daemon start; called once per stage per full pass.
 *
 * THE STREAK IS ITS ROWS. A failing pass appends `failed`; the streak is the `failed` rows since the stage's last
 * `recovered` or `cleared` row, read back through the ledger slice, so a restart loses nothing. Once it is longer than
 * {@link sweepStageStreakBound} it opens ONE issue: a later failing pass finds the open issue on the ledger and stops.
 * An undelivered page writes its row and is tried again on the next failing pass, since a page that never arrives is
 * the defect this exists to end.
 *
 * ONLY A CLEAN PASS ENDS A STREAK. It closes the open issue (`cleared`), or records the streak's length as a sample
 * (`recovered`). A pass that returned without reading everything (`clean: false`) proves neither a failure nor a
 * recovery, and changes nothing. A clean pass after a settled one reads nothing at all.
 *
 * AN UNREADABLE HISTORY NEVER SILENCES IT. The rows this process wrote since the stage's streak last ended stand in
 * for a history that cannot be read, so a stage still pages once this process alone has seen it outlast the fallback,
 * and the issue this process opened is still closed. What an earlier process left waits for a clean pass that can
 * read it. A close that fails costs one `delivered: false` row and is not tried again (W1-T130).
 */
export function createSweepStageWatch(ctx: {
  owner: string;
  repo: string;
  ledgerPath: string;
  runId: string;
  history: (stateDir: string) => Promise<{ ok: boolean; rows: ReadonlyArray<Record<string, unknown>> }>;
  issues?: AsyncIssueGateway;
  clock?: Clock;
}): (stage: string, outcome: SweepStageOutcome) => Promise<void> {
  const clock = ctx.clock ?? systemClock;
  const settled = new Set<string>();
  const ownRows = new Map<string, Array<Record<string, unknown>>>();
  return async (stage, outcome) => {
    const failed = "error" in outcome;
    const own = ownRows.get(stage) ?? [];
    ownRows.set(stage, own);
    // One id per pass: the ledger union drops a byte-identical row as a replay, and two passes can share a millisecond.
    const passId = randomUUID();
    const write = (step: string, extra: Record<string, unknown>): void => {
      const row = { ts: clock.iso(), run_id: ctx.runId, task_id: "daemon", step, stage, pass_id: passId, ...extra };
      appendLedger(ctx.ledgerPath, row);
      own.push(row);
    };
    if (failed) {
      settled.delete(stage);
      write(SWEEP_STAGE_FAILED_STEP, { error: outcome.error });
    } else if (!outcome.clean || settled.has(stage)) {
      return;
    }
    const read = await ctx.history(dirname(ctx.ledgerPath));
    const state = sweepStageStreakState(read.ok ? read.rows : own, stage, clock.now());
    const issues = ctx.issues ?? ghIssueGatewayAsync(ctx.owner, ctx.repo);
    const streak = { first_failure_ts: state.firstFailureTs, passes: state.passes };
    if (failed) {
      const bound = sweepStageStreakBound(state.recovered);
      if (state.issueUrl !== undefined || state.passes <= bound.passes) return;
      const issueUrl = await tryEscalateAsync(sweepStageEscalation(stage, state, bound, read.ok, ctx.runId),
        { issues, ledgerPath: ctx.ledgerPath, runId: ctx.runId });
      write(SWEEP_STAGE_ESCALATED_STEP, {
        ...streak, error: state.lastError, bound_passes: bound.passes, bound_basis: bound.basis, bound_samples: bound.samples,
        history_read: read.ok, issue_url: issueUrl, delivered: issueUrl !== null,
      });
      return;
    }
    if (state.issueUrl !== undefined) {
      let failure: string | undefined;
      if (!issues.closeWithComment) {
        failure = "issue gateway cannot close issues";
      } else {
        try {
          await issues.closeWithComment(state.issueUrl,
            `W1-T13255: the ${stage} stage completed a clean pass, so its failure streak has ended. Closing automatically; ` +
            `a later streak that outlasts its bound opens its own issue.`);
        } catch (e) {
          // CANNOT-OBSERVE MEANS WAIT (W1-T130): never rethrown into the sweep; the row below carries the failure.
          failure = String((e as Error)?.message ?? e);
        }
      }
      write(SWEEP_STAGE_CLEARED_STEP, { ...streak, issue_url: state.issueUrl, delivered: failure === undefined, ...(failure ? { failure } : {}) });
    } else if (state.passes > 0) {
      write(SWEEP_STAGE_RECOVERED_STEP, streak);
    }
    own.length = 0;
    if (read.ok) settled.add(stage);
  };
}

/** The step `inbox-replay.ts` exports as `REPLAY_ESCALATED_STEP`, spelled here so this module does not load the inbox. */
const REPLAY_ESCALATED_STEP = "inbox.replay_escalated";

/**
 * W1-T9041 — a band-replay proposal no re-draft could clear. The replay (inbox-replay.ts) re-drafts a not-ready
 * proposal once per change in its lint or guidance; a re-draft under today's lint and guidance that still fails is
 * one nothing automatic will move, so it is named here with its violations grouped by check.
 *
 * DEDUP mirrors `escalateCircuitBreak`: this module's own `inbox.replay_escalated` row, keyed by proposal and
 * violation set, is written whether or not delivery succeeds, so a failing transport never re-delivers. The replay's
 * store records the set before calling, so a rotated-away row cannot re-arm it either.
 */
export function escalateReplayStranded(
  stranded: ReplayStranded,
  ctx: { owner: string; repo: string; ledgerPath: string; runId: string; issues?: IssueGateway },
): void {
  const already = readLedgerLines(ctx.ledgerPath).some(
    (l) => l.step === REPLAY_ESCALATED_STEP && l.proposal_id === stranded.proposalId && l.violation_key === stranded.violationKey,
  );
  if (already) return;
  const checks = Object.entries(stranded.violations).map(([check, messages]) => `[${check}] ${messages.join("; ")}`);
  const issueUrl = tryEscalate(
    {
      class: "BLOCKED",
      taskId: stranded.proposalId,
      runId: ctx.runId,
      summary: `${stranded.proposalId}: the band replay's re-draft still fails ${stranded.violationKey}`,
      detail:
        `W1-T9041: the W1-T8714 band replay re-drafted ${stranded.proposalId} (${stranded.family}) under today's draft ` +
        `lint and guidance, and the draft still fails ${stranded.sameAsOffered ? "the same checks it was re-offered on" : "the lint"}. ` +
        `The replay re-drafts again only when the lint or its guidance changes, so until then this proposal ` +
        `stays unfiled. Unresolved, by check: ${checks.join(" | ")}`,
      options: [
        {
          label: "reframe it",
          detail: `Give the drafter what it is missing with \`rmd reframe ${stranded.proposalId} --feedback "<text>"\`, which re-drafts it with your feedback.`,
        },
        {
          label: "decline it",
          detail: `If the finding is not worth a task, \`rmd decline ${stranded.proposalId} --reason "<text>"\` closes it and the replay records it superseded.`,
        },
      ],
      recommendation: "reframe it",
    },
    {
      issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo),
      ledgerPath: ctx.ledgerPath,
      runId: ctx.runId,
    },
  );
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: stranded.proposalId,
    step: REPLAY_ESCALATED_STEP,
    proposal_id: stranded.proposalId,
    family: stranded.family,
    violations: stranded.violations,
    violation_key: stranded.violationKey,
    same_as_offered: stranded.sameAsOffered,
    issue_url: issueUrl,
    delivered: issueUrl !== null,
  });
}

/** W1-T14611: the ledger markers of the unresolved-instance SRE lane page — one per open, one per clear. */
export const SRE_LANE_UNRESOLVED_ESCALATED_STEP = "sre_lane.unresolved_escalated";
export const SRE_LANE_UNRESOLVED_CLEARED_STEP = "sre_lane.unresolved_cleared";

/** W1-T18634: the open and cleared markers of the pages {@link claimStallRows} serves: a few rows a week. */
const PAGE_MARKER_STEPS: readonly string[] = [CLAIM_STALL_ESCALATED_STEP, CLAIM_STALL_CLEARED_STEP, NO_START_ESCALATED_STEP,
  NO_START_CLEARED_STEP, SRE_LANE_UNRESOLVED_ESCALATED_STEP, SRE_LANE_UNRESOLVED_CLEARED_STEP];

export interface SreLaneUnresolvedInfo {
  primary: string;
  stateRoot: string;
  registry: string;
  reason: string;
}

/** The issue URL a delivered page for this state root (and primary, when given) left open, or null. */
async function openSreLaneUnresolvedIssue(ctx: ClaimStallCtx, stateRoot: string, primary?: string): Promise<string | null> {
  let issueUrl: string | null = null;
  for (const l of await claimStallRows(ctx, [SRE_LANE_UNRESOLVED_ESCALATED_STEP, SRE_LANE_UNRESOLVED_CLEARED_STEP])) {
    if (l.state_root !== stateRoot) continue;
    if (l.step === SRE_LANE_UNRESOLVED_CLEARED_STEP) issueUrl = null;
    else if (primary === undefined || l.primary === primary) issueUrl = typeof l.issue_url === "string" ? l.issue_url : null;
  }
  return issueUrl;
}

/**
 * W1-T14611: the page for a primary daemon whose SRE lane is off because it could not find its instance. Dedup is on
 * the primary instance name and the state root: a delivered page that no later clear closed is not opened again.
 * The marker is written whether or not delivery succeeded (`escalateStarvation`'s discipline).
 */
export async function escalateSreLaneUnresolved(
  info: SreLaneUnresolvedInfo,
  ctx: ClaimStallCtx,
  /** W1-T15431: asked once the read is done; false means an exiting daemon handed the page to its successor. */
  mayWrite: () => boolean = () => true,
): Promise<void> {
  if (await openSreLaneUnresolvedIssue(ctx, info.stateRoot, info.primary) !== null) return;
  if (!mayWrite()) return;
  const issueUrl = tryEscalate(
    {
      class: "BLOCKED",
      taskId: "daemon",
      runId: ctx.runId,
      summary: `The SRE lane is off on the primary daemon: it could not find its instance (${info.reason}). ` +
        `Recycle it with --instance ${info.primary} or set RMD_INSTANCE_NAME.`,
      detail:
        `W1-T14611: the daemon on state root ${info.stateRoot} started with its SRE lane off. It read the registry ` +
        `${info.registry}, whose live primary instance is '${info.primary}', but could not find its own instance: ` +
        `${info.reason}. The daemon is live; it will close this issue when the SRE lane next starts on this state root.`,
      options: [
        {
          label: "name the instance",
          detail: `Recycle the daemon with \`deploy/recycle-container.sh --instance ${info.primary}\`, or launch it with RMD_INSTANCE_NAME=${info.primary}.`,
        },
        {
          label: "acknowledge and wait",
          detail: "If this daemon is not the primary instance, no action is needed; the issue closes when the lane next starts here.",
        },
      ],
      recommendation: "name the instance",
      consequence: "While the lane is off, the SRE governor cannot page a fleet stall.",
    },
    {
      issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo),
      ledgerPath: ctx.ledgerPath,
      runId: ctx.runId,
    },
  );
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: "daemon",
    step: SRE_LANE_UNRESOLVED_ESCALATED_STEP,
    primary: info.primary,
    state_root: info.stateRoot,
    registry: info.registry,
    reason: info.reason,
    issue_url: issueUrl,
    delivered: issueUrl !== null,
  });
}

/**
 * W1-T14611: the cleared half — closes the issue the newest delivered page for this state root opened, unless a later
 * cleared row already did. Absent means a silent no-op. CANNOT-OBSERVE MEANS WAIT (W1-T130), as the other clears.
 */
export async function escalateSreLaneUnresolvedCleared(
  info: { stateRoot: string; instance: string | null },
  ctx: ClaimStallCtx,
  /** W1-T15431: asked once the read is done; false means an exiting daemon handed the page to its successor. */
  mayWrite: () => boolean = () => true,
): Promise<void> {
  const issueUrl = await openSreLaneUnresolvedIssue(ctx, info.stateRoot);
  if (issueUrl === null) return;
  if (!mayWrite()) return;
  const comment = `W1-T14611: the SRE lane started on state root ${info.stateRoot}` +
    `${info.instance !== null ? ` as instance '${info.instance}'` : ""}. Closing automatically.`;
  const issues = ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo);
  let delivered = false;
  let failure: string | undefined;
  if (!issues.closeWithComment) {
    failure = "issue gateway cannot close issues";
  } else {
    try {
      issues.closeWithComment(issueUrl, comment);
      delivered = true;
    } catch (e) {
      // CANNOT-OBSERVE MEANS WAIT (W1-T130): never rethrown into the daemon loop; the row below carries it as `failure`.
      failure = String((e as Error)?.message ?? e);
    }
  }
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId,
    task_id: "daemon",
    step: SRE_LANE_UNRESOLVED_CLEARED_STEP,
    state_root: info.stateRoot,
    instance: info.instance,
    issue_url: issueUrl,
    delivered,
    ...(failure ? { failure } : {}),
  });
}

/** W1-T18384: the ledger markers of the closed-dependency notice. The newest one without a `failure` is its state. */
export const CLOSED_DEPENDENCY_ESCALATED_STEP = "dispatch.closed_dependency.escalated";
export const CLOSED_DEPENDENCY_UPDATED_STEP = "dispatch.closed_dependency.updated";
export const CLOSED_DEPENDENCY_CLEARED_STEP = "dispatch.closed_dependency.cleared";
/** BACKSTOP: the wait before a failed read or write of the notice is tried again, so an outage costs one row an hour. */
export const CLOSED_DEPENDENCY_RETRY_MS = 60 * 60_000;

/** A queued task, and the closed task it waits on whose own pull request never merged. */
export interface ClosedDependencyPair {
  waiting: string;
  closed: string;
}

/** W1-T18384: the pairs one whole selection pass found, read from its filter tallies. A retired dependency holds nothing. */
export function closedDependencyPairs(plan: Plan, declined: Pick<Record<DispatchFilterReason, readonly string[]>,
  "unmet-deps" | "status-done-without-credit">): ClosedDependencyPair[] {
  const closed = new Set(declined["status-done-without-credit"].filter((id) => plan.byId.get(id)?.retirement === undefined));
  return declined["unmet-deps"].flatMap((waiting) => {
    const task = plan.byId.get(waiting);
    return task?.status !== "queued" ? [] : task.depends_on.filter((id) => closed.has(id)).map((id) => ({ waiting, closed: id }));
  });
}

export interface ClosedDependencyPass {
  pairs: readonly ClosedDependencyPair[];
  /** True for a task this pass could not judge: its merge credit or its catalog was not read. */
  unread: (taskId: string) => boolean;
}

export interface ClosedDependencyNoticePorts {
  /** Every row of the notice's own steps, archives included; a throw is a history that could not be read. */
  readHistory: () => Promise<ReadonlyArray<Record<string, unknown>>>;
  issues?: AsyncIssueGateway;
}

/** The pairs as the notice lists them: one line each, in an order the selector's own order cannot change. */
const pairLines = (pairs: readonly ClosedDependencyPair[]): string[] =>
  [...new Set(pairs.map(({ waiting, closed }) => `- ${waiting} waits on ${closed}`))].sort();

function closedDependencyEscalation(pairs: readonly ClosedDependencyPair[], runId: string): Escalation {
  const remove = "remove the dependency, if the work is on main";
  return {
    class: "BLOCKED", taskId: "daemon", runId,
    // No count and no id: the title is what finds an open issue again when its ledger row was lost.
    summary: "Queued tasks wait on closed tasks that never merged",
    detail: "Each queued task below waits on a task whose record is closed, but GitHub shows no merged pull request of that " +
      `closed task's own. Such a dependency never counts as met, so the queued task cannot start.\n\n${pairLines(pairs).join("\n")}\n\n` +
      "This list is kept up to date. The issue closes itself when no queued task waits on such a task (W1-T18384).",
    options: [
      { label: remove, detail: "Take the closed task out of `depends_on` in the waiting task's record. The waiting task can then start." },
      { label: "withdraw the waiting task", detail: "If the waiting task is no longer needed, retire its record as withdrawn." },
    ],
    recommendation: remove,
    consequence: "The queued tasks listed here never start.",
  };
}

/**
 * W1-T18384: one open issue for the instance while a queued task waits on a closed task that never merged. Like the
 * starved-queue notice it names task ids only and files where the instance's escalations go. State is the ledger's, so
 * a restarted daemon writes nothing for a list it already reported.
 *
 * INVARIANT unread-is-not-gone: a pair with an unread task is never added, and never dropped once listed.
 */
export function createClosedDependencyNotice(
  ctx: { repository: string; ledgerPath: string; clock?: Pick<Clock, "now"> },
  ports: ClosedDependencyNoticePorts,
) {
  const [owner, repo] = ctx.repository.split("/") as [string, string];
  const now = () => (ctx.clock ?? systemClock).now();
  /** What the open notice lists; empty while none is open. */
  let listed: readonly ClosedDependencyPair[] = [];
  let issueUrl: string | null = null;
  let loaded = false;
  let retryAt = -Infinity;
  let working: Promise<void> | undefined;

  const load = async (): Promise<void> => {
    for (const row of await ports.readHistory()) {
      if (row.repository !== ctx.repository || !Array.isArray(row.pairs)) continue;
      if (typeof row.failure === "string") {
        retryAt = Number(row.at_ms) + CLOSED_DEPENDENCY_RETRY_MS;
        continue;
      }
      listed = row.pairs as ClosedDependencyPair[];
      issueUrl = typeof row.issue_url === "string" ? row.issue_url : null;
      retryAt = -Infinity;
    }
    loaded = true;
  };

  /** Brings the issue to `next` and returns the issue it left. A throw is a delivery that failed. */
  const deliver = async (next: readonly ClosedDependencyPair[], runId: string): Promise<{ url: string | null; unfiled?: string }> => {
    const issues = ports.issues ?? ghIssueGatewayAsync(owner, repo);
    if (next.length === 0) {
      if (issueUrl !== null) {
        if (!issues.closeWithComment) throw new Error("issue gateway cannot close issues");
        await issues.closeWithComment(issueUrl, "No queued task waits on a closed task that never merged. Closing automatically (W1-T18384).");
      }
      return { url: issueUrl };
    }
    const notice = closedDependencyEscalation(next, runId);
    if (issueUrl !== null) {
      const url = issueUrl;
      if (!issues.listOpen || (await issues.listOpen(NEEDS_HUMAN_LABEL)).some((issue) => issue.url === url)) {
        if (!issues.editBody) throw new Error("issue gateway cannot edit issues");
        await issues.editBody(url, renderIssueBody(notice));
        return { url };
      }
      // A person closed it. A shorter list tells them nothing new; a new pair is raised again below.
      const known = pairLines(listed);
      if (pairLines(next).every((line) => known.includes(line))) return { url };
    }
    const unfiled = issueGatewayUnfiled(issues);
    // No judge worker and no archive read for a class tier: shadow triage delivers whatever they answer.
    const url = await tryEscalateAsync(notice, { issues, ledgerPath: ctx.ledgerPath, runId,
      triage: { mode: "shadow", judge: undefined, evidence: () => ({ classTier: undefined }) } });
    if (url === null && unfiled === undefined) throw new Error("issue delivery failed");
    return { url, ...(unfiled === undefined ? {} : { unfiled }) };
  };

  const reconcile = async (pass: ClosedDependencyPass): Promise<void> => {
    const at = now();
    if (at < retryAt) return;
    if (!loaded) {
      try { await load(); }
      catch (error) { retryAt = at + CLOSED_DEPENDENCY_RETRY_MS; throw error; }
      if (at < retryAt) return;
    }
    const unread = ({ waiting, closed }: ClosedDependencyPair): boolean => pass.unread(waiting) || pass.unread(closed);
    const next = [...pass.pairs.filter((pair) => !unread(pair)), ...listed.filter(unread)];
    if (pairLines(next).join() === pairLines(listed).join()) return;
    const runId = `DAEMON-closed-dependency-${at}`;
    const step = next.length === 0 ? CLOSED_DEPENDENCY_CLEARED_STEP
      : listed.length === 0 ? CLOSED_DEPENDENCY_ESCALATED_STEP : CLOSED_DEPENDENCY_UPDATED_STEP;
    const row = { run_id: runId, task_id: "daemon", repository: ctx.repository, step, at_ms: at, pairs: next };
    try {
      const { url, unfiled } = await deliver(next, runId);
      appendLedger(ctx.ledgerPath, { ...row, issue_url: url, delivered: url !== null, ...(unfiled === undefined ? {} : { unfiled }) });
      listed = next;
      issueUrl = next.length === 0 ? null : url;
    } catch (error) {
      // CANNOT-OBSERVE MEANS WAIT (W1-T130): the notice stays as it was, and the row says why.
      retryAt = at + CLOSED_DEPENDENCY_RETRY_MS;
      appendLedger(ctx.ledgerPath, { ...row, issue_url: issueUrl, delivered: false, failure: String((error as Error)?.message ?? error) });
    }
  };

  return {
    /** Brings the notice in line with one whole pass. A pass that ends while the last is still being written is skipped. */
    observe: (pass: ClosedDependencyPass): Promise<void> | undefined =>
      working ? undefined : working = reconcile(pass).finally(() => { working = undefined; }),
    /** The write under way, if any. It never rejects. */
    settled: (): Promise<void> | undefined => working?.catch(() => { /* deliberate: observe's caller reports the failure */ }),
  };
}
