/**
 * `now`'s open decisions (arch Phase 4 design §2, P4-T08): everything the operator answers, each with the
 * ONE route that steers it, so the console answers in place instead of showing a count.
 *
 * | kind | source | answer route |
 * |---|---|---|
 * | `grill` | core's feedback entries parked `grilling` | `POST /v1/feedback {replyTo, text}` |
 * | `task_question` | core's `plan/questions.ndjson`: a QUESTION with no later answer for its task, on an open task | `POST /v1/questions/answer {taskId, answer}` |
 * | `task_question` | a queued task's `needs_input` question with no answer (W1-T13940) | `POST /v1/questions/answer {taskId, answer}` |
 * | `manual_approval` | a board task whose open escalation is class MANUAL | `POST /v1/manual/approve {taskId, issueUrl}` |
 * | `escalation` | every open escalation on the board, including MANUAL beside Approve | `POST /v1/escalation/mark-handled {taskId, issueUrl, class, disposition}` |
 *
 * An escalation is answered on its OWN instance: another instance's routes are `/v1/i/<instance>/…`.
 *
 * Each answer names its route's write tier from {@link ESCALATION_OPTION_ROUTES}, the table serve's
 * route tiers are copied into, so a `high` answer still runs the console's confirm nonce. An escalation's
 * reply text is NOT offered: `/v1/escalation/reply` steers nothing yet (W1-T4471), so the question route
 * that does is the only text answer. Every field is an absolute time or content: no clock in `data`.
 */
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BoardRow } from "./board.js";
import { ESCALATION_OPTION_ROUTES } from "./escalate.js";
import { ESCALATION_DISPOSITIONS } from "./escalation-precision.js";
import type { FeedbackEntry } from "./feedback.js";
import { feedbackHasAnswer, feedbackQuestionContext } from "./human-gate.js";
import type { Task } from "./plan.js";
import type { WriteTier } from "./service.js";

/** BACKSTOP: decisions carried per instance, bounding the body; the rest are counted in `decisionsMore`. */
export const NOW_DECISIONS_CAP = 50;
/** Non-feedback prompts are cut at this many characters; feedback retains its full source context. */
export const NOW_DECISION_PROMPT_CHARS = 2_048;
const TITLE_CHARS = 120;
const CLOSED_STATUSES: ReadonlySet<string> = new Set(["merged", "done"]);
const FEEDBACK_ANSWER_TIER: WriteTier = "low";

export type NowDecisionKind = "grill" | "task_question" | "manual_approval" | "escalation";

export interface NowDecisionAnswer {
  method: "POST";
  path: string;
  tier: WriteTier;
  /** Body fields the console sends as given; the operator's own input goes in the field `input` names. */
  fields: Record<string, string>;
  input: "text" | "choice" | "none";
}

export interface NowDecision {
  id: string;
  kind: NowDecisionKind;
  instance: string;
  taskId?: string;
  title: string;
  prompt: string;
  options?: string[];
  currentAssumption?: string;
  impactIfWrong?: "low" | "med";
  /** When it was asked; absent only when its source carries no time (an escalation row never projected, a hand-written entry). */
  askedAt?: string;
  answer: NowDecisionAnswer;
}

/** One `plan/questions.ndjson` line: a QUESTION (`question`) or an ANSWER (`answer`), as worker.ts writes them. */
export type QuestionStoreLine = { ts?: unknown; task?: unknown; question?: unknown; answer?: unknown; current_assumption?: unknown; impact_if_wrong?: unknown };

function firstLine(text: string, chars: number): string {
  const line = text.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
  return line.length > chars ? `${line.slice(0, chars - 1)}…` : line;
}

function bounded(text: string): string {
  return text.length > NOW_DECISION_PROMPT_CHARS ? `${text.slice(0, NOW_DECISION_PROMPT_CHARS - 1)}…` : text;
}

/** Each `grilling` feedback entry, answered by a reply that advances it to `answered`. */
export function grillDecisions(instance: string, entries: readonly FeedbackEntry[]): NowDecision[] {
  return entries.filter((e) => e.status === "grilling" && typeof e.id === "string" && !feedbackHasAnswer(e, entries)).map((e) => {
    const raw = typeof e.raw === "string" ? e.raw : "";
    return {
      id: `grill:${e.id}`, kind: "grill", instance, title: firstLine(raw, TITLE_CHARS) || e.id, prompt: feedbackQuestionContext(e), ...(typeof e.ts === "string" ? { askedAt: e.ts } : {}),
      answer: { method: "POST", path: "/v1/feedback", tier: FEEDBACK_ANSWER_TIER, fields: { replyTo: e.id }, input: "text" },
    };
  });
}

/**
 * Each QUESTION on a task still open on the board, with no answer after it: an answer line in the store,
 * or a `panel.question_answered` fact for its task (the route ledgers one even when the store write failed).
 */
