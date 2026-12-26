/**
 * W1-T17941: what the sweep does about an open pull request whose own task is on hold (`dispatch_hold`).
 *
 * A held task's pull request is never merged (W1-T14902), so a review of it is a review slot spent on nothing: #23332 was
 * reviewed five times on one head in nine hours, each time once the finished run's claim went silent. Here the hold is read
 * before a review starts. While it is set no review is admitted and the pull request carries one comment that says so; once
 * it is lifted the next pass admits the review, whatever claim the finished run left.
 *
 * INVARIANT an-unread-hold-holds: this module adds a message and a wait. It never clears, skips or weakens a hold: a
 * reading of `unread` changes nothing here, and the review's publisher and the arm still read the hold themselves.
 *
 * COST: a clear reading is taken once per head. Only a hold that is set, or a pass that was held, is read again on a later
 * pass. The reads of one pass start together, so they share one read of the ops catalog.
 */
import { readPullRequestTaskHold } from "./arm-auto-merge.js";
import { systemClock } from "./clock.js";
import type { loadConfig } from "./config.js";
import { ghTextAsync } from "./github-transport.js";
import { reviewLedgerKeyFor, reviewRowNamesPr } from "./review.js";
import { isUnreadHoldRefusal, pullRequestOfUrl, type PullRowRead, type TaskHoldReading } from "./task-dispatch-hold.js";

type Row = Record<string, unknown>;
type Log = (step: string, extra?: Row) => void;
/** The fields of the sweep's open pull request view that a hold is read from, named here so this module does not import sweep.ts. */
interface HoldPr {
  prNumber: number;
  prUrl: string;
  headSha: string;
  taskId?: string;
  body?: string;
  headRefName?: string;
  isDraft?: boolean;
  checksState: string;
  reviewState: string;
  reviewPendingOwnerRunId?: string;
  reviewPendingStatusRunId?: string;
}
type HeldPr = Pick<HoldPr, "prUrl" | "prNumber" | "headSha">;
/** What the pass lends the hold reads: the two effects, its dry-run switch and its ledger. */
interface HoldReadPass {
  taskHoldWatch?: TaskHoldWatch;
  dryRun?: boolean;
  log?: Log;
}

/** The two effects, wired by the sweep's host; absent, no hold is read and every head is admitted as before. */
export interface TaskHoldWatch {
  read(pr: HoldPr): Promise<TaskHoldReading>;
  /** Tells the pull request's author: `held` posts the one comment, `lifted` closes it. */
  tell(pr: HeldPr, taskId: string, state: "held" | "lifted"): Promise<void>;
}

interface TaskHoldCheck {
  headSha: string;
  startedAtMs: number;
  running: boolean;
  reading?: TaskHoldReading;
  readAtMs?: number;
}

/** Each open pull request's newest hold reading, by URL. A hold is the task's, so a new head keeps a `held` or `clear` reading. */
const taskHolds = new Map<string, TaskHoldCheck>();
export function resetTaskHolds(): void { taskHolds.clear(); }
/** Drop the reading of a pull request that no longer builds a task: its hold is not read again, so a stored `held` would stand for ever. */
export function forgetTaskHold(prUrl: string): void { taskHolds.delete(prUrl); }

/** BACKSTOP, bound kind: calibrated — how long a head's first reading may hold its review, as ELIGIBILITY_REFRESH_HOLD_MS
 *  bounds the refresh ask beside it: the wait only saves a slot, since the review's publisher reads the hold again. */
export const TASK_HOLD_READ_WAIT_MS = 5 * 60_000;
export const TASK_HOLD_SET_REASON = "its task is on hold (dispatch_hold), so no review starts until the hold is lifted";
export const TASK_HOLD_READING_REASON = "its task's hold is being read for this head";
export const TASK_HOLD_COMMENT_STEP = "sweep.task_hold_comment";

/** Why no review is admitted for this pull request now, or undefined. */
export function taskHoldWait(pr: Pick<HoldPr, "prUrl" | "headSha">): string | undefined {
  const check = taskHolds.get(pr.prUrl);
  if (check === undefined) return undefined;
  if (check.reading?.outcome === "held") return TASK_HOLD_SET_REASON;
  return check.reading === undefined && check.running && check.headSha === pr.headSha &&
    systemClock.now() - check.startedAtMs < TASK_HOLD_READ_WAIT_MS ? TASK_HOLD_READING_REASON : undefined;
}

