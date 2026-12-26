import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { writeAtomic } from "./fs-race-safe.js";
import type { PrState } from "./gardener.js";
import { readLedgerUnionRawLinesAsync } from "./ledger-union.js";
import { loadManagedRepos } from "./managed-repos.js";
import { appendPanelLedger, bearerTokenId, jsonAction, sendJson } from "./panel-actions.js";
import {
  drainedQueueRun, openPullRequestList, planRunState, readOpenPullRequests, type OpenPullRequest, type OpenPullRequests, type PlanHandoffPort,
} from "./product-plan-operation.js";
import type { Route } from "./service.js";

/**
 * W1-T18324: what an operator says about a product becomes a task in THAT product's own plan. Serve saves the note in the
 * instance's state, the instance's daemon plans it, and both sides only ever write their own file:
 *   state/product-notes/<id>.json      one note, written once by the route
 *   state/product-notes-progress.json  what became of every note, written by the daemon
 * Accepting a note needs no product record and no budget envelope. Planning one keeps every admission and spend hold.
 */
export const PRODUCT_NOTES_DIR = "product-notes";
export const PRODUCT_NOTES_PROGRESS_FILE = "product-notes-progress.json";
/** Not a `path:` literal: only an instance serves it. Core's own notes go through its feedback intake and triage. */
export const PRODUCT_NOTES_PATH = "/v1/product-notes";
/** One request body's quota: five notes of this size still fit the one brief argument a plan run takes. */
export const PRODUCT_NOTE_TEXT_BYTES = 8 * 1024;
/** Notes one run answers. A plan run reserves five task ids; the rest of the notes go to the next run. */
export const PRODUCT_NOTES_PER_RUN = 5;
/** The wait after a first failed run. It doubles with each further one, up to a day; there is no last try. */
export const PRODUCT_NOTE_RETRY_MS = 10 * 60 * 1000;
export const PRODUCT_NOTE_LONGEST_RETRY_MS = 24 * 60 * 60 * 1000;
/** From this many failed runs in a row a note reads `stuck`, with the reason. It is still tried again. */
export const PRODUCT_NOTE_STUCK_AFTER = 2;
/** How often an open plan change is asked whether it was closed without merging. */
export const PRODUCT_NOTE_PR_CHECK_MS = 60 * 60 * 1000;

const noteId = /^note-[a-f0-9]{16}$/;
const noteIdsIn = (text: string): string[] => [...new Set(text.match(/\bnote-[a-f0-9]{16}\b/g) ?? [])];

/** W1-T18667: the folder that holds what one play of a game saw. A note that carries it comes from the fleet, not from a person. */
export const PLAY_REPORT_ID = /\bplay-\d+\b/;

const productNoteSchema = z.object({
  version: z.literal(1), id: z.string().regex(noteId), text: z.string().min(1), submittedAt: z.string().datetime(),
  playReport: z.string().regex(/^play-\d+$/).optional(),
  /** W1-T18694: the look this one follows once all of that look's tasks merged. Such a look checks faults only. */
  followUp: z.string().regex(/^play-\d+$/).optional(),
  /** W1-T18694: the weekly look, the only one that may add an improvement. */
  weekly: z.literal(true).optional(),
}).strict();
export type ProductNote = z.infer<typeof productNoteSchema>;

const outcomeSchema = z.discriminatedUnion("state", [
  /** A pull request adds these tasks to the plan. `inPlan` once the daemon's plan holds them, `built` once all are merged. */
  z.object({ state: z.literal("planned"), prUrl: z.string(), tasks: z.array(z.string()), inPlan: z.boolean(), built: z.boolean(),
    checkedAt: z.string().datetime() }).strict(),
  z.object({ state: z.literal("covered"), detail: z.string() }).strict(),
  z.object({ state: z.literal("question"), detail: z.string(), issueUrl: z.string().optional() }).strict(),
  z.object({ state: z.literal("closed"), prUrl: z.string() }).strict(),
]);
const noteProgressSchema = z.object({
  /** Runs in a row that ended without an answer, and why the last one did. */
  failures: z.number().int().nonnegative(), reason: z.string().optional(), retryAt: z.string().datetime().optional(),
  /** Planned in a run of its own: a shared run failed, or did not answer it. */
  alone: z.boolean().optional(),
  outcome: outcomeSchema.optional(),
}).strict();
type NoteProgress = z.infer<typeof noteProgressSchema>;
const progressSchema = z.object({
  version: z.literal(1),
  run: z.object({ operationId: z.string().regex(/^[a-f0-9]{64}$/), startedAt: z.string().datetime(), briefDigest: z.string(), notes: z.array(z.string()) }).strict().optional(),
  notes: z.record(z.string(), noteProgressSchema),
}).strict();
type Progress = z.infer<typeof progressSchema>;

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
const notePath = (stateDir: string, id: string) => join(stateDir, PRODUCT_NOTES_DIR, `${id}.json`);