export function taskQuestionDecisions(
  instance: string,
  lines: readonly QuestionStoreLine[],
  answeredByFact: (taskId: string) => string | undefined,
  tasks: readonly Pick<BoardRow, "taskId" | "title" | "status">[],
): NowDecision[] {
  const open = new Map(tasks.filter((t) => !CLOSED_STATUSES.has(t.status)).map((t) => [t.taskId, t]));
  const lastAnswer = new Map<string, string>();
  const asked = new Set(lines.flatMap((l) => (typeof l.question === "string" && typeof l.task === "string" && open.has(l.task) ? [l.task] : [])));
  for (const taskId of asked) {
    const at = answeredByFact(taskId);
    if (at !== undefined) lastAnswer.set(taskId, at);
  }
  for (const line of lines) {
    if (typeof line.answer !== "string" || typeof line.task !== "string" || typeof line.ts !== "string") continue;
    if ((lastAnswer.get(line.task) ?? "") < line.ts) lastAnswer.set(line.task, line.ts);
  }
  const out: NowDecision[] = [];
  for (const line of lines) {
    if (typeof line.question !== "string" || typeof line.task !== "string" || typeof line.ts !== "string") continue;
    const task = open.get(line.task);
    if (!task || (lastAnswer.get(line.task) ?? "") >= line.ts) continue;
    const impact = line.impact_if_wrong === "low" || line.impact_if_wrong === "med" ? line.impact_if_wrong : undefined;
    out.push({
      id: `question:${line.task}:${line.ts}`, kind: "task_question", instance, taskId: line.task, title: firstLine(task.title, TITLE_CHARS) || line.task,
      prompt: bounded(line.question), askedAt: line.ts,
      ...(typeof line.current_assumption === "string" ? { currentAssumption: bounded(line.current_assumption) } : {}), ...(impact ? { impactIfWrong: impact } : {}),
      answer: { method: "POST", path: "/v1/questions/answer", tier: ESCALATION_OPTION_ROUTES["/v1/questions/answer"], fields: { taskId: line.task }, input: "text" },
    });
  }
  return out;
}

/** W1-T13940: each queued task held by a needs_input question that `answered` says has no answer. An id in
 *  `privateIds` (the ops catalog) shows only its title: W1-T12211 lets no other field of it leave the private plan. */
export function heldTaskDecisions(instance: string, tasks: readonly Task[], answered: (taskId: string) => boolean,
  privateIds?: ReadonlySet<string>, isCore = true): NowDecision[] {
  return tasks.flatMap((task): NowDecision[] => {
    if (task.needs_input === undefined || task.status !== "queued" || answered(task.id)) return [];
    const { question, source_pr, asked_at } = task.needs_input;
    // An ops task's id and time name no private field: its asked_at stays in the private plan too.
    const priv = privateIds?.has(task.id) === true;
    const prompt = priv ? "This private task waits for your answer; its question is in the private plan." : source_pr ? `${question} (source pull request: ${source_pr})` : question;
    return [{
      id: priv ? `question:${task.id}` : `question:${task.id}:${asked_at}`, kind: "task_question", instance, taskId: task.id,
      title: firstLine(task.title, TITLE_CHARS) || task.id, prompt: bounded(prompt), ...(asked_at && !priv ? { askedAt: asked_at } : {}),
      answer: { method: "POST", path: instanceAnswerPath(instance, isCore, "/v1/questions/answer"), tier: ESCALATION_OPTION_ROUTES["/v1/questions/answer"],
        fields: { taskId: task.id }, input: "text" },
    }];
  });
}

/** Each task's newest `escalation.issue_opened` row: its class and time, by task. */
export function escalationClasses(rows: ReadonlyArray<Record<string, unknown>>): Map<string, { class?: string; ts?: string }> {
  const out = new Map<string, { class?: string; ts?: string }>();
  for (const row of rows) {
    if ((row.step !== "escalation.issue_opened" && row.step !== "primary_shadow.issue_published") || typeof row.task_id !== "string") continue;
    out.set(row.task_id, { ...(typeof row.class === "string" ? { class: row.class } : {}), ...(typeof row.ts === "string" ? { ts: row.ts } : {}) });
  }
  return out;
}

/** `/v1/manual/approve` as `instance` answers it: unprefixed on core, else under its own `/v1/i/<instance>/` mount. */
export function instanceAnswerPath(instance: string, isCore: boolean, path: string): string {
  return isCore ? path : `/v1/i/${instance}/${path.slice("/v1/".length)}`;
}

export interface SnoozedEscalation {
  taskId: string;
  issueUrl: string;
  snoozedUntil: string;
}

interface EscalationSnoozeContext {
  rows: ReadonlyArray<Record<string, unknown>>;
  nowMs: number;
  snoozed: SnoozedEscalation[];
}

