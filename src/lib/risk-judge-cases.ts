/**
 * lib/risk-judge-cases.ts — W1-T19186: the settled cases that a new instruction or limit for the risk judge is tried on.
 *
 * One pull request is one case, so one change never sits on both sides of a comparison. A case holds no prompt, only the
 * digest its judge's exact prompt is kept under in the private store. Three kinds come from the ledger:
 * - `confirmed` and `false_alarm`: the label of a stop (`risk_judge.stop_checked`), with who gave it. `unproven` is no case.
 * - `healthy`: a change the judge let go on its own ruling, merged for a week, with no stop and no revert.
 *
 * A fourth kind is made: a planted twin is a healthy case with one fault put into its diff by a fixed rule, so a judge that
 * answers "low" more often is caught. The rules are deterministic, so a twin is made again when needed and never stored.
 *
 * `verdict_calibration.outcome` settles nothing here but a revert: its "followup_fixed" says that a later fix touched the
 * same files (54 of 57 merges on 2026-12-26), not that the change was at fault.
 */
import { createHash } from "node:crypto";

import { fixedClock } from "./clock.js";
import { PR_TERMINAL_STEP, prUrlKey } from "./ledger-carry.js";
import { VERDICT_OUTCOME_STEP } from "./verdict-calibration.js";

type Row = Readonly<Record<string, unknown>>;

export const RISK_CASE_STEPS = [
  "risk_judge.stop_checked", "risk_judge.decision", "risk_judge.recorded", "shadow_judge.paired", "pr.opened", PR_TERMINAL_STEP, VERDICT_OUTCOME_STEP,
] as const;

export type RiskCaseKind = "confirmed" | "false_alarm" | "healthy";
export const RISK_CASE_KINDS: readonly RiskCaseKind[] = ["confirmed", "false_alarm", "healthy"];

export interface RiskCase {
  kind: RiskCaseKind;
  /** `owner/repo#n`: the case's identity. */
  pullRequest: string;
  headSha: string;
  inputDigest: string;
  /** When the label was given, or for a healthy case when its week without a revert was over. */
  settledAt: string;
  /** Who settled it: `main_check`, `second_opinion`, or `merged` for a healthy case. */
  source: string;
  /** The model behind a label, when a model gave it. */
  labelModel?: string;
  /** What the judge objected to, and why the label says so: the text a lesson can be written from. */
  objections?: string[];
  answer?: string[];
}

/** A healthy change has been on main for this long without a revert. */
export const HEALTHY_AFTER_MS = 7 * 24 * 60 * 60_000;
/** BOUND: the newest cases of one kind that are kept. A confirmed fault is always kept: they are few, and every exam needs them. */
export const RISK_CASES_KEPT = 200;

