/**
 * #10470 (2026-10-09): a REST update-branch merged main into a PR at 21:15:15Z and no ledger row
 * said which path asked for it. Three writers call the endpoint — run-task's fix rung, the sweep's
 * refresh paths and the arm/direct-merge preflight — and only some of their callers ledgered after.
 * Every writer now writes this one `branch.update_requested` row itself, naming the caller (`via`),
 * the PR, the head it expected and what GitHub answered.
 */
import { existsSync } from "node:fs";

import { configPath, loadConfig } from "./config.js";
import { appendLedger } from "./ledger.js";
import { ledgerPathFor } from "./ledger-path.js";
import { liveReviewHeadHolds, type ReviewHeadHoldRecord } from "./review.js";

export const BRANCH_UPDATE_STEP = "branch.update_requested";

export interface BranchUpdateFields {
  repo: string;
  prNumber: number;
  /** Which path asked: the row's whole point. */
  via: string;
  expectedHeadSha?: string;
  outcome: string;
  error?: string;
  /** W1-T17999: what became of a standing auto-merge arm before the head changed. */
  arm?: string;
}

export type BranchUpdateRecorder = (row: Record<string, unknown>) => void;

function recordToLiveLedger(row: Record<string, unknown>): void {
  try {
    appendLedger(ledgerPathFor(loadConfig()), { run_id: "branch-update", task_id: "SWEEP", ...row, step: BRANCH_UPDATE_STEP });
  } catch (error) {
    console.warn(`branch-update: the ${BRANCH_UPDATE_STEP} row could not be written: ${String((error as Error)?.message ?? error)}`);
  }
}

export function recordBranchUpdate(fields: BranchUpdateFields, record: BranchUpdateRecorder = recordToLiveLedger): void {
  record({
    step: BRANCH_UPDATE_STEP, repo: fields.repo, pr_number: fields.prNumber, via: fields.via,
    ...(fields.expectedHeadSha ? { expected_head_sha: fields.expectedHeadSha } : {}),
    outcome: fields.outcome, ...(fields.error ? { error: fields.error.split("\n")[0] } : {}),
    ...(fields.arm ? { arm: fields.arm } : {}),
  });
}

/**
 * W1-T15389 — A HEAD WRITE WAITS WHILE A LIVE REVIEW HOLDS THAT HEAD. A review's verdict is bound to the head it read
 * (reviewInputDigest), so any push or update-branch that replaces that head while the review runs voids it ("review
 * input changed"). Writers were fenced one caller at a time (W1-T14741, W1-T15005, W1-T14947); this fences the two
 * write LEAVES once, against the positive liveness record W1-T15111 writes for every hold (liveReviewHeadHolds).
 *
 * No time bound decides anything: a released or dead holder never defers a write (W1-T15111 liveness-is-positive).
 * An unreadable record directory is not "no review" (T13): the write waits a pass, with that reason on its row.
 */
export const HEAD_WRITE_DEFERRED_STEP = "head_write.deferred_review_in_flight";
export const HEAD_WRITE_OVER_LIVE_REVIEW_STEP = "head_write.over_live_review";
/** An operator's override: `RMD_OVER_LIVE_REVIEW=<reason>` writes anyway and ledgers the reason. The fleet never sets it. */
export const OVER_LIVE_REVIEW_ENV = "RMD_OVER_LIVE_REVIEW";
export const HEAD_RECORDS_UNREADABLE = "review-head records unreadable";

/** What a write would replace: the exact head sha when the writer knows it, else the PR (the arm preflight). */
export type HeadWriteTarget = { headSha: string } | { owner: string; repo: string; prNumber: number };

export interface HeadWriteHoldOpts {
  /** Which writer asked, for the row. */
  via: string;
  ledgerPath?: string;
  record?: BranchUpdateRecorder;
  holds?: (ledgerPath: string) => ReviewHeadHoldRecord[];
  env?: NodeJS.ProcessEnv;
  /** Fields the row carries beside the holder (repo, pr_number, ref). */
  fields?: Record<string, unknown>;
  /** W1-T16615: the run ids of the review that is itself asking for this write, after posting its verdict. A hold
   *  carrying one of them is that review's own, so it never makes its own post-verdict write wait. */
  ownReviewRunIds?: readonly string[];
}

/** A write is held when a live review holds the head it would replace: the holder, or the unreadable reason. */
export type HeadWriteHold = { holder: ReviewHeadHoldRecord } | { unreadable: string };