/** Every saved note, oldest first. Throws on one that cannot be read: a lost note must be seen, not skipped. */
export function readProductNotes(stateDir: string): ProductNote[] {
  let names: string[];
  try { names = readdirSync(join(stateDir, PRODUCT_NOTES_DIR)); }
  catch (error) { if (isMissing(error)) return []; throw error; }
  return names.filter((name) => noteId.test(name.replace(/\.json$/, "")) && name.endsWith(".json"))
    .map((name) => productNoteSchema.parse(JSON.parse(readFileSync(join(stateDir, PRODUCT_NOTES_DIR, name), "utf8"))))
    .sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt) || a.id.localeCompare(b.id));
}

function readProgress(stateDir: string): Progress {
  try { return progressSchema.parse(JSON.parse(readFileSync(join(stateDir, PRODUCT_NOTES_PROGRESS_FILE), "utf8"))); }
  catch (error) { if (isMissing(error)) return { version: 1, notes: {} }; throw error; }
}

/** Saves one note under an id its submission key decides, so the same send twice is one note. */
export function saveProductNote(stateDir: string, input: { text: string; submissionKey: string; playReport?: string; followUp?: string; weekly?: boolean },
  clock: Clock = systemClock):
  { state: "saved" | "replayed"; note: ProductNote } | { state: "conflict" } {
  const id = `note-${digest(input.submissionKey).slice(0, 16)}`;
  const path = notePath(stateDir, id);
  const existing = (() => {
    try { return productNoteSchema.parse(JSON.parse(readFileSync(path, "utf8"))); }
    catch (error) { if (isMissing(error)) return undefined; throw error; }
  })();
  if (existing) return existing.text === input.text ? { state: "replayed", note: existing } : { state: "conflict" };
  const note: ProductNote = { version: 1, id, text: input.text, submittedAt: clock.iso(),
    ...(input.playReport === undefined ? {} : { playReport: input.playReport }),
    ...(input.followUp === undefined ? {} : { followUp: input.followUp }), ...(input.weekly === true ? { weekly: true as const } : {}) };
  writeAtomic(path, `${JSON.stringify(note)}\n`);
  return { state: "saved", note };
}

export type ProductNoteState = "received" | "planning" | "stuck" | "question" | "covered" | "plan_change_open" | "closed" | "planned" | "built";
export interface ProductNoteView {
  id: string; text: string; submittedAt: string; state: ProductNoteState;
  /** Why a run failed, what already covers the note, or what the planner asks. */
  detail?: string;
  retryAt?: string; prUrl?: string; issueUrl?: string; tasks?: string[];
}

function noteState(progress: NoteProgress | undefined, running: boolean): ProductNoteState {
  const outcome = progress?.outcome;
  if (outcome?.state === "planned") return outcome.built ? "built" : outcome.inPlan ? "planned" : "plan_change_open";
  if (outcome) return outcome.state;
  if (running) return "planning";
  return (progress?.failures ?? 0) >= PRODUCT_NOTE_STUCK_AFTER ? "stuck" : "received";
}