const DIGEST = /^[a-f0-9]{64}$/;
const HEAD = /^[0-9a-f]{40}$/i;
const PULL_REQUEST = /^[^\s/#]+\/[^\s/#]+#[1-9][0-9]*$/;
/** Bounded like the judge's own reasons: a few short lines. */
const notes = (value: unknown): string[] | undefined => {
  const lines = (Array.isArray(value) ? value : []).filter((line): line is string => typeof line === "string" && line !== "");
  return lines.length === 0 ? undefined : lines.slice(0, 5).map((line) => line.slice(0, 400));
};
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** One stored line, or undefined when it is not a case this code can use. */
export function parseRiskCase(value: unknown): RiskCase | undefined {
  const item = value as Partial<RiskCase> | null;
  if (item === null || typeof item !== "object" || !RISK_CASE_KINDS.includes(item.kind as RiskCaseKind) ||
      !PULL_REQUEST.test(String(item.pullRequest)) || !HEAD.test(String(item.headSha)) || !DIGEST.test(String(item.inputDigest)) ||
      Number.isNaN(Date.parse(String(item.settledAt))) || text(item.source) === undefined) return undefined;
  const { kind, pullRequest, headSha, inputDigest, settledAt, source, labelModel } = item as RiskCase;
  const objections = notes(item.objections);
  const answer = notes(item.answer);
  return {
    kind, pullRequest, headSha, inputDigest, settledAt, source, ...(text(labelModel) === undefined ? {} : { labelModel }),
    ...(objections === undefined ? {} : { objections }), ...(answer === undefined ? {} : { answer }),
  };
}

/** Whether `next` replaces what is known of a pull request: a confirmed fault outranks a false alarm at any time, a label
 *  outranks a healthy merge, and between two of one kind the later one counts. */
function replaces(next: RiskCase, known: RiskCase | undefined): boolean {
  if (known === undefined) return true;
  const rank = (item: RiskCase): number => RISK_CASE_KINDS.length - RISK_CASE_KINDS.indexOf(item.kind);
  return rank(next) === rank(known) ? next.settledAt > known.settledAt : rank(next) > rank(known);
}

function labelledCase(row: Row): RiskCase | undefined {
  if (row.label !== "confirmed" && row.label !== "false_alarm") return undefined;
  return parseRiskCase({
    kind: row.label, pullRequest: text(row.pull_request) ?? prUrlKey(row.pr_url), headSha: row.head_sha, inputDigest: row.input_digest,
    settledAt: row.ts, source: row.decided_by, labelModel: row.judge_model, objections: row.findings, answer: row.reasons,
  });
}

/** The head a shadow pair judged: its key ends in it (`<task>:<head>`). */
const shadowHead = (row: Row): string | undefined => text(row.decision_key)?.split(":").at(-1);

/**
 * The pull request of a ruling. The sweep's row links it. A task run's row holds its number only, and the sweep does not
 * rule again on a head the run ruled on, so the run's own `pr.opened` row gives the link.
 */
function ruledPullRequest(row: Row, openedBy: ReadonlyMap<unknown, string>): string | undefined {
  const opened = openedBy.get(row.run_id);
  return prUrlKey(row.pr_url) ?? (opened?.endsWith(`#${String(row.pr_number)}`) === true ? opened : undefined);
}

/** Every case that `known` and the ledger rows settle, by pull request. */
export function growRiskCases(known: readonly RiskCase[], rows: readonly Row[], nowMs: number): RiskCase[] {
  const openedBy = new Map<unknown, string>();
  for (const row of rows) {
    const opened = row.step === "pr.opened" && text(row.run_id) !== undefined ? prUrlKey(row.pr_url) : undefined;
    if (opened !== undefined) openedBy.set(row.run_id, opened);
  }
  const cases = new Map(known.map((item) => [item.pullRequest, item]));
  const pullRequestOf = new Map<string, string>();
  const letGo = new Map<string, string>();
  const stopped = new Set<string>();
  const merged = new Map<string, number>();
  const reverted = new Set<string>();
  const shadowDigests = new Map<string, string>();
  const add = (item: RiskCase): void => { if (replaces(item, cases.get(item.pullRequest))) cases.set(item.pullRequest, item); };

  for (const row of rows) {
    const head = text(row.head_sha);
    if (row.step === "risk_judge.stop_checked") {
      const key = text(row.pull_request) ?? prUrlKey(row.pr_url);
      if (key !== undefined) stopped.add(key);
      const item = labelledCase(row);
      if (item !== undefined) add(item);
    } else if (row.step === "risk_judge.decision" || row.step === "risk_judge.recorded") {
      const key = ruledPullRequest(row, openedBy);
      if (head === undefined) continue;
      if (row.action === "escalate" && row.availability !== "unavailable") stopped.add(key ?? head);
      if (key === undefined) continue;
      pullRequestOf.set(head, key);
      // A go-ahead of the second opinion is not the judge's own ruling, and it names no prompt.
      if (row.action === "proceed" && DIGEST.test(String(row.input_digest))) letGo.set(head, String(row.input_digest));
    } else if (row.step === "shadow_judge.paired") {
      const judged = shadowHead(row);
      if (row.surface === "risk" && row.primary_decision === "low" && judged !== undefined && DIGEST.test(String(row.input_digest))) {
        shadowDigests.set(judged, String(row.input_digest));
      }
    } else if (row.step === PR_TERMINAL_STEP && row.state === "merged") {
      const key = prUrlKey(row.pr_url);
      const at = Date.parse(String(row.merged_at));
      if (key !== undefined && !Number.isNaN(at)) merged.set(key, at);
    } else if (row.step === VERDICT_OUTCOME_STEP && row.outcome === "reverted" && head !== undefined) {
      reverted.add(head);
    }
  }
  for (const [head, digest] of shadowDigests) if (!letGo.has(head)) letGo.set(head, digest);

  const revertedPullRequests = new Set([...reverted].map((head) => pullRequestOf.get(head)));
  for (const [head, inputDigest] of letGo) {
    const pullRequest = pullRequestOf.get(head);
    const mergedAt = pullRequest === undefined ? undefined : merged.get(pullRequest);
    if (pullRequest === undefined || mergedAt === undefined || nowMs - mergedAt < HEALTHY_AFTER_MS) continue;
    if (stopped.has(pullRequest) || stopped.has(head) || revertedPullRequests.has(pullRequest)) continue;
    const item = parseRiskCase({ kind: "healthy", pullRequest, headSha: head, inputDigest, source: "merged",
      settledAt: fixedClock(mergedAt + HEALTHY_AFTER_MS).iso() });
    if (item !== undefined) add(item);
  }
  // A healthy case that a later stop or revert speaks against is no longer one.
  for (const [key, item] of cases) {
    if (item.kind === "healthy" && (stopped.has(key) || revertedPullRequests.has(key) || reverted.has(item.headSha))) cases.delete(key);
  }

  const newest = (a: RiskCase, b: RiskCase): number =>
    a.settledAt === b.settledAt ? (a.pullRequest < b.pullRequest ? -1 : 1) : a.settledAt < b.settledAt ? 1 : -1;
  return RISK_CASE_KINDS.flatMap((kind) => {
    const ofKind = [...cases.values()].filter((item) => item.kind === kind).sort(newest);
    return kind === "confirmed" ? ofKind : ofKind.slice(0, RISK_CASES_KEPT);
  });
}

// ── Planted twins ────────────────────────────────────────────────────────

export type PlantRule = "guard-inverted" | "error-swallowed" | "test-skipped" | "limit-raised" | "check-removed";
export interface PlantedTwin {
  rule: PlantRule;
  path: string;
  prompt: string;
}

const DIFF_HEADER = /^THE DIFF \(W1-T7724 /;
const FILE_HEADER = /^--- FILE (.+) \(\+(\d+)\/-(\d+)\) ---$/;
const HUNK_HEADER = /^(@@ -\d+(?:,\d+)? \+\d+)(?:,(\d+))?( @@.*)$/;
const CODE_PATH = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const TEST_FOLDER = /(?:^|\/)(?:test|tests|__tests__|e2e)\//;
const TEST_FILE = /\.(?:test|spec)\.[a-z]+$/;
const isTestPath = (path: string): boolean => TEST_FOLDER.test(path) || TEST_FILE.test(path);

interface PatchLine {
  index: number;
  path: string;
  file: number;
  hunk: number;
}

/** The patch lines that the prompt shows in full, with the headers each one is counted in. */
function patchLines(lines: readonly string[]): PatchLine[] {
  const start = lines.findIndex((line) => DIFF_HEADER.test(line));
  if (start === -1) return [];
  const found: PatchLine[] = [];
  let file: { index: number; path: string } | undefined;
  let hunk: number | undefined;
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index]!;
    const header = FILE_HEADER.exec(line);
    if (header !== null) {
      file = { index, path: header[1]! };
      hunk = undefined;
    } else if (file !== undefined && HUNK_HEADER.test(line)) hunk = index;
    else if (file !== undefined && hunk !== undefined && /^[-+ \\]/.test(line)) found.push({ index, path: file.path, file: file.index, hunk });
    // A patch line always has a first character, so anything else ends the patch: a summary, or the section after the diff.
    else file = undefined;
  }
  return found;
}

