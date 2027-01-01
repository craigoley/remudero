/**
 * W1-T19179 — a second company's model settles a standing stop, so that no stopped pull request waits for a person.
 *
 * Operator ruling, 2026-12-26: if a different company's model finds that the fault isn't real, the pull request merges. If it
 * is real, the task is rebuilt with the finding, at most twice, and then dropped with a note in the daily summary. Required
 * tests, the review and the security scan are not read here and stay required.
 *
 * Every step is found again from what it left behind (the label row, the note, the request row), so a restart repeats none.
 */
import { clockFromMillisFn, systemClock, type Clock } from "./clock.js";
import { RISK_STOP_CHECKED_STEP, RISK_STOP_DROP_STEP, RISK_STOP_REBUILT_STEP } from "./ledger-carry.js";
import { refuseIfLeftBehind } from "./left-behind-work.js";
import { subscriptionOnlyModel, type CapabilityLadder, type Mount } from "./mounts.js";
import type { OperatorNoteEntry } from "./operator-notes.js";
import type { ReviewFollowUpFilingPorts } from "./review-follow-up-filing.js";
import { checkRiskStop, type MergedRiskStop, type RiskStopJudge, type RiskStopVerdict } from "./risk-stop-check.js";

/** A stop that still holds an open pull request, before or after its one fix round. */
export interface StandingRiskStop extends MergedRiskStop {
  /** The task whose fleet run owns the branch. */
  taskId: string;
  /** The model that answered when it was stopped; the second opinion is never asked of the same company. */
  stoppedBy: string;
  /** The reviewed change that was stopped, kept on the ruling that lifts the stop. */
  change?: string;
  /** What the second opinion already said of this head. */
  opinion?: SecondOpinion;
  /** Asked before the pull request's one fix round: a confirmed fault, or no usable answer, leaves the stop to that round. */
  beforeFix?: boolean;
  /** The task's drop is already asked for. */
  dropAsked: boolean;
}

export interface SecondOpinion { label: "confirmed" | "false_alarm"; faults: string[] }

/** PRIMARY CONTROL (W1-T19179), ruled by the operator: at most two rebuilds of one task. */
export const RISK_STOP_MAX_REBUILDS = 2;
/** One ask for evidence more than a check of main gets, and a second try at the place of a fault. */
const SECOND_OPINION_ASKS = 5;
/** Author of the notes that count a task's rebuilds after a confirmed stop; the next build reads them in its brief. */
export const RISK_STOP_NOTE_AUTHOR = "risk-stop";

export type ModelCompany = "anthropic" | "openai" | "other";
export function modelCompany(model: string): ModelCompany {
  if (/claude|haiku|sonnet|opus|fable/i.test(model)) return "anthropic";
  return /gpt|codex|^o\d/i.test(model) ? "openai" : "other";
}

/** One start of the second model: a provider and a model that this provider may run. */
export interface SecondOpinionCall { provider: "claude" | "codex" | "cash"; model: string }

/**
 * The starts to try, in order; none runs the company of the model that stopped the pull request. The mount names a Claude model,
 * which only Claude runs under that name, so another provider's models are read from the table at the mount's capability and
 * effort. A subscription-only model stays off cash.
 */
export function secondOpinionCalls(stoppedBy: string, mount: Pick<Mount, "model" | "effort">, table: CapabilityLadder | undefined): SecondOpinionCall[] {
  if (modelCompany(stoppedBy) !== "anthropic") return [{ provider: "claude", model: mount.model }];
  const capability = table?.claude[mount.model];
  const row = (models: Record<string, Record<string, string[]>> | undefined): string[] => (capability === undefined ? undefined : models?.[capability]?.[mount.effort]) ?? [];
  return [
    ...row(table?.codex).map((model) => ({ provider: "codex" as const, model })),
    ...row(table?.cash).filter((model) => !subscriptionOnlyModel(table, model)).map((model) => ({ provider: "cash" as const, model })),
  ].filter(({ model }) => modelCompany(model) !== modelCompany(stoppedBy));
}

export interface SecondOpinionPorts extends RiskStopJudge {
  /** The model that gave the answers, known once `ask` has answered. */
  judgeModel: () => string;
  spentUsd: () => number;
  log: (step: string, extra: Record<string, unknown>) => void;
  readNotes: (taskId: string) => readonly OperatorNoteEntry[];
  appendNote: (entry: OperatorNoteEntry) => boolean;
  /** Close the pull request at the stopped head, after `before` has returned true; says why it did not. */
  close: (reason: string, before: () => boolean) => Promise<{ closed: boolean; reason?: string }>;
  /** The task's record on main: whose it is, and whether it is retired. */
  task: (taskId: string) => { author: "operator" | "machine"; retired: boolean } | undefined;
  feedback: Pick<ReviewFollowUpFilingPorts, "read" | "stage">;
  clock?: Clock;
}