/** Every note with what became of it, newest first. */
export function productNoteViews(stateDir: string): ProductNoteView[] {
  const progress = readProgress(stateDir);
  return readProductNotes(stateDir).reverse().map(({ id, text, submittedAt }) => {
    const own = progress.notes[id];
    const outcome = own?.outcome;
    const detail = outcome ? ("detail" in outcome ? outcome.detail : undefined) : own?.reason;
    return {
      id, text, submittedAt, state: noteState(own, progress.run?.notes.includes(id) ?? false),
      ...(detail !== undefined ? { detail } : {}),
      ...(!outcome && own?.retryAt !== undefined ? { retryAt: own.retryAt } : {}),
      ...(outcome && "prUrl" in outcome ? { prUrl: outcome.prUrl } : {}),
      ...(outcome && "issueUrl" in outcome && outcome.issueUrl !== undefined ? { issueUrl: outcome.issueUrl } : {}),
      ...(outcome?.state === "planned" ? { tasks: outcome.tasks } : {}),
    };
  });
}

/** The state of the note a play became, or `undefined` when that play has no note. */
export function playNoteState(stateDir: string, playReport: string): ProductNoteState | undefined {
  const note = readProductNotes(stateDir).find((entry) => entry.playReport === playReport);
  return note === undefined ? undefined : productNoteViews(stateDir).find((view) => view.id === note.id)?.state;
}

/** In a play's folder, beside its pictures: every earlier look at the game, however many fit in the planner's brief. */
export const EARLIER_LOOKS_FILE = "earlier-looks.txt";
/** The room earlier looks may take in a brief, which must stay inside the one argument a plan run takes (128 KiB on Linux).
 *  The looks that do not fit are not lost: the play's folder holds all of them, and the brief says so. */
export const EARLIER_LOOKS_BRIEF_BYTES = 48 * 1024;

/** What became of one earlier look at the game. */
export interface EarlierPlayNote {
  note: string;
  /** The play the look came from. */
  play: string;
  at: string;
  tasks: string[];
  /** `built`: every task merged. `open`: a task is not merged yet. `closed`: its plan change was closed without a merge. `none`: no task. */
  state: "built" | "open" | "closed" | "none";
  /** The planner's reason in full, for a look that led to no task. */
  reason?: string;
  prUrl?: string;
}

/** The earlier looks at a game, newest first, each with its tasks and what became of it. A look still being planned is no finding yet. */
export function earlierPlayNotes(stateDir: string, exceptNoteId?: string): EarlierPlayNote[] {
  const plays = new Map(readProductNotes(stateDir).flatMap((note) => note.playReport === undefined ? [] : [[note.id, note.playReport] as const]));
  return productNoteViews(stateDir).flatMap((view): EarlierPlayNote[] => {
    const play = plays.get(view.id);
    if (play === undefined || view.id === exceptNoteId) return [];
    const base = { note: view.id, play, at: view.submittedAt, tasks: view.tasks ?? [] };
    if (view.state === "built") return [{ ...base, state: "built" }];
    if (view.state === "planned" || view.state === "plan_change_open") return [{ ...base, state: "open", ...(view.prUrl ? { prUrl: view.prUrl } : {}) }];
    if (view.state === "closed") return [{ ...base, state: "closed", ...(view.prUrl ? { prUrl: view.prUrl } : {}) }];
    if (view.state === "covered" || view.state === "question") return [{ ...base, state: "none", reason: view.detail ?? "" }];
    return [];
  });
}

function validateProductNote(body: unknown): { error: string } | { text: string; submissionKey: string } {
  const { text, submissionKey } = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  if (typeof text !== "string" || !text.trim()) return { error: "text is required" };
  if (Buffer.byteLength(text) > PRODUCT_NOTE_TEXT_BYTES) return { error: `text is longer than ${PRODUCT_NOTE_TEXT_BYTES} bytes` };
  // A NUL cannot travel in the one argument the plan run takes.
  if (text.includes("\0")) return { error: "text holds a NUL character" };
  if (typeof submissionKey !== "string" || !/^[\w-]{8,128}$/.test(submissionKey)) return { error: "submissionKey must be 8 to 128 letters, digits, - or _" };
  return { text: text.trim(), submissionKey };
}

