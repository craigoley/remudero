import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createScanner, SyntaxKind } from "./typescript-scanner.js";

import { measuredRemedies, type MeasuredRemedy } from "./after-check.js";
import { backlogCitedSteps } from "./backlog-gardener.js";
import { clockFromMillisFn, systemClock, type Clock } from "./clock.js";
import { CI_FRICTION_LEDGER_STEPS } from "./ci-friction-gardener.js";
import { slug } from "./feedback-docket.js";
import { loadPlan, loadPlanFromYaml, newTestPath, type Task } from "./plan.js";
import { plainTestSlug } from "./rule-suites.js";
import { prepareGardenTaskIds, gardenLedgerBucket, type GardenTaskIdMinter, type GardenAction, type GardenCheckout, type GardenerDeps, type GardenPlan, type GardenSpec, type Outcome } from "./gardener.js";
import { readMainHistory } from "./main-history.js";
import { ghTextAsync } from "./github-transport.js";
import { readLedgerUnionRecordsSync } from "./ledger-union.js";
import {
  machineShardCriterionLines, machineShardDesign, machineShardFilingRefusal, machineShardInvariantClaims, machineShardLandingGuard,
  machineShardLintRefusal, renderMachineShard, withoutRulingBlock, type MachineShardInvariant, type MachineShardPaths,
} from "./machine-filing.js";
import { INVARIANT_DECL_RE, NO_INVARIANTS_RE } from "./task-linter.js";
import { planCheapFingerprint, planInventory, type PlanInventory } from "./plan-gardener.js";
import { parseOwnerRepoFromRemoteUrl } from "./onboard/inventory.js";
import { readEscalationOpsSnapshot } from "./escalation-referent.js";
import type { OpsCatalogSnapshot } from "./ops-catalog-source.js";
import { planDestinationRepository } from "./plan-destination.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { readScoutLedgerRows } from "./scout-ledger-rows.js";
import { exchangeRepeats, isAttemptEnd, isRepeatCause, REPEATS_READ_STEP, repeatFaults, repeatPhrase, repeatRows, type RepeatFault, type RepeatHeld, type RepeatPorts } from "./scout-repeats.js";
import { hostWorktreeGit, hostWorktreeGitAsync } from "./worktree-git.js";

/**
 * lib/scout-gardener.ts (W1-T5454) — the fleet looks for work nobody has asked for.
 *
 * Every other gardener tends what already exists and reacts to one narrow signal. This one starts from
 * the ledger as a whole: a step whose name carries a failure shape (`failed`, `refused`, `unavailable`,
 * `escalated`, `unhealthy`) that keeps landing rows in BOTH halves of the trailing window, or whose rows say
 * a value is above its own target on every day of it (W1-T17991), and that no
 * queued task, no recently merged task and no gardener's own scorecard accounts for, is filed through
 * the shared machine-filing path. The machine-filing judge rules on the record; this module never
 * chooses `verify:` or `risk:`.
 *
 * One class only (`file-uncovered-symptom`). It is judged by its fixes, not by the merge of a filing: a week after a filed
 * fix merges, the after-check compares the symptom's fall with that of steps nobody fixed, and the overseer credits or debits
 * the class (W1-T19758). The survival counts in the scorecard are a report and decide nothing (W1-T19759): they used to judge the
 * class within a day of each filing's merge, on whichever older fixes happened to end their week that day.
 */

/** The one class this gardener acts in. */
export type ScoutClass = "file-uncovered-symptom";
export const SCOUT_CLASSES: readonly ScoutClass[] = ["file-uncovered-symptom"];

/** The trailing window the inventory reads; each half of it is counted separately. */
export const SCOUT_WINDOW_MS = 7 * 24 * 3_600_000;
/** How long after a scout-filed task merges its symptom is measured, and the window it is measured against. */
export const SCOUT_SURVIVAL_WINDOW_MS = SCOUT_WINDOW_MS;
/** A merged task covers a symptom for this long; also how far back merged tasks are read. */
export const SCOUT_MERGED_COVERAGE_MS = SCOUT_WINDOW_MS;
/** A scout pass is at most hourly: the signal it reads moves in days, not minutes. */
export const SCOUT_MIN_INTERVAL_MS = 60 * 60 * 1000;

/**
 * BACKSTOP, not the control (W1-T5454): the scout files nothing while more than this share of the open
 * queue carries no declared priority. The queue grew 225 to 266 in a day while 32 tasks merged
 * (W1-T4941), so a producer needs a bound that does not depend on its own judgement being right. The
 * backlog gardener places every unprioritized task but names no share target of its own at this HEAD,
 * so this is the scout's own figure; a backlog target, if one is ever added, should replace it.
 */
export const SCOUT_UNPRIORITIZED_SHARE_BOUND = 0.25;

/** Step names that carry a failure shape. Only dotted names are considered: a cited step must be citable. */
const FAILURE_SHAPE = /failed|refused|unavailable|escalated|unhealthy/;
const DOTTED_STEP = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/;
const EXPECTED_RECOVERY_STEP = "inbox.draft_escalated";
const DRAFT_ERROR_STEPS = new Set(["inbox.draft_error", "inbox.draft_escalation_error"]);
/** W1-T12842: the author preflight's own verdict rows (scripts/preflight-author.mjs), named so a rename cannot drop them. */
export const AUTHOR_PREFLIGHT_SYMPTOM_STEPS: readonly string[] = ["author_preflight.refused", "author_preflight.failed"];

/** W1-T17991: a step named for a value above its own limit. A word such as "exceeded" is left out: a wait that ran out is often healthy. */
const OVER_LIMIT_STEP = /(?:^|[._])over_(?:target|budget|limit|ceiling|bound|cap)$/;

/**
 * W1-T17991: a row that says a measured value is above its own target, by its name or by its numbers (`core_share`
 * beside `target_share`). OBSERVED 2026-12-22: `ledger.rotation_core_over_target` landed on every rotation for a
 * week, nothing read it, and it carries no failure word. It is 1 of the 1,345 steps that week held.
 */
export function rowOverOwnTarget(row: Record<string, unknown>): boolean {
  if (typeof row.step !== "string" || !DOTTED_STEP.test(row.step)) return false;
  if (OVER_LIMIT_STEP.test(row.step)) return true;
  return Object.entries(row).some(([key, target]) => {
    if (!key.startsWith("target_") || typeof target !== "number") return false;
    const unit = key.slice("target".length);
    return Object.entries(row).some(([name, value]) => name !== key && name.endsWith(unit) && typeof value === "number" && value > target);
  });
}

/** What such a row measured, without the fields every row carries. */
const ROW_ENVELOPE = new Set(["ts", "step", "run_id", "task_id", "host", "actor", "actor_pid", "lane", "gardener_origin"]);
const overTargetReading = (row: Record<string, unknown>): string =>
  JSON.stringify(Object.fromEntries(Object.entries(row).filter(([key]) => !ROW_ENVELOPE.has(key)))).slice(0, 300);

export const scoutOrigin = (step: string): string => `scout:${step}`;

/** A stable reason class: changing counts, ids and quoted details do not name a new cause. */
export function scoutCauseKey(step: string, reason: string): string {
  const words = reason.replace(/"[^"]*"|'[^']*'|`[^`]*`/g, " ")
    .replace(/\b[0-9a-f]{7,40}\b|\d+/gi, " ").toLowerCase().replace(/[^a-z]+/g, " ").trim();
  return words === "" ? step : `${step}#${slug(words, 40).replace(/-+$/, "")}`;
}

/** The ledger step a scout origin's name reads: the name itself, or the part before the cause. */
export const scoutStep = (key: string): string => key.split("#", 1)[0]!;
const rowReason = (row: Record<string, unknown>): string =>
  [row.reason, row.error, row.last_error].find((value): value is string => typeof value === "string" && value.trim() !== "") ?? "";
export const rowMatchesCause = (row: Record<string, unknown>, key: string): boolean =>
  row.step === scoutStep(key) && (!key.includes("#") || scoutCauseKey(scoutStep(key), rowReason(row)) === key);

export function isFailureShapedStep(step: string): boolean {
  return DOTTED_STEP.test(step) && step !== EXPECTED_RECOVERY_STEP &&
    (DRAFT_ERROR_STEPS.has(step) || AUTHOR_PREFLIGHT_SYMPTOM_STEPS.includes(step) || FAILURE_SHAPE.test(step));
}

export interface ScoutSymptom {
  step: string;
  /** Present only when this step carries multiple reason classes in the window. */
  cause?: string;
  /** Rows in the older half of the window. */
  older: number;
  /** Rows in the newer half. */
  newer: number;
  total: number;
  /** Repo paths the rows themselves name in `file` or `module`, when they exist. */
  files: string[];
  /** The five most frequent row explanations, normalized as bounded single-line data. */
  reasons: string[];
  /** W1-T17991: the rows say a value is above its own target; `reasons` is then what the newest row measured. */
  overTarget?: boolean;
  /** W1-T13208: `files` came from a merged investigation of this step, not from the rows. */
  investigated?: boolean;
  /** W1-T18568: `step` names a cause, not a ledger step: one task or pull request kept ending this way on some daemon. */
  repeat?: RepeatFault;
  /** W1-T18977: another test, on main or claimed by a task record, already has the name this step gives. */
  nameTaken?: boolean;
  /** The scout's own earlier fixes of this step that merged, newest first. The step is back, so none of them ended it. */
  earlier?: ScoutEarlierFix[];
  /** W1-T19760: a merged scout fix of a like failure whose step fell further than most steps nobody fixed. */
  held?: ScoutHeldFix;
}

/** One merged fix that was measured and held, for the builder of a like failure. */
export interface ScoutHeldFix extends Pick<MeasuredRemedy, "before" | "after" | "compared" | "fellAsFar"> {
  task: string;
  commit: string;
  merged: string;
  /** What makes it alike: both records name this file, or both steps end in this word. */
  alike: { file: string } | { word: string };
}

/** One merged fix of a step that came back. */
export interface ScoutEarlierFix {
  task: string;
  commit: string;
  /** The UTC day it merged. */
  merged: string;
  /** The rows its own record counted when it was filed. */
  rows?: number;
  /** Whether its record quoted a reason today's rows still give; absent when it quoted none. */
  sameReason?: boolean;
}

type ScoutFilingSymptom = Omit<ScoutSymptom, "reasons"> & { reasons?: string[] };

export interface ScoutAction extends GardenAction<ScoutClass> {
  symptom: ScoutFilingSymptom;
  origin: string;
  draft?: { id: string; path: string; files: string[]; investigation?: boolean };
  retire?: true;
}

