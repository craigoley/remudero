/**
 * W1-T18045: the same error on several tasks is the fleet's fault, not theirs, and one notice says so.
 *
 * OBSERVED 2026-12-22: every build sent to one provider threw the same error. The fault was noticed only because it stopped
 * daemons. Once a failed run ends its own lane (W1-T18038), such a fault leaves nothing but failed rows on separate tasks.
 *
 * Each time a run rejects, the daemon reads the failed verdicts of the last hour. When the newest failure's error is on
 * {@link SHARED_FAILURE_TASKS} or more different tasks, it raises one escalation naming the error, the tasks and the commit
 * the daemon ran when the error first appeared. It holds nothing and stops nothing.
 */
import { dirname } from "node:path";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { ghIssueGatewayAsync, tryEscalateAsync, type AsyncIssueGateway } from "./escalate.js";
import { appendLedger, isSpawnInfraBlockedError } from "./ledger.js";
import { ledgerRowsFor } from "./ledger-union.js";

export const SHARED_RUN_FAILURE_STEP = "daemon.shared_run_failure.escalated";
/** PRIMARY CONTROL: this many different tasks with one error make it a shared fault (operator session, 2026-12-23). */
export const SHARED_FAILURE_TASKS = 3;
/** PRIMARY CONTROL: the span those failures must fall in, from the same decision. */
export const SHARED_FAILURE_WINDOW_MS = 60 * 60_000;
/** PRIMARY CONTROL: how far back the first sighting is looked for, and how long one notice stands for its error. */
export const SHARED_FAILURE_EPISODE_MS = 24 * 60 * 60_000;

type Row = Record<string, unknown>;

/** An error's text without what differs between two tasks that hit the same fault: task ids, paths, shas and numbers. The
 *  whole text counts: many different refusals share the first line `Command failed: git push`. */
export function sharedFailureKey(reason: string): string {
  return reason
    .replace(/\b[A-Z][A-Z0-9]*-T\d+\w*/g, "<task>")
    .replace(/(?:\/[\w.@+-]+){2,}/g, "<path>")
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,64}\b/g, "<sha>")
    .replace(/\d+/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
}

interface FailedRun { task: string; reason: string; key: string; atMs: number }

/** The runs that threw and wrote their own failed verdict, oldest first. */
function failedRuns(rows: readonly Row[]): FailedRun[] {
  return rows.flatMap((row) => {
    const atMs = Date.parse(String(row.ts ?? ""));
    if (row.step !== "verdict" || row.verdict !== "failed" || typeof row.stage !== "string" || typeof row.task_id !== "string") return [];
    if (typeof row.reason !== "string" || row.reason === "" || !Number.isFinite(atMs)) return [];
    return [{ task: row.task_id, reason: row.reason, key: sharedFailureKey(row.reason), atMs }];
  }).sort((a, b) => a.atMs - b.atMs);
}

export interface SharedRunFailure { key: string; reason: string; tasks: string[] }

/** Is the error `task` failed on last also on enough other tasks inside the window that ends at `nowMs`? */
export function sharedRunFailure(rows: readonly Row[], task: string, nowMs: number): SharedRunFailure | undefined {
  const recent = failedRuns(rows).filter((run) => run.atMs > nowMs - SHARED_FAILURE_WINDOW_MS);
  const newest = recent.findLast((run) => run.task === task);
  if (newest === undefined) return undefined;
  const tasks = [...new Set(recent.filter((run) => run.key === newest.key).map((run) => run.task))];
  return tasks.length >= SHARED_FAILURE_TASKS ? { key: newest.key, reason: newest.reason, tasks } : undefined;
}

/** When the error first appeared in `rows`, and the commit the daemon had booted on by then. */
export function firstSighting(rows: readonly Row[], key: string): { ts: string; headSha?: string } | undefined {
  const first = failedRuns(rows).find((run) => run.key === key);
  if (first === undefined) return undefined;
  const boot = rows.filter((row) => row.step === "daemon.boot" && typeof row.head_sha === "string" && Date.parse(String(row.ts)) <= first.atMs)
    .sort((a, b) => Date.parse(String(a.ts)) - Date.parse(String(b.ts))).at(-1);
  return { ts: fixedClock(first.atMs).iso(), ...(boot ? { headSha: String(boot.head_sha) } : {}) };
}

/** The first sighting an earlier notice for the same error recorded, so a fault that lasts for days keeps its first commit. */
function noticedSighting(notices: readonly Row[]): { ts: string; headSha: string } | undefined {
  const known = notices.find((row) => typeof row.first_seen === "string" && typeof row.first_head_sha === "string");
  return known && { ts: String(known.first_seen), headSha: String(known.first_head_sha) };
}