/** Settle one stop as far as it goes now. A failed read, spawn or close throws or says why; a later pass goes on from there. */
export async function settleStandingStop(stop: StandingRiskStop, ports: SecondOpinionPorts): Promise<string> {
  let opinion = stop.opinion;
  if (opinion === undefined) {
    const verdict = await checkRiskStop(stop, ports, { asks: SECOND_OPINION_ASKS, standing: true }).catch((error: unknown): RiskStopVerdict => {
      if (stop.beforeFix !== true) throw error;
      return { label: "unproven", faults: [], reasons: [String((error as Error)?.message ?? error)], asks: 0 };
    });
    // No usable answer is no ruling: nothing is released and nothing is closed on it. Before the fix round it is written down, so
    // that the round starts on the next pass.
    if (verdict.label === "unproven" && stop.beforeFix !== true) return `the second model gave no usable answer: ${verdict.reasons.join("; ")}`;
    opinion = verdict.label === "unproven" ? undefined : { label: verdict.label, faults: verdict.faults.map((f) => `${f.path}:${f.line}: ${f.why}`) };
    ports.log(RISK_STOP_CHECKED_STEP, {
      pull_request: stop.key, pr_url: stop.prUrl, pr_number: stop.prNumber, head_sha: stop.headSha, label: verdict.label, decided_by: "second_opinion",
      judge_model: ports.judgeModel(), stopped_by: stop.stoppedBy, evidence_sha: stop.headSha, findings: stop.findings,
      ...(stop.inputDigest === undefined ? {} : { input_digest: stop.inputDigest }), asks: verdict.asks, reasons: verdict.reasons,
      places: verdict.faults.map((f) => `${f.path}:${f.line}`), faults: opinion?.faults ?? [], cost_usd: ports.spentUsd(),
    });
    if (opinion === undefined) return `the second model gave no usable answer, so the fix round goes first: ${verdict.reasons.join("; ")}`;
  }
  if (opinion.label === "false_alarm") {
    refuseIfLeftBehind("a safety ruling"); // W1-T19778
    // The row every merge gate already reads as the judge's later word on this head.
    ports.log("risk_judge.decision", {
      pr_url: stop.prUrl, pr_number: stop.prNumber, head_sha: stop.headSha, verdict: "low", action: "proceed", decided_by: "second_opinion",
      ...(stop.change === undefined ? {} : { reviewed_change: stop.change }),
      reason: "a second company's model found no real fault behind the stop",
    });
    return "a second company's model found no real fault, so the stop is lifted";
  }
  if (stop.beforeFix === true) return "the fault is confirmed, so it goes to the pull request's one fix round";
  return rebuildOrDrop(stop, opinion.faults, ports);
}

async function rebuildOrDrop(stop: StandingRiskStop, faults: readonly string[], ports: SecondOpinionPorts): Promise<string> {
  const { taskId } = stop;
  const found = faults.map((f) => `- ${f}`).join("\n");
  const notes = ports.readNotes(taskId).filter((n) => n.author === RISK_STOP_NOTE_AUTHOR);
  const mark = `Stopped pull request: ${stop.prUrl}\n`;
  const earlier = new Set(notes.filter((n) => !n.note.startsWith(mark)).map((n) => n.note.split("\n")[0]));
  if (earlier.size < RISK_STOP_MAX_REBUILDS) {
    const ts = clockFromMillisFn((ports.clock ?? systemClock).now).iso();
    // One note for each stopped pull request, written before its close: a rebuild is never left uncounted.
    const noted = () => notes.some((n) => n.note.startsWith(mark)) || ports.appendNote({ taskId, author: RISK_STOP_NOTE_AUTHOR, ts,
      note: `${mark}Two judges of different companies found this fault in the last build. Build the task again without it, and add a test that fails on it:\n${found}` });
    const { closed, reason } = await ports.close(`two judges found a fault, so ${taskId} is built again (${earlier.size + 1} of ${RISK_STOP_MAX_REBUILDS}):\n${found}`, noted);
    if (!closed) return `the fault is confirmed; the rebuild waits: ${reason ?? "the pull request was not closed"}`;
    ports.log(RISK_STOP_REBUILT_STEP, { task_id: taskId, pr_url: stop.prUrl, pr_number: stop.prNumber, head_sha: stop.headSha, rebuild: earlier.size + 1, faults });
    return `the fault is confirmed; ${taskId} is built again`;
  }
  const task = ports.task(taskId);
  if (task === undefined) return `the fault is confirmed a third time, and ${taskId} has no readable record on main`;
  // The open pull request keeps the task from being built again until its record says that it is dropped.
  if (task.retired) {
    const { closed, reason } = await ports.close(`${taskId} was dropped after ${RISK_STOP_MAX_REBUILDS} rebuilds with a confirmed fault:\n${found}`, () => true);
    return closed ? `${taskId} is dropped, and its pull request is closed` : `${taskId} is dropped; the close waits: ${reason ?? "the pull request was not closed"}`;
  }
  if (stop.dropAsked) return `the fault is confirmed a third time; ${taskId} waits for its record to be dropped`;
  const entry = task.author === "operator" ? `evidence-risk-split-${taskId.toLowerCase()}` : undefined;
  if (entry !== undefined && ports.feedback.read(entry) === undefined) await ports.feedback.stage(entry, splitEntry(stop, notes));
  ports.log(RISK_STOP_DROP_STEP, { task_id: taskId, pr_url: stop.prUrl, pr_number: stop.prNumber, head_sha: stop.headSha, rebuilds: RISK_STOP_MAX_REBUILDS, faults,
    ...(entry === undefined ? {} : { successor_origin: `feedback#${entry}` }) });
  return `the fault is confirmed a third time; ${taskId} is to be dropped${entry === undefined ? "" : " once a smaller task replaces it"}`;
}

/** The operator's own task is not dropped without a successor: triage files a smaller one from this entry. */
function splitEntry(stop: StandingRiskStop, notes: readonly OperatorNoteEntry[]): string {
  return [
    `Task ${stop.taskId} was built three times, and two judges of different companies found a real fault in each build. It is the operator's own task, so its goal must not be lost. ` +
      `Triage: file ONE smaller task that reaches the most useful part of ${stop.taskId}'s goal without these faults. Name ${stop.taskId} as the task it replaces, and carry the faults below into its design as what a build must avoid. ` +
      `${stop.taskId} is withdrawn in favour of that task once it is on main.`,
    "", `Last pull request: ${stop.prUrl}`, ...notes.flatMap((n) => ["", n.note]),
  ].join("\n");
}
