/**
 * lib/plain-language-gardener.ts (W1-T12044): files a task to rewrite the text that is hardest to read.
 *
 * Its inventory is the report of scripts/prose-load.mjs. A pass ranks files by how hard they are to read times how
 * often they are read, and files one rewrite task for the first file that has none. It never edits text itself.
 *
 * The task's `origin:` carries the measurements it was filed for, so the plan is the memory of what was filed: it still
 * holds a file back when this gardener's own state is lost. After the rewrite lands, the pass measures the file on
 * origin/main and keeps both measurements in {@link plainLanguageRewritesPath}. A class is credited or debited by that
 * change, never by the merge of the filing.
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { readEscalationOpsSnapshot } from "./escalation-referent.js";
import { stagedTaskFileOrigins } from "./feedback-landing.js";
import { readFileIfExists, writeAtomic } from "./fs-race-safe.js";
import {
  foldGardenEffects, gardenStatePath, prepareGardenTaskIds, readGardenState, runGardenAsync,
  type GardenAction, type GardenCheckout, type GardenEffect, type GardenerDeps, type GardenSpec, type GardenTaskIdMinter,
} from "./gardener.js";
import { ledgerRowsFor } from "./ledger-union.js";
import { machineShardLandingGuard, renderMachineShard } from "./machine-filing.js";
import type { OpsCatalogSnapshot } from "./ops-catalog-source.js";
import { planDestinationRepository } from "./plan-destination.js";
import { retirementHoldsOrigin, taskLandedOnMain, type Task } from "./plan.js";
import { selectorShadowPlanTasks } from "./selector-shadow-gardener.js";
import { execFileRouted } from "./spawn-helper.js";
import { withTempDir } from "./tmp.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

export const PLAIN_LANGUAGE_GARDEN_NAME = "plain-language";
/** The measurement this gardener reads. A checkout without it has nothing to garden. */
export const PROSE_LOAD_SCRIPT = join("scripts", "prose-load.mjs");
/** It has to name the words not to use, so its own count of them is no defect, and it is never ranked. */
const GLOSSARY = "docs/glossary.md";
const REWRITE = "rewrite";
const DAY_MS = 24 * 60 * 60_000;
/** bound kind: calibrated. Sessions older than this say little about what is read now. */
const SESSION_WINDOW_DAYS = 30;
/** bound kind: backstop. The script takes about a second on this repository; one that hangs must not hold the pass. */
const PROSE_LOAD_TIMEOUT_MS = 10 * 60_000;

/** The kinds whose entries are files a task can rewrite. A commit subject and a filed title are records, and a command's
 *  help is one entry of a shared source file. */
const REWRITE_KINDS = ["agent-rules", "documents", "code-comments", "escalations"] as const;
type RewriteKind = (typeof REWRITE_KINDS)[number];

/** The three counts of scripts/prose-load.mjs that add up to its score. */
export interface ProseMeasurements { longSentences: number; capitalWords: number; avoidedWords: number }
type ProseFile = ProseMeasurements & { file: string };
interface ProseReport { glossary: { unread?: string }; kinds: Record<string, { unread?: string; worstFiles?: ProseFile[] }> }
type RewriteTask = Pick<Task, "id" | "status" | "origin" | "retirement" | "superseded_by" | "files" | "repo">;
interface RewriteTarget { kind: RewriteKind; file: string; measured: ProseMeasurements }
interface RankedText extends RewriteTarget { reads: number; rank: number }
/** One landed rewrite: what the file measured when its task was filed, and on origin/main after the task landed. */
export interface MeasuredRewrite {
  task_id: string;
  kind: RewriteKind;
  file: string;
  before: ProseMeasurements;
  /** Null when the file is no longer on origin/main, so nothing says whether the rewrite helped. */
  after: ProseMeasurements | null;
  improved: boolean | null;
  measured_at: string;
}
interface PlainLanguageInventory {
  ranked: RankedText[];
  /** The first ranked file that may be filed now. */
  next?: RankedText;
  rewrites: MeasuredRewrite[];
  /** The rewrites this pass measured first. */
  settled: MeasuredRewrite[];
  open: number;
  readsFrom: "ledger" | "size";
  unreadKinds: string[];
}
interface RewriteAction extends GardenAction<typeof REWRITE> { origin: string; text: RankedText }
type PlainLanguageGarden = GardenSpec<typeof REWRITE, PlainLanguageInventory, RewriteAction, GardenCheckout>;