/** One instance's notes: `GET` lists them with their state, `POST` saves one. The same scopes as its other controls. */
export function buildProductNoteRoutes(deps: Pick<ProductNotesPlannerOptions, "stateDir" | "ledgerPath" | "clock"> & {
  repository: string;
  /** The checkout whose managed set says which repositories a daemon plans for; the daemon applies the same rule. */
  engineRoot?: string;
}): Route[] {
  // A note nobody will plan is refused at once, never kept in silence.
  const accepts = () => deps.engineRoot !== undefined &&
    loadManagedRepos(deps.engineRoot).some(({ owner, repo }) => `${owner}/${repo}`.toLowerCase() === deps.repository.toLowerCase());
  return [
    { method: "GET", path: PRODUCT_NOTES_PATH, scope: "read", handler: (_req, res) => {
      sendJson(res, 200, { repository: deps.repository, accepts: accepts(), notes: productNoteViews(deps.stateDir) });
    } },
    { method: "POST", path: PRODUCT_NOTES_PATH, scope: "write", tier: "low", handler: jsonAction(validateProductNote, (input, req, res) => {
      if (!accepts()) return sendJson(res, 409, { error: "not_a_product", detail: `${deps.repository} has no plan of its own that a note could change` });
      const saved = saveProductNote(deps.stateDir, input, deps.clock);
      if (saved.state === "conflict") return sendJson(res, 409, { error: "conflict", detail: "this submissionKey already saved another text" });
      if (saved.state === "saved") appendPanelLedger(deps.ledgerPath, "panel.product_note_saved", saved.note.id, bearerTokenId(req));
      sendJson(res, 200, { ok: true, replayed: saved.state === "replayed", note: productNoteViews(deps.stateDir).find(({ id }) => id === saved.note.id) });
    }) },
  ];
}

/** The brief one run gets. A note's text is indented, so none of it reads as a harness heading. */
export function productNotesBrief(repository: { owner: string; name: string }, notes: readonly ProductNote[], openPrs: readonly OpenPullRequest[] = []): string {
  return [
    `Turn the operator's feedback on ${repository.owner}/${repository.name} into tasks in its plan. Each note below names something the operator saw or wants.`,
    ["How to answer:",
      "- One task for each separate problem or wish. A note about one fault is one task: do not split it, and add nothing else.",
      "- Read the code first, so that the task names the real files and the cause where you can find it.",
      "- Write the note's id, as `note-` and its 16 characters, in the `rationale:` of every task that answers it.",
      "- When an unfinished task already covers a note, add none for it. When a merged task claimed to fix it, the operator",
      "  still sees the fault, so add a task.",
      "- Name in your last line every note you added no task for, with the id of the task that covers it. Answer CLEAR only",
      "  when that is true of every note.",
      "- Do not GRILL over a detail. Take the reading the operator most likely means and write that assumption in the rationale."].join("\n"),
    ...(openPrs.length > 0 ? [`Open pull requests, already in progress:\n${openPullRequestList(openPrs)}`] : []),
    ...notes.map((note) => `Operator note ${note.id}, sent ${note.submittedAt}:\n  ${note.text.replaceAll("\n", "\n  ")}`),
  ].join("\n\n");
}

/** The most tasks one look at a game may add, so the plan gets the best of it and not a list. */
export const PLAY_NOTE_TASKS = 3;

/** Every earlier look in `earlier`, newest first. With `room`, the looks that fit in that many bytes and a line that says where the rest is. */
export function earlierLooksText(earlier: readonly EarlierPlayNote[], room?: { bytes: number; rest: string }): string {
  const lines = earlier.map((look) => {
    const head = `- ${look.play}, looked at ${look.at}:`;
    const tasks = look.tasks.length > 0 ? `tasks ${look.tasks.join(", ")}` : "no task";
    if (look.state === "built") return `${head} ${tasks}, built (all merged).`;
    if (look.state === "open") return `${head} ${tasks}, still open (not all merged yet).`;
    if (look.state === "closed") return `${head} ${tasks}, closed without a merge${look.prUrl ? ` (${look.prUrl})` : ""}.`;
    return `${head} no task. The reason, in full:\n    ${(look.reason || "(none was given)").replaceAll("\n", "\n    ")}`;
  });
  let used = 0;
  const fitting = room === undefined ? lines.length : lines.filter((line) => (used += Buffer.byteLength(line) + 1) <= room.bytes).length;
  const left = lines.length - fitting;
  return ["Earlier looks at this game, newest first, with their tasks and what became of them:", ...lines.slice(0, fitting),
    ...(left > 0 ? [`- and ${left} older, listed the same way in ${room!.rest}: read that file before you add a task.`] : [])].join("\n");
}