function escalationSnoozes(rows: EscalationSnoozeContext["rows"]) {
  const snoozes = new Map<string, { at: number; until: string }>();
  const opened = new Map<string, number>();
  const deduped = new Map<string, number>();
  for (const row of rows) {
    const at = typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
    if (!Number.isFinite(at) || typeof row.task_id !== "string") continue;
    if (row.step === "escalation.issue_opened") {
      opened.set(row.task_id, Math.max(opened.get(row.task_id) ?? -Infinity, at));
    } else if (row.step === "escalation.deduped" && typeof row.issue_url === "string") {
      const key = JSON.stringify([row.task_id, row.issue_url]);
      deduped.set(key, Math.max(deduped.get(key) ?? -Infinity, at));
    } else if (row.step === "panel.escalation_marked_handled" && row.disposition === "snoozed_until"
      && typeof row.issue_url === "string" && typeof row.snoozed_until === "string"
      && at >= (snoozes.get(row.issue_url)?.at ?? -Infinity)) {
      snoozes.set(row.issue_url, { at, until: row.snoozed_until });
    }
  }
  return { snoozes, opened, deduped };
}

/** Each open escalation with an issue offers mark-handled; MANUAL also offers Approve, each on its own instance's route. */
export function escalationDecisions(instance: string, tasks: readonly BoardRow[], opened: ReadonlyMap<string, { class?: string; ts?: string }>,
  isCore = true, context?: EscalationSnoozeContext): NowDecision[] {
  const history = context && escalationSnoozes(context.rows);
  return tasks.flatMap((t): NowDecision[] => {
    if (!t.needsHuman || !t.escalationIssueUrl) return [];
    const snooze = history?.snoozes.get(t.escalationIssueUrl);
    if (context && history && snooze && Date.parse(snooze.until) > context.nowMs
      && (history.opened.get(t.taskId) ?? -Infinity) <= snooze.at
      && (history.deduped.get(JSON.stringify([t.taskId, t.escalationIssueUrl])) ?? -Infinity) <= snooze.at) {
      context.snoozed.push({ taskId: t.taskId, issueUrl: t.escalationIssueUrl, snoozedUntil: snooze.until });
      return [];
    }
    const row = opened.get(t.taskId);
    const cls = row?.class;
    const askedAt = t.escalationOpenedAt ?? row?.ts;
    const title = firstLine(t.escalationTitle ?? t.title, TITLE_CHARS) || t.taskId;
    const base = { instance, taskId: t.taskId, title, prompt: bounded(t.escalationTitle ?? t.title), ...(askedAt ? { askedAt } : {}) };
    const decisions: NowDecision[] = [];
    if (cls === "MANUAL") {
      decisions.push({ ...base, id: `manual:${t.taskId}:${t.escalationIssueUrl}`, kind: "manual_approval",
        answer: { method: "POST", path: instanceAnswerPath(instance, isCore, "/v1/manual/approve"), tier: ESCALATION_OPTION_ROUTES["/v1/manual/approve"], fields: { taskId: t.taskId, issueUrl: t.escalationIssueUrl }, input: "none" } });
    }
    return [...decisions, { ...base, id: `escalation:${t.taskId}:${t.escalationIssueUrl}`, kind: "escalation", options: [...ESCALATION_DISPOSITIONS],
      answer: { method: "POST", path: instanceAnswerPath(instance, isCore, "/v1/escalation/mark-handled"), tier: ESCALATION_OPTION_ROUTES["/v1/escalation/mark-handled"],
        fields: { taskId: t.taskId, issueUrl: t.escalationIssueUrl, class: cls ?? "UNKNOWN" }, input: "choice" } }];
  });
}

/** Newest first by `askedAt`, then id; at most {@link NOW_DECISIONS_CAP}, the rest counted. */
export function capDecisions(all: readonly NowDecision[]): { decisions: NowDecision[]; decisionsMore?: number } {
  const at = (d: NowDecision): string => d.askedAt ?? "";
  const sorted = [...all].sort((a, b) => (at(a) === at(b) ? (a.id < b.id ? -1 : 1) : at(a) < at(b) ? 1 : -1));
  const more = sorted.length - NOW_DECISIONS_CAP;
  return { decisions: sorted.slice(0, NOW_DECISIONS_CAP), ...(more > 0 ? { decisionsMore: more } : {}) };
}

export function questionStorePath(root: string): string {
  return join(root, "plan", "questions.ndjson");
}

/** The store's lines and its mtime; an absent store has no questions, an unreadable one says why. */
export function readQuestionStore(root: string): { lines: QuestionStoreLine[]; mtimeMs?: number; skipped?: number } | { reason: string } {
  const path = questionStorePath(root);
  let text: string;
  let mtimeMs: number;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    mtimeMs = fstatSync(fd).mtimeMs;
    text = readFileSync(fd, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { lines: [] };
    return { reason: `the question store is unreadable: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}` };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const lines: QuestionStoreLine[] = [];
  let skipped = 0;
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    try {
      const line: unknown = JSON.parse(raw);
      if (line === null || typeof line !== "object" || Array.isArray(line)) {
        skipped++;
        continue;
      }
      lines.push(line);
    } catch {
      // deliberate: a torn or hand-edited line is skipped and counted, so the source says it is partial.
      skipped++;
    }
  }
  return { lines, mtimeMs, ...(skipped > 0 ? { skipped } : {}) };
}