export function headWriteHoldMessage(hold: HeadWriteHold): string {
  return "holder" in hold
    ? `a live review (pid ${hold.holder.holder.pid}, run ${hold.holder.run_id}) holds head ${hold.holder.head_sha} of ${hold.holder.pr_url}; the write waits for its verdict`
    : `${HEAD_RECORDS_UNREADABLE} (${hold.unreadable}); the write waits a pass rather than read that as no review`;
}

const prUrlKey = (url: string) => url.toLowerCase().replace(/\/+$/, "");

function matchesTarget(record: ReviewHeadHoldRecord, target: HeadWriteTarget): boolean {
  if ("headSha" in target) return record.head_sha === target.headSha;
  return prUrlKey(record.pr_url) === prUrlKey(`https://github.com/${target.owner}/${target.repo}/pull/${target.prNumber}`);
}

function writeHeadWriteRow(row: Record<string, unknown>, ledgerPath: string, record?: BranchUpdateRecorder): void {
  if (record) {
    record(row);
    return;
  }
  try {
    appendLedger(ledgerPath, { run_id: "head-write", task_id: "SWEEP", ...row, step: String(row.step) });
  } catch (error) {
    console.warn(`branch-update: the ${String(row.step)} row could not be written: ${String((error as Error)?.message ?? error)}`);
  }
}

/** The live holds a write must look at; the listing is a local directory read, never a remote one (no-hold-no-wait). */
export function liveHeadHolds(opts: Pick<HeadWriteHoldOpts, "ledgerPath" | "holds"> = {}): { ledgerPath: string; holds: ReviewHeadHoldRecord[] } | { ledgerPath: string; unreadable: string } {
  let ledgerPath = opts.ledgerPath ?? "";
  try {
    if (opts.ledgerPath === undefined) {
      // No instance config means no instance root, so no review of this install wrote a hold record anywhere; reading the
      // config here must not CREATE one (loadConfig would, and resolve a `claude` binary to do it).
      if (!existsSync(configPath())) return { ledgerPath, holds: [] };
      ledgerPath = ledgerPathFor(loadConfig());
    }
    return { ledgerPath, holds: (opts.holds ?? liveReviewHeadHolds)(ledgerPath) };
  } catch (error) {
    return { ledgerPath, unreadable: String((error as Error)?.message ?? error).split("\n")[0] };
  }
}

/**
 * Decide one write against the live holds already listed: undefined to write as today, else the hold to wait on. Writes
 * the deferral row, or the override row when the operator set {@link OVER_LIVE_REVIEW_ENV} (then it returns undefined).
 */
export function decideHeadWrite(
  listed: ReturnType<typeof liveHeadHolds>,
  target: HeadWriteTarget,
  opts: HeadWriteHoldOpts,
): HeadWriteHold | undefined {
  let hold: HeadWriteHold | undefined;
  if ("unreadable" in listed) hold = { unreadable: listed.unreadable };
  else {
    const own = new Set(opts.ownReviewRunIds ?? []);
    const holder = listed.holds.find((record) => matchesTarget(record, target) && !own.has(record.run_id));
    if (holder) hold = { holder };
  }
  if (!hold) return undefined;
  const base = {
    via: opts.via, ...opts.fields,
    ...("holder" in hold
      ? { holder_pid: hold.holder.holder.pid, holder_run_id: hold.holder.run_id, head_sha: hold.holder.head_sha, pr_url: hold.holder.pr_url }
      : { reason: HEAD_RECORDS_UNREADABLE, error: hold.unreadable }),
  };
  const override = (opts.env ?? process.env)[OVER_LIVE_REVIEW_ENV]?.trim();
  if (override) {
    writeHeadWriteRow({ step: HEAD_WRITE_OVER_LIVE_REVIEW_STEP, ...base, override_reason: override }, listed.ledgerPath, opts.record);
    return undefined;
  }
  writeHeadWriteRow({ step: HEAD_WRITE_DEFERRED_STEP, ...base }, listed.ledgerPath, opts.record);
  return hold;
}

/** {@link liveHeadHolds} then {@link decideHeadWrite}, for a writer that knows its target before it reads anything. */
export function headWriteHeldByReview(target: HeadWriteTarget, opts: HeadWriteHoldOpts): HeadWriteHold | undefined {
  return decideHeadWrite(liveHeadHolds(opts), target, opts);
}

/** W1-T16615: the run ids a posting review holds its head under: its own run, and the sweep attempt the daemon holds for it. */
export function reviewOwnRunIds(runId: string, reviewAttemptId?: string): string[] {
  return reviewAttemptId === undefined || reviewAttemptId === runId ? [runId] : [runId, reviewAttemptId];
}