/** The brief for a look at what the fleet saw when it played the game. Money, player data, accounts and leaderboard scoring stay the owner's. */
export function playNoteBrief(repository: { owner: string; name: string }, note: ProductNote, openPrs: readonly OpenPullRequest[] = [],
  earlier: readonly EarlierPlayNote[] = []): string {
  return [
    `The fleet played ${repository.owner}/${repository.name}. Find what would make the game better for a player, and add it to its plan.`,
    ["How to answer:",
      `- The folder ${note.playReport}/ in this worktree holds report.json and the pictures it names. Open every picture and look at it`,
      "  as a new player would. If the folder is missing, answer CLEAR and say so.",
      "- Look for what is broken, hidden, cut off, covered or unclear, and for a moment where a player would not know what to do.",
      `- Add at most ${PLAY_NOTE_TASKS} tasks in all, the ones a player gains most from. No task is a good answer when the game played well.`,
      "- Every task rests on something you saw. Name the picture or the line of the report in its `rationale:`, and say what you saw",
      "  apart from what you conclude. Then read the code and name the real files and the cause.",
      "- The player is a program. Something that only a program would trip over is not a fault in the game.",
      "- Do not judge smoothness, unless the report says that its frame times are real.",
      ...(note.weekly === true ? [
        "- Beside faults, this weekly look may also add one improvement of the graphics, the interface, the feel or the gameplay: the one",
        "  with the best case, and none when no case is good. It counts within the tasks above. Judge the play as a player would: is it clear",
        "  what to do, does it look good, is it fun, where would I stop. Begin its `rationale:` with `Improvement:` and name the picture or",
        "  the line of the report that shows the need."]
        : ["- This look adds no improvement of the look or the gameplay: it only checks faults, so taste never fills the queue."]),
      "- Never add a task that costs money, collects data about players, needs an account or changes how a shared leaderboard scores: the owner",
      "  decides those. Name such an idea in your last line instead. The same goes for anything the roadmap puts under Not now, and for",
      "  whatever a decision or a refused finding already ruled out.",
      ...(note.followUp === undefined ? [] : [`- This look follows ${note.followUp}: all the tasks it led to have merged. Check whether each fault is gone, as below.`]),
      "- The list of earlier looks, when there is one, says what became of each finding:",
      "  - For a built task, find the picture or the line in this play that shows the same moment as the one the task names. The fault is",
      "    gone only when that moment is in this play and the fault is not. When this play did not reach the moment, say \"not reached\" and",
      "    conclude nothing. When the fault is still there, add a task that names the task that did not fix it.",
      "  - For a finding that led to no task or was closed without a merge, read the reason. Bring it back only when the reason no longer",
      "    holds, and say in the rationale what changed.",
      "  - Never add a finding that an open task from the list covers.",
      "- The note lists what merged after the pictures were taken. The pictures are older than those commits, so a picture can never show that",
      "  one of them failed. When one of them deals with what a picture shows, add no task for it and name that commit in your last line.",
      "  When the note says that later changes are unknown, go on.",
      "- Add nothing else that an existing task covers, unless a picture shows that its fault is still there.",
      `- Write ${note.id} in the \`rationale:\` of every task you add.`,
      "- Do not GRILL. Answer CLEAR when you add no task."].join("\n"),
    ...(openPrs.length > 0 ? [`Open pull requests, already in progress:\n${openPullRequestList(openPrs)}`] : []),
    ...(earlier.length > 0 ? [earlierLooksText(earlier, { bytes: EARLIER_LOOKS_BRIEF_BYTES, rest: `${note.playReport}/${EARLIER_LOOKS_FILE}` })] : []),
    `Play note ${note.id}, ${note.submittedAt}:\n  ${note.text.replaceAll("\n", "\n  ")}`,
  ].join("\n\n");
}

/** Which tasks a finished plan run wrote for the notes its brief names; `undefined` for any other brief. In a run for one
 *  note every task it filed answers that note, also one that forgot to name it. */