export interface ScoutInventory {
  rederive: ScoutAction[];
  /** W1-T13208: the queued fix drafts that declare only a test file, by why each was left alone. */
  testOnlyDrafts: ScoutLeftDrafts;
  symptoms: ScoutSymptom[];
  covered: string[];
  uncovered: ScoutSymptom[];
  /** W1-T18568: each repeated cause, and the tasks that already track it. */
  repeats: Array<{ cause: string; covered_by: string[]; held?: RepeatHeld }>;
  /** The uncovered symptoms this pass may file, costliest first, at most `budget`. */
  selected: ScoutSymptom[];
  /** Tasks the fleet merged in the trailing day: the most one pass may file. */
  budget: number;
  openQueue: number;
  unprioritizedShare: number;
  blocked: boolean;
  tracked: Array<{ step: string; task: string; verdict: "credit" | "debit" | "pending" | "unmerged" | "investigation"; before?: number; after?: number }>;
}

export interface ScoutSources {
  clock: Clock;
  repoRoot: string;
  /** Failure-shaped rows since the given instant, or exactly the given steps' rows when `steps` is set. */
  ledger: (sinceIso: string, steps?: readonly string[]) => readonly Record<string, unknown>[];
  /** Absent: this checkout's plan with the ops catalog's tasks beside it, read by `inventoryAsync`. */
  plan: () => PlanInventory;
  /** The ops catalog, where the scout's records are filed. Absent: the configured plan destination's; undefined when there is none. */
  opsSnapshot?: () => Promise<OpsCatalogSnapshot | undefined> | OpsCatalogSnapshot | undefined;
  /** Task id → the instant its merge reached main, for merges since the given instant. `credited` holds the tasks whose plan record says merged. */
  mergedTasks: (sinceIso: string, credited: ReadonlySet<string>) => ReadonlyMap<string, number>;
  mergedLastDay: () => number;
  /** Of these tasks, those whose build is on main, with the commit and the UTC day it merged, however long ago. Awaited: it reads all of main's history. */
  mergedCommits: (ids: readonly string[]) => Promise<ReadonlyMap<string, { commit: string; merged: string }>>;
  /** W1-T19760: the scout's merged fixes that the after-check measured. */
  measuredFixes: () => readonly MeasuredRemedy[];
  /** Steps a gardener's own scorecard already prices: covered by definition. */
  pricedSteps: () => ReadonlySet<string>;
  fileExists: (path: string) => boolean;
  /** THE RESERVATION PATH (`ciLearningTaskIdMinter`, run-task.ts), never `max(id)+1`. */
  mintTaskId: GardenTaskIdMinter;
  /** Open run PRs, read completely; a failed read must stop draft rewrites. */
  openRunTasks?: () => ReadonlySet<string>;
  /** W1-T16172: of these record paths, those main holds unchanged since the given instant. Read off the loop by
   *  `inventoryAsync`; absent, no record is shown to be a window old and none is retired as quiet. */
  settledRecords?: (paths: readonly string[], sinceIso: string) => ReadonlySet<string>;
  /** W1-T18568: the way to every daemon's repeated endings. Absent, the scout asks nobody. */
  repeats?: RepeatPorts;
}

/** Rank only tracked source string literals, never paths guessed from the step name. */
function scoutSourceTexts(repoRoot: string): Array<{ path: string; text: string }> {
  // Code only: a data file such as scripts/write-only-ledger-step-baseline.json lists step names and writes none.
  const paths = hostWorktreeGit(repoRoot, ["ls-files", "-z", "--", "src/", "scripts/"]).split("\0").filter((path) => /\.(?:[cm]?[jt]s|sh)$/.test(path));
  return paths.map((path) => ({ path, text: readFileSync(join(repoRoot, path), "utf8") }));
}

/** Count only scanner literals; an unrecognized non-advancing token is unavailable evidence. With `ending`, count instead the
 *  text a composed step name ends in: a whole literal, or the end of a template (`${name}.<ending>`). With `logged`, count
 *  only a literal in a place that writes a row: a call's first argument (`log("…")`) or a later one the
 *  row's fields follow (`record(log, "…", { … })`), a `step:` or `event:` field,
 *  or the value a constant, a condition or a return hands to one. A comparison and a list only read the name. */