export interface PlainLanguageSources {
  mintTaskId: GardenTaskIdMinter;
  /** The ops catalog, whose tasks count as filed too. Absent: the instance's own. */
  opsSnapshot?: () => Promise<OpsCatalogSnapshot | undefined> | OpsCatalogSnapshot | undefined;
}

export const proseScore = (m: ProseMeasurements): number => m.longSentences + m.capitalWords + m.avoidedWords;
const sameMeasurements = (a: ProseMeasurements, b: ProseMeasurements): boolean =>
  a.longSentences === b.longSentences && a.capitalWords === b.capitalWords && a.avoidedWords === b.avoidedWords;
const countsOf = ({ longSentences, capitalWords, avoidedWords }: ProseMeasurements): ProseMeasurements => ({ longSentences, capitalWords, avoidedWords });

/** `plain-language:<kind>:<file>#long<n>-capitals<n>-glossary<n>` */
export function rewriteOrigin({ kind, file, measured }: RewriteTarget): string {
  return `${PLAIN_LANGUAGE_GARDEN_NAME}:${kind}:${file}#long${measured.longSentences}-capitals${measured.capitalWords}-glossary${measured.avoidedWords}`;
}

function parseRewriteOrigin(origin: string | undefined): RewriteTarget | undefined {
  const m = /^plain-language:([a-z-]+):(.+)#long(\d+)-capitals(\d+)-glossary(\d+)$/.exec(origin ?? "");
  const kind = REWRITE_KINDS.find((k) => k === m?.[1]);
  if (!m || kind === undefined) return undefined;
  return { kind, file: m[2]!, measured: { longSentences: Number(m[3]), capitalWords: Number(m[4]), avoidedWords: Number(m[5]) } };
}

export function plainLanguageRewritesPath(stateDir: string): string {
  return join(stateDir, "plain-language-rewrites.json");
}

/** The landed rewrites measured so far. A damaged file throws: read as empty, it would file the same text again. */
export function readMeasuredRewrites(stateDir: string): MeasuredRewrite[] {
  const saved = readFileIfExists(plainLanguageRewritesPath(stateDir));
  const rewrites: unknown = saved === undefined ? [] : (JSON.parse(saved) as { rewrites?: unknown }).rewrites;
  if (!Array.isArray(rewrites)) throw new Error("plain-language: the record of measured rewrites is unreadable");
  return rewrites as MeasuredRewrite[];
}

/** The JSON line scripts/prose-load.mjs prints last for the tree at `root`. The script never fails on what it measures. */
async function proseLoad(repoRoot: string, root: string): Promise<ProseReport> {
  const { stdout } = await execFileRouted(process.execPath, [join(repoRoot, PROSE_LOAD_SCRIPT), "--root", root],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 1 << 26, timeout: PROSE_LOAD_TIMEOUT_MS });
  const report = JSON.parse(stdout.trimEnd().split("\n").at(-1)!) as ProseReport;
  // Without the glossary every count of its words is zero, which would read as an improvement.
  if (report.glossary.unread !== undefined) throw new Error(`plain-language: the glossary was not read: ${report.glossary.unread}`);
  return report;
}

/** One file's text, measured by the same script in a tree that holds only it and the glossary. The report of the whole
 *  repository lists the ten worst files of a kind, and a file that was rewritten well has left that list. */
