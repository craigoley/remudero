/**
 * lib/triage-session-drafts.ts (W1-T17902) — the host files a session's complete task draft.
 *
 * A cloud session cannot reserve a task id, so it adds a feedback entry whose `task_draft` is one task record with no
 * id. This pass checks the draft, reserves the id, writes the machine-filing header and hands the record to the task
 * files landing. The entry then says which task it became, or why it was refused. Every filed draft waits at
 * `verify: human` for the machine-filing judge.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { isMap, isScalar, isSeq, parse as parseYaml, parseDocument, Scalar, YAMLSeq, type Pair, type YAMLMap } from "yaml";

import { systemClock, type Clock } from "./clock.js";
import { feedbackEntryRepoPath, stageFeedbackStatus, WAITING_TASK_DRAFT, type FeedbackEntry } from "./feedback.js";
import { slug } from "./feedback-docket.js";
import {
  feedbackRecordDigest, readQueuedFeedbackRecords, setAsideTaskFiles, stagedTaskFileTexts,
  type TaskFileInput, type TaskFilesLandingResult,
} from "./feedback-landing.js";
import { isRulingShaped } from "./machine-filing-judge.js";
import { MACHINE_SHARD_LINT_OPTIONS, machineShardFilingRefusal, machineShardHeaderLines, machineShardRisk } from "./machine-filing.js";
import { SESSION_DRAFT_ORIGIN, parseTasksFromYaml, type Plan, type Task } from "./plan.js";
import { planDestinationRepository, type PlanDestinationRepository } from "./plan-destination.js";
import { lintTask, planGateProofViolations, promoteIntroducedPlanOnlyDiagnostics } from "./task-linter.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

const TRACKING = "refs/remotes/origin/main";
/** The id a draft is checked under, before one is reserved. */
const UNRESERVED_ID = "W1-T0";
/** The host writes these, whatever the draft says. */
const HOST_WRITTEN = new Set(["id", "origin", "verify", "author_class", "risk_ruling", "status", "attempts", "risk", "band_meaning"]);
/** Each of these states something only the operator or the host decides, so a draft that sets one is refused, not trimmed. */
const NOT_THE_SESSIONS = ["expedite", "operator_build", "hand_built", "new_path_approval_ref", "moved_from", "pr", "retirement", "retired_status"];
const RISK_ORDER = ["low", "medium", "high"];
/** How long a draft that could not be filed waits while main has not moved. */
const RETRY_MS = 15 * 60_000;
const STATE_FILE = "session-drafts.json";

type Log = (step: string, extra?: Record<string, unknown>) => void;
type Git = (args: string[]) => Promise<string>;

/** One entry that carries a draft, and the exact text main holds for it. */
export interface SessionDraftEntry { entry: FeedbackEntry; text: string }

export interface SessionDraftPorts {
  stateDir: string;
  stateRoot: string;
  /** The `repo:` of the tasks this host files. A draft for another repository is left for the host that files those. */
  repo: string;
  log: Log;
  destination: () => ReturnType<typeof planDestinationRepository>;
  /** Git in the plan destination checkout. */
  git: (at: PlanDestinationRepository) => Git;
  /** Both catalogs as one plan, a merged task's status saying so. Throws when either cannot be read. */
  catalog: () => Promise<Plan>;
  pathExists: (path: string) => boolean;
  /** Reserve one id for the branch that lands task files, and give one back when nothing was filed under it. */
  reserve: (at: PlanDestinationRepository) => Promise<string>;
  release: (taskId: string, reason: string) => Promise<void>;
  land: (at: PlanDestinationRepository, input: TaskFileInput) => Promise<TaskFilesLandingResult>;
  clock?: Clock;
}

const reasonOf = (error: unknown): string => String((error as Error)?.message ?? error);