export interface SharedRunFailureContext {
  owner: string;
  repo: string;
  ledgerPath: string;
  runId: string;
  issues?: AsyncIssueGateway;
  clock?: Pick<Clock, "now">;
}

async function escalateSharedRunFailure(task: string, ctx: SharedRunFailureContext): Promise<void> {
  const nowMs = (ctx.clock ?? systemClock).now();
  const stateDir = dirname(ctx.ledgerPath);
  const since = (spanMs: number): string => fixedClock(nowMs - spanMs).iso();
  const shared = sharedRunFailure((await ledgerRowsFor(stateDir, { steps: ["verdict"], since: since(SHARED_FAILURE_WINDOW_MS) })).rows, task, nowMs);
  if (shared === undefined) return;
  const { rows } = await ledgerRowsFor(stateDir, { steps: ["verdict", "daemon.boot"], since: since(SHARED_FAILURE_EPISODE_MS) });
  const notices = (await ledgerRowsFor(stateDir, { steps: [SHARED_RUN_FAILURE_STEP], since: since(2 * SHARED_FAILURE_EPISODE_MS) })).rows
    .filter((row) => row.step === "daemon.shared_run_failure.escalated" && row.error_key === shared.key);
  // An undelivered notice is tried again after an hour, never once per failed run.
  if (notices.some((row) => nowMs - Date.parse(String(row.ts)) < (row.delivered === true ? SHARED_FAILURE_EPISODE_MS : SHARED_FAILURE_WINDOW_MS))) return;
  let first = noticedSighting(notices) ?? firstSighting(rows, shared.key);
  // A daemon can run for longer than the span above, so its boot is then looked for in the whole ledger.
  if (first !== undefined && first.headSha === undefined) {
    first = firstSighting([...(await ledgerRowsFor(stateDir, { steps: ["daemon.boot"] })).rows, ...rows], shared.key);
  }
  const commit = first?.headSha ?? "unknown (no daemon boot row is on record before it)";
  const issueUrl = await tryEscalateAsync({
    class: "BLOCKED", taskId: "DAEMON", runId: ctx.runId,
    // Worded from the key, so a later notice for the same error joins the issue that is still open.
    summary: `Several tasks failed on the same error within an hour: ${shared.key.slice(0, 160)}`,
    detail: `Runs of ${shared.tasks.join(", ")} each ended on this error in the last hour, so the cause is likely in the fleet ` +
      `and not in the tasks. It was first seen at ${first?.ts ?? "an unknown time"}, while the daemon ran ` +
      `commit ${commit}. Builds go on: each failed task waits before its next try.\n\nThe error:\n${shared.reason}`,
    options: [
      { label: "find the change that caused it", detail: `Start from the merges just before commit ${commit}, then fix that cause or revert it.` },
      { label: "pause new builds until it is fixed", detail: "`rmd pause` stops new builds, so no further run is spent on this error." },
    ],
    recommendation: "find the change that caused it",
  }, { issues: ctx.issues ?? ghIssueGatewayAsync(ctx.owner, ctx.repo), ledgerPath: ctx.ledgerPath, runId: ctx.runId });
  appendLedger(ctx.ledgerPath, {
    run_id: ctx.runId, task_id: "DAEMON", step: SHARED_RUN_FAILURE_STEP, error_key: shared.key, tasks: shared.tasks,
    first_seen: first?.ts ?? null, first_head_sha: first?.headSha ?? null, issue_url: issueUrl, delivered: issueUrl !== null,
  });
}

export interface SharedRunFailureWatch {
  /** Starts `run` and hands its promise back unchanged. If the run rejects, checks for a shared fault beside it. */
  watch<T>(task: string, run: () => Promise<T>): Promise<T>;
  /** Settles when every check started so far has ended. */
  settled(): Promise<void>;
}

/** The daemon's watch over its runs. Checks run one at a time, so two lanes that fail together raise one notice. */
export function createSharedRunFailureWatch(ctx: SharedRunFailureContext): SharedRunFailureWatch {
  let checks = Promise.resolve();
  const check = (task: string, error: unknown): void => {
    // A blocked toolchain already stops every lane's builds and has its own notice.
    if (isSpawnInfraBlockedError(error)) return;
    checks = checks.then(() => escalateSharedRunFailure(task, ctx)).catch((reason: unknown) => {
      // Recorded and not thrown: the notice is extra, so a check that fails must never end a lane.
      appendLedger(ctx.ledgerPath, { run_id: ctx.runId, task_id: "DAEMON", step: "daemon.shared_run_failure.check_failed",
        task, error: String((reason as Error | undefined)?.message ?? reason) });
    });
  };
  return {
    watch: (task, start) => {
      const run = start();
      void run.catch((error: unknown) => {
        // The run's own caller still gets this error; here it only starts a check.
        check(task, error);
      });
      return run;
    },
    settled: () => checks,
  };
}