function measureText(repoRoot: string, kind: RewriteKind, file: string, text: string): Promise<ProseMeasurements> {
  return withTempDir("plain-language", async (root) => {
    for (const [path, content] of [[GLOSSARY, readFileIfExists(join(repoRoot, GLOSSARY)) ?? ""], [file, text]] as const) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const measured = (await proseLoad(repoRoot, root)).kinds[kind];
    if (measured?.worstFiles === undefined) throw new Error(`plain-language: ${file} was not measured: ${measured?.unread}`);
    // Only a file with something to count is listed.
    return countsOf(measured.worstFiles.find((row) => row.file === file) ?? { longSentences: 0, capitalWords: 0, avoidedWords: 0 });
  });
}

/** A generated file is changed by its generator, so a rewrite of it is lost at the next run. */
function isGenerated(root: string, file: string): boolean {
  const head = (readFileIfExists(join(root, file)) ?? "").split("\n", 5).join("\n");
  return /\bauto-?generated\b|\bdo not edit\b/i.test(head);
}

/** The tasks of both catalogs. An ops catalog that cannot be read throws, so the pass files nothing it cannot check. */
async function readTasks(deps: Pick<GardenerDeps, "repoRoot" | "stateDir">, sources: PlainLanguageSources): Promise<RewriteTask[]> {
  // The shared reader returns the plan's whole task records; its declared type names fewer of their fields.
  const tasks = selectorShadowPlanTasks(deps.repoRoot) as RewriteTask[];
  if (sources.opsSnapshot === undefined && planDestinationRepository(deps.stateDir).outcome === "unreadable") throw new Error("plain-language: the plan destination is unreadable");
  const ops = await (sources.opsSnapshot ?? (() => readEscalationOpsSnapshot(deps.stateDir)))();
  if (ops === undefined) return tasks;
  if (ops.outcome !== "ok" || ops.plan === undefined) throw new Error(`plain-language: the ops catalog is unreadable (${ops.outcome})`);
  const known = new Set(tasks.map((t) => t.id));
  return [...tasks, ...ops.plan.tasks.filter((t) => !known.has(t.id))];
}

/**
 * How many build and fix sessions loaded a file. The ledger has one `worker.assignment` row for each session, with its
 * task: each of them is given CLAUDE.md's rules, and opens the source files its task declares. A row with a `lane` is a
 * judge or a reviewer, which gets neither. Undefined when the ledger cannot be read whole.
 */
async function readSessions(stateDir: string, tasks: readonly RewriteTask[], clock: Clock): Promise<((file: string) => number) | undefined> {
  const since = fixedClock(clock.now() - SESSION_WINDOW_DAYS * DAY_MS).iso();
  const read = await ledgerRowsFor(stateDir, { steps: ["worker.assignment"], since }, { refuseIncomplete: true });
  if (!read.ok) return undefined;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const sessions = new Map<string, number>();
  for (const row of read.rows) {
    const task = byId.get(String(row.task_id));
    if (row.lane !== undefined || (task !== undefined && task.repo !== "remudero")) continue;
    for (const file of new Set(["CLAUDE.md", ...(task?.files ?? [])])) sessions.set(file, (sessions.get(file) ?? 0) + 1);
  }
  return (file) => sessions.get(file) ?? 0;
}

/** Every file of the report by score times reads, highest first. A document is read once. Another file is read as often
 *  as sessions loaded it. When no row says so, its size stands in: a file of average size counts as one read. */
