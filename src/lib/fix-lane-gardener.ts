/**
 * W1-T7421 — THE FIX-LANE GARDENER. The PR repair bots improve themselves.
 *
 * On 2026-10-09 an operator hand-fixed 15+ PRs and every one traced to a defect in the fix lane, not the PR. Nothing
 * watched it: the flow gardener prices only `sweep.disposed` blocker-hours. Here once per UTC day the ledger union is
 * clustered into DEFECT CLASSES (an unstated outcome, a refused or stood-down round, a FIXED head that stayed red, a red
 * with no failing test to act on, a branch that moved mid-round, a round that changed nothing, a disposition that
 * disagrees with the ledgered arm, FLAKE answered again on a changing check set, a PR blocked past the fleet's own p90),
 * each priced by blocked hours plus a weight per OPERATOR INTERVENTION attributed to it, and the top class is drafted as
 * ONE remedy through the flow-remedy ladder (`ladderOf`/`ladderGardenSpec`, never a fork): never a second while one is
 * open, its effect measured by the class's share of hours after the remedy merges, the next rung escalated when it did
 * not help. Origin: `fix-lane:<class>`.
 *
 * No fixed threshold gates a draft (operator ruling 2026-10-09, "I hate hard ceilings"): classes are RANKED by price and
 * the machine-filing judge decides whether the top one merits a draft.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createScanner, SyntaxKind } from "./typescript-scanner.js";
import { fixedClock, systemClock } from "./clock.js";
import { diffCoverageLines, diffCoverageTargets } from "./diff-coverage-targets.js";
import { checkRunsRestArgs, contentRestArgs } from "./open-prs-rest.js";
import type { CiFrictionPlanState } from "./ci-friction-gardener.js";
import type { OwnerSearch } from "./ci-friction-remedy.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import type { Escalation } from "./escalate.js";
import type { GardenerDeps } from "./gardener.js";
import {
  FIX_PROMPT_LESSON_ASSIGNMENT, FIX_PROMPT_LESSON_FILE, FIX_PROMPT_LESSON_FLOOR, FIX_PROMPT_LESSON_GUARDS,
  FIX_PROMPT_LESSON_SHARE, FIX_PROMPT_LESSON_UNIT, fixPromptLessonObservations, parseFixPromptLessonState,
  proposePromptEvolutionPromotion, registerFixPromptLesson, stepCanary,
} from "./experiment-promotion.js";
import { readFileIfExists, writeAtomic } from "./fs-race-safe.js";
import { ghJsonAsync, ghTextAsync } from "./github-transport.js";
import {
  briefCause, episodesOf, ladderGardenSpec, ladderOf, ladderOpsReader, markEligibility, readLadderPlan, readLadderRecords, readOutcomes, reasonClass,
  type Charge, type Episode, type FlowAction, type Inventory, type LadderKind, type LadderRefusedAt, type PrOutcome, LADDER_RESULTS_REACH_MS,
} from "./flow-remedy-gardener.js";
import { countHandRepairs, handChangeOf, handRepairKey, handRepairResults, handRepairRules, judgeHandRepairRemedy, laneBefore,
  readHandRepairBook, touchedClasses, writeHandRepairBook, type HandChange, type HandFile, type HandRepairBook, type HandRepairRemedy } from "./hand-repairs.js";
import type { LedgerRecord } from "./retro.js";
import { loadPlanForLayout } from "./plan.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";
import { fixPromptCandidateLesson, fixRefusalLesson, fixTranscriptsFromLedger, reflectOnTranscripts, scoreFixRefusalLesson,
  splitHeldOut, type FixTranscript } from "./prompt-evolution.js";
import {
  FAILED_RULE_SUITES_FIELD, fileEvidence, HAND_BUILD_ACTION, interventionFromLedgerRow, interventionKey, interventionLedgerFields,
  OPERATOR_INTERVENTION_STEP, prCauseClass,
  type InterventionEvidence, type OperatorInterventionRow,
} from "./operator-interventions.js";

/** The `fixlane.report` row: one per pass (class, count, hours, interventions, open remedy). */
export const FIXLANE_REPORT_STEP = "fixlane.report";
export const FIXLANE_REPORT_FILE = "fix-lane-report.md";

/** The files a fix-lane remedy may own when no source file mentions the class's text (the fix lane's own code). */
export const FIX_LANE_CODE: readonly string[] = [
  "src/lib/sweep.ts", "src/lib/fix-outcome.ts", "src/lib/fix-progress-judge.ts", "src/run-task.ts",
];

/**
 * One operator intervention is priced as this many PR-hours of blocked time: a person stepping in costs more than the
 * wait it ends. It converts a count into the ranking's one unit; it gates nothing.
 */
export const OPERATOR_INTERVENTION_HOURS = 4;

/**
 * W1-T17728: the class of a refusal or stand-down is the rule that made it, never the line it refused or the worker's own
 * prose. OBSERVED 2026-12-21: two pull requests refused by one guard were two classes (W1-T17488, W1-T17517), each filed
 * and priced alone, because the key carried the refused test path and assertion. A key already in this form is unchanged.
 */