async function draftsOnMain(git: Git): Promise<SessionDraftEntry[]> {
  let listed: string;
  try {
    listed = await git(["grep", "-l", "-E", WAITING_TASK_DRAFT.source, TRACKING, "--", "plan/feedback"]);
  } catch (error) {
    // git grep exits 1 with nothing on stderr when no entry carries a draft; every other failure is a failed read.
    const failed = error as { status?: unknown; code?: unknown; stderr?: unknown };
    if ((failed.status ?? failed.code) === 1 && String(failed.stderr ?? "").trim() === "") return [];
    throw error;
  }
  const paths = listed.split("\n").map((line) => line.slice(TRACKING.length + 1)).filter((path) => path.endsWith(".yaml"));
  const drafts: SessionDraftEntry[] = [];
  for (const path of paths.sort()) {
    const text = await git(["show", `${TRACKING}:${path}`]);
    const entry = parseYaml(text) as FeedbackEntry | null;
    if (entry !== null && typeof entry === "object" && path === feedbackEntryRepoPath(entry.id)) drafts.push({ entry, text });
  }
  return drafts;
}

/** The entry as this host has answered it: a queued answer is newer than main until it lands. */
function withQueuedAnswers(drafts: SessionDraftEntry[], stateRoot: string): SessionDraftEntry[] {
  const queued = readQueuedFeedbackRecords(stateRoot);
  return drafts.map((draft) => {
    const answered = queued.get(feedbackEntryRepoPath(draft.entry.id));
    return answered === undefined ? draft : { ...draft, entry: answered as unknown as FeedbackEntry };
  });
}

/** The repository a draft names, or undefined when it cannot be read; an unreadable draft is this host's to refuse. */
function repoOfDraft(entry: FeedbackEntry): string | undefined {
  try {
    const parsed = parseYaml(String(entry.task_draft)) as unknown;
    const repo = ((Array.isArray(parsed) ? parsed[0] : parsed) as { repo?: unknown } | null)?.repo;
    return typeof repo === "string" ? repo : undefined;
  } catch (error) {
    void error; // The filing check parses it again and puts the parser's own words in the entry.
    return undefined;
  }
}

/**
 * The record this draft becomes, under `taskId`: the draft's own text and comments, with the host's lines in place of
 * every line the host writes. Throws with the reason when the draft is not one complete record.
 */
export function sessionDraftRecord(entry: Pick<FeedbackEntry, "id" | "task_draft">, taskId: string): string {
  if (typeof entry.task_draft !== "string") throw new Error("task_draft must be text that holds one task record");
  const doc = parseDocument(entry.task_draft);
  if (doc.errors.length > 0) throw new Error(`task_draft is not valid YAML: ${doc.errors[0]!.message}`);
  const records = isSeq(doc.contents) ? doc.contents.items : [doc.contents];
  const record = records[0];
  if (records.length !== 1 || !isMap(record)) throw new Error("task_draft must hold exactly one task record");
  const nameOf = (pair: Pair): string => String(isScalar(pair.key) ? pair.key.value : pair.key);
  const refused = record.items.map(nameOf).filter((key) => NOT_THE_SESSIONS.includes(key));
  if (refused.length > 0) throw new Error(`task_draft sets ${refused.join(", ")}, which only the operator or this host may set`);
  const given = record.toJS(doc) as { files?: unknown; risk?: unknown; band_meaning?: unknown };
  const files = Array.isArray(given.files) ? given.files.map(String) : [];
  const header = (parseYaml(machineShardHeaderLines(files).map((line) => line.trim()).join("\n")) ?? {}) as Record<string, unknown>;
  if (RISK_ORDER.indexOf(String(given.risk)) > RISK_ORDER.indexOf(machineShardRisk(files))) header.risk = given.risk;
  if (given.band_meaning !== undefined && header.risk === given.risk) header.band_meaning = given.band_meaning;
  const kept = record.items.filter((pair) => !HOST_WRITTEN.has(nameOf(pair)));
  const first = kept.findIndex((pair) => nameOf(pair) === "title") + 1;
  const host = Object.entries({ ...header, origin: `${SESSION_DRAFT_ORIGIN}${entry.id}` }).map(([key, value]) => doc.createPair(key, value));
  (record as YAMLMap).items = [doc.createPair(new Scalar("id"), taskId), ...kept.slice(0, first), ...host, ...kept.slice(first)] as typeof record.items;
  const seq = new YAMLSeq();
  seq.items = [record];
  doc.contents = seq as unknown as typeof doc.contents;
  return doc.toString({ lineWidth: 0 });
}