/** The head's newest review row when it says a pass was saved as pending for a hold that was SET, else undefined. */
function setHoldRow(pr: Pick<HoldPr, "taskId" | "prNumber" | "prUrl" | "headSha">, lines: ReadonlyArray<Row>): Row | undefined {
  const key = reviewLedgerKeyFor(pr.taskId, pr.prNumber);
  const newest = lines.findLast((row) => (row.step === "review.pending_posted" || row.step === "review.dispatch_hold_held") &&
    row.head_sha === pr.headSha && reviewRowNamesPr(row, key, pr.prUrl));
  return newest?.step === "review.dispatch_hold_held" && newest.outcome === "pending" && !isUnreadHoldRefusal(String(newest.reason ?? ""))
    ? newest : undefined;
}

/** Whether this pass reads the hold: a head never read, a hold last read as set or unread, or a pass held since the reading. */
function holdReadDue(pr: HoldPr, lines: ReadonlyArray<Row>): boolean {
  if (pr.taskId === undefined || pr.isDraft === true || pr.checksState === "red" ||
      (pr.reviewState !== "none" && pr.reviewState !== "pending")) return false;
  const check = taskHolds.get(pr.prUrl);
  if (check?.running === true) return false;
  if (check?.reading === undefined || check.headSha !== pr.headSha || check.reading.outcome !== "clear") return true;
  const row = setHoldRow(pr, lines);
  return row !== undefined && !(check.readAtMs! > Date.parse(String(row.ts)));
}

/** Start the hold reads this pass owes, detached, and give one macrotask to a read that needs no I/O. A later pass reads the
 *  rest, so no pass waits for GitHub. A failed read is `unread`, which changes nothing. */
export async function startTaskHoldReads<T extends HoldPr>(prs: readonly T[], deps: HoldReadPass,
  lines: ReadonlyArray<Row>, detach: (work: Promise<void>, pr: T) => void): Promise<void> {
  const watch = deps.taskHoldWatch;
  if (watch === undefined || deps.dryRun === true) return;
  let started = false;
  for (const pr of prs) {
    if (!holdReadDue(pr, lines)) continue;
    const earlier = taskHolds.get(pr.prUrl);
    const check: TaskHoldCheck = { headSha: pr.headSha, startedAtMs: systemClock.now(), running: true,
      // A hold is the task's, not the head's: a new head stands on the last answer while the hold is read again. The review's
      // publisher reads the hold once more, so a hold set in between still stops the verdict.
      ...(earlier?.reading === undefined || earlier.reading.outcome === "unread" ? {} : { reading: earlier.reading, readAtMs: earlier.readAtMs }) };
    taskHolds.set(pr.prUrl, check);
    const heldRow = setHoldRow(pr, lines);
    const told = lines.findLast((row) => row.step === TASK_HOLD_COMMENT_STEP && row.pr_url === pr.prUrl);
    const settle = async (reading: TaskHoldReading): Promise<void> => {
      check.running = false;
      if (reading.outcome === "unread") {
        // A hold last read as set stays set: a failed read is no evidence that it was lifted. A kept `clear` gives way, so the
        // next pass reads this head's hold again.
        if (check.reading?.outcome !== "held") check.reading = reading;
        return;
      }
      check.reading = reading;
      check.readAtMs = systemClock.now();
      const taskId = reading.outcome === "held" ? reading.taskId : String(told?.held_task ?? pr.taskId);
      const state = reading.outcome === "held" ? "held" as const : "lifted" as const;
      const owed = state === "held" ? told?.state !== "held" || told.held_task !== taskId
        : told?.state === "held" || (told === undefined && heldRow !== undefined);
      if (!owed) return;
      const named = { pr_number: pr.prNumber, pr_url: pr.prUrl, head_sha: pr.headSha, held_task: taskId };
      try {
        await watch.tell(pr, taskId, state);
        deps.log?.(TASK_HOLD_COMMENT_STEP, { ...named, state });
      } catch (error) {
        // The wait does not depend on the comment. With no `held` or `lifted` row, a later reading tries again.
        deps.log?.(TASK_HOLD_COMMENT_STEP, { ...named, state: "failed", reason: String((error as Error)?.message ?? error).slice(0, 300) });
      }
    };
    detach(Promise.resolve().then(() => watch.read(pr)).catch((error: unknown): TaskHoldReading =>
      ({ outcome: "unread", taskId: pr.taskId!, reason: String((error as Error)?.message ?? error) })).then(settle), pr);
    started = true;
  }
  if (started) await new Promise<void>((resolve) => { setImmediate(resolve); });
}

