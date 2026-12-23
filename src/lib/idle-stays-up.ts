import { readFileSync, rmSync } from "node:fs";
import type { Clock } from "./clock.js";
import { ghIssueGateway, tryEscalate, type IssueGateway } from "./escalate.js";
import { writeAtomic } from "./fs-race-safe.js";
import { appendLedger } from "./ledger.js";

/**
 * W1-T18351: an idle daemon is meant to park, and for two weeks none did while nothing said so. This keeps how long an
 * idle daemon has stayed up, and files one report when that passes the bound. The record is a file, because a new core
 * version restarts an idle daemon every hour or two.
 */

/** bound kind: provisional. A plan run, the longest wait seen on an idle daemon, is about an hour; park readings set the final value. */
export const IDLE_STAYS_UP_REPORT_MS = 6 * 3_600_000;
/** Two looks further apart than this are two separate stretches: nothing saw the daemon in between. */
export const IDLE_LOOK_GAP_MS = 30 * 60_000;

interface IdleStretch {
  sinceMs: number;
  lastMs: number;
  /** How many looks gave each reason. */
  reasons: Record<string, number>;
  reported?: true;
  issueUrl?: string;
}

export interface IdleStaysUpWatch {
  /** The daemon had nothing to do and did not park. */
  staysUp(reason: string): void;
  /** The daemon parked, or has work again. */
  ended(): void;
}

export interface IdleStaysUpCtx {
  path: string;
  clock: Clock;
  owner: string;
  repo: string;
  ledgerPath: string;
  runId: string;
  issues?: IssueGateway;
}

function readStretch(path: string, row: (step: string, fields: Record<string, unknown>) => void): IdleStretch | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    const stretch = JSON.parse(text) as IdleStretch;
    return Number.isFinite(stretch.sinceMs) && Number.isFinite(stretch.lastMs) && stretch.reasons ? stretch : undefined;
  } catch (e) {
    // A damaged record starts a new stretch: the report comes later, never falsely.
    row("daemon.idle_stays_up.record_damaged", { error: String((e as Error)?.message ?? e) });
    return undefined;
  }
}

export function idleStaysUpWatch(ctx: IdleStaysUpCtx): IdleStaysUpWatch {
  const row = (step: string, fields: Record<string, unknown>): void =>
    appendLedger(ctx.ledgerPath, { run_id: ctx.runId, task_id: "DAEMON", step, repo: ctx.repo, ...fields });
  const report = (stretch: IdleStretch): string | undefined => {
    const reasons = Object.entries(stretch.reasons).sort((a, b) => b[1] - a[1]);
    const hours = Math.floor((stretch.lastMs - stretch.sinceMs) / 3_600_000);
    const issueUrl = tryEscalate({
      class: "BLOCKED",
      taskId: "daemon",
      runId: ctx.runId,
      summary: `the idle ${ctx.repo} daemon does not park: ${reasons[0]![0]}`,
      detail:
        `The ${ctx.repo} daemon has had no open pull request and no task to start for ${hours} hours, and it stayed up. ` +
        `An idle daemon that stays up uses memory and CPU for nothing. What held it up, with the number of looks: ` +
        `${reasons.map(([reason, looks]) => `\`${reason}\` (${looks})`).join(", ")}. ` +
        "The daemon closes this issue when it parks or starts work.",
      options: [
        { label: "fix what holds it up", detail: "Find the check that gives this reason in the park decision of src/lib/daemon.ts, and why it does not end." },
        { label: "acknowledge and wait", detail: "If the reason is real work, no action is needed: the issue closes itself." },
      ],
      recommendation: "fix what holds it up",
    }, { issues: ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo), ledgerPath: ctx.ledgerPath, runId: ctx.runId });
    row("daemon.idle_stays_up.reported", { since_ms: stretch.sinceMs, for_ms: stretch.lastMs - stretch.sinceMs, reasons: stretch.reasons,
      issue_url: issueUrl, delivered: issueUrl !== null });
    return issueUrl ?? undefined;
  };
  const close = (issueUrl: string): void => {
    let failure: string | undefined;
    try {
      const issues = ctx.issues ?? ghIssueGateway(ctx.owner, ctx.repo);
      if (!issues.closeWithComment) throw new Error("issue gateway cannot close issues");
      issues.closeWithComment(issueUrl, "The daemon parked or started work, so this stretch is over. A new one opens its own issue.");
    } catch (e) {
      failure = String((e as Error)?.message ?? e);
    }
    row("daemon.idle_stays_up.cleared", { issue_url: issueUrl, delivered: failure === undefined, ...(failure !== undefined ? { failure } : {}) });
  };
  const ended = (): void => {
    const stretch = readStretch(ctx.path, row);
    if (stretch === undefined) return;
    rmSync(ctx.path, { force: true });
    if (stretch.issueUrl !== undefined) close(stretch.issueUrl);
  };
  return {
    ended,
    staysUp(reason) {
      const now = ctx.clock.now();
      let stretch = readStretch(ctx.path, row);
      if (stretch !== undefined && (now < stretch.lastMs || now - stretch.lastMs > IDLE_LOOK_GAP_MS)) {
        ended();
        stretch = undefined;
      }
      stretch ??= { sinceMs: now, lastMs: now, reasons: {} };
      stretch.lastMs = now;
      stretch.reasons[reason] = (stretch.reasons[reason] ?? 0) + 1;
      if (stretch.reported === undefined && now - stretch.sinceMs >= IDLE_STAYS_UP_REPORT_MS) {
        stretch.reported = true;
        const issueUrl = report(stretch);
        if (issueUrl !== undefined) stretch.issueUrl = issueUrl;
      }
      writeAtomic(ctx.path, `${JSON.stringify(stretch)}\n`);
    },
  };
}