export function tasksAnsweringNotes(worktree: string, files: readonly string[], brief: string, filedIds: readonly string[]): Array<{ id: string; notes: string[] }> | undefined {
  const asked = noteIdsIn(brief);
  if (asked.length === 0) return undefined;
  return files.filter((file) => /^plan\/.+\.ya?ml$/.test(file)).flatMap((file) => {
    const records: unknown = parseYaml(readFileSync(join(worktree, file), "utf8"));
    return (Array.isArray(records) ? records : []).flatMap((record: { id?: unknown } | null) => {
      if (typeof record?.id !== "string") return [];
      const notes = asked.length === 1 && filedIds.includes(record.id) ? asked
        : noteIdsIn(JSON.stringify(record)).filter((id) => asked.includes(id));
      return notes.length > 0 ? [{ id: record.id, notes }] : [];
    });
  });
}

export interface ProductNotesTick {
  /** A function is called only when a plan is about to start. */
  openPrTitles?: OpenPullRequests;
  /** Asked only right before a start: why no worker may start now, or `undefined`. */
  admissionHold: () => string | undefined;
  inPlan: (taskId: string) => boolean;
  isMerged: (taskId: string) => boolean;
  /** W1-T18997: the plan withdrew this task and no task that replaces it is still to land, so it will never be built. */
  isWithdrawn?: (taskId: string) => boolean;
}
export interface ProductNotesReport {
  outcome: "none" | "started" | "in_flight" | "held" | "waiting";
  notes: string[];
  reason?: string;
  /** The process must stay up: a run is live, or one starts as soon as a hold lifts. */
  hold: boolean;
  /** When the clock alone brings the next work: a parked daemon that wakes then loses nothing. */
  dueAtMs?: number;
}
export interface ProductNotesPlannerOptions {
  repository: { owner: string; name: string };
  stateDir: string;
  checkout: string;
  ledgerPath: string;
  gateway: PlanHandoffPort;
  /** Every hand-off that may hold the drained queue's own run, so the two never plan side by side. */
  otherGateways?: readonly PlanHandoffPort[];
  prState: (prUrl: string) => PrState | Promise<PrState>;
  clock?: Clock;
  isAlive?: (pid: number) => boolean;
}

type RunAnswer = { prUrl?: string; tasks: Array<{ id: string; notes: string[] }>; verdict?: { action?: string; detail: string }; issueUrl?: string; error?: string };

const RUN_STEPS: readonly string[] = ["plan.start", "plan.verdict", "plan.note_tasks", "plan.grill_opened", "plan.relint_refused", "plan.error",
  "plan.not_run", "plan.credential_refused", "pr.opened"];

/** What the run's own ledger rows say it did. Its `plan.start` row holds the whole brief, which binds it to this operation. */
async function readRunAnswer(ledgerPath: string, run: NonNullable<Progress["run"]>): Promise<RunAnswer | undefined> {
  const read = await readLedgerUnionRawLinesAsync(dirname(ledgerPath), { sinceTs: run.startedAt, refuseIncomplete: true,
    keep: (line) => line.includes('"plan.') || line.includes('"pr.opened"') });
  if (!read.ok || read.unread.length > 0) return undefined;
  const rows = read.rawLines.flatMap((line): Array<Record<string, unknown>> => {
    try { return [JSON.parse(line) as Record<string, unknown>]; } catch (error) { void error; return []; /* a torn line is no evidence */ }
  });
  const runId = rows.find((row) => row.step === "plan.start" && typeof row.brief === "string" && digest(row.brief) === run.briefDigest)?.run_id;
  const mine = runId === undefined ? [] : rows.filter((row) => row.run_id === runId && RUN_STEPS.includes(String(row.step)));
  const last = (step: string) => mine.filter((row) => row.step === step).at(-1);
  const text = (value: unknown) => typeof value === "string" && value.length > 0 ? value : undefined;
  const verdict = last("plan.verdict");
  const refused = last("plan.relint_refused")?.violations;
  return {
    prUrl: text(last("pr.opened")?.pr_url), tasks: (last("plan.note_tasks")?.tasks ?? []) as RunAnswer["tasks"],
    ...(verdict ? { verdict: { action: text(verdict.action), detail: text(verdict.detail) ?? "" } } : {}),
    issueUrl: text(last("plan.grill_opened")?.issue_url),
    error: text(last("plan.error")?.error) ?? text(last("plan.not_run")?.reason) ?? text(last("plan.credential_refused")?.reason) ??
      (Array.isArray(refused) ? `the plan check refused it: ${refused.slice(0, 3).join("; ")}` : undefined),
  };
}