export function fixLaneClassKey(key: string): string {
  return key
    .replace(/^(commit-refused:(?:fix-round-[a-z-]+|census-rename-dodge)):.*$/s, "$1")
    // The refusal can carry more text after its bracket, such as the repairs a partial round pushed.
    .replace(/^(commit-refused:non-test paths need scope \([a-z-]+):.*$/s, "$1)")
    .replace(/^(stood-down:rung\.needs_design):.*$/s, "$1");
}

export const FIX_LANE_LADDER: LadderKind = {
  name: "fix-lane", prefix: "fix-lane", receiptStep: "fix-lane.scorecard", escalatedStep: "fixlane.remedy_escalated", stem: "fix-lane",
  title: a => `THE FIX-LANE GARDENER'S COSTLIEST DEFECT CLASS — ${a.price.key} cost ${a.price.hours.toFixed(2)} PR-hours`,
  commitTitle: cause => `chore(plan): draft a fix-lane remedy for ${cause}`,
  claim: cause => `${cause} no longer needs an operator hand fix`,
  ownerLine: () => "Owner: the fix lane itself (a defect in the harness that repairs PRs, not in the PR).",
  evidenceLine: (pr, hours, reason) => `- ${pr > 0 ? `PR #${pr}` : "a round"}: ${hours.toFixed(2)} PR-hours — ${reason}`,
  escalationSummary: cause => `Fix-lane defect: ${cause} still costs PR-hours`,
  fallbackFiles: FIX_LANE_CODE,
  ownModules: ["src/lib/fix-lane-gardener.ts"],
  // W1-T17862: about nine in ten rows a pass holds are sweep rows, and it reads only these of their fields.
  rowFields: { "sweep.disposed": ["ts", "run_id", "round_id", "pr_number", "pr_url", "head_sha", "blocker", "blocker_owner", "disposition", "acted",
    "arm_armed", "arm_outcome", "reason", "red_checks", "elapsed_ms", FAILED_RULE_SUITES_FIELD] },
  classKey: fixLaneClassKey,
  causeRules: handRepairRules,
  refusalStillApplies: true,
};

export type InterventionKind = "push" | "close" | "unfiled-pr" | "update-branch" | "merge" | typeof HAND_BUILD_ACTION;
/**
 * `ref` is the commit or event the action was read from (W1-T8264: dedupes one finding by PR and commit/event).
 * W1-T12836: `evidence` is what the hand changed; `cause_class`, when set, is the cause the reader already knows
 * (a hand build's fleet-run outcome) in place of the PR's sweep disposition.
 */
export interface OperatorIntervention {
  pr: number; at: string; kind: InterventionKind; actor: string; detail: string; ref?: string;
  evidence?: InterventionEvidence; cause_class?: string;
  /** W1-T19795: what a hand push changed, seen from its pull request; unset, the push is charged as before. */
  change?: HandChange;
}
/** An unreadable source is UNKNOWN, never zero. */
export type InterventionRead = { ok: true; interventions: readonly OperatorIntervention[];
  /** W1-T19795: the fleet's pull requests that merged in the window: what a count of hand repairs is a share of. */
  mergedFleet?: ReadonlyArray<{ pr: number; at: string }> } | { ok: false; reason: string };

export interface FixLaneEvidence {
  readHeadSource?: (head: string, file: string) => string | undefined;
  readCoverageLog?: (head: string) => string | undefined;
  /** W1-T18831: the answer already worked out for one line, null when it names no seam; undefined asks the source. */
  seamAt?: (head: string, file: string, line: number) => string | null | undefined;
}

export interface FixLaneSources extends FixLaneEvidence {
  owner: string; repo: string;
  mintTaskId: (branch?: string) => string;
  ledgerRecords?: () => readonly LedgerRecord[];
  planState?: () => CiFrictionPlanState;
  prOutcomes?: (prs: readonly number[]) => ReadonlyMap<number, PrOutcome>;
  /** Pushes to / closes of fleet PRs by a non-fleet actor, and operator run-unfiled PRs touching fix-lane code. */
  interventions?: (prs: readonly number[], sinceMs: number, records: readonly LedgerRecord[]) => InterventionRead | Promise<InterventionRead>;
  /** W1-T12836 seam: one hand commit's changed files. Absent, the commit's REST read through the GitHub transport. */
  commitFiles?: (oid: string) => Promise<ReadonlyArray<HandFile & { additions?: number; deletions?: number }>>;
  /** W1-T19795 seam: the files a pull request's change held at `head`. Absent, GitHub's comparison with main. */
  changeFiles?: (head: string, pr: number) => Promise<readonly string[]>;
  repoRoot?: string;
  ownerSearch?: OwnerSearch;
  draftShard?: (action: FlowAction, taskId: string) => string;
  escalate?: (escalation: Escalation) => string | null;
}

/** How far back a pass prices and reports hand actions: a remedy's effect window. */
const FIX_LANE_PRICED_MS = 14 * 24 * 3_600_000;
/** How far back a pass reads hand actions from GitHub: every day a merged remedy's result is measured over (W1-T19791).
 *  With the priced days alone, the first days before a merge had lost theirs by the time the week after it was over. */
export const FIX_LANE_WINDOW_MS = LADDER_RESULTS_REACH_MS;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FLEET_ACTOR = /remudero-fleet/i;
export const isFleetActor = (actor: string | null | undefined) => typeof actor === "string" && FLEET_ACTOR.test(actor);

/** W1-T12836: `verdict`/`verdict.merged` say whether a task's fleet run ended without a merged PR (a hand build's cause), and
 *  `operator.intervention` lets a pass see the rows it already wrote, so a hand commit's files are read once. */
const STEPS = ["sweep.disposed", "fix.dispatch", "fix.done", "fix.commit_refused", "fix.stood_down", "pr.terminal", "automerge.arm_skipped",
  "fix.update_merge_adopted", "verdict", "verdict.merged", OPERATOR_INTERVENTION_STEP, FIX_PROMPT_LESSON_ASSIGNMENT,
  "fix.learnings_outcome"] as const;

/** W1-T17862: a pass reads every sweep row the ledger kept, so its lookups go by pull request, never over all rows. Each list
 *  keeps the order of `rows`, so the first or last match is the one a scan of all rows would find. */
function sweepRowsByPr(rows: readonly LedgerRecord[]): ReadonlyMap<number, readonly LedgerRecord[]> {
  const byPr = new Map<number, LedgerRecord[]>();
  for (const r of rows) {
    if (r.step !== "sweep.disposed") continue;
    const pr = Number(r.pr_number);
    const own = byPr.get(pr);
    if (own) own.push(r);
    else byPr.set(pr, [r]);
  }
  return byPr;
}

interface DefectEvent { pr: number; at: number; key: string; evidence: string; elapsedMs?: number }

const prOfRow = (r: LedgerRecord, byHead: ReadonlyMap<string, number>, byRound: ReadonlyMap<string, number>): number => {
  const direct = Number(r.pr_number);
  if (Number.isSafeInteger(direct) && direct > 0) return direct;
  const url = /\/pull\/(\d+)$/.exec(String(r.pr_url ?? ""));
  if (url) return Number(url[1]);
  return (typeof r.round_id === "string" ? byRound.get(r.round_id) : undefined) ??
    (typeof r.head_sha === "string" ? byHead.get(r.head_sha) : undefined) ?? 0;
};
const tsOf = (r: LedgerRecord) => Date.parse(String(r.ts));
/** The pull request behind a head and behind a round, for the rows that name only one of those. */
function prIndexOf(rows: readonly LedgerRecord[]): { byHead: Map<string, number>; byRound: Map<string, number> } {
  const byHead = new Map<string, number>(), byRound = new Map<string, number>();
  for (const r of rows) {
    if (r.step === "sweep.disposed" && typeof r.head_sha === "string" && Number(r.pr_number) > 0) byHead.set(r.head_sha, Number(r.pr_number));
  }
  for (const r of rows) {
    if (r.step === "fix.dispatch" && typeof r.round_id === "string") {
      const pr = prOfRow(r, byHead, byRound);
      if (pr > 0) byRound.set(r.round_id, pr);
    }
  }
  return { byHead, byRound };
}
const LANE_STEPS: ReadonlySet<unknown> = new Set(["fix.dispatch", "fix.done", "fix.commit_refused", "fix.stood_down"]);
function groupByPr<T>(items: readonly T[], prOf: (item: T) => number): Map<number, T[]> {
  const byPr = new Map<number, T[]>();
  for (const item of items) {
    const own = byPr.get(prOf(item));
    if (own) own.push(item); else byPr.set(prOf(item), [item]);
  }
  return byPr;
}
/** What the fix lane did on one pull request. */
function laneRowsOf(records: readonly LedgerRecord[]): (pr: number) => readonly LedgerRecord[] {
  const { byHead, byRound } = prIndexOf(records);
  const rows = groupByPr(records.filter(r => LANE_STEPS.has(r.step)), r => prOfRow(r, byHead, byRound));
  return pr => rows.get(pr) ?? [];
}
const checkSet = (r: LedgerRecord): string => failuresOf(r)
  .map(f => `${String(f.check)}=${String(f.signature ?? "")}`).sort().join("|");
/** #10362 (2026-10-09T17:28:01Z) made the parser read a glossed FIX_OUTCOME keyword. An "unstated" row stamped
 *  before it is a defect already repaired in the parser, so re-pricing it re-files a fixed cause forever. */
const GLOSS_PARSER_FIX_AT = Date.UTC(2026, 9, 9, 17, 28, 1);
const quote = (tail: unknown) => (typeof tail === "string" && tail ? ` — worker saw: ${tail}` : "");
const roundShape = (done: LedgerRecord | undefined) => done === undefined ? "" : ` [${["provider", "selected_model", "model", "effort"]
  .map(k => (typeof done[k] === "string" ? `${k} ${String(done[k])}` : "")).filter(Boolean).join(", ")}${typeof done.elapsed_ms === "number" ? `, ${Math.round(Number(done.elapsed_ms) / 1000)}s` : ""}]`;

type Failure = { check: string; signature?: string; logTail?: string };
const failuresOf = (r: LedgerRecord): Failure[] => (Array.isArray(r.ci_failures) ? r.ci_failures : [])
  .filter((f): f is Failure => f !== null && typeof f === "object" && typeof f.check === "string");
const isCoverage = (f: Failure) => /diff.coverage|coverage-ratchet/i.test(`${f.check} ${f.signature ?? ""}`);
const isCensus = (f: Failure) => /rule-checks|\bcensus\b|reach[-_ ]ratchet|affected-suite-reach-ratchet|negative-reachability-ratchet|coverage-session-blanking|env[-_ ](?:var[-_ ])?registry/i
  .test(`${f.check} ${f.signature ?? ""}`);

/**
 * For each line of one source file, the imported call that line's catch arm or default implementation makes with no seam.
 * W1-T18965: the file is scanned once for all its lines, and a position's line comes from the list of line starts.
 * Splitting the text again for every function took 8 CPU seconds for one line of a 2.7 MB file.
 * The answers are kept on disk: a change that can alter one needs a new {@link SEAM_READER}.
 */
export function seamReader(source: string, scannerOf: typeof createScanner = createScanner): (line: number) => string | undefined {
  const unread = (): undefined => undefined;
  const scanner = scannerOf(true, undefined, source);
  const tokens: Array<{ text: string; start: number; end: number }> = [];
  const templates: number[] = [];
  let braceDepth = 0;
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
    if (kind === SyntaxKind.SlashToken && /^(?:=|\(|\[|\{|,|:|\?|return|case|=>|!|&&|\|\||\?\?)$/.test(tokens.at(-1)?.text ?? "=")) kind = scanner.reScanSlashToken();
    if (scanner.isUnterminated() || kind === SyntaxKind.Unknown) return unread;
    const start = scanner.getTokenStart();
    if (kind === SyntaxKind.CloseBraceToken && templates.at(-1) === braceDepth - 1) {
      tokens.push({ text: "}", start, end: start + 1 }); braceDepth--;
      kind = scanner.reScanTemplateToken(false);
      if (scanner.isUnterminated()) return unread;
      if (kind === SyntaxKind.TemplateTail) { templates.pop(); continue; }
    }
    if (kind === SyntaxKind.TemplateHead) templates.push(braceDepth);
    const text = kind === SyntaxKind.TemplateHead || kind === SyntaxKind.TemplateMiddle ? "{" : scanner.getTokenText();
    if (text === "{") braceDepth++;
    if (text === "}") braceDepth--;
    tokens.push({ text, start, end: scanner.getTokenEnd() });
  }
  const pairs = new Map<number, number>(), stack: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!.text;
    if (["(", "{", "["].includes(t)) stack.push(i);
    else if ([")", "}", "]"].includes(t)) {
      const open = stack.pop();
      if (open === undefined || tokens[open]!.text !== ({ ")": "(", "}": "{", "]": "[" } as Record<string, string>)[t]) return unread;
      pairs.set(open, i); pairs.set(i, open);
    }
  }
  if (stack.length) return unread;
  const imported = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.text !== "import") continue;
    for (let n = i + 1; n < tokens.length && !["from", ";"].includes(tokens[n]!.text); n++) {
      if (/^[A-Za-z_$][\w$]*$/.test(tokens[n]!.text)) imported.add(tokens[n]!.text);
    }
  }
  const functions: Array<{ params: number; close: number; body: number; end: number }> = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.text !== "function" && tokens[i]!.text !== "=>") continue;
    const arrow = tokens[i]!.text === "=>";
    let params = arrow ? (pairs.get(i - 1) ?? i - 1) : i + 1;
    if (!arrow) {
      while (params < tokens.length && tokens[params]!.text !== "(") params++;
      if (params === tokens.length) params = -1;
    }
    const close = pairs.get(params) ?? params;
    let body = arrow ? i + 1 : close + 1;
    if (!arrow) while (body < tokens.length && !["{", ";", "=>"].includes(tokens[body]!.text)) body++;
    let end = pairs.get(body);
    if (arrow && tokens[body]?.text !== "{") {
      end = body;
      while (end < tokens.length && ![",", ";", ")", "}"].includes(tokens[end]!.text)) end = (pairs.get(end) ?? end) + 1;
      end--;
    }
    if (end === undefined || end < body) continue;
    functions.push({ params, close, body, end });
  }
  const calls = (start: number, end: number) => tokens.slice(start, end).flatMap((t, offset) => {
    const i = start + offset;
    if (!/^[A-Za-z_$][\w$]*$/.test(t.text) || ["if", "for", "while", "switch", "catch", "function"].includes(t.text) || [".", "?."].includes(tokens[i - 1]?.text ?? "")) return [];
    let next = i + 1;
    while ([".", "?."].includes(tokens[next]?.text ?? "")) next += 2;
    return tokens[next]?.text === "(" ? [t.text] : [];
  });
  const lineStarts = [0];
  for (let at = source.indexOf("\n"); at >= 0; at = source.indexOf("\n", at + 1)) lineStarts.push(at + 1);
  const lineOf = (pos: number): number => {
    let low = 0, high = lineStarts.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (lineStarts[middle]! <= pos) low = middle + 1; else high = middle;
    }
    return low;
  };
  const contains = (line: number, start: number, end: number) => line >= lineOf(tokens[start]!.start) && line <= lineOf(tokens[end]!.end);
  const dependency = (fn: typeof functions[number], start: number, end: number) => {
    const params = new Set(tokens.slice(fn.params, fn.close + 1).map(t => t.text));
    const used = calls(start, end);
    for (let i = fn.body + 1; i < start; i++) {
      if (!["const", "let"].includes(tokens[i]!.text) || tokens[i + 2]?.text !== "=") continue;
      let end = i + 3;
      while (end < start && tokens[end]!.text !== ";") end++;
      if (tokens.slice(i + 3, end).some(t => params.has(t.text))) params.add(tokens[i + 1]!.text);
    }
    if (used.some(name => params.has(name))) return undefined;
    return [...new Set(used.filter(name => imported.has(name)))].join(", ") || undefined;
  };
  return (line) => {
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i]!.text !== "catch") continue;
      const body = tokens[i + 1]?.text === "(" ? (pairs.get(i + 1) ?? i) + 1 : i + 1;
      const end = pairs.get(body), tryEnd = i - 1, tryStart = pairs.get(tryEnd);
      if (end === undefined || tryStart === undefined || !contains(line, body, end)) continue;
      const fn = functions.filter(f => f.body < i && f.end > end).sort((a, b) => b.body - a.body)[0];
      if (fn) return dependency(fn, tryStart + 1, tryEnd);
    }
    for (const fn of functions) {
      if (!contains(line, fn.body, fn.end)) continue;
      const parent = functions.find(f => f.params < fn.params && f.close > fn.end);
      if (parent && tokens.slice(parent.params, fn.params).some(t => t.text === "=")) return dependency(fn, fn.body + (tokens[fn.body]!.text === "{" ? 1 : 0), fn.end);
    }
    return undefined;
  };
}

function unseamedCoverage(r: LedgerRecord, sources: FixLaneEvidence): string | undefined {
  const failures = failuresOf(r).filter(isCoverage);
  if (!failures.length || typeof r.head_sha !== "string") return undefined;
  const tails = failures.flatMap(f => typeof f.logTail === "string" ? [f.logTail] : []);
  if (tails.length !== failures.length) {
    const log = sources.readCoverageLog?.(r.head_sha);
    if (log !== undefined) tails.push(log);
  }
  const parsed = diffCoverageTargets(tails.map(tail => tail.replace(/^\d{4}-\d\d-\d\dT\S+ ?/gm, "")));
  if (!parsed || parsed.unlisted > 0 || !parsed.targets.length) return undefined;
  const evidence: string[] = [];
  for (const target of parsed.targets) {
    let read: ReturnType<typeof seamReader> | undefined;
    for (const line of target.lines) {
      let dependency = sources.seamAt?.(r.head_sha, target.file, line);
      if (dependency === undefined) {
        if (read === undefined) {
          const source = sources.readHeadSource?.(r.head_sha, target.file);
          if (source === undefined) return undefined;
          read = seamReader(source);
        }
        dependency = read(line) ?? null;
      }
      if (dependency === null) return undefined;
      evidence.push(`${target.file}:${line} — ${dependency}: missing injectable seam`);
    }
  }
  return `${r.head_sha}: ${evidence.join("; ")}`;
}

export interface CheckRunRef { id: number; name?: string; details_url?: string; app?: { slug?: string } | null }

/**
 * The Actions job id of a check run, from a numeric source only: a `details_url` `/job/<digits>` or `/jobs/<digits>`
 * segment, or the check run's own id when GitHub Actions posted it. Never `external_id` (a UUID on some checks).
 */