function rankTexts(root: string, report: ProseReport, sessions: ((file: string) => number) | undefined): RankedText[] {
  const texts = REWRITE_KINDS.flatMap((kind) => (report.kinds[kind]?.worstFiles ?? [])
    .map((row): RewriteTarget => ({ kind, file: row.file, measured: countsOf(row) }))).filter(({ file }) => file !== GLOSSARY && !isGenerated(root, file));
  const sizes = new Map(texts.filter(({ kind }) => kind !== "documents").map(({ file }) => [file, statSync(join(root, file)).size]));
  const averageSize = [...sizes.values()].reduce((sum, size) => sum + size, 0) / Math.max(1, sizes.size);
  return texts.map((text) => {
    const reads = text.kind === "documents" ? 1 : sessions?.(text.file) || sizes.get(text.file)! / averageSize;
    return { ...text, reads, rank: proseScore(text.measured) * reads };
  }).sort((a, b) => b.rank - a.rank || (a.file < b.file ? -1 : 1));
}

async function readInventory(deps: GardenerDeps, sources: PlainLanguageSources, clock: Clock): Promise<PlainLanguageInventory> {
  // The queue is read before the plan: a file that leaves it in between is then already in the plan.
  const staged = stagedTaskFileOrigins(join(deps.stateDir, "..")).map(({ origin }) => parseRewriteOrigin(origin));
  const tasks = await readTasks(deps, sources);
  const git = (args: string[]) => hostWorktreeGitAsync(deps.repoRoot, args, { maxBuffer: 1 << 26 });
  const report = await proseLoad(deps.repoRoot, deps.repoRoot);

  const rewrites = readMeasuredRewrites(deps.stateDir);
  const settled: MeasuredRewrite[] = [];
  const filed: RewriteTarget[] = [];
  const open = new Set(staged.flatMap((target) => (target === undefined ? [] : [target.file])));
  for (const task of tasks) {
    const target = parseRewriteOrigin(task.origin);
    if (target === undefined) continue;
    filed.push(target);
    if (rewrites.some((r) => r.task_id === task.id)) continue;
    if (task.retirement !== undefined) {
      const successorLanded = task.superseded_by !== undefined && await taskLandedOnMain(task.superseded_by, git);
      if (retirementHoldsOrigin(task, () => successorLanded)) open.add(target.file);
      continue;
    }
    if (task.status !== "merged" && task.status !== "done" && !await taskLandedOnMain(task.id, git)) {
      open.add(target.file);
      continue;
    }
    const present = (await git(["ls-tree", "--name-only", "origin/main", "--", target.file])).trim() !== "";
    const after = present ? await measureText(deps.repoRoot, target.kind, target.file, await git(["show", `origin/main:${target.file}`])) : null;
    settled.push({ task_id: task.id, kind: target.kind, file: target.file, before: target.measured, after,
      improved: after && proseScore(after) < proseScore(target.measured), measured_at: clock.iso() });
  }
  const measured = [...rewrites, ...settled];
  if (settled.length > 0) writeAtomic(plainLanguageRewritesPath(deps.stateDir), JSON.stringify({ rewrites: measured }, null, 2) + "\n");

  const sessions = await readSessions(deps.stateDir, tasks, clock);
  const ranked = rankTexts(deps.repoRoot, report, sessions);
  const declined = readGardenState(gardenStatePath(deps.stateDir, PLAIN_LANGUAGE_GARDEN_NAME), [REWRITE]).declinedTargets ?? [];
  const sameText = (a: Pick<RewriteTarget, "kind" | "file">, b: RankedText): boolean => a.kind === b.kind && a.file === b.file;
  /** The text was filed at these measurements before, or a rewrite left it at them without an improvement. */
  const held = (text: RankedText): boolean => filed.some((f) => sameText(f, text) && sameMeasurements(f.measured, text.measured)) ||
    measured.some((r) => sameText(r, text) && r.improved === false && r.after !== null && sameMeasurements(r.after, text.measured)) ||
    declined.some((d) => d.target === rewriteOrigin(text));
  return { ranked, next: ranked.find((text) => !open.has(text.file) && !held(text)), rewrites: measured, settled, open: open.size,
    readsFrom: sessions === undefined ? "size" : "ledger", unreadKinds: REWRITE_KINDS.filter((kind) => report.kinds[kind]?.unread !== undefined) };
}