/** A pass saved as pending for a hold that was set. While the hold is set, no rule about its finished run's silence frees the
 *  claim. Once a reading newer than that pass says the hold is lifted, the claim is dead at once, so the head is reviewed
 *  again (a kept pass takes its short re-check). The saved pass is never published: main and the contract may have moved. */
export function setHoldRetryView<T extends HoldPr & { reviewPendingHeartbeatFresh?: string }>(pr: T, lines: ReadonlyArray<Row>): T {
  if (pr.reviewState !== "pending") return pr;
  const check = taskHolds.get(pr.prUrl);
  if (check?.reading === undefined || check.reading.outcome === "unread") return pr;
  const row = setHoldRow(pr, lines);
  if (row === undefined) return pr;
  const run = pr.reviewPendingStatusRunId ?? pr.reviewPendingOwnerRunId;
  if (run !== undefined && run !== row.run_id) return pr; // Another run has claimed the head since.
  if (check.reading.outcome === "held") {
    return { ...pr, reviewPendingOwnerDead: undefined, reviewPendingOwnerGone: undefined, reviewPendingOwnerGoneReason: undefined };
  }
  if (!(check.readAtMs! > Date.parse(String(row.ts)))) return pr;
  return { ...pr, reviewPendingOwnerDead: true, reviewPendingOwnerGone: "hold-lifted", reviewPendingHeartbeatFresh: undefined,
    reviewPendingOwnerGoneReason: "its task's hold was lifted after its pass was saved" };
}

export const HELD_TASK_COMMENT_MARKER = "<!-- rmd-held-task:v1 -->";
const LIFTED_TASK_COMMENT_MARKER = "<!-- rmd-held-task-lifted:v1 -->";
/** The fleet App as the REST issue-comments API spells its author. */
const HELD_TASK_COMMENT_AUTHOR = "remudero-fleet[bot]";

/** Public text: the task id and the field that holds it, never anything else of the task's record. */
export function renderHeldTaskComment(taskId: string, state: "held" | "lifted"): string {
  return state === "held" ? [HELD_TASK_COMMENT_MARKER, `**On hold:** this pull request's task, ${taskId}, has \`dispatch_hold: true\`.`, "",
    "It is not reviewed or merged while that is set. To release it, remove the `dispatch_hold` line in the task's record.",
    "The review then starts on the fleet's next pass.", ""].join("\n")
    : [LIFTED_TASK_COMMENT_MARKER, `The hold on ${taskId} was lifted. This pull request is reviewed as usual.`, ""].join("\n");
}

/** Post the one comment of a hold, or close it once the hold is lifted. The fleet's own marked comment is looked for first,
 *  so a restart or a rotated ledger adds none; a closed one has another marker, so the next hold posts its own. */
export async function tellHeldTask(pr: Pick<HeldPr, "prUrl">, taskId: string, state: "held" | "lifted",
  gh: (args: string[]) => Promise<string> = (args) => ghTextAsync(args)): Promise<void> {
  const target = pullRequestOfUrl(pr.prUrl);
  if (target === undefined) throw new Error(`not a GitHub pull request URL: ${pr.prUrl}`);
  const repo = `repos/${target.owner}/${target.repo}`;
  const pages = JSON.parse(await gh(["api", `${repo}/issues/${target.number}/comments?per_page=100`, "--paginate", "--slurp"])) as unknown[];
  const own = (pages.flat() as Array<{ id?: unknown; body?: unknown; user?: { login?: unknown } | null }>).find((comment) =>
    typeof comment.id === "number" && typeof comment.body === "string" && comment.body.startsWith(HELD_TASK_COMMENT_MARKER) &&
    comment.user?.login === HELD_TASK_COMMENT_AUTHOR);
  const body = renderHeldTaskComment(taskId, state);
  if (own?.body === body || (own === undefined && state === "lifted")) return;
  await gh(own === undefined ? ["api", "--method", "POST", `${repo}/issues/${target.number}/comments`, "-f", `body=${body}`]
    : ["api", "--method", "PATCH", `${repo}/issues/comments/${String(own.id)}`, "-f", `body=${body}`]);
}

/** The live watch. It asks the arm's own reader, which reads the live pull request, so a task line edited since the pass's
 *  view was listed is the one judged. A clear reading is taken once per head, so that is one small read per new head. */
export function taskHoldWatchFor(config: ReturnType<typeof loadConfig>, readRow?: PullRowRead,
  sources?: Parameters<typeof readPullRequestTaskHold>[3]): TaskHoldWatch {
  return {
    read: (pr) => readPullRequestTaskHold(pr.prUrl, () => config, readRow, sources),
    tell: (pr, taskId, state) => tellHeldTask(pr, taskId, state),
  };
}