export function actionsJobIdOf(check: CheckRunRef): string | undefined {
  const fromUrl = /\/jobs?\/(\d+)(?:[/?#]|$)/.exec(check.details_url ?? "")?.[1];
  if (fromUrl) return fromUrl;
  if (check.app?.slug === "github-actions" && Number.isSafeInteger(check.id) && check.id > 0) return String(check.id);
  return undefined;
}

/** W1-T18831: what earlier passes worked out per head, beside the ledger. It names no more heads than the ledger does. */
export const FIX_LANE_EVIDENCE_FILE = "fix-lane-evidence.json";
interface KeptEvidence {
  /** The reader that worked the answers out: a changed reader starts over. */
  reader: string;
  /** Per head: the failed coverage jobs read once all had finished, and only the lines of their logs that name targets. */
  logs: Record<string, { jobs: string[]; lines: string }>;
  /** Per head, per `file:line`: the dependency with no seam, or null. */
  seams: Record<string, Record<string, string | null>>;
}

/** Names what worked the kept answers out: give it a new value when seamReader or diffCoverageLines can answer differently. */
const SEAM_READER = "seam-reader-2";
/** W1-T18965: the reader before it named itself by a hash of its own code. There was only one, and its answers are the same. */
const FIRST_SEAM_READER = /^[0-9a-f]{16}$/;

function readKeptEvidence(stateDir: string | undefined): KeptEvidence {
  const reader = SEAM_READER;
  const text = stateDir === undefined ? undefined : readFileIfExists(join(stateDir, FIX_LANE_EVIDENCE_FILE));
  if (text !== undefined) {
    try {
      const kept = JSON.parse(text) as KeptEvidence;
      if (kept.reader === reader || FIRST_SEAM_READER.test(kept.reader)) return { reader, logs: { ...kept.logs }, seams: { ...kept.seams } };
    } catch {
      // deliberate: a torn file is only a cache. Every head is read again, as without one.
    }
  }
  return { reader, logs: {}, seams: {} };
}

/** GitHub refused or did not answer one read: the head's evidence is unknown, never "no failure". */
class HeadUnreadError extends RmdError {
  constructor(readonly answer: unknown, readonly gone: boolean) {
    super("github", GENERIC_EXIT_CODE, String((answer as Error)?.message ?? answer));
  }
}

/** One read, asked again once. A commit, file or log GitHub no longer has is not asked again. */
async function askTwice<T>(read: () => Promise<T>): Promise<T> {
  for (let last = false; ; last = true) {
    try { return await read(); } catch (error) {
      const gone = /HTTP (404|410|422)\b/.test(String((error as Error)?.message ?? error));
      if (gone || last) throw new HeadUnreadError(error, gone);
    }
  }
}

/**
 * Reads only the exact-head coverage evidence the ledger rows can consume, off the daemon loop. An unreadable log is
 * missing evidence for that head (ledgered once as `fix-lane.evidence_unreadable`), never a failed pass.
 * W1-T18831: so is an unreadable check list or source file. Two heads in a row that GitHub did not answer for, or no
 * head with evidence at all, mean GitHub is not answering, and the pass ends. With a `stateDir` the evidence of each
 * finished head is kept there, so neither that end nor a restart loses it, and a pass reads only the unfinished heads.
 */
export async function readFixLaneEvidence(
  sources: Pick<FixLaneSources, "owner" | "repo" | "readHeadSource" | "readCoverageLog">,
  records: readonly LedgerRecord[],
  log?: (step: string, extra?: Record<string, unknown>) => void,
  stateDir?: string,
  seamsOf: (source: string) => ReturnType<typeof seamReader> = seamReader,
): Promise<FixLaneEvidence> {
  const kept = readKeptEvidence(stateDir);
  const logCache = new Map<string, string | undefined>();
  const injectedSources = new Map<string, string | undefined>();
  let changed = false;
  const readCoverageLog = async (head: string): Promise<string | undefined> => {
    if (logCache.has(head)) return logCache.get(head);
    if (sources.readCoverageLog) {
      const injected = sources.readCoverageLog(head);
      logCache.set(head, injected);
      return injected;
    }
    const known = kept.logs[head];
    if (known) {
      logCache.set(head, known.lines);
      return known.lines;
    }
    const pages = await askTwice(() => ghJsonAsync([...checkRunsRestArgs(sources.owner, sources.repo, head), "--paginate", "--slurp"])) as Array<{
      check_runs: Array<CheckRunRef & { name: string; conclusion: string | null }>;
    }>;
    const checks = pages.flatMap(page => page.check_runs);
    const latest = new Map<string, typeof checks[number]>();
    for (const check of checks) if (check.id > (latest.get(check.name)?.id ?? 0)) latest.set(check.name, check);
    const coverageChecks = [...latest.values()].filter(check => isCoverage({ check: check.name }));
    const logs: string[] = [], jobs: string[] = [], unreadable: Array<{ check: string; reason: string }> = [];
    for (const check of coverageChecks) {
      if (check.conclusion !== "failure") continue;
      const job = actionsJobIdOf(check);
      if (job === undefined) continue;
      try {
        logs.push(diffCoverageLines(await askTwice(() => ghTextAsync(["api", `repos/${sources.owner}/${sources.repo}/actions/jobs/${job}/logs`]))));
        jobs.push(job);
      } catch (error) {
        // A log GitHub no longer has is unknown for good. One it did not answer for may be an outage, which the caller counts.
        if (!(error instanceof HeadUnreadError && error.gone)) throw error;
        unreadable.push({ check: check.name, reason: String((error as Error)?.message ?? error) });
      }
    }
    if (unreadable.length) {
      // Partial logs would price a partial uncovered set as if it were complete, so the head's evidence is unknown.
      log?.("fix-lane.evidence_unreadable", { head_sha: head, check: unreadable.map(u => u.check).join(", "), reason: unreadable.map(u => u.reason).join("; ") });
      logCache.set(head, undefined);
      return undefined;
    }
    const lines = logs.join("\n");
    logCache.set(head, lines);
    // A check still running can yet fail, so only a head whose coverage checks have all finished is kept: also one whose
    // failed checks passed when they were run again, which names no job. Without any coverage check, every check counts.
    const decisive = coverageChecks.length ? coverageChecks : checks;
    if (decisive.length && decisive.every(check => check.conclusion)) {
      kept.logs[head] = { jobs, lines };
      changed = true;
    }
    return lines;
  };
  const readHeadSource = async (head: string, file: string): Promise<string | undefined> => {
    if (sources.readHeadSource) {
      const key = `${head}:${file}`;
      if (!injectedSources.has(key)) injectedSources.set(key, sources.readHeadSource(head, file));
      return injectedSources.get(key);
    }
    let body = await askTwice(() => ghJsonAsync(contentRestArgs(sources.owner, sources.repo, file, head))) as { encoding?: string; content?: string; sha?: string };
    if (body.encoding === "none" && typeof body.sha === "string" && /^[a-f0-9]{40}$/.test(body.sha)) {
      const sha = body.sha;
      body = await askTwice(() => ghJsonAsync(["api", `repos/${sources.owner}/${sources.repo}/git/blobs/${sha}`])) as typeof body;
      if (body.sha !== sha) throw new Error(`fix-lane source blob identity mismatch: ${file}@${head}`);
    }
    if (body.encoding !== "base64" || typeof body.content !== "string") throw new Error(`fix-lane source unreadable: ${file}@${head}`);
    return Buffer.from(body.content, "base64").toString("utf8");
  };
  // W1-T18965: a text is held only while its own lines are answered. One of 2.7 MB takes 6 MiB, and a pass reads over a hundred heads.
  const readSeams = async (head: string, file: string, lines: readonly number[]): Promise<void> => {
    if (lines.every(line => kept.seams[head]?.[`${file}:${line}`] !== undefined)) return;
    const source = await readHeadSource(head, file);
    if (source === undefined || sources.readHeadSource) return;
    const answers = kept.seams[head] ??= {}, read = seamsOf(source);
    for (const line of lines) {
      const answer = read(line);
      // A copy: V8 can hold a name cut from a text as a view of it, and a kept answer would then keep the whole text.
      answers[`${file}:${line}`] = answer === undefined ? null : Buffer.from(answer).toString();
    }
    "".match(/^/); // V8 keeps the last text a pattern matched (RegExp.input), here a name cut from this file: match an empty one.
    changed = true;
  };
  /** Every round of a head at once: two rounds can name other lines of one file, which is still read and scanned once. */
  const readHead = async (head: string, rounds: ReadonlyArray<readonly Failure[]>): Promise<void> => {
    const linesOf = new Map<string, Set<number>>();
    for (const failures of rounds) {
      const tails = failures.flatMap(f => typeof f.logTail === "string" ? [f.logTail] : []);
      if (tails.length !== failures.length) {
        const read = await readCoverageLog(head);
        if (read !== undefined) tails.push(read);
      }
      const parsed = diffCoverageTargets(tails.map(tail => tail.replace(/^\d{4}-\d\d-\d\dT\S+ ?/gm, "")));
      if (!parsed || parsed.unlisted > 0) continue;
      for (const target of parsed.targets) linesOf.set(target.file, new Set([...linesOf.get(target.file) ?? [], ...target.lines]));
    }
    for (const [file, lines] of linesOf) await readSeams(head, file, [...lines]);
  };
  const keep = (): void => {
    if (!changed || stateDir === undefined) return;
    writeAtomic(join(stateDir, FIX_LANE_EVIDENCE_FILE), JSON.stringify(kept));
    changed = false;
  };

  // Prefetch sequentially through the paced async transport. This makes the returned evidence readers pure cache
  // lookups, so `defectEventsOf` stays synchronous and cannot spawn `gh` from the daemon's inventory path.
  const named = new Map<string, Failure[][]>();
  for (const row of records) {
    if (row.step !== "fix.dispatch" || typeof row.head_sha !== "string") continue;
    const failures = failuresOf(row).filter(isCoverage), rounds = named.get(row.head_sha);
    if (!failures.length) continue;
    if (rounds) rounds.push(failures); else named.set(row.head_sha, [failures]);
  }
  let finished = 0, unansweredInARow = 0, lastUnread: HeadUnreadError | undefined;
  for (const [head, rounds] of named) {
    try {
      await readHead(head, rounds);
      finished++;
      unansweredInARow = 0;
    } catch (error) {
      if (!(error instanceof HeadUnreadError)) throw error;
      log?.("fix-lane.evidence_unreadable", { head_sha: head, check: [...new Set(rounds.flat().map(f => f.check))].join(", "), reason: error.message });
      if (!error.gone) {
        lastUnread = error;
        if (++unansweredInARow >= 2) throw error.answer;
      }
    } finally { keep(); }
  }
  if (lastUnread && finished === 0) throw lastUnread.answer;
  for (const part of [kept.logs, kept.seams] as Array<Record<string, unknown>>) {
    for (const head of Object.keys(part)) if (!named.has(head)) { delete part[head]; changed = true; }
  }
  keep();
  return {
    readHeadSource: (head, file) => injectedSources.get(`${head}:${file}`),
    readCoverageLog: head => logCache.get(head),
    // A failure with one unread file stays unknown: unseamedCoverage needs an answer for every line it names.
    seamAt: (head, file, line) => kept.seams[head]?.[`${file}:${line}`],
  };
}

/** What a strike's stand-down says when a newer attempt of its red checks is running or green; the row's writer uses it too. */
export const SUPERSEDED_RED_STAND_DOWN = "now show a later attempt already in flight or green on this head";

/** Clusters the fix lane's ledger rows into defect events, each with a normalised class key. */
export function defectEventsOf(records: readonly LedgerRecord[], now: number, sources: FixLaneEvidence = {}): DefectEvent[] {
  const rows = records.filter(r => Number.isFinite(tsOf(r)) && tsOf(r) <= now).sort((a, b) => tsOf(a) - tsOf(b));
  const { byHead, byRound } = prIndexOf(rows);
  const doneByRound = new Map<string, LedgerRecord>();
  for (const r of rows) if (r.step === "fix.done" && typeof r.round_id === "string") doneByRound.set(r.round_id, r);
  const sweepsByPr = sweepRowsByPr(rows);
  const dispatchByRound = new Map<unknown, LedgerRecord>();
  for (const r of rows) if (r.step === "fix.dispatch" && !dispatchByRound.has(r.round_id)) dispatchByRound.set(r.round_id, r);
  const events: DefectEvent[] = [];
  const add = (r: LedgerRecord, key: string, evidence: string, pr = prOfRow(r, byHead, byRound), elapsedMs?: number) =>
    events.push({ pr, at: tsOf(r), key: fixLaneClassKey(key), evidence, elapsedMs: elapsedMs ?? (typeof r.elapsed_ms === "number" ? r.elapsed_ms : undefined) });
  const pushed = new Map<string, { pr: number; done: LedgerRecord }>();
  const adoptions = new Map<string, { ownHead: string; adoptedHead: string }>();
  const previousRound = new Map<number, LedgerRecord>();
  const seenDispatches = new Set<string>(), lastFlake = new Map<number, string>();
  for (const r of rows) {
    const pr = prOfRow(r, byHead, byRound);
    const done = typeof r.round_id === "string" ? doneByRound.get(r.round_id) : undefined;
    const run = typeof r.run_id === "string" && typeof r.pr_number === "number" && r.pr_number > 0
      ? `${r.pr_number}:${r.run_id}` : undefined;
    if (r.step === "fix.update_merge_adopted") {
      if (run !== undefined && typeof r.own_head_sha === "string" && typeof r.adopted_head_sha === "string") {
        adoptions.set(run, { ownHead: r.own_head_sha, adoptedHead: r.adopted_head_sha });
      }
    } else if (r.step === "fix.dispatch") {
      const coverage = unseamedCoverage(r, sources);
      if (coverage !== undefined) add(r, "coverage-unseamed-catch", coverage);
      if (pr > 0 && typeof r.round_id === "string") {
        const key = `${pr}:${r.round_id}`;
        if (seenDispatches.has(key)) continue;
        seenDispatches.add(key);
      }
      const previous = previousRound.get(pr);
      const priorDone = previous && typeof previous.round_id === "string" ? doneByRound.get(previous.round_id) : undefined;
      const priorFixed = priorDone?.fix_outcome === "FIXED" && prOfRow(priorDone, byHead, byRound) === pr &&
        tsOf(priorDone) <= tsOf(r);
      const oldReds = previous ? failuresOf(previous) : [], newReds = failuresOf(r);
      if (pr > 0 && previous && typeof r.round_id === "string" && r.round_id !== previous.round_id &&
          priorFixed && tsOf(priorDone) >= tsOf(previous) &&
          typeof r.head_sha === "string" && priorDone.pushed_head_sha === r.head_sha && r.head_sha !== previous.head_sha &&
          oldReds.length > 0 && newReds.length > 0 && newReds.every(isCensus) &&
          !oldReds.some(a => newReds.some(b => a.check === b.check && a.signature === b.signature))) {
        add(r, "fix-swapped-red-for-census", `round ${String(previous.round_id)} cleared ${checkSet(previous)}; round ${r.round_id} sees ${checkSet(r)} at pushed head ${r.head_sha}`);
      }
      if (pr > 0) {
        const set = checkSet(r);
        if (set && previous && !priorFixed && checkSet(previous) === set) {
          add(r, "same-red-set", `the same red set ${set} across consecutive rounds${roundShape(done)}`);
        }
        previousRound.set(pr, r);
      }
    } else if (r.step === "fix.done") {
      const outcome = String(r.fix_outcome ?? "");
      const adoption = run === undefined ? undefined : adoptions.get(run);
      if (adoption !== undefined && outcome && outcome !== "FIXED") {
        add(r, "adopted-update-merge:not-fixed",
          `fix rung adopted update-branch merge from ${adoption.ownHead} to ${adoption.adoptedHead} and ended ${outcome}`);
      }
      if (run !== undefined) adoptions.delete(run);
      if (outcome === "unstated" && tsOf(r) >= GLOSS_PARSER_FIX_AT) add(r, "fix-outcome:unstated", `the worker's FIX_OUTCOME line was not recognised${roundShape(r)}${quote(r.worker_tail)}`);
      if (outcome === "FIXED" && typeof r.pushed_head_sha === "string") pushed.set(r.pushed_head_sha, { pr, done: r });
      if (outcome === "FLAKE" && pr > 0) {
        const dispatch = dispatchByRound.get(r.round_id);
        const set = dispatch ? checkSet(dispatch) : "";
        const prev = lastFlake.get(pr);
        if (set && prev !== undefined && prev !== set) add(r, "flake-repeated", `FLAKE answered again on a different failing set (${prev} then ${set})${quote(r.worker_tail)}`);
        if (set) lastFlake.set(pr, set);
      }
    } else if (r.step === "fix.commit_refused") {
      const reason = String(r.reason ?? "unstated");
      const outside = Array.isArray(r.undeclared) && r.undeclared.length > 0;
      const key = outside ? "commit-refused:outside declared files" : `commit-refused:${reasonClass(reason)}`;
      add(r, key, `${reason}${outside ? ` (${(r.undeclared as unknown[]).slice(0, 5).join(", ")})` : ""}${roundShape(done)}${quote(done?.worker_tail)}`);
    } else if (r.step === "fix.stood_down") {
      if (r.outcome === "handed_off") continue; // a handoff to the sweep is the lane working, not a defect
      const site = String(r.site ?? "unknown");
      const reason = String(r.reason ?? "");
      // So is a strike not spent on a check already running again. Counted, it took the price of every later hand push on the PR.
      if (reason.includes(SUPERSEDED_RED_STAND_DOWN)) continue;
      if (site === "rung.empty_ci_failures") add(r, "red-no-actionable-test", `required checks red with no failing test extractable from the CI log: ${reason}`);
      else add(r, `stood-down:${site}:${reasonClass(reason)}`, reason);
    } else if (r.step === "sweep.disposed" && typeof r.head_sha === "string" && pushed.has(r.head_sha)) {
      const fixed = pushed.get(r.head_sha)!;
      if (pr > 0 && fixed.pr > 0 && pr !== fixed.pr) continue;
      // A pending sweep says nothing about the repair. A mergeable head has cleared it; a later
      // rerun going red must not resurrect the old FIXED round as a failed repair.
      if (r.blocker === "own-red") {
        pushed.delete(r.head_sha);
        add(r, "fixed-still-red", `a FIXED push ${r.head_sha.slice(0, 9)} is still red on the next sweep${quote(fixed.done.worker_tail)}`, pr || fixed.pr);
      } else if (["awaiting-arm", "armed-idle", "operator-hold"].includes(String(r.blocker))) pushed.delete(r.head_sha);
    } else if (r.step === "automerge.arm_skipped" && pr > 0) {
      if (r.lane !== undefined && r.lane !== "sweep") continue;
      const candidates = (sweepsByPr.get(pr) ?? []).filter(d =>
        (r.head_sha === undefined || d.head_sha === undefined || d.head_sha === r.head_sha) &&
        (r.run_id === undefined || d.run_id === undefined || d.run_id === r.run_id) &&
        Math.abs(tsOf(r) - tsOf(d)) <= 10 * 60_000);
      // The arm effect logs before its disposition. Prefer that pass's completed receipt;
      // legacy rows without run identity can only correlate to the latest preceding receipt.
      const disposed = candidates.find(d => typeof r.run_id === "string" && d.run_id === r.run_id && tsOf(d) >= tsOf(r)) ??
        candidates.findLast(d => tsOf(d) <= tsOf(r));
      if (disposed?.disposition === "mergeable" && disposed.acted === true && disposed.arm_armed !== false &&
        (disposed.arm_outcome === undefined || disposed.arm_outcome === "armed" || disposed.arm_outcome === "direct-merged")) {
        add(r, "disposition-disagrees-with-arm", `the sweep disposed PR #${pr} as arming while the ledger shows ${String(r.step)}: ${String(r.reason ?? r.outcome ?? "")}`);
      }
    }
  }
  return events;
}

/** The blocked span of one event: until the PR left the fix lane's hands, ended, or (still open) now. An event recorded
 *  after its PR ended blocked nothing. GitHub's word that a PR ended is the last one. With only the ledger's, a PR the sweep
 *  read again after the event was reopened. OBSERVED 2026-12-28: a sweep pass still held a PR six minutes after its close, and
 *  the row it wrote then charged a stand-down on the closed PR up to the time of reading. */
function endOfEvent(e: DefectEvent, sweeps: ReadonlyMap<number, readonly LedgerRecord[]>, terminal: ReadonlyMap<number, number>, outcomes: ReadonlyMap<number, PrOutcome>, now: number): number {
  if (e.pr <= 0) return e.at + (e.elapsedMs ?? 0);
  const released = sweeps.get(e.pr)?.find(r => tsOf(r) > e.at && r.blocker_owner !== "fix-lane");
  const outcome = outcomes.get(e.pr), outcomeAt = Date.parse(outcome?.at ?? "");
  const endedOnGitHub = outcome !== undefined && outcome.state !== "open" && Number.isFinite(outcomeAt) ? outcomeAt : undefined;
  const ended = endedOnGitHub ?? terminal.get(e.pr);
  const reopened = outcome?.state === "open" || (endedOnGitHub === undefined && (sweeps.get(e.pr) ?? []).some(r => tsOf(r) > e.at));
  if (ended !== undefined && ended < e.at && !reopened) return e.at;
  const candidates = [released ? tsOf(released) : undefined, ended].filter((n): n is number => n !== undefined && n >= e.at);
  return candidates.length ? Math.min(...candidates) : now;
}

export interface FixLaneInventory extends Inventory {
  interventions: { read: InterventionRead; byClass: Map<string, number>; total: number; fresh: OperatorInterventionRow[] };
  /** W1-T19795: hand repairs per day, by class. */
  handRepairs?: HandRepairBook;
}

/** What held a pull request at a moment, in the words of its newest sweep row: the row an action's class is read from. */
const heldAt = (rows: readonly LedgerRecord[], at: number): string => {
  const row = rows.findLast(r => tsOf(r) <= at);
  return `the pull request was held by ${String(row?.blocker ?? "nothing on record")}${row?.reason ? `: ${String(row.reason).split("\n", 1)[0]!.slice(0, 200)}` : ""}`;
};

/** W1-T19795: a hand push whose change is known is a cause of its own. Charged to the last defect before it, as it was until
 *  then, it raised the price of a class that may have nothing to do with what the hand had to do. */
function interventionCauseOf(events: readonly DefectEvent[], sweeps: ReadonlyMap<number, readonly LedgerRecord[]>, i: OperatorIntervention,
  laneOf: (pr: number) => readonly LedgerRecord[]): { cause?: DefectEvent; key: string; repair?: string; held?: string } {
  const at = Date.parse(i.at);
  if (i.kind === "push" && i.change !== undefined) {
    const lane = laneBefore(laneOf(i.pr), at), files = i.evidence?.files ?? [];
    return { key: handRepairKey(i.change, lane), repair: `${i.detail} by hand, changing ${i.change} (${files.slice(0, 5).join(", ")}${files.length > 5 ? ", …" : ""}); ` +
      `before it, ${lane}; ${heldAt(sweeps.get(i.pr) ?? [], at)}` };
  }
  const handBuild = i.kind === HAND_BUILD_ACTION;
  const cause = handBuild ? undefined : events.findLast(e => e.pr === i.pr && i.pr > 0 && e.at <= at);
  const key = cause?.key ?? (handBuild ? i.cause_class : undefined) ?? prCauseClass(sweeps.get(i.pr) ?? [], i.pr, at);
  return { cause, key, ...(cause === undefined && !handBuild ? { held: heldAt(sweeps.get(i.pr) ?? [], at) } : {}) };
}

/** Builds the fix-lane episodes (one per defect event, plus the fix-lane-owned sweep blockers) and runs the shared ladder. */
export function fixLaneInventoryOf(records: readonly LedgerRecord[], tasks: Parameters<typeof ladderOf>[3], outcomes: ReadonlyMap<number, PrOutcome>,
  interventions: InterventionRead, now: number, sources: FixLaneEvidence = {}, book?: HandRepairBook, refusedAt?: LadderRefusedAt): FixLaneInventory {
  const events = defectEventsOf(records, now, sources);
  const terminal = new Map<number, number>();
  for (const r of records) {
    const pr = Number(r.pr_number) || Number(/\/pull\/(\d+)$/.exec(String(r.pr_url ?? ""))?.[1]);
    if (r.step === "pr.terminal" && pr > 0 && Number.isFinite(tsOf(r))) terminal.set(pr, tsOf(r));
  }
  const sweeps = sweepRowsByPr(records.filter(r => r.step === "sweep.disposed" && Number(r.pr_number) > 0 && Number.isFinite(tsOf(r))).sort((a, b) => tsOf(a) - tsOf(b)));
  const byClass = new Map<string, number>();
  const read = interventions.ok ? [...interventions.interventions].filter(i => Number.isFinite(Date.parse(i.at))).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)) : [];
  const laneOf = laneRowsOf(records);
  const everyAction = read.filter(i => !mergeScannedForRepairs.has(i)).map(i => ({ i, at: Date.parse(i.at), ...interventionCauseOf(events, sweeps, i, laneOf) }));
  const pricedFrom = now - FIX_LANE_PRICED_MS;
  const classified = everyAction.filter(({ at }) => at >= pricedFrom);
  // The older ones count where a recent one would, at their charge's start, but only in the results of merged remedies.
  const earlierCharges = everyAction.filter(({ i, at }) => at < pricedFrom && i.kind !== HAND_BUILD_ACTION).map(({ i, at, cause, key }) => {
    const start = cause?.at ?? at, end = cause ? start : Math.min(Math.max(start, terminal.get(i.pr) ?? start), now);
    return { key, start, end, hours: (end - start) / HOUR + OPERATOR_INTERVENTION_HOURS };
  });
  // W1-T12836: a hand build answers a BUILD run the fleet ended, not a fix-lane defect, so it is recorded and never priced here.
  const list = classified.filter(({ i }) => i.kind !== HAND_BUILD_ACTION);
  const episodes: Episode[] = [];
  const weight = new Map<DefectEvent, number>();
  const standalone: Array<{ i: OperatorIntervention; key: string; repair?: string; held?: string }> = [];
  for (const { i, cause, key, repair, held } of list) {
    if (cause) weight.set(cause, (weight.get(cause) ?? 0) + 1);
    else standalone.push({ i, key, repair, held });
    byClass.set(key, (byClass.get(key) ?? 0) + 1);
  }
  const recorded = new Map(records.flatMap(r => { const row = interventionFromLedgerRow(r); return row ? [[interventionKey(row), row] as const] : []; }));
  const resolutionRows = read.filter(i => mergeScannedForRepairs.has(i) && i.change !== undefined && Date.parse(i.at) >= pricedFrom)
    .map(i => ({ i, key: interventionCauseOf(events, sweeps, i, laneOf).key }));
  const fresh = [...classified, ...resolutionRows].map<OperatorInterventionRow>(({ i, key }) => ({
    at: i.at, surface: "pr", action: i.kind, target: prInterventionTarget(i), actor: i.actor,
    cause_class: key, source: "github",
    ...(i.evidence !== undefined ? { evidence: i.evidence } : {}),
  })).filter(row => {
    const previous = recorded.get(interventionKey(row));
    return previous === undefined || (row.action === "update-branch" && row.evidence?.files !== undefined && previous.evidence?.files === undefined);
  });
  for (const e of events) {
    const end = Math.min(Math.max(e.at, endOfEvent(e, sweeps, terminal, outcomes, now)), now);
    const hours = (end - e.at) / HOUR + (weight.get(e) ?? 0) * OPERATOR_INTERVENTION_HOURS;
    const charge: Charge = { pr: e.pr, key: e.key, start: e.at, end, hours, reason: e.evidence, owner: "fix-lane" };
    episodes.push({ pr: e.pr, key: e.key, owner: "fix-lane", start: e.at, end, outcome: "cleared", eligible: true, charges: [charge] });
  }
  for (const { i, key, repair, held } of standalone) {
    // expiring-fixture: exempt -- `now` only caps the span; intervention fixtures pass a fixed now, so no outcome ages with the calendar.
    const at = Date.parse(i.at);
    // The wait after a hand repair is not its cost: the repair ended it.
    const end = repair !== undefined ? at : Math.min(Math.max(at, terminal.get(i.pr) ?? at), now);
    const charge: Charge = { pr: i.pr, key, start: at, end, hours: (end - at) / HOUR + OPERATOR_INTERVENTION_HOURS, reason: repair ?? `${i.actor}: ${i.detail}; ${held}`, owner: "fix-lane",
      ...(repair !== undefined ? { files: i.evidence?.files ?? [] } : {}) };
    episodes.push({ pr: i.pr, key, owner: "fix-lane", start: at, end, outcome: "cleared", eligible: true, charges: [charge] });
  }
  // PRs the fix lane held past the fleet's own p90 for the same blocker: priced by the flow gardener's episodes, owned here.
  const blocked = episodesOf(records, outcomes, now).filter(e => e.owner === "fix-lane").map<Episode>(e => {
    const key = `blocked-past-slo:${e.key}`;
    return { ...e, key, charges: e.charges.map(c => ({ ...c, key })) };
  });
  const thresholds = markEligibility(blocked, now);
  episodes.push(...blocked.filter(e => e.eligible));
  // Hand actions that could not be read are unknown, not zero, so no remedy is judged on this pass.
  const seen = { earlierCharges, ...(interventions.ok ? {} : { remedies: [] }), interventions: { read: interventions, byClass, total: list.length, fresh } };
  if (book === undefined) return { ...ladderOf(FIX_LANE_LADDER, episodes, records, tasks, now, thresholds, undefined, refusedAt), ...seen };
  const repairRemedies = tasks.flatMap<HandRepairRemedy>(t => {
    const key = /^fix-lane:(hand-repair:.+?)(?:#r\d+)?$/.exec(t.origin)?.[1], mergedMs = Date.parse(t.mergedAt ?? "");
    return key !== undefined && Number.isFinite(mergedMs) ? [{ taskId: t.id, key, mergedMs }] : [];
  });
  // A person's task can name a class in its origin and is measured like any other, but its verdict is not this gardener's.
  const filed = new Set(records.filter(r => r.step === FIX_LANE_LADDER.receiptStep && typeof r.pr_url === "string").map(r => (r.next as { origin?: string } | null | undefined)?.origin));
  const own = new Set(tasks.filter(t => filed.has(t.origin)).map(t => t.id));
  const inventory = ladderOf({ ...FIX_LANE_LADDER, effectOf: (key, mergedMs, nowMs) =>
    judgeHandRepairRemedy(book, key, touchedClasses(repairRemedies, mergedMs, nowMs), mergedMs, nowMs) }, episodes, records, tasks, now, thresholds, undefined, refusedAt);
  return { ...inventory, ...seen, ruledResults: handRepairResults(book, repairRemedies, now).filter(result => own.has(result.task_id)), handRepairs: book };
}

/** The `target` a PR-surface intervention row carries: the PR, and the commit or event it was read from. */
const prInterventionTarget = (i: Pick<OperatorIntervention, "pr" | "ref">) => (i.ref ? `pr#${i.pr}@${i.ref}` : `pr#${i.pr}`);

interface CommitAuthor { name?: string; user?: { login?: string } | null }
const isFleetCommit = (author: CommitAuthor | null | undefined) => isFleetActor(author?.user?.login) || isFleetActor(author?.name);

// Keep the raw intervention shape while retaining the full commit identity for the collector.
const mergeCommits = new WeakMap<OperatorIntervention, { oid: string; parents: number; prior?: string }>();
// The wider scan contributes verified evidence and daily counts outside the pricing population.
const mergeScannedForRepairs = new WeakSet<OperatorIntervention>();

/** One PR's operator interventions from a GraphQL node: a non-fleet push to, or close of, a fleet-authored PR. */
export function interventionsFromPullRequest(pr: number, node: unknown, sinceMs: number): OperatorIntervention[] {
  const n = node as {
    author?: { login?: string } | null; state?: string; mergedAt?: string | null; mergedBy?: { login?: string } | null;
    commits?: { nodes?: Array<{ commit?: {
      oid?: string; committedDate?: string; additions?: number; deletions?: number;
      parents?: { totalCount?: number; nodes?: Array<{ oid?: string } | null> }; author?: { name?: string; user?: { login?: string } | null } | null;
    } }> };
    timelineItems?: { nodes?: Array<{ createdAt?: string; actor?: { login?: string } | null }> };
  };
  // A null author is a deleted account (not the fleet); an author the answer does not carry at all is unreadable, not "someone else".
  const author = n.author === null ? "ghost" : n.author?.login;
  if (author === undefined) throw new Error(`fix-lane PR #${pr} author unreadable`);
  if (!isFleetActor(author)) return [];
  const out: OperatorIntervention[] = [];
  for (const c of n.commits?.nodes ?? []) {
    const commit = c.commit;
    const at = Date.parse(commit?.committedDate ?? "");
    if (!commit || !Number.isFinite(at) || at < sinceMs) continue;
    const login = commit.author?.user?.login;
    const name = commit.author?.name;
    const who = login ?? name;
    if (who === undefined) throw new Error(`fix-lane PR #${pr} commit ${String(commit.oid)} author unreadable`);
    if (isFleetCommit(commit.author)) continue;
    const ref = String(commit.oid).slice(0, 9);
    // A merge commit takes in a branch, and its own diff is that branch's. Its message can't tell: MEASURED 2026-12-30, "chore:
    // merge main into …" passed for a repair in 7 of the 10 commits that two filed remedies cited.
    const merge = (commit.parents?.totalCount ?? 0) >= 2;
    // W1-T12836: a hand push carries what it changed; its file list is read once, off the loop (withHandCommitFiles).
    const prior = commit.parents?.nodes?.[0]?.oid;
    const evidence: InterventionEvidence = {
      commit: String(commit.oid),
      ...(typeof prior === "string" ? { prior_head: prior } : {}),
      ...(typeof commit.additions === "number" ? { insertions: commit.additions } : {}),
      ...(typeof commit.deletions === "number" ? { deletions: commit.deletions } : {}),
    };
    const intervention: OperatorIntervention = { pr, at: commit.committedDate!, kind: merge ? "update-branch" : "push", actor: who, ref,
      detail: merge ? `commit ${ref} merged a branch into a fleet PR head` : `commit ${ref} pushed to a fleet PR`, ...(merge ? {} : { evidence }) };
    if (merge) mergeCommits.set(intervention, { oid: evidence.commit!, parents: commit.parents!.totalCount!, prior });
    out.push(intervention);
  }
  const mergedAt = Date.parse(n.mergedAt ?? "");
  if (n.state === "MERGED" && n.mergedBy?.login && !isFleetActor(n.mergedBy.login) && Number.isFinite(mergedAt) && mergedAt >= sinceMs) {
    out.push({ pr, at: n.mergedAt!, kind: "merge", actor: n.mergedBy.login, ref: "merge", detail: "a fleet PR was merged by a non-fleet actor" });
  }
  if (n.state === "CLOSED") for (const e of n.timelineItems?.nodes ?? []) {
    const at = Date.parse(e.createdAt ?? "");
    if (Number.isFinite(at) && at >= sinceMs && e.actor?.login && !isFleetActor(e.actor.login)) out.push({ pr, at: e.createdAt!, kind: "close", actor: e.actor.login, ref: e.createdAt, detail: "a fleet PR was closed by a non-fleet actor" });
  }
  return out;
}

const FIX_LANE_PATHS = /^src\/(lib\/(sweep|fix-outcome|fix-progress-judge)\.ts|run-task\.ts)$|^src\/lib\/review.*accept/;

/** A filed task's run branch, `run-<taskId>-<epochMs>`; `run-unfiled-*` names no task and never matches. */
const RUN_BRANCH = /^run-([A-Za-z0-9]+-T\d+)-\d+$/;
/** Run verdicts that end a fleet run without completing its task (run-result.ts's union). */
const FLEET_RUN_ENDED = /^(?:failed|no_pr|blocked(?:_[a-z_]+)?)$/;
/** Run verdicts that complete a task, or say its PR merged. */
const FLEET_RUN_COMPLETED: ReadonlySet<string> = new Set(["merged", "already_satisfied", "task_already_merged"]);

/** One PR-list row as the intervention reader asks for it. */
export interface ListedPullRequest {
  number: number; headRefName: string; author?: { login?: string }; createdAt: string; state?: string; mergedAt?: string | null;
  commits?: { totalCount?: number; nodes?: Array<{ commit: { committedDate: string; author?: CommitAuthor | null } }> };
  mergeCommit?: { oid?: string } | null; files?: Array<{ path: string; additions?: number; deletions?: number }>;
}

/**
 * W1-T12836: a merged `run-<taskId>-<epoch>` PR a non-fleet login authored, whose task's newest fleet run before the
 * merge ended without completing (failed, no PR, blocked) and which no fleet run completed, is a HAND BUILD — the
 * session finished what the fleet did not. Measured 2026-11-15: human-login sessions made 423 of 824 merges in 7 days
 * and none was in any intervention input. One row per PR; its cause class is that fleet run's last outcome.
 */
export function handBuildsFromPullRequests(listed: readonly ListedPullRequest[], records: readonly LedgerRecord[], sinceMs: number): OperatorIntervention[] {
  const out: OperatorIntervention[] = [];
  for (const p of listed) {
    const task = RUN_BRANCH.exec(p.headRefName)?.[1];
    const mergedAt = Date.parse(p.mergedAt ?? "");
    const author = p.author?.login;
    if (task === undefined || p.state !== "MERGED" || !Number.isFinite(mergedAt) || mergedAt < sinceMs || !author || isFleetActor(author)) continue;
    const runs = records.filter(r => (r.task_id === task || r.task === task) && (r.step === "verdict" || r.step === "verdict.merged") &&
      Number.isFinite(tsOf(r)) && tsOf(r) <= mergedAt).sort((a, b) => tsOf(a) - tsOf(b));
    if (runs.some(r => r.step === "verdict.merged" || FLEET_RUN_COMPLETED.has(String(r.verdict)))) continue;
    const outcome = runs.at(-1)?.verdict;
    if (typeof outcome !== "string" || !FLEET_RUN_ENDED.test(outcome)) continue;
    const commit = p.mergeCommit?.oid;
    out.push({ pr: p.number, at: p.mergedAt!, kind: HAND_BUILD_ACTION, actor: author, ref: task, cause_class: `fleet-run:${outcome}`,
      detail: `${author} merged ${task} after its fleet run ended ${outcome}`,
      evidence: { task, ...(typeof commit === "string" ? { commit } : {}), ...fileEvidence(p.files ?? []) } });
  }
  return out;
}

/**
 * W1-T12836: fills each NEW hand push's changed files from its own commit, awaited off the daemon loop. A push the
 * ledger already holds is never re-read. An unreadable commit keeps its row and says why in `files_unread`; so does each
 * new one, without a request, when GitHub already stopped answering this pass (`unanswered`).
 */
export async function withHandCommitFiles(sources: Pick<FixLaneSources, "owner" | "repo" | "commitFiles">, read: InterventionRead,
  records: readonly LedgerRecord[], unanswered?: string): Promise<InterventionRead> {
  if (!read.ok) return read;
  const recorded = new Set(records.flatMap(r => { const row = interventionFromLedgerRow(r); return row ? [interventionKey(row)] : []; }));
  const filesOf = sources.commitFiles ?? (async (oid: string) => {
    const body = await ghJsonAsync(["api", `repos/${sources.owner}/${sources.repo}/commits/${oid}`]) as { files?: Array<{ filename: string; additions?: number; deletions?: number }> };
    if (!Array.isArray(body.files)) throw new Error(`commit ${oid} answered no file list`);
    return body.files.map(f => ({ path: f.filename, additions: f.additions, deletions: f.deletions }));
  });
  const out: OperatorIntervention[] = [];
  for (const i of read.interventions) {
    const commit = i.evidence?.commit;
    const known = recorded.has(interventionKey({ surface: "pr", action: i.kind, target: prInterventionTarget(i), at: i.at }));
    if (i.kind !== "push" || commit === undefined || i.evidence?.files !== undefined || known) { out.push(i); continue; }
    try {
      if (unanswered !== undefined) throw new Error(unanswered);
      out.push({ ...i, evidence: { ...fileEvidence(await filesOf(commit)), ...i.evidence } });
    } catch (error) {
      // The push is still an intervention: its row is kept, and `files_unread` says why it names no files.
      out.push({ ...i, evidence: { ...i.evidence, files_unread: String((error as Error)?.message ?? error).slice(0, 200) } });
    }
  }
  return { ...read, interventions: out };
}

/** Compare the recorded merge with Git's replay of its two parents. */
async function mergeResolutionFiles(root: string, oid: string, prior: string | undefined, parents: number) {
  const fullOid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
  if (parents !== 2 || !fullOid.test(oid) || prior === undefined || !fullOid.test(prior)) {
    throw new Error(`unsupported parent information for merge ${oid}`);
  }
  const git = (args: string[]) => hostWorktreeGitAsync(root, args, { timeout: 15_000, processGroup: true, maxBuffer: 4 * 1024 * 1024 });
  try {
    await git(["cat-file", "-e", `${oid}^{commit}`]);
  } catch (error) {
    // Squash merges can leave the original PR commit outside the local main history.
    if ((error as { code?: unknown }).code !== 128) throw error;
    await git(["fetch", "--no-tags", "--no-write-fetch-head", "origin", oid]);
  }
  const [header, ...fields] = (await git(["--no-replace-objects", "show", "--remerge-diff", "--format=%P", "--raw", "--numstat",
    "--no-renames", "--no-ext-diff", "--no-textconv", "-z", oid, "--"])).split("\0");
  const actualParents = header?.split(" ") ?? [];
  if (actualParents.length !== 2 || actualParents[0] !== prior || !fullOid.test(actualParents[1]!)) {
    throw new Error(`unexpected parents for merge ${oid}`);
  }
  const statuses = new Map<string, string>();
  const files: Array<HandFile & { additions: number; deletions: number }> = [];
  for (let index = 0; index < fields.length - 1; index += 1) {
    const field = fields[index]!.replace(/^\n+/, "");
    const status = /^:[^\n]+ ([AMDT])$/.exec(field)?.[1];
    if (status !== undefined && fields[index + 1]) {
      statuses.set(fields[++index]!, status === "A" ? "added" : "modified");
      continue;
    }
    const stat = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(field);
    if (!stat || !statuses.has(stat[3]!)) throw new Error(`unreadable resolution stats for merge ${oid}`);
    files.push({ path: stat[3]!, status: statuses.get(stat[3]!), additions: Number(stat[1]) || 0, deletions: Number(stat[2]) || 0 });
  }
  if (statuses.size !== files.length) throw new Error(`incomplete resolution stats for merge ${oid}`);
  return files;
}

/**
 * W1-T19795: names what each hand push changed, against the files the pull request's change held before its first one, and
 * counts the merged pull requests of each day that needed one. A commit is asked for once: the book keeps the answer. A
 * push GitHub did not answer for stays unnamed, is asked again by the next pass, and until then the day counts stand.
 * `unanswered` says why this pass stopped asking.
 */
export async function withHandChanges(sources: Pick<FixLaneSources, "owner" | "repo" | "commitFiles" | "changeFiles" | "repoRoot">, read: InterventionRead,
  book: HandRepairBook, records: readonly LedgerRecord[], sinceMs: number, now: number,
  log?: (step: string, extra?: Record<string, unknown>) => void, save: (book: HandRepairBook) => void = () => {}): Promise<{ read: InterventionRead; book: HandRepairBook; unanswered?: string }> {
  if (!read.ok) return { read, book };
  const repo = `repos/${sources.owner}/${sources.repo}`;
  const filesOf = sources.commitFiles ?? (async (oid: string) => {
    const body = await ghJsonAsync(["api", `${repo}/commits/${oid}`]) as { files?: Array<{ filename: string; status?: string; additions?: number; deletions?: number }> };
    if (!Array.isArray(body.files)) throw new Error(`commit ${oid} answered no file list`);
    return body.files.map(({ filename, ...rest }) => ({ path: filename, ...rest }));
  });
  const comparedWith = async (base: string, head: string) => {
    const body = await ghJsonAsync(["api", `${repo}/compare/${base}...${head}`]) as { files?: Array<{ filename: string }> };
    if (!Array.isArray(body.files)) throw new Error(`the comparison of ${head} with ${base} answered no file list`);
    return body.files.map(f => f.filename);
  };
  // After a merge commit main holds the head, and the comparison is empty. The base the pull request kept does not hold it.
  const ownOf = sources.changeFiles ?? (async (head: string, pr: number) => {
    const files = await comparedWith("main", head);
    if (files.length > 0) return files;
    const base = (await ghJsonAsync(["api", `${repo}/pulls/${pr}`]) as { base?: { sha?: string } }).base?.sha;
    if (!base) throw new Error(`pull request ${pr} answered no base commit`);
    return comparedWith(base, head);
  });
  const commits = { ...book.commits }, named = new Map<OperatorIntervention, OperatorIntervention>();
  const pushes = groupByPr(read.interventions.filter(i => mergeCommits.has(i) ||
    (i.kind === "push" && i.evidence?.commit !== undefined && i.evidence.prior_head !== undefined)), i => i.pr);
  const unread: Array<{ pr: number; reason: string }> = [];
  let unansweredInARow = 0;
  for (const [pr, own] of pushes) {
    own.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    try {
      let before: ReadonlySet<string> | undefined;
      const firstPush = own.find(i => i.kind === "push");
      for (const i of own) {
        const merge = mergeCommits.get(i);
        const oid = merge?.oid ?? i.evidence!.commit!;
        if (commits[oid] === undefined && unansweredInARow >= 2) throw new Error(unread.at(-1)!.reason);
        if (commits[oid] === undefined) {
          try {
            let files, ownFiles;
            if (merge === undefined) {
              before ??= new Set(await askTwice(() => ownOf(firstPush!.evidence!.prior_head!, pr)));
              ownFiles = before;
              files = await askTwice(() => filesOf(oid));
            } else {
              files = await askTwice(() => mergeResolutionFiles(sources.repoRoot ?? process.cwd(), oid, merge.prior, merge.parents));
              ownFiles = new Set(files.length === 0 ? [] : await askTwice(() => ownOf(merge.prior!, pr)));
            }
            const evidence = fileEvidence(files);
            commits[oid] = { at: i.at, change: handChangeOf(files, ownFiles) ?? null, ...evidence, files: evidence.files! };
          } catch (error) {
            if (merge !== undefined || !(error instanceof HeadUnreadError && error.gone)) throw error;
            commits[oid] = { at: i.at, change: null, files: [] };
          }
          unansweredInARow = 0;
          save({ ...book, commits }); // a pass cut off by a restart asks for the rest alone
        }
        const { change, at: _at, ...changed } = commits[oid]!;
        if (change !== null) {
          const intervention = { ...i, change, evidence: { files_total: changed.files.length, ...changed, ...i.evidence,
            ...(merge === undefined ? {} : { commit: oid, prior_head: merge.prior }) } };
          if (mergeScannedForRepairs.has(i)) mergeScannedForRepairs.add(intervention);
          named.set(i, intervention);
        }
      }
    } catch (error) {
      unansweredInARow += 1;
      unread.push({ pr, reason: String((error as Error)?.message ?? error).slice(0, 200) });
    }
  }
  const out: InterventionRead = { ...read, interventions: read.interventions.map(i => named.get(i) ?? i) };
  if (unread.length > 0) log?.("fix-lane.hand_repairs_unread", { prs: unread.map(u => u.pr), reason: unread[0]!.reason });
  const asked = Object.keys(commits).length > Object.keys(book.commits).length;
  const unanswered = unansweredInARow >= 2 ? { unanswered: unread.at(-1)!.reason } : {};
  if (unread.length > 0 || read.mergedFleet === undefined) return { read: out, book: asked ? { ...book, commits } : book, ...unanswered };
  const laneOf = laneRowsOf(records);
  const keysOf = (pr: number) => (pushes.get(pr) ?? []).flatMap(i => {
    const change = named.get(i)?.change;
    return change === undefined ? [] : [handRepairKey(change, laneBefore(laneOf(pr), Date.parse(i.at)))];
  });
  const merged = read.mergedFleet.map(({ pr, at }) => ({ pr, mergedMs: Date.parse(at), keys: keysOf(pr) }));
  return { read: out, book: countHandRepairs({ ...book, commits }, merged, sinceMs, now) };
}

/** The newest commits of each listed pull request: enough to see whether a person pushed to it. One with more is read whole. */
const LISTED_COMMITS = 20;

/** W1-T19795: a fleet pull request a person may have pushed to after it opened. Until then hand pushes were looked for only on
 *  pull requests with a fix-lane defect, and most hand repairs come where the lane had not started. */
function mayHoldHandPush(p: ListedPullRequest): boolean {
  const nodes = p.commits?.nodes ?? [];
  return isFleetActor(p.author?.login) && ((p.commits?.totalCount ?? 0) > nodes.length ||
    nodes.some(({ commit }) => Date.parse(commit.committedDate) >= Date.parse(p.createdAt) && !isFleetCommit(commit.author)));
}

/** What GitHub said, without the command that failed: an `execFile` error quotes the whole query first, some 9 KB of it. */
function saidByGh(error: unknown): string {
  const message = String((error as Error)?.message ?? error);
  return message.startsWith("Command failed:") ? message.trim().split("\n").slice(1).join(" ").trim() || message.split(" -f ")[0]! : message;
}

/**
 * `read(size)`, and again with half the size while GitHub gives up on the question; the size that worked comes back for the
 * next one. MEASURED 2026-12-30: the question about 25 pull requests failed on all 29 passes since 2026-12-28 12:00Z, and
 * hand work was unknown for two days. A refusal that a smaller question can't change (a 4xx, a spent budget) is thrown at once.
 */
async function inSmallerParts<T>(size: number, read: (size: number) => Promise<T>): Promise<{ answer: T; size: number }> {
  for (;;) {
    try { return { answer: await read(size), size }; } catch (error) {
      const said = saidByGh(error);
      if (size <= 1 || /HTTP 4\d\d\b|rate limit/i.test(said)) throw new Error(said, { cause: error });
      size = Math.floor(size / 2);
    }
  }
}

/** `items` read in batches of 25 at most, each as large as GitHub answers for. */
async function inBatches<I>(items: readonly I[], read: (batch: readonly I[]) => Promise<void>): Promise<void> {
  for (let offset = 0, size = 25; offset < items.length;) {
    const { size: worked } = await inSmallerParts(Math.min(size, items.length - offset), n => read(items.slice(offset, offset + n)));
    offset += worked;
    size = Math.min(25, worked * 2); // one heavy pull request must not make every later question small
  }
}

/**
 * Every pull request opened since `sinceMs`, newest first, without its files. MEASURED 2026-12-28: this read asked for
 * the newest 100 once a day while 200 to 375 were opened a day, so most hand work was never seen, and the report called
 * its count a 14-day one. A page that cannot be read throws, so it is never a smaller count.
 */
async function pullRequestsSince(sources: Pick<FixLaneSources, "owner" | "repo">, sinceMs: number): Promise<ListedPullRequest[]> {
  const found: ListedPullRequest[] = [];
  const readPage = async (after: string, page: number, size: number) => {
    const query = `query { repository(owner:${JSON.stringify(sources.owner)}, name:${JSON.stringify(sources.repo)}) { ` +
      `pullRequests(first:${size}${after}, orderBy:{field:CREATED_AT,direction:DESC}) { pageInfo { hasNextPage endCursor } ` +
      "nodes { number headRefName author { login } createdAt state mergedAt mergeCommit { oid } " +
      `commits(last:${LISTED_COMMITS}) { totalCount nodes { commit { committedDate author { name user { login } } } } } } } } }`;
    const body = await ghJsonAsync(["api", "graphql", "-f", `query=${query}`]) as { errors?: unknown; data?: { repository?: { pullRequests?:
      { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: ListedPullRequest[] } } | null } | null };
    const list = body.data?.repository?.pullRequests;
    if (body.errors || !list || !list.nodes) throw new Error(`fix-lane pull request page ${page} is unreadable`);
    return { pageInfo: list.pageInfo, nodes: list.nodes };
  };
  for (let after = "", page = 1, size = 100; ; page += 1) {
    const { answer: list, size: worked } = await inSmallerParts(size, n => readPage(after, page, n));
    size = worked;
    found.push(...list.nodes);
    const oldest = list.nodes.at(-1);
    if (!list.pageInfo.hasNextPage || !oldest || Date.parse(oldest.createdAt) < sinceMs) return found;
    after = `, after:${JSON.stringify(list.pageInfo.endCursor)}`;
  }
}

/** The first 100 changed files of each of `prs`; one the answer leaves out throws, so a missing list is never an empty one. */
async function changedFilesOf(sources: Pick<FixLaneSources, "owner" | "repo">, prs: readonly number[]): Promise<Map<number, NonNullable<ListedPullRequest["files"]>>> {
  const files = new Map<number, NonNullable<ListedPullRequest["files"]>>();
  await inBatches(prs, async batch => {
    const query = `query { repository(owner:${JSON.stringify(sources.owner)}, name:${JSON.stringify(sources.repo)}) { ${batch.map(pr =>
      `p${pr}:pullRequest(number:${pr}) { files(first:100) { nodes { path additions deletions } } }`).join(" ")} } }`;
    const body = await ghJsonAsync(["api", "graphql", "-f", `query=${query}`]) as
      { errors?: unknown; data?: { repository?: Record<string, { files?: { nodes?: NonNullable<ListedPullRequest["files"]> } } | null> | null } | null };
    for (const pr of batch) {
      const nodes = body.data?.repository?.[`p${pr}`]?.files?.nodes;
      if (body.errors || !nodes) throw new Error(`fix-lane PR #${pr}: its changed files are unreadable`);
      files.set(pr, nodes);
    }
  });
  return files;
}

/** Reads operator interventions through the GitHub transport; any failed read is `ok: false` (unknown), never zero.
 *  W1-T18942: awaited, so a pass that outlived its App token renews it here instead of being refused. */
export async function readOperatorInterventions(sources: Pick<FixLaneSources, "owner" | "repo">, prs: readonly number[], sinceMs: number,
  records: readonly LedgerRecord[] = []): Promise<InterventionRead> {
  try {
    const found: OperatorIntervention[] = [];
    const readEach = (asked: readonly number[], wanted: (i: OperatorIntervention) => boolean) => inBatches(asked, async batch => {
      const query = `query { repository(owner:${JSON.stringify(sources.owner)}, name:${JSON.stringify(sources.repo)}) { ${batch.map(pr =>
        `p${pr}:pullRequest(number:${pr}) { author { login } state mergedAt mergedBy { login } commits(last:100) { nodes { commit { oid committedDate parents(first:1) { totalCount nodes { oid } } author { name user { login } } } } } timelineItems(itemTypes:[CLOSED_EVENT], last:5) { nodes { ... on ClosedEvent { createdAt actor { login } } } } }`).join(" ")} } }`;
      const body = await ghJsonAsync(["api", "graphql", "-f", `query=${query}`]) as { errors?: unknown; data?: { repository?: Record<string, unknown> | null } | null };
      const repository = body.data === undefined || body.data === null ? undefined : body.data.repository;
      if (body.errors || repository === undefined || repository === null) throw new Error("fix-lane PR interventions unreadable: GraphQL errors or no repository");
      const read: OperatorIntervention[] = [];
      for (const pr of batch) {
        const node = repository[`p${pr}`];
        if (node === undefined || node === null) throw new Error(`fix-lane PR #${pr} missing from the GraphQL answer`);
        read.push(...interventionsFromPullRequest(pr, node, sinceMs).filter(wanted));
      }
      found.push(...read);
    });
    await readEach(prs, () => true);
    const listed = await pullRequestsSince(sources, sinceMs);
    const asked = new Set(prs);
    await readEach(listed.filter(p => !asked.has(p.number) && mayHoldHandPush(p)).map(p => p.number), i => {
      if (i.kind === "push") return true;
      if (!mergeCommits.has(i)) return false;
      mergeScannedForRepairs.add(i);
      return true;
    });
    const byHand: ListedPullRequest[] = [];
    for (const p of listed) {
      // An author GitHub no longer knows is not the fleet's bot, so that pull request counts as made by hand.
      if (!/^run-unfiled-\d+$/.test(p.headRefName) || isFleetActor(p.author?.login) || Date.parse(p.createdAt) < sinceMs) continue;
      byHand.push(p);
    }
    const builds = new Set(handBuildsFromPullRequests(listed, records, sinceMs).map(i => i.pr));
    const files = await changedFilesOf(sources, [...new Set([...byHand.map(p => p.number), ...builds])]);
    for (const p of byHand) {
      const touched = files.get(p.number)!.map(f => f.path).filter(f => FIX_LANE_PATHS.test(f));
      if (touched.length) found.push({ pr: p.number, at: p.createdAt, kind: "unfiled-pr", actor: p.author?.login ?? "unknown", detail: `an operator run-unfiled PR touches fix-lane code (${touched.join(", ")})` });
    }
    found.push(...handBuildsFromPullRequests(listed.filter(p => builds.has(p.number)).map(p => ({ ...p, files: files.get(p.number)! })), records, sinceMs));
    const mergedFleet = listed.filter(p => isFleetActor(p.author?.login) && Date.parse(p.mergedAt ?? "") >= sinceMs).map(p => ({ pr: p.number, at: p.mergedAt! }));
    return { ok: true, interventions: found, ...(mergedFleet.length ? { mergedFleet } : {}) };
  } catch (error) {
    return { ok: false, reason: saidByGh(error) };
  }
}

/** The rate of hand repairs, per day and by class: what every remedy of a hand-repair class is judged by. */
function handRepairLines(book: HandRepairBook | undefined): string[] {
  const days = Object.entries(book?.days ?? {}).filter(([, day]) => day.merged > 0).sort(([a], [b]) => (a < b ? 1 : -1));
  if (days.length === 0) return [];
  return ["Fleet pull requests that a person repaired by hand before they merged (one can count in two classes):", "",
    "| day (UTC) | merged | repaired, by class |", "|---|---|---|",
    ...days.map(([day, { merged, repaired }]) => `| ${day} | ${merged} | ${Object.entries(repaired).sort((a, b) => b[1] - a[1])
      .map(([key, n]) => `${key.replace("hand-repair:", "")} ${n}`).join("; ") || "none"} |`), ""];
}

function summaryOf(inv: FixLaneInventory, now: number): string {
  const read = inv.interventions.read;
  const lines = [`# Fix-lane report — ${fixedClock(now).iso()}`, "",
    read.ok ? `Operator interventions in the window: ${inv.interventions.total} (target 0).` : `Operator interventions: UNKNOWN — ${read.reason}`, "",
    ...handRepairLines(inv.handRepairs), "| class | PR-hours | PRs | interventions | remedy |", "|---|---|---|---|---|"];
  for (const p of inv.priced) {
    const rung = inv.ladder.find(l => l.cause === p.key);
    lines.push(`| ${p.key} | ${p.hours.toFixed(2)} | ${p.prs} | ${inv.interventions.byClass.get(p.key) ?? 0} | ${rung ? `${rung.state} (rung ${rung.rung})` : "—"} |`);
  }
  return lines.join("\n") + "\n";
}

const PROMPT_SHADOW_SEED = "fix-lane-prompt-shadow-v1";
const PROMPT_SCORING_INTERVAL = 7 * DAY;

function promptLessonTranscripts(deps: GardenerDeps, records: readonly LedgerRecord[], now: number) {
  const window = records.filter(row => {
    const ts = Date.parse(row.ts ?? "");
    return ts >= now - FIX_LANE_PRICED_MS && ts <= now;
  });
  let taskTypes: Map<string, string> | undefined;
  return fixTranscriptsFromLedger(window, id => {
    taskTypes ??= new Map(loadPlanForLayout(resolveRepoLayout(deps.repoRoot)).tasks.map(task => [task.id, task.type]));
    return taskTypes.get(id);
  });
}

type PromptLessonRead = () => ReturnType<typeof promptLessonTranscripts>;

function tendFixPromptLessons(deps: GardenerDeps, repo: string, records: readonly LedgerRecord[], now: number,
  readTranscripts: () => readonly FixTranscript[]): void {
  const path = join(deps.stateDir, FIX_PROMPT_LESSON_FILE);
  const raw = readFileIfExists(path);
  const state = parseFixPromptLessonState(raw);
  const at = fixedClock(now).iso();
  const events: Record<string, unknown>[] = [];
  const lessons = state.lessons.map(entry => {
    const { promotion } = entry;
    if (promotion.scope.repo !== repo || (promotion.state !== "canary" && promotion.state !== "observing")) return entry;
    const observations = fixPromptLessonObservations(entry, records, at);
    const step = stepCanary(promotion, observations, at);
    if (step.state === promotion.state) return entry;
    events.push({ model: promotion.scope.model, protocol_hash: entry.protocolHash, state: step.state,
      reason: step.reason, observations });
    return { ...entry, promotion: { ...promotion, state: step.state } };
  });

  let lastScoredAt = state.lastScoredAt;
  const due = lastScoredAt === null || now - Date.parse(lastScoredAt) >= PROMPT_SCORING_INTERVAL;
  const hasReplay = due && records.some(row => row.step === "fix.commit_refused" && typeof row.reason === "string" &&
    fixRefusalLesson(row.reason) !== undefined && tsOf(row) >= now - FIX_LANE_PRICED_MS && tsOf(row) <= now);
  let replay: FixTranscript[] = [];
  if (hasReplay) {
    try {
      replay = readTranscripts().map(transcript => {
        const lesson = fixRefusalLesson(transcript.commitRefusedReason);
        return { ...transcript, commitRefusedReason: lesson?.id ?? "unclassified",
          excerpt: lesson?.guidance ?? "No pre-commit guidance for this refusal." };
      });
    } catch (error) {
      events.push({ reason: String(error).slice(0, 320) });
    }
  }
  if (replay.some(t => t.commitRefusedReason !== "unclassified")) {
    lastScoredAt = at;
    const expiresAt = fixedClock(now + FIX_LANE_PRICED_MS).iso();
    for (const model of new Set(replay.map(t => t.model))) {
      const prior = lessons.filter(entry => entry.promotion.scope.repo === repo && entry.promotion.scope.model === model);
      if (prior.some(({ promotion }) => ["canary", "observing", "promoted"].includes(promotion.state))) continue;
      const own = replay.filter(t => t.model === model);
      const { heldOut } = splitHeldOut(own, PROMPT_SHADOW_SEED);
      if (heldOut.length < FIX_PROMPT_LESSON_FLOOR) continue;
      const result = proposePromptEvolutionPromotion({
        basePrompt: "Fix prompt before the learned pre-commit lesson.",
        transcripts: own, seed: PROMPT_SHADOW_SEED, model, baseline: "fix-prompt-without-lesson",
        scope: { repo, policyScope: FIX_PROMPT_LESSON_UNIT, lane: "fix" },
        comparisonPopulation: `${repo} fix rounds assigned to ${model}`,
        denominatorFloor: FIX_PROMPT_LESSON_FLOOR, observationWindow: { start: at, end: expiresAt },
        guardMetrics: FIX_PROMPT_LESSON_GUARDS, maxExposure: FIX_PROMPT_LESSON_SHARE,
        owner: FIX_LANE_LADDER.name, createdAt: at, expiresAt,
        rollback: { plan: "Remove the learned lesson.", reason: "Either treatment guard regressed." },
        scoreHeldOut: (candidate, transcript) => prior.some(entry => entry.promotion.candidate === candidate.id)
          ? "fail" : scoreFixRefusalLesson(candidate, transcript),
      });
      const guidance = fixPromptCandidateLesson(result.winner)?.guidance;
      const registered = guidance ? registerFixPromptLesson(result, guidance) : undefined;
      if (registered) lessons.push(registered);
      events.push({ model, protocol_hash: registered?.protocolHash, state: registered?.promotion.state,
        reason: result.reason, held_out_scores: result.scores, score: "held-out refusal coverage", cost_usd: 0 });
    }
  }
  if (events.length || lastScoredAt !== state.lastScoredAt) {
    writeAtomic(path, JSON.stringify({ lastScoredAt, lessons }) + "\n", { mode: 0o600 });
    for (const event of events) deps.log("prompt_evolution.shadow", { assessment: "promotion", ...event });
  }
}

function promptLessonsShadow(deps: GardenerDeps, readTranscripts: PromptLessonRead): string {
  const heading = "\n## Prompt lessons (shadow — nothing installed)\n\n";
  try {
    const { transcripts, unmodelled } = readTranscripts();
    const lines = [`Unmodelled refused rounds: ${unmodelled}.`, ""];
    for (const model of [...new Set(transcripts.map(t => t.model))].sort()) {
      const own = transcripts.filter(t => t.model === model);
      const { train } = splitHeldOut(own, PROMPT_SHADOW_SEED);
      const lessons = reflectOnTranscripts(train).slice(0, 16).map(r => ({
        reason: r.reason.slice(0, 320), lesson: r.lesson.slice(0, 320), task_shapes: r.taskShapes.slice(0, 16), count: r.count,
      }));
      deps.log("prompt_evolution.shadow", { model, transcripts: own.length, unmodelled, lessons });
      lines.push(`### ${model}`, "", `Transcripts: ${own.length}; training: ${train.length}.`, "");
      for (const lesson of lessons) lines.push(`- ${lesson.lesson}`, "");
    }
    return heading + lines.join("\n");
  } catch (error) {
    const reason = String((error as Error)?.message ?? error).slice(0, 320);
    deps.log("prompt_evolution.shadow", { error: reason });
    return `${heading}UNKNOWN — ${reason}\n`;
  }
}

/**
 * W1-T16509: the fields of a ladder line that a reader of a `fix-lane.scorecard` row reads. The gardener overseer reads a line's
 * cause, state and price (`gardener-overseer.ts` PRICE_LINE_FIELDS); a refused line's `reason` is the record that its filing was
 * refused (W1-T20379). No reader reads a line's rung, origin or effect, and the effect of a remedy in flight was most of the 28
 * of the 51 KB that a ladder was in a scorecard row on 2026-12-31. The garden's own report is written from the inventory, not the row.
 */
const SCORECARD_LADDER_FIELDS = ["cause", "key", "state", "minutes", "hours", "reason"] as const;

/** The scorecard row of a pass, its ladder lines cut to {@link SCORECARD_LADDER_FIELDS}. Every other field is kept whole. */
function fixLaneScorecardRow(card: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(card.ladder)) return card;
  return { ...card, ladder: card.ladder.map((line: Record<string, unknown>) =>
    Object.fromEntries(SCORECARD_LADDER_FIELDS.filter(field => line[field] !== undefined).map(field => [field, line[field]]))) };
}