/** What a task rewrites in the file, in the words of its title. */
function subjectOf({ kind, file }: RewriteTarget): string {
  return kind === "code-comments" ? `the comments of ${file}` : kind === "escalations" ? `the messages in ${file}` : file;
}

/** The rules of docs/plain-language.md the text breaks, most broken first. */
function brokenRules(m: ProseMeasurements): string[] {
  return [
    { count: m.longSentences, rule: "rule 1, one sentence with one idea", what: "sentences over 25 words" },
    { count: m.capitalWords, rule: "rule 9, normal capitals", what: "words in capitals" },
    { count: m.avoidedWords, rule: "rule 2, one word with one meaning", what: `words ${GLOSSARY} says not to use` },
  ].filter(({ count }) => count > 0).sort((a, b) => b.count - a.count).map(({ count, rule, what }) => `${rule} (${count} ${what})`);
}

/**
 * The rewrite task. It is filed on a dispatch hold: lint-plan admits a machine record at `verify: human` only for the
 * kinds it lists, or on an explicit hold, and this kind is not listed. The operator's release starts the rewrite.
 */
export function renderRewriteTask(text: RankedText, taskId: string): string {
  const { file, measured } = text;
  const subject = subjectOf(text);
  const score = proseScore(measured);
  const rulesFile = file === "CLAUDE.md";
  const rendered = renderMachineShard({
    taskId,
    title: `Rewrite ${subject} so that a reader understands it the first time`,
    origin: rewriteOrigin(text),
    // AGENTS.md is generated from the headlines of CLAUDE.md, and a check refuses a stale copy.
    files: rulesFile ? [file, "AGENTS.md"] : [file],
    design: [
      `Rewrite ${subject} by the rules in docs/plain-language.md. It breaks these most: ${brokenRules(measured).join("; ")}.`,
      "Keep every rule, every number and every machine-read token exactly as it is. A machine-read token is a task id, a trailer, a proof line, a ledger step name, a path, a flag or a name in code.",
      "Change words only, and no code. If the text is long, rewrite its hardest parts first: the count must fall, and it need not reach zero.",
      `Measure with \`node ${PROSE_LOAD_SCRIPT}\`.`,
      ...(rulesFile ? ["Run `npm run agents-md` after the rewrite."] : []),
    ].join("\n"),
    acceptance: [{
      claim: `${subject} has fewer than ${score} long sentences, words in capitals and glossary words not to use together`,
      proof: `unit test: ${taskId}: the rewritten text measures below ${score}`,
    }],
    // The claim says "part", not "token": the machine-filing backstop reads a claim's "token" as a credential.
    invariants: { declared: [{
      slug: "meaning-kept", statement: "The rewrite keeps every rule, every number and every machine-read token of the text.",
      claim: `every rule, number and machine-read part of ${subject} is still there`,
      proof: `unit test: ${taskId}: the rewrite keeps every rule, number and machine-read part`, guard: true,
    }] },
    note: "DISPATCH HOLD: an operator releases this rewrite. Filed by the plain-language gardener (W1-T12044). MACHINE-AUTHORED.",
    rationale: [
      `Measured by ${PROSE_LOAD_SCRIPT}: ${measured.longSentences} sentences over 25 words, ${measured.capitalWords} words in capitals and ${measured.avoidedWords} words ${GLOSSARY} says not to use.`,
      `Reads counted: ${Math.round(text.reads * 100) / 100}. A document counts as 1, another file as the sessions that loaded it in ${SESSION_WINDOW_DAYS} days, or by its size when no session is recorded.`,
    ],
  });
  if (rendered.refused !== undefined) throw new Error(`plain-language: the drafted task failed lint: ${rendered.refused}`);
  return rendered.text.replace("\n  status: queued\n", "\n  status: queued\n  dispatch_hold: true\n");
}