/**
 * Plans the waiting notes of one product, one run at a time and up to {@link PRODUCT_NOTES_PER_RUN} notes a run. A note a
 * shared run did not answer is planned alone next, so one note can neither block nor hide another.
 */
export function productNotesPlanner(options: ProductNotesPlannerOptions): (tick: ProductNotesTick) => Promise<ProductNotesReport> {
  const clock = options.clock ?? systemClock;
  const ports = [options.gateway, ...(options.otherGateways ?? [])];
  const runState = (run: { operationId: string; since: string }) => planRunState({ ledgerPath: options.ledgerPath, ports, isAlive: options.isAlive }, run);
  const write = (progress: Progress) => { writeAtomic(join(options.stateDir, PRODUCT_NOTES_PROGRESS_FILE), `${JSON.stringify(progress)}\n`); };
  const later = (ms: number) => fixedClock(clock.now() + ms).iso();

  const failed = (own: NoteProgress | undefined, reason: string): NoteProgress => {
    const failures = (own?.failures ?? 0) + 1;
    return { failures, alone: true, reason: reason.slice(0, 600),
      retryAt: later(Math.min(PRODUCT_NOTE_RETRY_MS * 2 ** (failures - 1), PRODUCT_NOTE_LONGEST_RETRY_MS)) };
  };
  const answered = (own: NoteProgress | undefined, id: string, answer: RunAnswer, shared: boolean): NoteProgress => {
    const { verdict } = answer;
    const done = (outcome: NonNullable<NoteProgress["outcome"]>): NoteProgress => ({ failures: 0, outcome });
    const tasks = answer.tasks.filter((task) => task.notes.includes(id)).map((task) => task.id);
    // Only one note was asked about, so whatever the run answered is about it. In a shared run the answer must name it.
    const named = !shared || (verdict?.detail.includes(id) ?? false);
    if (answer.prUrl !== undefined && (tasks.length > 0 || !shared)) {
      return done({ state: "planned", prUrl: answer.prUrl, tasks, inPlan: false, built: false, checkedAt: clock.iso() });
    }
    if (verdict?.action === "no_action" && named) return done({ state: "covered", detail: verdict.detail });
    if (answer.prUrl !== undefined && named) return done({ state: "covered", detail: verdict!.detail });
    if (verdict?.action === "grill" && !shared) return done({ state: "question", detail: verdict.detail, ...(answer.issueUrl ? { issueUrl: answer.issueUrl } : {}) });
    if (shared && answer.error === undefined && verdict !== undefined) return { failures: own?.failures ?? 0, alone: true };
    return failed(own, answer.error ?? "the plan run ended and gave no answer");
  };

  /** Moves a planned note on: into the plan, then built, or closed when its pull request was closed unmerged. */
  const followed = async (own: NoteProgress, tick: ProductNotesTick): Promise<NoteProgress> => {
    const { outcome } = own;
    if (outcome?.state !== "planned" || outcome.built) return own;
    const inPlan = outcome.inPlan || (outcome.tasks.length > 0 && outcome.tasks.every(tick.inPlan));
    // A task the plan withdrew and that never merged is no work left to wait for; one that merged first still counts.
    const buildable = outcome.tasks.filter((id) => tick.isMerged(id) || tick.isWithdrawn?.(id) !== true);
    if (inPlan && outcome.tasks.length > 0 && buildable.length === 0) {
      return { ...own, outcome: { state: "covered", detail: `The plan withdrew every task of this look (${outcome.tasks.join(", ")}) without building any of them.` } };
    }
    const built = inPlan && buildable.length > 0 && buildable.every(tick.isMerged);
    if (inPlan) return outcome.inPlan && !built ? own : { ...own, outcome: { ...outcome, inPlan, built } };
    if (clock.now() - Date.parse(outcome.checkedAt) < PRODUCT_NOTE_PR_CHECK_MS) return own;
    const pr = await options.prState(outcome.prUrl);
    return { ...own, outcome: pr === "closed" ? { state: "closed", prUrl: outcome.prUrl }
      : { ...outcome, checkedAt: clock.iso(), ...(pr === "merged" ? { inPlan: true } : {}) } };
  };

  return async (tick) => {
    const notes = readProductNotes(options.stateDir);
    if (notes.length === 0) return { outcome: "none", notes: [], hold: false };
    const progress = readProgress(options.stateDir);
    const before = JSON.stringify(progress);
    for (const [id, own] of Object.entries(progress.notes)) progress.notes[id] = await followed(own, tick);
    const save = () => { if (JSON.stringify(progress) !== before) write(progress); };

    const { run } = progress;
    if (run) {
      const state = await runState({ operationId: run.operationId, since: run.startedAt });
      const answer = state === "live" || state === "unread" ? undefined : await readRunAnswer(options.ledgerPath, run);
      if (answer === undefined) {
        save();
        return { outcome: "in_flight", notes: run.notes, reason: state === "live" ? "plan_run_live" : "ledger_unreadable", hold: true };
      }
      for (const id of run.notes) progress.notes[id] = answered(progress.notes[id], id, answer, run.notes.length > 1);
      delete progress.run;
    }
    save();

    const waiting = notes.filter(({ id }) => progress.notes[id]?.outcome === undefined);
    if (waiting.length === 0) return { outcome: "none", notes: [], hold: false };
    const dueAt = ({ id }: ProductNote) => Date.parse(progress.notes[id]?.retryAt ?? "") || 0;
    const due = waiting.filter((note) => dueAt(note) <= clock.now());
    if (due.length === 0) return { outcome: "waiting", notes: waiting.map(({ id }) => id), reason: "retry_later", hold: true, dueAtMs: Math.min(...waiting.map(dueAt)) };
    // A play is looked at in a run of its own, after everything a person asked for.
    due.sort((a, b) => Number(a.playReport !== undefined) - Number(b.playReport !== undefined));
    const isAlone = ({ id, playReport }: ProductNote) => playReport !== undefined || progress.notes[id]?.alone === true;
    const batch = isAlone(due[0]!) ? [due[0]!] : due.filter((note) => !isAlone(note)).slice(0, PRODUCT_NOTES_PER_RUN);
    const ids = batch.map(({ id }) => id);

    const holdNow = async () => {
      const other = drainedQueueRun(options.stateDir, options.repository);
      return other !== undefined && ["live", "unread"].includes(await runState(other)) ? "another_plan_run_is_live"
        : options.gateway.productPlan === undefined ? "handoff_unavailable" : tick.admissionHold();
    };
    let held = await holdNow();
    // Read once nothing else stops the plan. The read takes time, so the holds are asked again.
    const openPrs = held === undefined ? await readOpenPullRequests(tick.openPrTitles) : [];
    held ??= await holdNow();
    if (held !== undefined) return { outcome: "held", notes: ids, reason: held, hold: true };
    const startedAt = clock.iso();
    const operationId = digest(`product-notes\n${ids.join("\n")}\n${startedAt}`);
    // The operation id makes each try's brief its own, so a retry never reads an earlier run's rows as its answer.
    const asked = batch[0]!.playReport === undefined ? productNotesBrief(options.repository, batch, openPrs)
      : playNoteBrief(options.repository, batch[0]!, openPrs, earlierPlayNotes(options.stateDir, batch[0]!.id));
    const brief = `${asked}\n\nOperation: ${operationId}`;
    // Written before the hand-off: a crash after this line never starts a second run beside the first.
    write({ ...progress, run: { operationId, startedAt, briefDigest: digest(brief), notes: ids } });
    // The gateway ledgers the child's fate and is not expected to reject.
    void options.gateway.productPlan!({ operationId, mode: "create", brief, repoRoot: options.checkout })
      .catch((error: unknown) => { process.stderr.write(`product notes plan hand-off rejected: ${String(error)}\n`); });
    return { outcome: "started", notes: ids, hold: true };
  };
}

/** Whether a notes run is recorded as started and not yet read as ended; the drained queue's planner then waits its turn. */
export const productNotesRunRecorded = (stateDir: string): boolean => readProgress(stateDir).run !== undefined;