/** The fix-lane garden: once per UTC day, clusters the lane's defects and files one remedy for the top-priced class. */
export function fixLaneGardenSpec(deps: GardenerDeps, sources: FixLaneSources) {
  const clock = deps.clock ?? systemClock;
  const shadowInputs = new WeakMap<Inventory, PromptLessonRead>();
  // W1-T17719: new remedies are filed in the ops catalog, so a plan read of this repository alone misses them all.
  const ops = ladderOpsReader(deps, FIX_LANE_LADDER, sources);
  const readInputs = (opsRead?: CiFrictionPlanState) => {
    const now = clock.now();
    const records = sources.ledgerRecords ? sources.ledgerRecords() : readLadderRecords(deps.stateDir, FIX_LANE_LADDER, STEPS);
    let transcripts: ReturnType<PromptLessonRead> | undefined;
    const readTranscripts = () => transcripts ??= promptLessonTranscripts(deps, records, now);
    // A stable remedy fingerprint can skip the scorecard. Lesson outcomes still advance on that pass.
    try { tendFixPromptLessons(deps, `${sources.owner}/${sources.repo}`, records, now, () => readTranscripts().transcripts); }
    catch (error) {
      deps.log("prompt_evolution.shadow", { assessment: "promotion", reason: String(error).slice(0, 320) });
    }
    const plan = opsRead ?? (sources.planState ? sources.planState() : readLadderPlan(deps.repoRoot, FIX_LANE_LADDER));
    if (plan.degraded) deps.log("fix-lane.origins_degraded", { reason: plan.degraded });
    if (plan.unreadable?.length) throw new Error(`fix-lane plan shards unreadable: ${plan.unreadable.join(", ")}`);
    return { now, records, plan, readTranscripts };
  };
  const prsOf = (now: number, records: readonly LedgerRecord[], evidence: FixLaneEvidence) => {
    const sinceMs = now - FIX_LANE_WINDOW_MS;
    const events = defectEventsOf(records, now, evidence);
    const prs = [...new Set(events.filter(e => e.pr > 0 && e.at >= sinceMs).map(e => e.pr))];
    const openPrs = [...new Set(events.filter(e => e.pr > 0).map(e => e.pr))];
    return { sinceMs, prs, openPrs };
  };
  // Only injected answers: GitHub is read on the awaited transport, which renews an expired App token first (W1-T18942).
  const injectedReadsOf = (now: number, records: readonly LedgerRecord[], evidence: FixLaneEvidence) => {
    const { sinceMs, prs, openPrs } = prsOf(now, records, evidence);
    const outcomes = sources.prOutcomes?.(openPrs), read = sources.interventions?.(prs, sinceMs, records);
    if (outcomes === undefined || read === undefined || read instanceof Promise) {
      throw new Error("fix-lane GitHub reads require asynchronous inventory or injected readers");
    }
    return { outcomes, read };
  };
  const readsOf = async (now: number, records: readonly LedgerRecord[], evidence: FixLaneEvidence) => {
    const { sinceMs, prs, openPrs } = prsOf(now, records, evidence);
    const outcomes = sources.prOutcomes ? sources.prOutcomes(openPrs) : await readOutcomes(openPrs, sources);
    const read = await (sources.interventions ?? ((...of) => readOperatorInterventions(sources, ...of)))(prs, sinceMs, records);
    return { outcomes, read };
  };
  const inventoryOf = (now: number, records: readonly LedgerRecord[], plan: CiFrictionPlanState, evidence: FixLaneEvidence,
    reads: { outcomes: ReadonlyMap<number, PrOutcome>; read: InterventionRead }, readTranscripts: PromptLessonRead, refusedAt: LadderRefusedAt, book?: HandRepairBook) => {
    const inventory = fixLaneInventoryOf(records, plan.tasks, reads.outcomes, reads.read, now, evidence, book, refusedAt);
    shadowInputs.set(inventory, readTranscripts);
    return inventory;
  };
  const spec = ladderGardenSpec(deps, {
    kind: FIX_LANE_LADDER, sources, bucket: c => Math.floor(c.now() / DAY),
    inventory: (_fileable, refusedAt) => {
      if (ops.needed()) return ops.unavailable("ops-async-read-required");
      const { now, records, plan, readTranscripts } = readInputs();
      const coverageRows = records.filter(row => row.step === "fix.dispatch" && failuresOf(row).some(isCoverage));
      if (coverageRows.length && (!sources.readHeadSource ||
          (coverageRows.some(row => failuresOf(row).some(f => isCoverage(f) && typeof f.logTail !== "string")) && !sources.readCoverageLog))) {
        throw new Error("fix-lane coverage evidence requires asynchronous inventory or injected evidence readers");
      }
      const sourceCache = new Map<string, string | undefined>(), logCache = new Map<string, string | undefined>();
      const evidence: FixLaneEvidence = {
        readHeadSource: (head, file) => {
          const key = `${head}:${file}`;
          if (!sourceCache.has(key)) sourceCache.set(key, sources.readHeadSource?.(head, file));
          return sourceCache.get(key);
        },
        readCoverageLog: head => {
          if (!logCache.has(head)) logCache.set(head, sources.readCoverageLog?.(head));
          return logCache.get(head);
        },
      };
      return inventoryOf(now, records, plan, evidence, injectedReadsOf(now, records, evidence), readTranscripts, refusedAt);
    },
    inventoryAsync: async (_fileable, refusedAt) => {
      const { now, records, plan, readTranscripts } = readInputs((await ops.read())?.plan);
      const evidence = await readFixLaneEvidence(sources, records, deps.log, deps.stateDir);
      const reads = await readsOf(now, records, evidence);
      const kept = readHandRepairBook(deps.stateDir);
      const { read, book, unanswered } = await withHandChanges({ ...sources, repoRoot: deps.repoRoot }, reads.read, kept, records, now - FIX_LANE_WINDOW_MS, now, deps.log, part => writeHandRepairBook(deps.stateDir, part));
      if (book !== kept) writeHandRepairBook(deps.stateDir, book);
      return inventoryOf(now, records, plan, evidence, { ...reads, read: await withHandCommitFiles(sources, read, records, unanswered) }, readTranscripts, refusedAt, book);
    },
    onScorecard: (inv, scorecard) => {
      const full = inv as FixLaneInventory;
      const read = full.interventions.read;
      const now = clock.now();
      for (const p of inv.priced) {
        const rung = inv.ladder.find(l => l.cause === p.key);
        deps.log(FIXLANE_REPORT_STEP, { class: briefCause(p.key), count: inv.episodes.filter(e => e.key === p.key).length, hours: p.hours, prs: p.prs,
          interventions: read.ok ? (full.interventions.byClass.get(p.key) ?? 0) : null,
          // The pass's last row carries the whole reason; a class row only says why its count is missing.
          ...(read.ok ? {} : { interventions_unknown: briefCause(read.reason) }),
          open_remedy: rung && (rung.state === "in_progress" || rung.state === "measuring") ? rung.state : null, remedy_state: rung?.state ?? null });
      }
      for (const row of full.interventions.fresh) deps.log(OPERATOR_INTERVENTION_STEP, interventionLedgerFields(row));
      const today = fixedClock(now).iso().slice(0, 10);
      const lastDay = Object.keys(full.handRepairs?.days ?? {}).filter(day => day < today).sort().at(-1);
      if (lastDay !== undefined) deps.log("fixlane.hand_repairs", { day: lastDay, ...full.handRepairs!.days[lastDay] });
      deps.log(FIXLANE_REPORT_STEP, { class: null, classes: inv.priced.length, hours: scorecard.total_pr_hours, interventions: read.ok ? full.interventions.total : null,
        ...(read.ok ? {} : { interventions_unknown: read.reason }), next: scorecard.next });
      mkdirSync(deps.stateDir, { recursive: true });
      writeFileSync(join(deps.stateDir, FIXLANE_REPORT_FILE), summaryOf(full, now) + promptLessonsShadow(deps, shadowInputs.get(inv)!));
    },
  });
  return { ...spec, scorecard: (...read: Parameters<typeof spec.scorecard>) => fixLaneScorecardRow(spec.scorecard(...read)) };
}