export function plainLanguageGardenSpec(deps: GardenerDeps, sources: PlainLanguageSources): PlainLanguageGarden {
  const clock = deps.clock ?? systemClock;
  const day = (): string => clock.iso().slice(0, 10);
  return {
    name: PLAIN_LANGUAGE_GARDEN_NAME,
    classes: [REWRITE],
    measuredLater: [REWRITE],
    cheapFingerprint: day,
    inventory: () => { throw new Error("plain-language: the inventory needs its awaited read"); },
    inventoryAsync: () => readInventory(deps, sources, clock),
    fingerprint: ({ next }) => `${day()}:${next === undefined ? "" : rewriteOrigin(next)}`,
    unfinished: ({ next }) => next !== undefined,
    candidates: ({ next }) => (next === undefined ? [] : [{
      class: REWRITE, target: rewriteOrigin(next), origin: rewriteOrigin(next), text: next,
      reason: `${next.file} scores ${proseScore(next.measured)} and is read ${next.reads} times`,
    }]),
    pendingTargets: (plan) => plan.actions.map((action) => ({ class: action.class, target: action.target })),
    scorecard: ({ ranked, rewrites, settled, open, readsFrom, unreadKinds }) => ({
      ranked: ranked.slice(0, 5).map(({ kind, file, measured, reads }) => ({ kind, file, score: proseScore(measured), reads })),
      reads_from: readsFrom, open_rewrites: open, rewrites_measured: settled,
      improved: rewrites.filter((r) => r.improved === true).length, not_improved: rewrites.filter((r) => r.improved === false).length,
      ...(unreadKinds.length > 0 ? { unread_kinds: unreadKinds } : {}),
    }),
    landingRefusal: machineShardLandingGuard(deps),
    prepare: (workspace, plan, async) => prepareGardenTaskIds(workspace, plan.actions.length, sources.mintTaskId, async),
    apply: (workspace, plan, _scorecard, heldIds) => {
      const [action] = plan.actions;
      const taskId = heldIds?.[0];
      if (action === undefined) return undefined;
      if (taskId === undefined) throw new Error("plain-language: the task id was not reserved");
      const slug = action.text.file.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(-60).replace(/^-|-$/g, "");
      const path = join("plan", "tasks.d", `${taskId}-rewrite-${slug}.yaml`);
      writeAtomic(join(workspace.root, path), renderRewriteTask(action.text, taskId));
      return {
        paths: [path],
        title: `chore(plan): file a rewrite of ${basename(action.text.file)}`.slice(0, 100),
        body: `${action.text.file} is the text that is hardest to read, weighed by how often it is read, and no open task rewrites it.\n\n` +
          `## Acceptance\n\n- claim: the rewrite of ${action.text.file} is filed as one task on hold\n  proof: grep: ${action.origin.replace(/[.\[\]*^$\\()+?{}|]/g, "\\$&")} in ${path}`,
      };
    },
  };
}

/** One pass, then the class is scored by every measured rewrite. A rewrite is scored once, by its task id. The score goes
 *  into this gardener's own state: the overseer owns the effects file and refuses a verdict it did not issue. */
export async function runPlainLanguageGarden(spec: PlainLanguageGarden, deps: GardenerDeps): Promise<void> {
  await runGardenAsync(spec, deps);
  const path = gardenStatePath(deps.stateDir, spec.name);
  if (!existsSync(path)) return;
  const effects = readMeasuredRewrites(deps.stateDir).filter((r) => r.improved !== null).map((r): GardenEffect => ({
    id: `rewrite:${r.task_id}`, actionClass: REWRITE, verdict: r.improved ? "credit" : "debit", kind: "effect", at: r.measured_at }));
  const { state, applied } = foldGardenEffects(readGardenState(path, spec.classes), effects, spec.measuredLater);
  if (applied.length > 0) writeAtomic(path, JSON.stringify(state, null, 2) + "\n");
}