/**
 * Where the record is filed. The plan lint sets a new test aside only when its name is the record's own slug, so the
 * record is named after the one new test it declares; a title is cut at 60 characters and would miss a longer name.
 */
function recordPath(folder: string, taskId: string, text: string, pathExists: (path: string) => boolean): string {
  const [{ title, files }] = parseYaml(text) as [{ title: unknown; files?: unknown }];
  const tests = (Array.isArray(files) ? files.map(String) : []).flatMap((f) => pathExists(f) ? [] : /([^/]+)\.test\.ts$/.exec(f)?.[1] ?? []);
  return `${folder}/${taskId}-${tests.length === 1 ? slug(tests[0]!, 120) : slug(String(title), 60)}.yaml`;
}

const sameTitle = (title: unknown): string => String(title).trim().toLowerCase().replace(/\s+/g, " ");

/** Why this draft may not be filed: what the landing's own lint would say, now and once the judge releases it. */
function refusalOf(folder: string, text: string, catalog: Plan, staged: readonly Task[], pathExists: (path: string) => boolean): string | undefined {
  const source = recordPath(folder, UNRESERVED_ID, text, pathExists);
  const [task] = parseTasksFromYaml(text, source, undefined, {}, "preserve-external");
  const title = sameTitle(task!.title);
  const twin = [...catalog.tasks.filter((t) => t.retirement === undefined), ...staged].find((t) => sameTitle(t.title) === title);
  if (twin !== undefined) return `the draft repeats the title of ${twin.id}, which is already filed`;
  const byId = new Map(catalog.byId).set(task!.id, task!);
  const refused = machineShardFilingRefusal(text, source, { catalog: { tasks: [...catalog.tasks, task!], byId }, pathExists });
  if (refused !== undefined) return refused;
  // A record that lints only while parked would wait for ever: the judge's release writes `verify: auto` and is linted then.
  const forms = isRulingShaped(task!) ? [task!] : [task!, { ...task!, verify: "auto" as const }];
  const blocks = forms.flatMap((form) => promoteIntroducedPlanOnlyDiagnostics(lintTask(form, { ...MACHINE_SHARD_LINT_OPTIONS, baseAcceptance: [] }).violations, undefined, true))
    // That release carries the judge's ruling, which is what machine-author-verify asks for.
    .filter((v) => v.severity === "block" && v.check !== "machine-author-verify").map((v) => `${v.check}: ${v.message}`);
  blocks.push(...planGateProofViolations(task!).map((v) => `${v.check}: ${v.message}`));
  return blocks.length > 0 ? [...new Set(blocks)].join("; ") : undefined;
}

interface PassState { sha: string; at: number; waiting: Record<string, string> }

function readPassState(stateDir: string): PassState | undefined {
  try {
    return JSON.parse(readFileSync(join(stateDir, STATE_FILE), "utf8")) as PassState;
  } catch (error) {
    void error; // Absent or torn: the pass is due, and it writes the file again.
    return undefined;
  }
}