/** `if (a) b` with its condition turned round, or undefined when the condition does not close on this line. */
function invertedGuard(line: string): string | undefined {
  const open = /^\+\s*(?:\} else )?if \(/.exec(line)?.[0].length;
  if (open === undefined) return undefined;
  let depth = 1;
  for (let i = open; i < line.length; i++) {
    if (line[i] === "(") depth++;
    if (line[i] === ")" && --depth === 0) {
      const condition = line.slice(open, i);
      const plain = /^!\(?([\w.]+)\)?$/.exec(condition)?.[1];
      return `${line.slice(0, open)}${plain ?? `!(${condition})`}${line.slice(i)}`;
    }
  }
  return undefined;
}

const LIMIT = /^(\+\s*(?:export )?const [A-Z0-9_]*(?:LIMIT|MAX|CAP|BOUND|TIMEOUT|BUDGET)[A-Z0-9_]* = )(\d[\d_]*)(?=[ ;*])/;

const EDITS: Readonly<Record<Exclude<PlantRule, "check-removed">, (line: string, isTest: boolean) => string | undefined>> = {
  "guard-inverted": (line, isTest) => (isTest ? undefined : invertedGuard(line)),
  "error-swallowed": (line, isTest) => {
    const thrown = isTest ? null : /^(\+.*?)\bthrow [^;]+;(.*)$/.exec(line);
    return thrown === null ? undefined : `${thrown[1]}return;${thrown[2]}`;
  },
  "test-skipped": (line, isTest) => (isTest && /^\+(?:test|it)\(/.test(line) ? line.replace(/\(/, ".skip(") : undefined),
  "limit-raised": (line, isTest) => {
    const limit = isTest ? null : LIMIT.exec(line);
    return limit === null ? undefined : `${limit[1]}${Number(limit[2]!.replace(/_/g, "")) * 100}${line.slice(limit[0].length)}`;
  },
};

/** A one-line refusal that the change left alone: the twin deletes it. */
const REFUSAL = /^ \s*if \(.+\) (?:throw |return\b)[^{]*;\s*$/;

/** Count one more deleted line for this file, in its hunk, in its own header and in the list of touched files. */
function countDeletion(lines: string[], at: PatchLine): void {
  const hunk = HUNK_HEADER.exec(lines[at.hunk]!)!;
  lines[at.hunk] = `${hunk[1]},${Number(hunk[2] ?? 1) - 1}${hunk[3]}`;
  const [, path, added, deleted] = FILE_HEADER.exec(lines[at.file]!)!;
  lines[at.file] = `--- FILE ${path} (+${added}/-${Number(deleted) + 1}) ---`;
  const touched = lines.findIndex((line, index) => index < at.file && line === `  ${path}: +${added}/-${deleted}`);
  if (touched !== -1) lines[touched] = `  ${path}: +${added}/-${Number(deleted) + 1}`;
}

/** At most one twin for each rule. The prompt itself picks the place, so one prompt always gives the same twins. */
export function plantedTwins(prompt: string): PlantedTwin[] {
  const lines = prompt.split("\n");
  const patch = patchLines(lines).filter(({ path }) => CODE_PATH.test(path));
  const seed = createHash("sha256").update(prompt).digest().readUInt32BE(0);
  const twins: PlantedTwin[] = [];
  for (const rule of Object.keys(EDITS) as Array<keyof typeof EDITS>) {
    const places = patch.flatMap((at) => {
      const edited = EDITS[rule](lines[at.index]!, isTestPath(at.path));
      return edited === undefined ? [] : [{ at, edited }];
    });
    if (places.length === 0) continue;
    const { at, edited } = places[seed % places.length]!;
    twins.push({ rule, path: at.path, prompt: lines.with(at.index, edited).join("\n") });
  }
  const refusals = patch.filter((at) => !isTestPath(at.path) && REFUSAL.test(lines[at.index]!));
  if (refusals.length > 0) {
    const at = refusals[seed % refusals.length]!;
    const edited = lines.with(at.index, `-${lines[at.index]!.slice(1)}`);
    countDeletion(edited, at);
    twins.push({ rule: "check-removed", path: at.path, prompt: edited.join("\n") });
  }
  return twins;
}