export function countScoutStepLiterals(path: string, text: string, step: string,
  scanner = createScanner(true, undefined, text), { ending = false, logged = false } = {}): number {
  let count = 0;
  const templateBraces: number[] = [];
  let previous = "=";
  let beforePrevious = "";
  for (let token = scanner.scan(); token !== SyntaxKind.EndOfFile; token = scanner.scan()) {
    if ((token === SyntaxKind.SlashToken || token === SyntaxKind.SlashEqualsToken) &&
        /^(?:=|\(|\[|\{|,|:|\?|return|case|=>|!|&&|\|\||\?\?)$/.test(previous)) token = scanner.reScanSlashToken();
    if (token === SyntaxKind.PrivateIdentifier && scanner.getTokenEnd() === scanner.getTokenStart()) {
      scanner.reScanHashToken();
      // A bare hash is a script comment; private identifiers already advance normally.
      const newline = text.indexOf("\n", scanner.getTokenEnd());
      scanner.resetTokenState(newline < 0 ? text.length : newline + 1);
      continue;
    }
    if (token === SyntaxKind.TemplateHead) templateBraces.push(0);
    else if (token === SyntaxKind.OpenBraceToken && templateBraces.length > 0) templateBraces[templateBraces.length - 1]++;
    else if (token === SyntaxKind.CloseBraceToken && templateBraces.length > 0) {
      if (templateBraces[templateBraces.length - 1] === 0) {
        token = scanner.reScanTemplateToken(false);
        if (token === SyntaxKind.TemplateTail) templateBraces.pop();
      } else templateBraces[templateBraces.length - 1]--;
    }
    if (scanner.getTokenEnd() <= scanner.getTokenStart()) {
      throw new Error(`scout gardener: source scanner did not advance in ${path} at ${scanner.getTokenStart()}`);
    }
    const writes = (): boolean => previous === ":" ? /^(?:step$|event$|["'`])/.test(beforePrevious)
      : previous === "(" ? callWritesRow(beforePrevious, scanner)
      : previous === "," ? scanner.lookAhead(() => scanner.scan() === SyntaxKind.CommaToken && scanner.scan() === SyntaxKind.OpenBraceToken) : /^(?:=|\?|return)$/.test(previous);
    if ((token === SyntaxKind.StringLiteral || token === SyntaxKind.NoSubstitutionTemplateLiteral) && scanner.getTokenValue() === step && (!logged || writes())) count++;
    if (ending && token === SyntaxKind.TemplateTail && scanner.getTokenValue() === `.${step}`) count++;
    beforePrevious = previous;
    previous = scanner.getTokenText();
  }
  return count;
}
/** Is the literal just scanned the step of a call that writes a row? Such a call passes the row's fields after the name; a
 *  look-up helper, whatever its name (`last("…")?.violations`), takes the name alone. Only a `log` writes without fields. */
function callWritesRow(callee: string, scanner: ReturnType<typeof createScanner>): boolean {
  if (!/^(?:[\w$]+|\?\.)$/.test(callee) || STEP_READER_CALL.test(callee)) return false;
  return /log$/i.test(callee) || scanner.lookAhead(() => scanner.scan()) === SyntaxKind.CommaToken;
}

/** Calls that take a step name to look rows up, not to write one, also when an argument follows it. */
const STEP_READER_CALL = /^(?:if|while|switch|return|includes|has|get|test|startsWith|endsWith|indexOf|add|Set|Map)$/;

/**
 * The files that write `step`: those holding its whole name, else those holding the rest of it after a first part the
 * code adds. OBSERVED 2026-12-23: `ci-friction.garden_filing_failed` is written as `${spec.name}.garden_filing_failed` and
 * `shadow.review.hosted_ci.unavailable` by a logger that adds `shadow.`, so each became a task that only names its writer
 * (W1-T18295, W1-T18302). The rest must be two words or more, because "failed" alone is written everywhere.
 * A file that logs the name comes before one that only looks its rows up, however often: readers outnumber the writer.
 */
function scoutWriters(repoRoot: string, step: string, corpus = scoutSourceTexts(repoRoot)): string[] {
  const count = (f: { path: string; text: string }, wanted: string, place: { ending?: boolean; logged?: boolean } = {}): number =>
    f.text.includes(wanted) ? countScoutStepLiterals(f.path, f.text, wanted, undefined, place) : 0;
  const whole = corpus.map((f) => ({ ...f, count: count(f, step), named: count(f, step, { logged: true }) > 0 })).filter((f) => f.count > 0);
  const dot = step.indexOf(".");
  const rest = step.slice(dot + 1);
  // Of the files that share only the ending, one that also names the first part is the likelier writer.
  const found = whole.length > 0 || !/[._]/.test(rest) ? whole
    : corpus.map((f) => ({ ...f, count: count(f, rest, { ending: true }) })).filter((f) => f.count > 0)
      .map((f) => ({ ...f, named: count(f, step.slice(0, dot)) > 0 }));
  return found.sort((a, b) => Number(b.named) - Number(a.named) || b.count - a.count || a.path.localeCompare(b.path)).map((f) => f.path);
}

/** The files that hold a repeated ending's own words, one that writes them first; without any, those that write its step. */
function repeatWriters(repoRoot: string, fault: RepeatFault): string[] {
  const corpus = scoutSourceTexts(repoRoot);
  if (!isAttemptEnd(fault.step)) return scoutWriters(repoRoot, fault.step, corpus);
  const phrase = repeatPhrase(fault.ending);
  const holding = corpus.filter((f) => f.path.startsWith("src/") && f.text.includes(phrase))
    .map((f) => ({ path: f.path, writes: countScoutStepLiterals(f.path, f.text, phrase, undefined, { logged: true }) }));
  return holding.length === 0 ? scoutWriters(repoRoot, fault.step, corpus)
    : holding.sort((a, b) => b.writes - a.writes || a.path.localeCompare(b.path)).map((f) => f.path);
}

async function openScoutRuns(repoRoot: string): Promise<ReadonlySet<string>> {
  const remote = await hostWorktreeGitAsync(repoRoot, ["remote", "get-url", "origin"]);
  const repo = parseOwnerRepoFromRemoteUrl(remote.trim());
  if (!repo) throw new Error("scout gardener: origin does not identify a GitHub repository");
  const heads = await ghTextAsync(["api", "--paginate", `repos/${repo.owner}/${repo.repo}/pulls?state=open&per_page=100`, "--jq", ".[].head.ref"]);
  return new Set(heads.split("\n").flatMap((head) => /^run-(W\d+-T\d+)-\d+$/.exec(head.trim())?.[1] ?? []));
}

function requireScoutRuns(sources: ScoutSources): ReadonlySet<string> {
  if (!sources.openRunTasks) throw new Error("scout gardener: draft re-derivation requires an awaited open-run listing");
  return sources.openRunTasks();
}

/** W1-T13208: an investigation's one claim; a record whose first claim reads so asks for no fix. */
const investigationClaim = (step: string): string => `the code that writes ${step} is located and named`;
export const isScoutInvestigation = (t: Pick<Task, "acceptance">): boolean => /^the code that writes \S+ is located and named$/.test(t.acceptance?.[0]?.claim ?? "");
/** The origin of a filing for a step whose rows are mostly normal waits (see `withoutScoutWaits`): a plain count of them says nothing about its fix. */
const MOSTLY_WAITS = "scout:automerge.direct_merge_preflight_refused";
/**
 * W1-T19758: the step whose rows a merged scout filing should have made rarer, for the after-check. Undefined for a filing whose
 * success a row count cannot show: an investigation, a repeated ending, and an alarm that writes a row on good days too.
 */
export function scoutAfterCheck(task: Pick<Task, "origin" | "acceptance">): { step: string } | undefined {
  const step = task.origin?.startsWith("scout:") ? task.origin.slice("scout:".length) : undefined;
  if (step === undefined || isRepeatCause(step) || !isFailureShapedStep(step) || task.origin === MOSTLY_WAITS || isScoutInvestigation(task)) return undefined;
  return { step };
}
const INVESTIGATION_NOTE = "Filed by the scout gardener (W1-T5454) as an INVESTIGATION (W1-T13208): its builder locates and names the code that writes this step and changes no source. The scout files the fix record from the writer it names once this merges, and never debits an investigation for rows that continued. MACHINE-AUTHORED — the machine-filing judge releases it or escalates it to a person.";
const NO_WRITER_LINE = "The rows name no file of their own: locate the code that writes this step first, then fix its cause.";
const investigationTitle = (step: string): string => `THE SCOUT'S INVESTIGATION OF AN UNCOVERED RECURRING SYMPTOM — ${step}: locate and name the code that writes it, with no fix`;
const investigationLine = (step: string): string =>
  `This record is an INVESTIGATION: the code that writes ${step} was not located, so a builder delivers a test that drives the located writer and names its file as a line \`scout-writer: <path>\`, and no fix. The scout files the fix record from that file once this merges.`;

const symptomInvariant = (step: string, taskId: string, testPath: string): MachineShardInvariant => ({
  slug: "symptom-still-recorded",
  statement: `${step} is still written to the ledger whenever its failure really occurs; the fix ends the cause, not the record of it.`,
  claim: `${step} is still written to the ledger when its failure occurs`,
  proof: `grep: test("${taskId}: the symptom is still recorded when its failure occurs" in ${testPath}`,
  guard: true, // W1-T14924: preserves the ledger row the step writes today
});

/** The queued, unretired, never-attempted machine draft whose one declared file is its own scout test. */
function isTestOnlyScoutShape(t: Task): boolean {
  return t.status === "queued" && t.attempts === 0 && !t.retirement &&
    t.author_class === "machine" && t.origin?.startsWith("scout:") === true && t.files?.length === 1 &&
    /^test\/(?:[\w-]+\/){0,2}scout-[\w.-]+\.test\.ts$/.test(t.files[0]!);
}
const operatorRuled = (t: Task): boolean => t.risk_ruling?.verdict === "operator" || t.risk_ruling?.operator_release_pin !== undefined;

/** A test-only scout draft the scout may rewrite: an operator-ruled draft is left as it is. */
function isTestOnlyScout(t: Task): boolean {
  return isTestOnlyScoutShape(t) && !operatorRuled(t);
}

/** The files a merged investigation of `step` named, as `scout-writer: <path>` lines in its own test. */
function scoutInvestigatedWriters(sources: ScoutSources, plan: PlanInventory, merged: ReadonlyMap<string, number>, step: string): string[] {
  const named = new Set<string>();
  for (const t of plan.all) {
    const test = t.files?.[0];
    if (t.origin !== scoutOrigin(step) || !isScoutInvestigation(t) || test === undefined) continue;
    if (!(merged.has(t.id) || t.status === "merged" || t.status === "done") || !sources.fileExists(test)) continue;
    for (const m of readFileSync(join(sources.repoRoot, test), "utf8").matchAll(/^\s*(?:\/\/|#|\*)?\s*scout-writer:\s*((?:src|scripts)\/[\w./@-]+)\s*$/gm)) {
      if (sources.fileExists(m[1]!)) named.add(m[1]!);
    }
  }
  return [...named].slice(0, 3);
}

/** Replace (or insert before `before`, else append) one top-level `  key:` field of a single-record shard. */
function setField(lines: string[], key: string, block: string[], before?: string): string[] {
  const isField = (l: string): boolean => /^ {2}[A-Za-z_]+:/.test(l);
  const start = lines.findIndex((l) => l.startsWith(`  ${key}:`));
  if (start >= 0) {
    let end = start + 1;
    while (end < lines.length && !isField(lines[end]!)) end++;
    return [...lines.slice(0, start), ...block, ...lines.slice(end)];
  }
  const at = before === undefined ? -1 : lines.findIndex((l) => l.startsWith(`  ${before}:`));
  return at >= 0 ? [...lines.slice(0, at), ...block, ...lines.slice(at)] : [...lines, ...block];
}

type DraftSpec = NonNullable<ScoutAction["draft"]> & { step: string; origin: string };
type DraftRewrite = { text: string } | { refused: string } | { skipped: true };

/** The text a queued test-only fix draft becomes: its writers declared, or, with none located, an investigation. */
function scoutDraftRewrite(original: string, draft: DraftSpec, paths: MachineShardPaths): DraftRewrite {
  const task = loadPlanFromYaml(original, draft.path).tasks;
  const only = task[0]!;
  if (task.length !== 1 || only.id !== draft.id || !isTestOnlyScout(only) || only.origin !== draft.origin || only.files![0] !== draft.files.at(-1)) return { skipped: true };
  const q = (v: string): string => JSON.stringify(v);
  const testPath = draft.files.at(-1)!;
  let lines = withoutRulingBlock(original.trimEnd().split("\n"))
    .map((l) => (/^ {2}verify:/.test(l) ? "  verify: human" : l));
  lines = setField(lines, "files", ["  files:", ...draft.files.map((f) => `    - ${f}`)]);
  const declared = INVARIANT_DECL_RE.test(only.design ?? "") || NO_INVARIANTS_RE.test(only.design ?? "");
  const invariants = { declared: [symptomInvariant(draft.step, draft.id, testPath)] };
  if (!declared) lines = setField(lines, "design", [`  design: ${q(machineShardDesign(only.design, invariants))}`], "acceptance");
  const kept = only.acceptance ?? [];
  const acceptance = [
    ...(draft.investigation ? [{ claim: investigationClaim(draft.step), proof: `grep: test("${draft.id}: the writer of ${draft.step} is located and named" in ${testPath}` },
      ...kept.filter((c) => /^invariant:/.test(c.claim))] : kept),
    ...(declared ? [] : machineShardInvariantClaims(invariants)),
  ];
  if (draft.investigation || !declared) {
    lines = setField(lines, "acceptance", ["  acceptance:", ...acceptance.flatMap(machineShardCriterionLines)]);
  }
  const found = draft.files.slice(0, -1);
  const prose = (only.rationale ?? "").split("\n").filter((l, i, all) => l !== "" || i < all.length - 1);
  const rationale = draft.investigation ? [...prose.filter((l) => l !== NO_WRITER_LINE), investigationLine(draft.step)]
    : prose.map((l) => (l === NO_WRITER_LINE ? `The rows name no file; tracked source literals locate this step in: ${found.join(", ")}. Start there.` : l));
  if (draft.investigation) {
    lines = setField(lines, "title", [`  title: ${q(investigationTitle(draft.step))}`]);
    lines = setField(lines, "note", [`  note: ${q(INVESTIGATION_NOTE)}`]);
  }
  if (draft.investigation || prose.includes(NO_WRITER_LINE)) {
    const style = /^[ \t]/.test(rationale.find((l) => l !== "") ?? "") ? "|2" : "|";
    lines = setField(lines, "rationale", [`  rationale: ${style}`, ...rationale.map((l) => (l === "" ? "" : `    ${l}`))]);
  }
  const text = lines.join("\n");
  const refused = machineShardFilingRefusal(text, draft.path, paths) ?? machineShardLintRefusal(text, draft.path);
  return refused === undefined ? { text } : { refused };
}

function scoutRetirement(original: string, draft: DraftSpec, date: string, paths: MachineShardPaths): DraftRewrite {
  const tasks = loadPlanFromYaml(original, draft.path).tasks;
  const task = tasks[0];
  if (tasks.length !== 1 || !task || task.id !== draft.id || task.origin !== draft.origin || !unbuiltScout(task)) return { skipped: true };
  let lines = withoutRulingBlock(original.trimEnd().split("\n"));
  lines = setField(lines, "status", ["  status: blocked"]);
  lines = setField(lines, "retirement", [`  retirement: retired  # closed unbuilt ${date}: symptom absent 7d`], "attempts");
  lines = setField(lines, "verify", ["  verify: human"]);
  const text = lines.join("\n");
  const refused = machineShardFilingRefusal(text, draft.path, paths);
  return refused === undefined ? { text } : { refused };
}

/** W1-T13208: the queued fix drafts that declare only a test, by the reason each is left alone. */
export interface ScoutLeftDrafts {
  total: number;
  operator_ruled: number;
  no_shard: number;
  open_run: number;
  /** Passes every record-side condition and is rewritten by this pass. */
  rewritable: number;
  /** The rewrite was tried and refused: the refusing checks, by name. */
  rewrite_refused: Record<string, number>;
}

/** The checks that refused a rewrite, by name, without the task ids or messages that vary per draft. */
const refusalReason = (refused: string): string =>
  [...new Set(refused.split("; ").map((r) => r.replace(/^W\d+-T\d+: /, "").split(":")[0]!.trim()))].join(", ");

function scoutDrafts(sources: ScoutSources, plan: PlanInventory, merged: ReadonlyMap<string, number>): { rederive: ScoutAction[]; left: ScoutLeftDrafts } {
  const left: ScoutLeftDrafts = { total: 0, operator_ruled: 0, no_shard: 0, open_run: 0, rewritable: 0, rewrite_refused: {} };
  const demanding = plan.open.filter((t) => isTestOnlyScoutShape(t) && !isScoutInvestigation(t));
  left.total = demanding.length;
  left.operator_ruled = demanding.filter(operatorRuled).length;
  const drafts = plan.open.filter((t) => isTestOnlyScout(t) && plan.shards.has(t.id));
  left.no_shard = demanding.filter((t) => !operatorRuled(t) && !plan.shards.has(t.id)).length;
  if (drafts.length === 0) return { rederive: [], left };
  const active = requireScoutRuns(sources);
  let corpus: ReturnType<typeof scoutSourceTexts> | undefined;
  const paths: MachineShardPaths = { pathExists: (path) => existsSync(join(sources.repoRoot, path)) };
  const rederive = drafts.flatMap((task): ScoutAction[] => {
    // An investigation keeps its claim: it is rewritten only to declare a writer the source now locates.
    const investigating = isScoutInvestigation(task);
    if (active.has(task.id)) { if (!investigating) left.open_run++; return []; }
    const cause = task.origin!.slice("scout:".length);
    const step = scoutStep(cause);
    const located = scoutWriters(sources.repoRoot, step, corpus ??= scoutSourceTexts(sources.repoRoot)).slice(0, 3);
    const files = located.length > 0 ? located : scoutInvestigatedWriters(sources, plan, merged, cause);
    if (investigating && files.length === 0) return [];
    const draft: DraftSpec = { id: task.id, path: plan.shards.get(task.id)!, files: [...files, task.files![0]!], investigation: files.length === 0, step, origin: task.origin! };
    let reason: string | undefined;
    try {
      const rewrite = scoutDraftRewrite(readFileSync(join(sources.repoRoot, draft.path), "utf8"), draft, paths);
      if ("refused" in rewrite) reason = refusalReason(rewrite.refused);
    } catch (error) {
      reason = `unreadable: ${error instanceof Error ? error.name : "error"}`;
    }
    if (investigating) { /* an investigation is no fix demand: it is not counted */ }
    else if (reason === undefined) left.rewritable++;
    else left.rewrite_refused[reason] = (left.rewrite_refused[reason] ?? 0) + 1;
    return [{ class: "file-uncovered-symptom", target: step, origin: task.origin!,
      reason: files.length === 0
        ? `${task.id} declares only its test and its writer is not located; return it as an investigation to the machine-filing judge.`
        : `${task.id} declares only its test; return its writer scope to the machine-filing judge.`,
      symptom: { step, ...(cause.includes("#") ? { cause } : {}), older: 0, newer: 0, total: 0, files, reasons: [] },
      draft: { id: task.id, path: draft.path, files: draft.files, investigation: draft.investigation } }];
  });
  return { rederive, left };
}

const DAY_MS = 24 * 3_600_000;
const WINDOW_DAYS = SCOUT_WINDOW_MS / DAY_MS;
const iso = (ms: number): string => clockFromMillisFn(() => ms).iso();
const rowMs = (r: Record<string, unknown>): number => (typeof r.ts === "string" ? Date.parse(r.ts) : NaN);

/** Repo-looking paths a ledger row names in its own `file` or `module` field. */
function rowFiles(r: Record<string, unknown>): string[] {
  return [r.file, r.module].filter((v): v is string => typeof v === "string" && /^[\w.@-]+(?:\/[\w.@-]+)+$/.test(v) && !v.startsWith("/") && !v.includes(".."));
}

/** W1-T13428: a row the scout gardener itself wrote, which is never a symptom. */
const scoutWrote = (r: Record<string, unknown>): boolean => (r.gardener_origin as { name?: unknown } | undefined)?.name === "scout";

/** The reasons a refused merge gives for waiting its turn. "Retry later" alone is no wait: a failed read
 *  (`plan_merge_unread`, `fleet_ledger_missing`) and a bound left to a person say it too, often without an error. */
const SCOUT_WAIT_REASONS: ReadonlySet<unknown> = new Set(["own_files_held", "own_checks_not_green", "merged_head_check_running", "freshness_latch", "direct_merge_in_flight"]);

/** A wait row says at which head it waits and why. Undefined: the row is no wait. */
function waitOf(r: Record<string, unknown>): string | undefined {
  if (r.remedy !== "retry-later" || !SCOUT_WAIT_REASONS.has(r.reason) || r.remedy_error !== undefined) return undefined;
  return JSON.stringify([r.prior_head_sha, r.reason]);
}

/**
 * `rows` without the ones that record a normal wait. OBSERVED 2026-12-23: 325 `automerge.direct_merge_preflight_refused`
 * rows were filed as a failure (W1-T18288) though each said `remedy: "retry-later"`: another pull request held the same
 * files, or a check was still running. Such a row is a failure only when it carries the error of a read that failed, or
 * when the same head gives the same wait for a day or longer, because a wait that never ends is one. A row of the same
 * pull request with another head or reason ends the wait, so one that comes back later is measured from its return.
 * A row that names no pull request stays: nothing can show that its wait ended.
 */
export function withoutScoutWaits<R extends Record<string, unknown>>(rows: readonly R[]): R[] {
  const dropped = new Set<R>();
  const current = new Map<string, { wait: string | undefined; first: number; rows: R[] }>();
  const inOrder = rows.filter((r) => r.pr_number !== undefined && Number.isFinite(rowMs(r))).sort((a, b) => rowMs(a) - rowMs(b));
  for (const r of inOrder) {
    const pr = JSON.stringify([r.step, r.pr_url ?? r.pr_number]);
    const wait = waitOf(r);
    const before = current.get(pr);
    const run = before !== undefined && before.wait === wait ? before : { wait, first: rowMs(r), rows: [] };
    current.set(pr, run);
    if (wait === undefined) continue;
    run.rows.push(r);
    if (rowMs(r) - run.first < DAY_MS) dropped.add(r);
    else for (const waited of run.rows.splice(0)) dropped.delete(waited);
  }
  return rows.filter((r) => !dropped.has(r));
}

/**
 * Failure-shaped steps whose rows both halves of the window hold, the newer at least as many as the older. A step over
 * its own target needs a row on every day of the window instead: a steady alarm is not rising, and a passing one ends.
 */
export function scoutSymptoms(rows: readonly Record<string, unknown>[], nowMs: number, fileExists: (path: string) => boolean): ScoutSymptom[] {
  const since = nowMs - SCOUT_WINDOW_MS;
  const mid = nowMs - SCOUT_WINDOW_MS / 2;
  type Counts = { older: number; newer: number; files: Map<string, number>; reasons: Map<string, number>; days: Set<number>; over?: { at: number; reading: string } };
  const by = new Map<string, Map<string, Counts>>();
  for (const r of rows) {
    const step = r.step;
    const t = rowMs(r);
    if (typeof step !== "string" || !Number.isFinite(t) || t < since || t > nowMs || scoutWrote(r)) continue;
    const over = !isFailureShapedStep(step);
    if (over && !rowOverOwnTarget(r)) continue;
    const classes = by.get(step) ?? new Map<string, Counts>();
    const cause = scoutCauseKey(step, rowReason(r));
    const e = classes.get(cause) ?? { older: 0, newer: 0, files: new Map<string, number>(), reasons: new Map<string, number>(), days: new Set<number>() };
    e.days.add(Math.min(WINDOW_DAYS - 1, Math.floor((t - since) / DAY_MS)));
    if (over && t >= (e.over?.at ?? since)) e.over = { at: t, reading: overTargetReading(r) };
    if (t < mid) e.older += 1;
    else e.newer += 1;
    for (const f of rowFiles(r)) e.files.set(f, (e.files.get(f) ?? 0) + 1);
    for (const value of [r.reason, r.error, r.last_error]) {
      if (typeof value !== "string") continue;
      const reason = value.replace(/\s+/g, " ").trim().slice(0, 200);
      if (reason !== "") e.reasons.set(reason, (e.reasons.get(reason) ?? 0) + 1);
    }
    classes.set(cause, e);
    by.set(step, classes);
  }
  return [...by.entries()].flatMap(([step, classes]) => [...classes.entries()]
    .filter(([, e]) => (e.over ? e.days.size === WINDOW_DAYS : e.older > 0 && e.newer >= e.older))
    .map(([cause, e]) => ({
      step, ...(classes.size > 1 ? { cause } : {}), older: e.older, newer: e.newer, total: e.older + e.newer,
      files: [...e.files.entries()].filter(([f]) => fileExists(f)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([f]) => f).slice(0, 3),
      ...(e.over ? { overTarget: true } : {}),
      reasons: e.over ? [e.over.reading] : [...e.reasons.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5).map(([reason]) => reason),
    })))
    .sort((a, b) => b.total - a.total || a.step.localeCompare(b.step));
}

const ruledAt = (task: Task): number => Date.parse(task.risk_ruling?.judged_at ?? "");
const taskNumber = (id: string): number => Number(/-T(\d+)$/.exec(id)?.[1] ?? NaN);

/**
 * An instant by which a filing existed: its own ruling, or else the first ruling on a task with a higher number, since
 * numbers are handed out in order. NaN when neither exists. An edit of a record's files removes its ruling.
 */
function filedBy(task: Task, all: readonly Task[]): number {
  const own = ruledAt(task);
  if (!Number.isNaN(own)) return own;
  const number = taskNumber(task.id);
  return all.reduce((first, other) => {
    const at = taskNumber(other.id) > number ? ruledAt(other) : NaN;
    return at < first || Number.isNaN(first) ? at : first;
  }, NaN);
}

/**
 * The steps a queued task, or a task merged in the trailing window, already cites (the backlog gardener's
 * own citation rule), plus the steps a gardener's scorecard prices. A covered symptom is never filed.
 * W1-T18967: a withdrawn task that names its successor covers its steps for as long as the successor would cover its own.
 */
export function scoutCoveredSteps(plan: PlanInventory, merged: ReadonlyMap<string, number>, nowMs: number, priced: ReadonlySet<string>): Set<string> {
  const covered = new Set<string>(priced);
  const since = nowMs - SCOUT_MERGED_COVERAGE_MS;
  const openIds = new Set(plan.open.map((o) => o.id));
  const retired = new Set(plan.all.flatMap((t) => (t.retirement === undefined ? [] : [t.id])));
  const covers = (id: string): boolean => openIds.has(id) || (merged.get(id) ?? -Infinity) >= since;
  for (const task of plan.all) {
    const next = task.retirement === undefined ? undefined : task.superseded_by;
    if (!covers(task.id) && !(next !== undefined && !retired.has(next) && covers(next))) continue;
    const own = typeof task.origin === "string" && task.origin.startsWith("scout:") ? task.origin.slice("scout:".length) : undefined;
    // A filing for one cause names its step in its text too, and must leave the step's other causes open.
    const oneCauseOf = own?.includes("#") ? scoutStep(own) : undefined;
    for (const step of backlogCitedSteps(task)) if (step !== oneCauseOf) covered.add(step);
    if (own !== undefined) covered.add(own);
  }
  // A scout filing that was withdrawn, with no successor named, answers its step for the window: a person read it and
  // found no work in it. OBSERVED 2026-12-28: the risk judge's own escalation row was filed again five hours after its
  // second withdrawal as "no fault", and that copy was built. After the window the rows may ask again. The plan holds no
  // withdrawal date, so the filing's ruling, which comes before it, starts the window; `retired` is the judge's own word.
  // OBSERVED 2027-01-01: a scope amendment had removed the ruling, so a withdrawn filing came back 76 minutes later.
  for (const task of plan.all) {
    const origin = task.origin ?? "";
    if (task.retirement === "withdrawn" && task.superseded_by === undefined && origin.startsWith("scout:") && filedBy(task, plan.all) >= since) {
      covered.add(origin.slice("scout:".length));
    }
  }
  return covered;
}

/** Whether a symptom has a task: one for its cause, or one that names its whole step. MEASURED 2026-12-30: when a step's
 *  causes were first told apart, the tasks that name a whole step stopped covering them, and one pass proposed 52 filings, not 1. */
const isCovered = (symptom: ScoutSymptom, covered: ReadonlySet<string>): boolean =>
  covered.has(symptom.step) || (symptom.cause !== undefined && covered.has(symptom.cause));

/** Survival of every scout-filed task: credit when its symptom's rows fell after the merge, debit when they held or grew. */
export function scoutSurvival(
  plan: PlanInventory, merged: ReadonlyMap<string, number>, rows: readonly Record<string, unknown>[], nowMs: number,
): { outcome: Outcome; tracked: ScoutInventory["tracked"] } {
  const tracked: ScoutInventory["tracked"] = [];
  let trials = 0;
  let successes = 0;
  for (const task of plan.all) {
    if (typeof task.origin !== "string" || !task.origin.startsWith("scout:")) continue;
    const step = task.origin.slice("scout:".length);
    // An investigation was never asked to stop the rows: it is neither credited nor debited (W1-T13208).
    if (isScoutInvestigation(task)) { tracked.push({ step, task: task.id, verdict: "investigation" }); continue; }
    const at = merged.get(task.id);
    if (at === undefined) { tracked.push({ step, task: task.id, verdict: "unmerged" }); continue; }
    // The symptom is judged only once a full window has passed since the merge.
    if (nowMs - at < SCOUT_SURVIVAL_WINDOW_MS) { tracked.push({ step, task: task.id, verdict: "pending" }); continue; }
    const count = (from: number, to: number): number => rows.filter((r) => rowMatchesCause(r, step) && rowMs(r) >= from && rowMs(r) < to).length;
    const before = count(at - SCOUT_SURVIVAL_WINDOW_MS, at);
    const after = count(at, at + SCOUT_SURVIVAL_WINDOW_MS);
    const stopped = after < before;
    trials += 1;
    if (stopped) successes += 1;
    tracked.push({ step, task: task.id, verdict: stopped ? "credit" : "debit", before, after });
  }
  return { outcome: { trials, successes }, tracked };
}

/** W1-T18568: a ledger read that answers for a repeated cause as it does for a step. */
function withRepeatRows(ledger: ScoutSources["ledger"]): ScoutSources["ledger"] {
  return (sinceIso, steps) => {
    const causes = steps?.filter(isRepeatCause) ?? [];
    if (causes.length === 0) return ledger(sinceIso, steps);
    const others = steps!.filter((step) => !isRepeatCause(step));
    return [...(others.length === 0 ? [] : ledger(sinceIso, others)),
      ...repeatRows(ledger(sinceIso, [REPEATS_READ_STEP])).filter((r) => causes.includes(r.step as string))];
  };
}

/** How long a merged task covers an error step that its text only mentions: a day, in which the daemons take up the fix. */
const MENTION_COVERAGE_MS = 24 * 3_600_000;

/** The open and recently merged tasks that name a repeated ending in their title or rationale, or were filed for it. */
function repeatTrackers(fault: RepeatFault, plan: PlanInventory, merged: ReadonlyMap<string, number>, nowMs: number): string[] {
  const open = new Set(plan.open.map((t) => t.id));
  const phrase = repeatPhrase(fault.ending).toLowerCase();
  // One plain word, such as "refused", stands in many unrelated tasks, so such a task must name the step too.
  // An error step (W1-T19001) is a cause of its own, whatever its rows say.
  const words = !isAttemptEnd(fault.step) ? [fault.step.toLowerCase()] : /^[a-z]+$/.test(phrase) ? [phrase, fault.step.toLowerCase()] : [phrase];
  const names = (t: Task): boolean => {
    const text = `${t.title}\n${t.rationale ?? ""}`.replace(/\s+/g, " ").toLowerCase();
    return words.every((word) => text.includes(word));
  };
  // An error step lands all day, so a day after a merge its rows tell whether that task was about them. A task may only
  // report a step as an example. OBSERVED 2026-12-26: the record that taught the scout to file such steps named one that
  // still landed 3,361 times a day on one daemon, and so kept it from being filed.
  const covers = (t: Task): boolean => {
    const about = t.origin === scoutOrigin(fault.cause) || t.title.toLowerCase().includes(fault.step.toLowerCase());
    return (merged.get(t.id) ?? -Infinity) >= nowMs - (isAttemptEnd(fault.step) || about ? SCOUT_MERGED_COVERAGE_MS : MENTION_COVERAGE_MS);
  };
  return plan.all.filter((t) => (open.has(t.id) || covers(t)) &&
    (t.origin === scoutOrigin(fault.cause) || names(t))).map((t) => t.id);
}

const unbuiltScout = (task: Task): boolean => task.status === "queued" &&
  !task.retirement && task.origin?.startsWith("scout:") === true && !operatorRuled(task);
const recentScoutSteps = (rows: readonly Record<string, unknown>[], nowMs: number): Set<string> =>
  new Set(rows.filter((r) => rowMs(r) >= nowMs - SCOUT_WINDOW_MS && rowMs(r) <= nowMs)
    .flatMap((r) => typeof r.step === "string" ? [r.step, scoutCauseKey(r.step, rowReason(r))] : []));

const REASONS_LEAD = "The rows say: ";

/**
 * Each symptom with the scout's merged fixes of the same step. MEASURED 2026-12-28: of 44 scout fixes merged before 10
 * December, 20 had their step filed again, most of them 30 days or more later, and one new record in 17 named the fix that
 * had not held. A builder that is not told repeats it. An investigation changed no source, so it is no earlier fix.
 */
async function withEarlierFixes(sources: ScoutSources, plan: PlanInventory, symptoms: ScoutSymptom[]): Promise<ScoutSymptom[]> {
  const origins = new Set(symptoms.map((s) => scoutOrigin(s.cause ?? s.step)));
  const tried = plan.all.filter((t) => t.origin !== undefined && origins.has(t.origin) && !isScoutInvestigation(t));
  if (tried.length === 0) return symptoms;
  const commits = await sources.mergedCommits(tried.map((t) => t.id));
  return symptoms.map((symptom) => {
    const earlier = tried.flatMap((t): ScoutEarlierFix[] => {
      const build = t.origin === scoutOrigin(symptom.cause ?? symptom.step) ? commits.get(t.id) : undefined;
      if (build === undefined) return [];
      const rows = / landed (\d+) ledger rows /.exec(t.title)?.[1];
      const quoted = t.rationale?.split("\n").find((line) => line.trimStart().startsWith(REASONS_LEAD));
      return [{ task: t.id, ...build, ...(rows === undefined ? {} : { rows: Number(rows) }),
        ...(quoted === undefined || symptom.reasons.length === 0 ? {}
          : { sameReason: symptom.reasons.some((reason) => withoutIds(quoted).includes(withoutIds(JSON.stringify(reason)))) }) }];
    }).sort((a, b) => b.merged.localeCompare(a.merged) || b.task.localeCompare(a.task));
    return earlier.length === 0 ? symptom : { ...symptom, earlier };
  });
}

const lastWord = (step: string): string => /[a-z]+$/.exec(step)?.[0] ?? step;

/** The fix that held and is most like this symptom: one that names a file of it first, then one whose step ends in the same word. */
function heldFixFor(symptom: ScoutSymptom, fixes: readonly { task: Task; remedy: MeasuredRemedy }[]): { remedy: MeasuredRemedy; alike: ScoutHeldFix["alike"] } | undefined {
  const ranked = fixes.flatMap(({ task, remedy }): Array<{ remedy: MeasuredRemedy; alike: ScoutHeldFix["alike"]; order: number }> => {
    const step = scoutStep(remedy.origin.slice("scout:".length));
    if (step === symptom.step) return [];
    const file = symptom.files.find((path) => task.files?.includes(path) === true);
    if (file !== undefined) return [{ remedy, alike: { file }, order: 0 }];
    return lastWord(step) === lastWord(symptom.step) ? [{ remedy, alike: { word: lastWord(step) }, order: 1 }] : [];
  });
  const share = ({ remedy }: { remedy: MeasuredRemedy }): number => remedy.fellAsFar / remedy.compared;
  return ranked.sort((a, b) => a.order - b.order || share(a) - share(b) || b.remedy.before - a.remedy.before || a.remedy.taskId.localeCompare(b.remedy.taskId))[0];
}

/**
 * Each symptom with one fix of a like failure that held. A record named only fixes that failed (see {@link withEarlierFixes}), and
 * published trials of agents that learn from their own runs gained most from examples that worked (arXiv 2610.22984).
 */
async function withHeldFix(sources: ScoutSources, plan: PlanInventory, symptoms: ScoutSymptom[]): Promise<ScoutSymptom[]> {
  const byId = new Map(plan.all.map((task) => [task.id, task]));
  const fixes = sources.measuredFixes().flatMap((remedy) => {
    const task = byId.get(remedy.taskId);
    return remedy.verdict === "credit" && task !== undefined ? [{ task, remedy }] : [];
  });
  const found = symptoms.map((symptom) => heldFixFor(symptom, fixes));
  const ids = [...new Set(found.flatMap((held) => (held === undefined ? [] : [held.remedy.taskId])))];
  if (ids.length === 0) return symptoms;
  const commits = await sources.mergedCommits(ids);
  return symptoms.map((symptom, i) => {
    const held = found[i];
    const build = held === undefined ? undefined : commits.get(held.remedy.taskId);
    if (held === undefined || build === undefined) return symptom;
    const { taskId: task, before, after, compared, fellAsFar } = held.remedy;
    return { ...symptom, held: { task, ...build, before, after, compared, fellAsFar, alike: held.alike } };
  });
}

/** Names no step of the other fix: a step in a record's text counts as covered by it, and would then never be filed itself. */
const heldLine = ({ task, commit, merged, before, after, compared, fellAsFar, alike }: ScoutHeldFix): string =>
  `A fix of a like failure held (${"file" in alike ? `it also changed ${alike.file}` : `that step ends in "${alike.word}" too`}): ${task} merged on ${merged} as ${commit}, ` +
  `and its rows went from ${before} to ${after} in a week, a fall that ${fellAsFar} of ${compared} steps nobody fixed matched. ` +
  `Read how it found the cause (\`git show ${commit}\`) before you start; the cause here may be another one.`;

/** A reason without its numbers and commit ids: the same failure on another pull request is not a new reason. */
const withoutIds = (reason: string): string => reason.replace(/\b[0-9a-f]{7,40}\b|\d+/g, "#");

/** What a record says about the fixes that did not hold, so its builder does not repeat one. An investigation fixes nothing. */
const earlierLines = (earlier: readonly ScoutEarlierFix[], total: number, investigation: boolean): string[] => [
  `This step was fixed before and came back. ${earlier.map((fix) => `${fix.task} merged on ${fix.merged} as ${fix.commit}` +
    (fix.rows === undefined ? "" : `, filed at ${fix.rows} rows in ${WINDOW_DAYS} days against ${total} now`) +
    (fix.sameReason === undefined ? "" : fix.sameReason ? ", and its record quoted a reason the rows still give"
      : ", and its record quoted none of the reasons the rows give now")).join("; ")}.`,
  `Before you ${investigation ? "name the writer" : "change anything"}, read ${earlier.length === 1 ? "that change and its test" : "those changes and their tests"} (\`git show ${earlier[0]!.commit}\`). ` +
    (investigation ? "The rows went on, so it may have changed code that does not write them."
      : "Then say in the pull request why the rows went on: the change never ran where the rows are written, it covered another cause, it was reverted, or the cause is new. Your test must cover the case it left open."),
];

export function scoutInventory(sources: ScoutSources): ScoutInventory {
  const nowMs = sources.clock.now();
  const plan = sources.plan();
  const merged = sources.mergedTasks(iso(nowMs - Math.max(SCOUT_MERGED_COVERAGE_MS, 4 * SCOUT_SURVIVAL_WINDOW_MS)),
    new Set(plan.all.flatMap((t) => (t.status === "merged" ? [t.id] : []))));
  const symptoms = scoutSymptoms(withoutScoutWaits(sources.ledger(iso(nowMs - SCOUT_WINDOW_MS))), nowMs, sources.fileExists).map((s) => {
    if (s.files.length > 0) return s;
    const files = scoutInvestigatedWriters(sources, plan, merged, s.cause ?? s.step);
    return files.length > 0 ? { ...s, files, investigated: true } : s;
  });
  const covered = scoutCoveredSteps(plan, merged, nowMs, sources.pricedSteps());
  const faults = repeatFaults(sources.ledger(iso(nowMs - SCOUT_WINDOW_MS), [REPEATS_READ_STEP]));
  const repeats = faults.map((fault) => ({ cause: fault.cause, covered_by: repeatTrackers(fault, plan, merged, nowMs), ...(fault.held ? { held: fault.held } : {}) }));
  repeats.forEach(({ cause, covered_by }) => { if (covered_by.length > 0) covered.add(cause); });
  // A step the scout already sees in core's own ledger is that symptom, not a second one.
  const own = new Set(symptoms.map((s) => s.step));
  symptoms.push(...faults.filter((fault) => fault.held === undefined && !own.has(fault.step)).map((repeat) => {
    const total = repeat.days.reduce((sum, day) => sum + day.rows, 0);
    return { step: repeat.cause, older: 0, newer: total, total, files: [], reasons: [], repeat };
  }));
  const uncovered = symptoms.filter((s) => !isCovered(s, covered)).sort((a, b) => b.total - a.total || a.step.localeCompare(b.step));
  const budget = Math.max(0, Math.floor(sources.mergedLastDay()));
  const unprioritized = plan.open.filter((t) => t.priority === undefined).length;
  const unprioritizedShare = plan.open.length === 0 ? 0 : unprioritized / plan.open.length;
  const blocked = unprioritizedShare > SCOUT_UNPRIORITIZED_SHARE_BOUND;
  const claimed = new Set(plan.all.flatMap((t) => testNames(t.files ?? [])));
  const selected = blocked ? [] : uncovered.slice(0, budget).map((s) => (claimed.has(scoutStem(s.cause ?? s.step)) ? { ...s, nameTaken: true } : s));
  // Survival reads only the steps a scout-filed task names, from one window before the oldest tracked merge.
  const scoutSteps = [...new Set(plan.all.flatMap((t) => (typeof t.origin === "string" && t.origin.startsWith("scout:") ? [scoutStep(t.origin.slice("scout:".length))] : [])))];
  const oldestMerge = Math.min(nowMs, ...plan.all.flatMap((t) => (t.origin?.startsWith("scout:") && merged.has(t.id) ? [merged.get(t.id)!] : [])));
  const survivalRows = scoutSteps.length === 0 ? [] : withoutScoutWaits(sources.ledger(iso(oldestMerge - SCOUT_SURVIVAL_WINDOW_MS), scoutSteps));
  const { tracked } = scoutSurvival(plan, merged, survivalRows, nowMs);
  const { rederive, left } = scoutDrafts(sources, plan, merged);
  const recent = recentScoutSteps(survivalRows, nowMs);
  const silent = plan.open.filter((t) => unbuiltScout(t) && plan.shards.has(t.id) && !recent.has(t.origin!.slice("scout:".length)));
  // A filing is quiet only when its record, too, is a full window old: one filed or rewritten inside the
  // window has not yet had the window to show its symptom, so it is never retired as absent.
  const settled = silent.length === 0 || !sources.settledRecords ? new Set<string>()
    : sources.settledRecords(silent.map((t) => plan.shards.get(t.id)!), iso(nowMs - SCOUT_WINDOW_MS));
  const quiet = silent.filter((t) => settled.has(plan.shards.get(t.id)!));
  const active = quiet.length === 0 ? new Set<string>() : requireScoutRuns(sources);
  for (const task of quiet) {
    if (active.has(task.id)) continue;
    const reason = `${task.id}: symptom absent 7d; close the unbuilt scout filing.`;
    const existing = rederive.find((a) => a.draft?.id === task.id);
    if (existing) { existing.retire = true; existing.reason = reason; continue; }
    const cause = task.origin!.slice("scout:".length);
    const step = scoutStep(cause);
    rederive.push({ class: "file-uncovered-symptom", target: step, origin: task.origin!, retire: true, reason,
      draft: { id: task.id, path: plan.shards.get(task.id)!, files: task.files ?? [] },
      symptom: { step, ...(cause.includes("#") ? { cause } : {}), older: 0, newer: 0, total: 0, files: task.files ?? [], reasons: [] } });
  }
  return { rederive, testOnlyDrafts: left, symptoms, covered: symptoms.filter((s) => isCovered(s, covered)).map((s) => s.cause ?? s.step), uncovered, repeats, selected, budget, openQueue: plan.open.length, unprioritizedShare, blocked, tracked };
}

const scoutStem = (step: string): string => plainTestSlug(`scout-${slug(step, 60).replace(/-+$/, "")}`);
/** The name of a filing's test and record, one per symptom; with the task's own id where another test has the plain name. */
const filingStem = (symptom: ScoutFilingSymptom, taskId: string): string =>
  symptom.nameTaken ? `${scoutStem(symptom.cause ?? symptom.step)}-${taskId.toLowerCase()}` : scoutStem(symptom.cause ?? symptom.step);
/** The bare names of the test files among `paths`: no two test files may share one, whatever their folders. */
const testNames = (paths: readonly string[]): string[] => paths.flatMap((path) => /([^/\\]+)\.test\.ts$/.exec(path)?.[1] ?? []);

/**
 * Render ONE uncovered symptom as a single-record shard; `refused` names the lint checks that blocked it.
 * OBSERVED 2026-12-23: 16 records in 13 hours were refused at `sizing`, because each named file counts as a concern of its
 * own; 128 of the 635 failure steps in this repository could never be filed. Such a record declares its first file, the
 * likeliest writer, and names every other one in its text. A builder that needs one asks for it, as for any file.
 */
export function scoutShard(symptom: ScoutFilingSymptom, taskId: string, population: readonly number[], repoRoot?: string): { text: string; refused?: string } {
  const files = symptom.files.length > 0 || repoRoot === undefined ? symptom.files
    : symptom.repeat ? repeatWriters(repoRoot, symptom.repeat) : scoutWriters(repoRoot, symptom.step);
  const all = scoutShardOver(symptom, taskId, population, files.slice(0, 3), files);
  return all.refused === "sizing" && files.length > 1 ? scoutShardOver(symptom, taskId, population, files.slice(0, 1), files) : all;
}

/** What a repeated fault's record says: the limit it reached, and each daemon's count for each such day, those with none too. */
const repeatLines = (fault: RepeatFault): string[] => isAttemptEnd(fault.step) ? [
  `The same task or pull request ended the ledger step ${fault.step} with ${JSON.stringify(fault.ending)} at least ${fault.limit} times in one UTC day. Each end is a paid attempt that made no progress.`,
  ...[...new Set(fault.days.map((d) => d.day))].sort().reverse().map((day) => `${day}: ${fault.days.filter((d) => d.day === day)
    .map((d) => `${d.instance} ${d.rows} of ${d.ends} ends${d.rows === 0 ? "" : `, at most ${d.most} for one (${d.subject})`}`).join("; ")}.`),
  "When one daemon has many and another has none, look first at what differs between the two: their repository, settings or age of code.",
  "Fix what makes the attempt end this way. A limit on attempts, or a row that is no longer written, is not a fix.",
  "No open task and no task merged in the last 7 days names this ending.",
] : [
  `The ledger step ${fault.step} says that something went wrong, and it landed at least ${fault.limit} times in one UTC day, spread over the day, so what it reports came back without progress.`,
  ...[...new Set(fault.days.map((d) => d.day))].sort().reverse().map((day) => `${day}: ${fault.days.filter((d) => d.day === day)
    .map((d) => d.rows === 0 ? `${d.instance} below the limit` : `${d.instance} ${d.rows} rows, the newest in hour ${d.subject}`).join("; ")}.`),
  `Most rows said: ${JSON.stringify(fault.ending)}.`,
  "First decide what the rows are. When the daemon reports a real failure, fix its cause. When they report a state that is normal for that repository, such as a file it never had, stop calling it an error there and keep the row for a real failure.",
  "Fewer rows for the same failure is not a fix. When one daemon has many and another has none, look first at what differs between the two.",
  "No open task and no task merged in the last 7 days names this step.",
];

/** The record that declares `files`, a leading part of the `located` files its text names. */
function scoutShardOver(symptom: ScoutFilingSymptom, taskId: string, population: readonly number[], files: readonly string[], located: readonly string[]): { text: string; refused?: string } {
  const testPath = newTestPath(filingStem(symptom, taskId), files, "scout-gardener");
  const recon = symptom.files.length === 0 && !symptom.investigated;
  const investigation = files.length === 0;
  const repeat = symptom.repeat;
  const most = repeat?.days[0];
  const acceptance = investigation
    ? [{ claim: investigationClaim(symptom.step), proof: `grep: test("${taskId}: the writer of ${symptom.step} is located and named" in ${testPath}` }]
    : [{
      claim: `${symptom.step} stops recurring: ${symptom.earlier ? `the case that ${symptom.earlier.map((fix) => fix.task).join(" and ")} left open` : "its cause"} is fixed rather than its rows hidden`,
      proof: `grep: test("${taskId}: ${symptom.step} no longer recurs" in ${testPath}`,
    }];
  return renderMachineShard({
    taskId,
    title: investigation
      ? investigationTitle(symptom.step)
      : repeat && !isAttemptEnd(repeat.step) ? `THE SCOUT'S REPEATED ERROR — ${repeat.step} came back all day on a daemon without progress, and no task tracks it`
      : repeat ? `THE SCOUT'S REPEATED FAULT — ${repeat.step} ended "${repeat.ending}" ${most?.most} times in one day for one task or pull request, and no task tracks it`
      : `THE SCOUT'S UNCOVERED RECURRING SYMPTOM — ${symptom.step} landed ${symptom.total} ledger rows across the trailing window and no task cites it`,
    origin: scoutOrigin(symptom.cause ?? symptom.step),
    files: [...files, testPath],
    // OBSERVED 2026-12-27: builders declined or reopened these tasks because "the failure rows were not supplied".
    ledgerEvidence: { steps: [repeat?.step ?? symptom.step], window_days: WINDOW_DAYS },
    cost: symptom.total,
    costPopulation: population,
    acceptance,
    invariants: { declared: [symptomInvariant(repeat?.step ?? symptom.step, taskId, testPath)] },
    note: investigation ? INVESTIGATION_NOTE
      : `Filed by the scout gardener (W1-T5454). The scout measures this step again once the build merges and credits or debits its class by whether the rows stopped. MACHINE-AUTHORED — the machine-filing judge releases it or escalates it to a person.`,
    rationale: [
      ...(repeat ? [...repeatLines(repeat), "The staged ledger rows are this daemon's own; the rows of another daemon named above are not among them."] : [symptom.overTarget ? `Every row of the ledger step ${symptom.step} says a measured value is above its own target, and it landed ${symptom.total} rows, some on each of the trailing ${WINDOW_DAYS} days. Bring the value back under the target; a higher target or a dropped row is not a fix.`
        : `The ledger step ${symptom.step} carries a failure shape and landed rows in both halves of the trailing ${SCOUT_WINDOW_MS / 86_400_000} days: ${symptom.older} in the older half, ${symptom.newer} in the newer.`]),
      ...(symptom.reasons?.length ? [`${symptom.overTarget ? "The newest row measured: " : REASONS_LEAD}${symptom.reasons.map((reason) => JSON.stringify(reason)).join("; ")}`] : []),
      ...(symptom.earlier ? earlierLines(symptom.earlier, symptom.total, investigation) : []),
      ...(symptom.held && !investigation ? [heldLine(symptom.held)] : []),
      ...(repeat ? [] : ["No queued task and no task merged in that window cites this step, and no gardener scorecard prices it."]),
      ...(investigation ? [investigationLine(symptom.step)] : [
        symptom.investigated ? `A merged investigation of this step named its writer: ${located.join(", ")}. Start there.`
          : repeat ? `These files ${isAttemptEnd(repeat.step) ? "hold the words of this ending or write its step" : "hold this step"}: ${located.join(", ")}. Start there.`
          : recon ? `The rows name no file; tracked source literals locate this step in: ${located.join(", ")}. Start there.`
            : `The rows themselves name these files: ${located.join(", ")}. Start there.`,
        ...(files.length < located.length ? [`This record declares only ${files.join(", ")}, the likeliest writer; the others may only read the step.`] : []),
      ]),
    ],
  });
}

/**
 * The records one pass would file, as the pure core: ids are minted by the caller, one per symptom.
 * W1-T18977, OBSERVED 2026-12-25: a step filed a second time got the name of its first fix's test, in another folder, so
 * the build (#24045) broke the one-name-per-test rule whatever it changed.
 */
export function scoutFilings(selected: readonly ScoutFilingSymptom[], mint: () => string, repoRoot?: string): Array<{ symptom: ScoutFilingSymptom; taskId: string; text: string; refused?: string }> {
  const population = selected.map((s) => s.total);
  const minted = new Set<string>();
  const tests = repoRoot === undefined ? undefined : join(repoRoot, "test");
  const names = new Set(tests !== undefined && existsSync(tests) ? testNames(readdirSync(tests, { recursive: true, encoding: "utf8" })) : []);
  return selected.map((found) => {
    const taskId = mint();
    const stem = scoutStem(found.cause ?? found.step);
    const symptom = names.has(stem) ? { ...found, nameTaken: true } : found;
    names.add(stem);
    if (minted.has(taskId)) throw new Error(`scout gardener: the id minter returned ${taskId} twice in one pass`);
    minted.add(taskId);
    const initial = scoutShard(symptom, taskId, population);
    if (initial.refused !== undefined) return { symptom, taskId, ...initial };
    return { symptom, taskId, ...scoutShard(symptom, taskId, population, repoRoot) };
  });
}

/**
 * W1-T16172: of `paths`, the records main holds that no main commit has changed since `sinceIso`. A record
 * filed or rewritten since then, or one main does not hold, is absent: its age is not shown to be a window.
 * Main's commit dates are its merge order, so the `--since` walk sees every change inside the window. A failed
 * read rejects, as readMergedTasks throws, so an unreadable history never reads as an old record.
 */
export async function readSettledRecords(repoRoot: string, paths: readonly string[], sinceIso: string): Promise<Set<string>> {
  const git = (args: string[]) => hostWorktreeGitAsync(repoRoot, args, { maxBuffer: 64 * 1024 * 1024 });
  const ref = await git(["rev-parse", "--verify", "--quiet", "origin/main"]).then(() => "origin/main", () => "HEAD");
  const held = (await git(["ls-tree", "-r", "-z", "--name-only", ref, "--", ...paths])).split("\0").filter(Boolean);
  const changed = new Set((await git(["log", ref, `--since=${sinceIso}`, "--format=", "--name-only", "--", ...paths]))
    .split("\n").map((line) => line.trim()).filter(Boolean));
  return new Set(held.filter((path) => !changed.has(path)));
}

/** A squash title that ends with the task it built and its pull request. A revert quotes the title it undoes, so it never matches. */
const TITLED_MERGE = /\(([A-Z][A-Z0-9]*-T\d+)\) \(#\d+\)$/;

/**
 * Tasks that reached main in `sinceIso..`, with the instant they merged: by their `Remudero-Task:` trailer, and for a
 * `credited` task without one by a title that ends with its id, on a commit that changed a path outside `plan/`.
 * OBSERVED 2026-12-26: 57 builds merged in 7 days with the trailer in the pull request's text alone, and the scout
 * filed again what one of them had fixed.
 */
export function readMergedTasks(repoRoot: string, sinceIso: string, credited: ReadonlySet<string> = new Set()): Map<string, number> {
  const git = (args: string[]) => hostWorktreeGit(repoRoot, args, { maxBuffer: 64 * 1024 * 1024 });
  let ref = "HEAD";
  try {
    git(["rev-parse", "--verify", "--quiet", "origin/main"]);
    ref = "origin/main";
  } catch {
    // origin/main is absent here (a fresh clone or a fixture repo): the scout reads HEAD's history instead.
  }
  let stdout: string;
  let titles = "";
  try {
    stdout = git(["log", ref, `--since=${sinceIso}`, "--grep=^Remudero-Task:", "--format=%x01%cI%n%B"]);
    if (credited.size > 0) titles = git(["log", ref, `--since=${sinceIso}`, "--format=%cI %s", "--", ".", ":(exclude)plan"]);
  } catch (error) {
    throw new Error(`scout gardener: git log ${ref} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const merged = new Map<string, number>();
  for (const chunk of stdout.split("\u0001")) {
    const [stamp, ...body] = chunk.split("\n");
    const at = Date.parse(stamp ?? "");
    if (!Number.isFinite(at)) continue;
    for (const m of body.join("\n").matchAll(/^Remudero-Task:\s*(\S+)\s*$/gm)) {
      const id = m[1]!;
      if (!merged.has(id) || at < merged.get(id)!) merged.set(id, at);
    }
  }
  const titled = new Map<string, number>();
  for (const line of titles.split("\n")) {
    const id = TITLED_MERGE.exec(line)?.[1];
    // Newest first, so the last one written is the oldest.
    if (id !== undefined && credited.has(id) && !merged.has(id)) titled.set(id, Date.parse(line.slice(0, line.indexOf(" "))));
  }
  return new Map([...merged, ...titled]);
}

/** The newest main commit whose `Remudero-Task:` trailer names each of `ids`: unlike readMergedTasks, with no limit on its age. */
export async function readMergedCommits(repoRoot: string, ids: readonly string[]): Promise<Map<string, { commit: string; merged: string }>> {
  const wanted = ids.filter((id) => /^W\d+-T\d+$/.test(id));
  const found = new Map<string, { commit: string; merged: string }>();
  if (wanted.length === 0) return found;
  const git = (args: string[]) => hostWorktreeGitAsync(repoRoot, args, { maxBuffer: 64 * 1024 * 1024 });
  let ref = "HEAD";
  try {
    await git(["rev-parse", "--verify", "--quiet", "origin/main"]);
    ref = "origin/main";
  } catch {
    // origin/main is absent here (a fresh clone or a fixture repo): HEAD's history answers, as in readMergedTasks.
  }
  const out = await git(["log", ref, "-E", `--grep=^Remudero-Task: *(${wanted.join("|")}) *$`, "--format=%x01%h %cI%n%B"]);
  for (const chunk of out.split("\u0001")) {
    const [head, ...body] = chunk.split("\n");
    const [commit, at] = (head ?? "").split(" ");
    if (!commit || !at) continue;
    for (const m of body.join("\n").matchAll(/^Remudero-Task:\s*(\S+)\s*$/gm)) {
      if (!found.has(m[1]!)) found.set(m[1]!, { commit, merged: iso(Date.parse(at)).slice(0, 10) });
    }
  }
  return found;
}

export function scoutGardenSpec(
  deps: GardenerDeps,
  sources: Partial<ScoutSources> & Pick<ScoutSources, "mintTaskId">,
  reader: typeof readLedgerUnionRecordsSync = readLedgerUnionRecordsSync,
): GardenSpec<ScoutClass, ScoutInventory, ScoutAction, GardenCheckout> {
  const clock = sources.clock ?? deps.clock ?? systemClock;
  const full: ScoutSources = {
    clock,
    repoRoot: deps.repoRoot,
    ledger: (sinceIso, steps) => {
      const read = readScoutLedgerRows(reader, deps.stateDir, sinceIso, steps);
      if (!read.ok) throw new Error(`scout gardener: incomplete ledger union: ${read.unread.join(", ")}`);
      return read.rows;
    },
    plan: () => {
      if (planDestinationRepository(deps.stateDir).outcome !== "off") throw new Error("scout gardener: the ops catalog is configured, so the plan needs its awaited read");
      return planInventory(deps.repoRoot, deps.stateDir);
    },
    mergedTasks: (since, credited) => readMergedTasks(deps.repoRoot, since, credited),
    mergedLastDay: () => readMainHistory(deps.repoRoot, iso(clock.now() - 24 * 3_600_000)).filter((c) => /\(#\d+\)$/.test(c.subject)).length,
    mergedCommits: (ids) => readMergedCommits(deps.repoRoot, ids),
    measuredFixes: () => measuredRemedies(deps.stateDir, ""),
    pricedSteps: () => new Set(CI_FRICTION_LEDGER_STEPS),
    fileExists: (path) => existsSync(join(deps.repoRoot, path)),
    ...sources,
  };
  full.ledger = withRepeatRows(full.ledger);
  // OBSERVED 2026-12-22: all 20 scout records were in ops, 6 of them merged, and the public plan alone showed none of
  // them, so no merged fix was ever measured. An ops record carries no shard path here: this pass edits public records only.
  const readPlan = async (): Promise<PlanInventory> => {
    if (sources.plan) return sources.plan();
    if (sources.opsSnapshot === undefined && planDestinationRepository(deps.stateDir).outcome === "unreadable") throw new Error("scout gardener: the plan destination is unreadable");
    const ops = await (sources.opsSnapshot ?? (() => readEscalationOpsSnapshot(deps.stateDir)))();
    if (ops === undefined) return planInventory(deps.repoRoot, deps.stateDir);
    if (ops.outcome !== "ok" || ops.plan === undefined) throw new Error(`scout gardener: the ops catalog is unreadable (${ops.outcome})`);
    const publicIds = new Set(loadPlan(resolveRepoLayout(deps.repoRoot).planMonolith).tasks.map((t) => t.id));
    const tasks = ops.plan.tasks.filter((t) => !publicIds.has(t.id));
    return planInventory(deps.repoRoot, deps.stateDir, { outcome: "ok", pin: ops.binding?.commit ?? "", tasks, shards: new Map(), sources: new Map() });
  };
  // New task files can land in a different repository. Remember the rewrites' turn even if
  // those filings still appear uncovered in the scout's next inventory of the local plan.
  const deferredDrafts = join(deps.stateDir, "scout-drafts-deferred");
  const preparedBatches = new WeakMap<GardenCheckout, ReturnType<typeof prepareBatch>>();
  function prepareBatch(ws: GardenCheckout, plan: GardenPlan<ScoutClass, ScoutAction>, active?: ReadonlySet<string>) {
    const drafts = plan.actions.flatMap((a) => a.draft
      ? [{ ...a.draft, step: a.symptom.step, origin: a.origin, retire: a.retire === true }] : []);
    const running = drafts.length === 0 ? new Set<string>() : active ?? requireScoutRuns(full);
    const nowMs = clock.now();
    const retiringSteps = drafts.filter((d) => d.retire).map((d) => d.step);
    const recent = retiringSteps.length === 0 ? new Set() : recentScoutSteps(withoutScoutWaits(full.ledger(iso(nowMs - SCOUT_WINDOW_MS), retiringSteps)), nowMs);
    const rewrites: Array<{ rel: string; step: string; origin: string; text: string; retired?: boolean }> = [];
    for (const draft of drafts) {
      if (running.has(draft.id) || (draft.retire && recent.has(draft.origin.slice("scout:".length)))) continue;
      const path = join(ws.root, draft.path);
      if (!existsSync(path)) {
        deps.log("scout.record_refused", {
          refused_task_id: draft.id, path: draft.path, symptom_step: draft.step, reason: "task file is absent from the garden checkout",
        });
        continue;
      }
      const original = readFileSync(path, "utf8");
      const paths: MachineShardPaths = {
        pathExists: path => existsSync(join(ws.root, path)),
        pathExistsAtBase: path => existsSync(join(deps.repoRoot, path)),
      };
      const rewrite = draft.retire ? scoutRetirement(original, draft, iso(nowMs).slice(0, 10), paths)
        : scoutDraftRewrite(original, draft, paths);
      if ("skipped" in rewrite) continue;
      if ("refused" in rewrite) {
        deps.log("scout.record_refused", { symptom_step: draft.step, refused_task_id: draft.id, reason: rewrite.refused });
        continue;
      }
      rewrites.push({ rel: draft.path, step: draft.step, origin: draft.origin, text: rewrite.text + "\n", retired: draft.retire });
    }
    const preferRewrites = existsSync(deferredDrafts) || rewrites.some((rewrite) => rewrite.retired);
    const fresh = preferRewrites && rewrites.length > 0 ? [] : plan.actions.filter((a) => !a.draft);
    return { fresh, rewrites, preferRewrites };
  }
  return {
    name: "scout",
    landingRefusal: machineShardLandingGuard(deps),
    classes: SCOUT_CLASSES,
    cheapFingerprint: () => `${planCheapFingerprint(deps.repoRoot, deps.stateDir)}:${gardenLedgerBucket(clock)}`,
    inventory: () => scoutInventory(full),
    inventoryAsync: async () => {
      if (full.repeats) {
        const read = full.ledger(iso(clock.now() - SCOUT_WINDOW_MS), [REPEATS_READ_STEP]);
        await exchangeRepeats(full.repeats, new Set(read.map((r) => String(r.request))));
      }
      const plan = await readPlan();
      const active = plan.open.some((task) => plan.shards.has(task.id) && (isTestOnlyScout(task) || unbuiltScout(task)))
        ? full.openRunTasks ? full.openRunTasks() : await openScoutRuns(full.repoRoot) : new Set<string>();
      const records = plan.open.flatMap((task) => unbuiltScout(task) && plan.shards.has(task.id) ? [plan.shards.get(task.id)!] : []);
      const settled = full.settledRecords || records.length === 0 ? undefined
        : await readSettledRecords(full.repoRoot, records, iso(clock.now() - SCOUT_WINDOW_MS));
      const inventory = scoutInventory({ ...full, plan: () => plan, openRunTasks: () => active,
        ...(settled ? { settledRecords: () => settled } : {}) });
      return { ...inventory, selected: await withHeldFix(full, plan, await withEarlierFixes(full, plan, inventory.selected)) };
    },
    fingerprint: (i) => `${i.selected.map((s) => `${s.cause ?? s.step}:${s.total}`).join("|")}:${JSON.stringify(i.rederive)}:${i.budget}:${i.blocked}:${existsSync(deferredDrafts)}`,
    unfinished: (i) => i.selected.length > 0 || i.rederive.length > 0,
    measuredLater: SCOUT_CLASSES,
    candidates: (i) => [...i.rederive, ...i.selected.map((symptom) => ({
      class: "file-uncovered-symptom" as const, target: symptom.step, origin: scoutOrigin(symptom.cause ?? symptom.step), symptom,
      reason: symptom.repeat ? `${symptom.step} was reached on a daemon and no task tracks it.` : `${symptom.step} landed ${symptom.total} ledger rows (${symptom.older} then ${symptom.newer}) and no task or scorecard covers it.`,
    }))],
    scorecard: (i) => ({
      symptoms: i.symptoms.length, covered: i.covered.length, uncovered: i.uncovered.length, proposed: i.selected.length,
      merge_budget: i.budget, open: i.openQueue, unprioritized_share: Math.round(i.unprioritizedShare * 1000) / 1000, blocked: i.blocked,
      survival: i.tracked,
      ...(i.repeats.length > 0 ? { repeats: i.repeats } : {}),
      ...(i.selected.some((s) => s.earlier) ? { returned: i.selected.flatMap((s) => (s.earlier ? [{ step: s.step, earlier: s.earlier.map((fix) => fix.task) }] : [])) } : {}),
      ...(i.selected.some((s) => s.held) ? { shown_held: i.selected.flatMap((s) => (s.held ? [{ step: s.step, held: s.held.task }] : [])) } : {}),
      // Absent while the plan holds no such draft, so a scorecard with none is the one it always was.
      ...(i.testOnlyDrafts.total > 0 ? { test_only_fix_drafts: i.testOnlyDrafts } : {}),
    }),
    prepare: (ws, plan, async) => {
      const reserve = (active?: ReadonlySet<string>) => {
        const batch = prepareBatch(ws, plan, active);
        preparedBatches.set(ws, batch);
        return prepareGardenTaskIds(ws, batch.fresh.length, full.mintTaskId, async);
      };
      return async && !full.openRunTasks && plan.actions.some((a) => a.draft)
        ? openScoutRuns(full.repoRoot).then(reserve)
        : reserve();
    },
    apply: (ws, plan, _scorecard, heldIds) => {
      if (plan.actions.length === 0) return undefined;
      if (!ws.branch) throw new Error("scout gardener: filing workspace has no branch for task-id reservation");
      const { fresh, rewrites, preferRewrites } = preparedBatches.get(ws) ?? prepareBatch(ws, plan);
      preparedBatches.delete(ws);
      const ids = heldIds ?? prepareGardenTaskIds(ws, fresh.length, full.mintTaskId) as string[];
      let index = 0;
      const filings = scoutFilings(fresh.map((a) => a.symptom), () => ids[index++]!, ws.root);
      const shardDir = join(resolveRepoLayout(ws.root).planDir, "tasks.d");
      const written: Array<{ rel: string; step: string; origin: string; retired?: boolean }> = [];
      for (const f of filings) {
        if (f.refused !== undefined) {
          deps.log("scout.record_refused", { symptom_step: f.symptom.step, refused_task_id: f.taskId, reason: f.refused });
          continue;
        }
        mkdirSync(shardDir, { recursive: true });
        const path = join(shardDir, `${f.taskId}-${filingStem(f.symptom, f.taskId)}.yaml`);
        writeFileSync(path, f.text);
        written.push({ rel: relative(ws.root, path), step: f.symptom.step, origin: scoutOrigin(f.symptom.cause ?? f.symptom.step) });
      }
      if (written.length === 0) {
        for (const rewrite of rewrites) writeFileSync(join(ws.root, rewrite.rel), rewrite.text);
        written.push(...rewrites);
      } else if (rewrites.length > 0) {
        writeFileSync(deferredDrafts, "");
      }
      if (preferRewrites) rmSync(deferredDrafts, { force: true });
      if (written.length === 0) return undefined;
      return {
        paths: written.map((w) => w.rel),
        title: `chore(plan): the scout gardener tends ${written.length} symptom filing(s)`,
        body: [
          "The scout gardener (W1-T5454) files uncovered recurring symptoms, scopes existing drafts, and retires unbuilt filings whose symptom was absent 7d. Close this PR to decline these edits.",
          "",
          ...written.map((w) => `- **${w.step}**: \`${w.rel}\``),
          "",
          "## Acceptance",
          ...written.map((w) => w.retired
            ? `- claim: ${w.step} is retired because its symptom was absent 7d\n  proof: grep: retirement: retired in ${w.rel}`
            : `- claim: ${w.step} is filed as a parked, machine-judged task\n  proof: grep: ${w.origin} in ${w.rel}`),
        ].join("\n"),
      };
    },
  };
}