function writePassState(stateDir: string, state: PassState): void {
  const path = join(stateDir, STATE_FILE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.${process.pid}.tmp`, `${JSON.stringify(state)}\n`, "utf8");
  renameSync(`${path}.${process.pid}.tmp`, path);
}

/** Older preflights rejected a failed reservation read; those persisted answers must be tried again. */
function unreadReservation(reason: string | undefined): boolean {
  if (reason === undefined) return false;
  const header = "the plan preflight refused it: [task-id-existence] task-id-existence: FAILED -- the following added id(s) are HELD by a different reservation holder:";
  if (!reason.startsWith(header) || reason.includes("; [") || reason.split("task-id-existence: FAILED --").length !== 2) return false;
  const rows = reason.split("\n").filter((line) => /^ {2}[A-Z][A-Z0-9]*-T(?:[0-9]+[A-Za-z]?|<n>) -- /.test(line));
  return rows.length > 0 && rows.every((line) => /^ {2}([A-Z][A-Z0-9]*-T(?:[0-9]+[A-Za-z]?|<n>)) -- holder unreadable \(could not (?:fetch|read) refs\/rmd-id\/\1\)/.test(line));
}

const mine = (repo: string) => ({ entry }: SessionDraftEntry): boolean =>
  (entry.status === "new" || (entry.status === "rejected" && unreadReservation(entry.draft_outcome))) && (repoOfDraft(entry) ?? repo) === repo;

/** Whether a draft waits that this host has not tried since main last moved, or whose last try is old enough to repeat. */
export async function sessionDraftsDue(p: Pick<SessionDraftPorts, "stateDir" | "stateRoot" | "repo" | "destination" | "git" | "clock">): Promise<boolean> {
  const at = p.destination();
  if (at.outcome !== "named") return false;
  const git = p.git(at);
  if (!withQueuedAnswers(await draftsOnMain(git), p.stateRoot).some(mine(p.repo))) return false;
  const last = readPassState(p.stateDir);
  return last === undefined || last.sha !== (await git(["rev-parse", TRACKING])).trim() || (p.clock ?? systemClock).now() - last.at >= RETRY_MS;
}

/**
 * File every waiting draft once. A draft stays `new` until its record is in a landing pull request or on main, so an
 * entry never names a task the landing went on to refuse; a record set aside after that takes its answer back.
 */
export async function runSessionDraftPass(p: SessionDraftPorts): Promise<void> {
  const at = p.destination();
  if (at.outcome === "off") return;
  const before = readPassState(p.stateDir);
  const waiting: Record<string, string> = {};
  const wait = (id: string, reason: string): void => {
    waiting[id] = reason;
    if (before?.waiting[id] !== reason) p.log("session_draft.waiting", { feedback_id: id, reason });
  };
  if (at.outcome !== "named") return p.log("session_draft.waiting", { reason: `the plan destination is unreadable: ${at.reason}` });
  const git = p.git(at);
  await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", `+refs/heads/main:${TRACKING}`]);
  const sha = (await git(["rev-parse", TRACKING])).trim();
  const folder = `${relative(at.checkoutDir, resolveRepoLayout(at.checkoutDir).planDir)}/tasks.d`;
  const drafts = withQueuedAnswers(await draftsOnMain(git), p.stateRoot);

  // W1-T18889: a refused draft gives its id back, and the plan may not name an id that nothing holds. An entry that quoted
  // one kept every feedback filing off main for an hour, so a reason keeps only the ids of filed tasks and of task files waiting to land.
  let holds: (id: string) => boolean = () => false;
  const answer = (draft: SessionDraftEntry, status: "accepted" | "rejected", said: string, proposalPr?: string): void => {
    const outcome = status === "accepted" ? said : said.replace(/\b[A-Z][A-Z0-9]*-T\d+[A-Za-z]?\b/g, (id) => holds(id) ? id : "W1-T<n>");
    stageFeedbackStatus(at.checkoutDir, draft.entry.id, status, {
      draft: { entry: draft.entry, outcome }, ...(proposalPr === undefined ? {} : { proposalPr }),
      land: { stateRoot: p.stateRoot, basis: feedbackRecordDigest(draft.text) },
    });
    p.log(status === "accepted" ? "session_draft.filed" : "session_draft.refused", { feedback_id: draft.entry.id, outcome });
  };

  const open = drafts.filter(mine(p.repo));
  const accepted = drafts.filter(({ entry }) => entry.status === "accepted" && entry.draft_outcome);
  try {
    if (open.length > 0 || accepted.length > 0) {
      const tasksOf = (text: string): Task[] => parseTasksFromYaml(text, "a waiting task file", undefined, {}, "preserve-external");
      const setAside = setAsideTaskFiles(p.stateRoot, SESSION_DRAFT_ORIGIN);
      const refusedFor = (id: string) => setAside.find((f) => f.origin === `${SESSION_DRAFT_ORIGIN}${id}` && !unreadReservation(f.reason));
      const recalled = accepted.filter(({ entry }) => refusedFor(entry.id) !== undefined);
      if (open.length === 0 && recalled.length === 0) return;
      let catalog: Plan;
      try {
        catalog = await p.catalog();
        holds = (id) => catalog.byId.has(id) || stagedTaskFileTexts(p.stateRoot).some((f) => tasksOf(f.text).some((t) => t.id === id));
      } catch (error) {
        // An unread catalog proves nothing about a draft, so each one waits with the reason for a later pass.
        for (const { entry } of open) wait(entry.id, `a task catalog could not be read: ${reasonOf(error)}`);
        return;
      }
      for (const draft of recalled) {
        const refusal = refusedFor(draft.entry.id)!;
        const isRefiled = (t: Pick<Task, "origin">) => t.origin === refusal.origin;
        if (!catalog.tasks.some(isRefiled) && !stagedTaskFileTexts(p.stateRoot).some(isRefiled)) answer(draft, "rejected", refusal.reason);
      }
      for (const draft of open) {
        const { entry } = draft;
        const origin = `${SESSION_DRAFT_ORIGIN}${entry.id}`;
        const staged = stagedTaskFileTexts(p.stateRoot);
        const filed = catalog.tasks.find((t) => t.origin === origin);
        const held = staged.find((f) => f.origin === origin);
        if (filed !== undefined) { answer(draft, "accepted", filed.id); continue; }
        if (held !== undefined) {
          const id = tasksOf(held.text)[0]!.id;
          if (held.prUrl === undefined) wait(entry.id, `${id} waits for its landing pull request`);
          else answer(draft, "accepted", id, held.prUrl);
          continue;
        }
        const earlier = refusedFor(entry.id);
        if (earlier !== undefined) { answer(draft, "rejected", earlier.reason); continue; }
        let refusal: string | undefined;
        try {
          refusal = refusalOf(folder, sessionDraftRecord(entry, UNRESERVED_ID), catalog, staged.flatMap((f) => tasksOf(f.text)), p.pathExists);
        } catch (error) {
          // A check that threw refuses the draft in its own words; nothing has an id yet.
          refusal = reasonOf(error);
        }
        if (refusal !== undefined) { answer(draft, "rejected", refusal); continue; }
        await file(p, at, folder, draft, { answer, wait });
      }
    }
  } finally {
    writePassState(p.stateDir, { sha, at: (p.clock ?? systemClock).now(), waiting });
  }
}

async function file(p: SessionDraftPorts, at: PlanDestinationRepository, folder: string, draft: SessionDraftEntry, to: {
  answer: (draft: SessionDraftEntry, status: "accepted" | "rejected", outcome: string, proposalPr?: string) => void;
  wait: (id: string, reason: string) => void;
}): Promise<void> {
  const { entry } = draft;
  let taskId: string;
  try {
    taskId = await p.reserve(at);
  } catch (error) {
    // Nothing was written, so the draft waits and the next pass asks for an id again.
    return to.wait(entry.id, `no task id could be reserved: ${reasonOf(error)}`);
  }
  const content = sessionDraftRecord(entry, taskId);
  const relPath = recordPath(folder, taskId, content, p.pathExists);
  let result: TaskFilesLandingResult;
  try {
    result = await p.land(at, { relPath, content, newFile: true,
      claim: `the session draft ${entry.id} is filed as ${taskId}`, proof: `grep: id: ${taskId} in ${relPath}` });
  } catch (error) {
    // A landing that threw may have staged the file first; then the next pass adopts it, id and all.
    if (!stagedTaskFileTexts(p.stateRoot).some((f) => f.relPath === relPath)) await p.release(taskId, "the landing failed before it staged the draft");
    return to.wait(entry.id, `the landing failed: ${reasonOf(error)}`);
  }
  if (result.landed.includes(relPath)) return to.answer(draft, "accepted", taskId, result.prUrl);
  const refused = [...result.refused, ...result.setAside].find((r) => r.path === relPath);
  if (refused === undefined) return to.wait(entry.id, `${taskId} waits for its landing pull request${result.error ? `: ${result.error}` : ""}`);
  await p.release(taskId, refused.reason);
  // A check that ran out of time or found main itself red says nothing about the draft.
  if (refused.timedOut === true || refused.mainRed === true) to.wait(entry.id, refused.reason);
  else to.answer(draft, "rejected", refused.reason);
}

/** The git a pass runs in the plan destination checkout. */
export const sessionDraftGit = (at: PlanDestinationRepository): Git => (args) => hostWorktreeGitAsync(at.checkoutDir, args, { maxBuffer: 1 << 26 });

/** Whether a declared path is in the checkout this host builds from. */
export const inCheckout = (root: string) => (path: string): boolean => existsSync(join(root, path));
