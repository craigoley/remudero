import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync, constants, closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync, type Stats,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

import { withInflightLock } from "./inflight-lock.js";
import { growRiskCases, parseRiskCase, plantedTwins, type RiskCase } from "./risk-judge-cases.js";
import { emptyExamState, type ExamAnswer, type ExamPorts, type ExamState } from "./risk-judge-exam.js";
import { scrubRiskJudgeInput } from "./risk-judge.js";
import type { TypedAnswerRow } from "./typed-answer-scores.js";
import { VERDICT_OUTCOME_KINDS, type VerdictOutcomeKind } from "./verdict-calibration.js";

export const TYPED_ANSWER_OUTCOME_MAP: Readonly<Record<string, Readonly<Record<VerdictOutcomeKind, string>>>> = {
  risk: { reverted: "high", followup_fixed: "high", clean: "low" },
};

const HEAD_SHA_RE = /^[0-9a-f]{7,64}$/i;

export const SETTLED_OUTCOME_SOURCES = {
  risk: { options: TYPED_ANSWER_OUTCOME_MAP.risk!, defaultQuestion: "risk" },
} as const;

/**
 * W1-T15908: the LIVE settled-outcome sources, beside the replay corpus's own table. Each role names the evidence that
 * settles a live answer and the class each of its options belongs to; an answer is correct when its class is the
 * settled class. The replay corpus above stays risk only, so its sampling and parsing do not change.
 * - fix-progress: the pull request's terminal state. Merged within {@link FIX_PROGRESS_SETTLE_DAYS} days of the judgment
 *   is progress; closed, merged later, or still open after that many days is stop.
 * - ci-judge: the merged pull request's post-merge CI on main (`main.health.observed` on its merge commit). Red is
 *   widen, green is no_change. Every arm's answer is read on these three options, whatever shape it answered in.
 * - refresh-value: the pull request's next review at a new head. A verdict different from the last one before the
 *   judgment is overlap; the same verdict is independent.
 * A RECORD, NEVER A DECISION INPUT: no gate, route, pool bar or gardener reads a settled score.
 */
export const LIVE_SETTLED_OUTCOME_SOURCES = {
  "fix-progress": { evidence: "pull-request-terminal",
    classes: { continue: "progress", "change-approach": "progress", escalate: "stop", harness: "stop" } },
  "ci-judge": { evidence: "post-merge-main-ci", classes: { escalate_full: "widen", add_suites: "widen", no_change: "no_change" } },
  "refresh-value": { evidence: "next-review-at-new-head", classes: { overlap: "overlap", independent: "independent" } },
} as const satisfies Record<string, { evidence: string; classes: Readonly<Record<string, string>> }>;

export type LiveSettledRole = keyof typeof LIVE_SETTLED_OUTCOME_SOURCES;
/** W1-T15908: a fix-progress judgment settles as progress only when its pull request merged within this many days. */
export const FIX_PROGRESS_SETTLE_DAYS = 7;

export function isLiveSettledRole(role: string): role is LiveSettledRole {
  return Object.hasOwn(LIVE_SETTLED_OUTCOME_SOURCES, role);
}

type SettledRole = keyof typeof SETTLED_OUTCOME_SOURCES;
type JudgeEvidence = {
  typedAnswers: readonly Pick<TypedAnswerRow, "role" | "question" | "head" | "inputDigest">[];
  outcomes: ReadonlyMap<string, readonly VerdictOutcomeKind[]>;
};

export interface SettledInputKey {
  role: SettledRole;
  question: string;
  inputDigest: string;
}

export interface SettledJudgeCase extends SettledInputKey {
  caseId: string;
  head: string;
  prompt: string;
  expected: string;
}

type SkipReason = "outcome-source-unavailable" | "outcome-unavailable" | "input-key-unavailable" |
  "input-unavailable" | "input-refused" | "input-already-settled";

function isSettledRole(role: string): role is SettledRole {
  return Object.hasOwn(SETTLED_OUTCOME_SOURCES, role);
}

function expectedOption(role: SettledRole, head: string, outcomes: JudgeEvidence["outcomes"]): string | undefined {
  const recorded = outcomes.get(head);
  const worst = recorded === undefined ? undefined : VERDICT_OUTCOME_KINDS.find(kind => recorded.includes(kind));
  return worst === undefined ? undefined : SETTLED_OUTCOME_SOURCES[role].options[worst];
}

function settledCaseId(key: SettledInputKey): string {
  return createHash("sha256").update(JSON.stringify([key.role, key.question, key.inputDigest])).digest("hex");
}

function settledPromptAllowed(prompt: string): boolean {
  return prompt.trim().length > 0 && scrubRiskJudgeInput({
    change: { description: prompt }, gatesState: {}, planContext: {},
  }).findings.length === 0;
}

export function growSettledJudgeCorpus(
  previous: readonly SettledJudgeCase[],
  evidence: JudgeEvidence,
  readRecordedPrompt: (key: SettledInputKey) => string | undefined,
): { cases: SettledJudgeCase[]; added: number; replaced: number; skipped: Partial<Record<SkipReason, number>> } {
  const cases = new Map(previous.map(item => [item.caseId, item]));
  const skipped: Partial<Record<SkipReason, number>> = {};
  const skip = (reason: SkipReason) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  let added = 0;
  let replaced = 0;

  // A new settlement can arrive after the answer's original ledger segment expires.
  for (const [id, item] of cases) {
    const expected = expectedOption(item.role, item.head, evidence.outcomes);
    if (expected === undefined || item.expected === expected) continue;
    cases.set(id, { ...item, expected });
    replaced++;
  }
  for (const answer of evidence.typedAnswers) {
    const { role, head, inputDigest } = answer;
    if (!isSettledRole(role)) { skip("outcome-source-unavailable"); continue; }
    const expected = head && HEAD_SHA_RE.test(head) ? expectedOption(role, head, evidence.outcomes) : undefined;
    if (!head || expected === undefined) { skip("outcome-unavailable"); continue; }
    const question = answer.question ?? SETTLED_OUTCOME_SOURCES[role].defaultQuestion;
    if (!inputDigest || !/^[a-f0-9]{16,64}$/.test(inputDigest) || !/^[a-z0-9_-]{1,96}$/i.test(question)) {
      skip("input-key-unavailable"); continue;
    }
    const key = { role, question, inputDigest };
    const caseId = settledCaseId(key);
    if (cases.has(caseId)) { skip("input-already-settled"); continue; }
    const prompt = readRecordedPrompt(key);
    if (prompt === undefined) { skip("input-unavailable"); continue; }
    if (!settledPromptAllowed(prompt)) { skip("input-refused"); continue; }
    cases.set(caseId, { ...key, caseId, head, prompt, expected });
    added++;
  }
  return { cases: [...cases.values()].sort((a, b) => a.caseId < b.caseId ? -1 : a.caseId === b.caseId ? 0 : 1), added, replaced, skipped };
}

/** Choose the largest balanced sample whose lane-specific reservation fits. */
export function sampleSettledJudgeCorpus<T extends Pick<SettledJudgeCase, "caseId" | "role" | "expected">>(
  cases: readonly T[], corpusDigest: string, weight: (item: T) => number, canReserve: (sample: readonly T[]) => boolean,
): T[] {
  const groups = new Map<string, Array<{ item: T; rank: string; weight: number }>>();
  for (const { role } of cases) {
    for (const option of new Set(Object.values(SETTLED_OUTCOME_SOURCES[role].options))) {
      const key = `${role}:${option}`;
      if (!groups.has(key)) groups.set(key, []);
    }
  }
  for (const item of cases) {
    const rank = createHash("sha256").update(`${corpusDigest}:${item.caseId}`).digest("hex");
    groups.get(`${item.role}:${item.expected}`)?.push({ item, rank, weight: weight(item) });
  }
  if (groups.size === 0) return [];
  // At each balanced size the lightest cases in each class form the minimum reservation.
  // Digest rank decides between equal-weight cases so input order cannot change a replay.
  const ordered = [...groups.keys()].sort().map(key => groups.get(key)!.sort((a, b) =>
    a.weight - b.weight || a.rank.localeCompare(b.rank, "en")));
  const prefix = (layers: number): T[] => {
    const selected: T[] = [];
    for (let i = 0; i < layers; i++) for (const group of ordered) selected.push(group[i]!.item);
    return selected;
  };
  let lower = 0;
  let upper = Math.min(...ordered.map(group => group.length));
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    if (canReserve(prefix(middle))) lower = middle;
    else upper = middle - 1;
  }
  return prefix(lower);
}

const SETTLED_FILENAME = "settled-corpus-v1.ndjson";

export interface SettledCorpusLocation {
  stateDir: string;
  repoRoot: string;
}

function privateCorpusDirectory(location: SettledCorpusLocation): string {
  const state = realpathSync(location.stateDir);
  const delta = relative(realpathSync(location.repoRoot), state);
  if (delta === "" || (!isAbsolute(delta) && delta !== ".." && !delta.startsWith(`..${sep}`))) {
    throw new Error("settled corpus state must be outside the repository");
  }
  return join(state, "judge-replay");
}

function privateOwned(stat: Stats): boolean {
  return (stat.mode & 0o077) === 0 && (process.geteuid === undefined || stat.uid === process.geteuid());
}

function openCorpusDirectory(location: SettledCorpusLocation, create: boolean): string | undefined {
  const directory = privateCorpusDirectory(location);
  if (create) {
    try { mkdirSync(directory, { mode: 0o700 }); }
    catch (error) {
      // A previous cadence can already have created this directory. Its type and owner are checked below.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  try {
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || !privateOwned(stat)) throw new Error("settled corpus directory must be private and owned");
  } catch (error) {
    // A replay may be requested before the first measurement writes a corpus.
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !create) return undefined;
    throw error;
  }
  return directory;
}

function parseStoredCase(value: unknown): SettledJudgeCase {
  const item = value as Partial<SettledJudgeCase> | null;
  if (!item || typeof item.role !== "string" || !isSettledRole(item.role) ||
      typeof item.question !== "string" || !/^[a-z0-9_-]{1,96}$/i.test(item.question) ||
      typeof item.inputDigest !== "string" || !/^[a-f0-9]{16,64}$/.test(item.inputDigest) ||
      typeof item.head !== "string" || !HEAD_SHA_RE.test(item.head) ||
      typeof item.prompt !== "string" || !settledPromptAllowed(item.prompt) ||
      typeof item.expected !== "string" || !Object.values(SETTLED_OUTCOME_SOURCES[item.role].options).includes(item.expected)) {
    throw new Error("settled corpus contains an invalid case");
  }
  const { role, question, inputDigest, head, prompt, expected } = item;
  const caseId = settledCaseId({ role, question, inputDigest });
  if (item.caseId !== caseId) throw new Error("settled corpus contains an invalid case identity");
  return { role, question, inputDigest, head, prompt, expected, caseId };
}

/** Every line of a private file. `skipCutOff` leaves out lines that are not JSON, for a file that is appended to. */
function readPrivateLines(directory: string, name: string, skipCutOff = false): unknown[] {
  let file: number;
  try { file = openSync(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    // The first pass begins with an empty corpus. Unreadable files and links surface as errors.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || !privateOwned(stat)) throw new Error("settled corpus file must be private and owned");
    return readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap(line => {
      try { return [JSON.parse(line) as unknown]; }
      catch (error) {
        if (skipCutOff) return [];
        throw error;
      }
    });
  } finally {
    closeSync(file);
  }
}

function writePrivateLines(directory: string, name: string, items: readonly unknown[]): void {
  const staged = join(directory, `.settled-corpus-${randomUUID()}`);
  const file = openSync(staged, "wx", 0o600);
  try {
    try {
      writeFileSync(file, items.map(item => JSON.stringify(item) + "\n").join(""));
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(staged, join(directory, name));
  } finally {
    rmSync(staged, { force: true });
  }
}

function readPrivateCases(directory: string): SettledJudgeCase[] {
  const cases = readPrivateLines(directory, SETTLED_FILENAME).map(parseStoredCase);
  if (new Set(cases.map(item => item.caseId)).size !== cases.length) throw new Error("settled corpus contains duplicate cases");
  return cases;
}

export function readSettledJudgeCorpus(location: SettledCorpusLocation): SettledJudgeCase[] {
  const directory = openCorpusDirectory(location, false);
  return directory === undefined ? [] : readPrivateCases(directory);
}

export function updateSettledJudgeCorpus(
  location: SettledCorpusLocation, evidence: JudgeEvidence,
  readRecordedPrompt: (key: SettledInputKey) => string | undefined,
): ReturnType<typeof growSettledJudgeCorpus> {
  const directory = openCorpusDirectory(location, true)!;
  return withInflightLock(directory, "settled-corpus", () => {
    const grown = growSettledJudgeCorpus(readPrivateCases(directory), evidence, readRecordedPrompt);
    if (grown.added === 0 && grown.replaced === 0) return grown;
    writePrivateLines(directory, SETTLED_FILENAME, grown.cases);
    return grown;
  }, { run_id: `settled-corpus-${randomUUID()}` });
}

const CAPTURE_DIRECTORY = "risk-inputs-v1";
// The live risk prompt already has an input budget. Refuse oversized or malformed files at the private boundary as well.
const MAX_RISK_INPUT_BYTES = 512 * 1024;
const RISK_INPUT_DIGEST = /^[a-f0-9]{64}$/;

function riskInputDirectory(location: SettledCorpusLocation, create: boolean): string | undefined {
  const parent = openCorpusDirectory(location, create);
  if (parent === undefined) return undefined;
  const directory = join(parent, CAPTURE_DIRECTORY);
  if (create) {
    try { mkdirSync(directory, { mode: 0o700 }); }
    catch (error) {
      // Another live risk decision may have created it first. The metadata check below settles ownership.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  try {
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || !privateOwned(stat)) throw new Error("risk input directory must be private and owned");
  } catch (error) {
    // A cadence before the first capture has nothing to grow.
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !create) return undefined;
    throw error;
  }
  return directory;
}

function capturedRiskPrompt(directory: string, digest: string): string | undefined {
  let file: number;
  try { file = openSync(join(directory, digest), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    // Historical ledger rows precede capture and do not have a private prompt.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || !privateOwned(stat) || stat.size > MAX_RISK_INPUT_BYTES) {
      throw new Error("risk input file must be bounded, private and owned");
    }
    const prompt = readFileSync(file, "utf8");
    if (createHash("sha256").update(prompt).digest("hex") !== digest) throw new Error("risk input does not match its digest");
    return settledPromptAllowed(prompt) ? prompt : undefined;
  } finally {
    closeSync(file);
  }
}

/** Capture the already-scrubbed risk prompt only for a live paired answer. The ledger records its digest. */
export function captureSettledRiskInput(location: SettledCorpusLocation, prompt: string): string | undefined {
  if (Buffer.byteLength(prompt) > MAX_RISK_INPUT_BYTES || !settledPromptAllowed(prompt)) return undefined;
  const digest = createHash("sha256").update(prompt).digest("hex");
  const directory = riskInputDirectory(location, true)!;
  if (capturedRiskPrompt(directory, digest) === prompt) return digest;
  const final = join(directory, digest);
  const staged = join(directory, ".risk-input-" + randomUUID());
  const file = openSync(staged, "wx", 0o600);
  try {
    try {
      writeFileSync(file, prompt);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    try { linkSync(staged, final); }
    catch (error) {
      // Concurrent captures of the same input share an immutable file.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || capturedRiskPrompt(directory, digest) !== prompt) throw error;
    }
  } finally {
    rmSync(staged, { force: true });
  }
  return digest;
}

/** A refused capture remains advisory. Never pass a prompt or filesystem error through the supplied ledger writer. */
export function recordRiskReplayPair(
  location: SettledCorpusLocation, prompt: () => string, log: (step: string, fields: Record<string, unknown>) => void,
): (step: string, fields: Record<string, unknown>) => void {
  return (step, fields) => {
    if (step !== "shadow_judge.paired" || fields.surface !== "risk") { log(step, fields); return; }
    let digest: string | undefined;
    try { digest = captureSettledRiskInput(location, prompt()); }
    catch {
      // Private capture is advisory and a refusal must not change the live risk decision.
      log(step, { ...fields, replay_input_capture: "unavailable" });
      return;
    }
    log(step, digest === undefined ? { ...fields, replay_input_capture: "scrub-refused" } : { ...fields, input_digest: digest });
  };
}

export function hasCapturedRiskInputs(location: SettledCorpusLocation): boolean {
  return riskInputDirectory(location, false) !== undefined;
}

export function growCapturedRiskCorpus(location: SettledCorpusLocation, evidence: JudgeEvidence): ReturnType<typeof growSettledJudgeCorpus> {
  const directory = riskInputDirectory(location, false);
  return updateSettledJudgeCorpus(location, evidence, key => (
    directory !== undefined && key.role === "risk" && key.question === "risk" && RISK_INPUT_DIGEST.test(key.inputDigest)
      ? capturedRiskPrompt(directory, key.inputDigest)
      : undefined
  ));
}

const RISK_CASES_FILENAME = "risk-cases-v1.ndjson";
/** How long a captured prompt that no case uses is kept: a healthy change takes a week to settle, and a label can take longer. */
export const RISK_INPUT_KEPT_MS = 30 * 24 * 60 * 60_000;

/** The risk judge's settled cases (W1-T19186). A stored line this code can't use is an error, never a smaller corpus. */
export function readRiskCases(location: SettledCorpusLocation): RiskCase[] {
  const directory = openCorpusDirectory(location, false);
  return directory === undefined ? [] : readRiskCasesIn(directory);
}

function readRiskCasesIn(directory: string): RiskCase[] {
  return readPrivateLines(directory, RISK_CASES_FILENAME).map((line) => {
    const item = parseRiskCase(line);
    if (item === undefined) throw new Error("risk cases contain an invalid case");
    return item;
  });
}

/** The exact prompt behind a case, or undefined when it was never captured or its time was over before the case settled. */
export function riskCasePrompt(location: SettledCorpusLocation, inputDigest: string): string | undefined {
  const directory = riskInputDirectory(location, false);
  return directory === undefined || !RISK_INPUT_DIGEST.test(inputDigest) ? undefined : capturedRiskPrompt(directory, inputDigest);
}

/** Settle every case the rows allow, keep those whose prompt is held, and drop captured prompts that no case will use. */
export function updateRiskCases(location: SettledCorpusLocation, rows: readonly Readonly<Record<string, unknown>>[], nowMs: number): {
  cases: RiskCase[]; withoutPrompt: number; twins: number; pruned: number;
} {
  const directory = openCorpusDirectory(location, true)!;
  const inputs = riskInputDirectory(location, true)!;
  return withInflightLock(directory, "settled-corpus", () => {
    let withoutPrompt = 0;
    let twins = 0;
    const cases = growRiskCases(readRiskCasesIn(directory), rows, nowMs).filter((item) => {
      const prompt = capturedRiskPrompt(inputs, item.inputDigest);
      if (prompt === undefined) { withoutPrompt++; return false; }
      if (item.kind === "healthy") twins += plantedTwins(prompt).length;
      return true;
    });
    writePrivateLines(directory, RISK_CASES_FILENAME, cases);
    const used = new Set(cases.map((item) => item.inputDigest));
    let pruned = 0;
    for (const name of readdirSync(inputs)) {
      if (used.has(name)) continue;
      const path = join(inputs, name);
      const stat = lstatSync(path);
      if (!stat.isFile() || nowMs - stat.mtimeMs < RISK_INPUT_KEPT_MS) continue;
      rmSync(path, { force: true });
      pruned++;
    }
    return { cases, withoutPrompt, twins, pruned };
  }, { run_id: `risk-cases-${randomUUID()}` });
}

const RISK_EXAM_STATE = "risk-exam-state-v1.ndjson";
const RISK_EXAM_ANSWERS = "risk-exam-answers-v1.ndjson";

/** The exam's state, read without making anything (W1-T19191): a live ruling asks for it. */
export function readRiskExamState(location: SettledCorpusLocation): ExamState {
  const directory = openCorpusDirectory(location, false);
  return directory === undefined ? emptyExamState() : examStateIn(directory);
}

const examStateIn = (directory: string): ExamState => (readPrivateLines(directory, RISK_EXAM_STATE)[0] as ExamState | undefined) ?? emptyExamState();

/** The private files of the risk judge's exam (W1-T19189): one state line, and the answers of the round that is open. */
export function riskExamStore(location: SettledCorpusLocation): Pick<ExamPorts, "readState" | "writeState" | "answers"> {
  const directory = openCorpusDirectory(location, true)!;
  return {
    readState: () => examStateIn(directory),
    writeState: (state) => writePrivateLines(directory, RISK_EXAM_STATE, [state]),
    answers: {
      read: () => readPrivateLines(directory, RISK_EXAM_ANSWERS, true) as ExamAnswer[],
      // The line break comes first, so a line that a restart cut off can't spoil the next one.
      add: (answer) => appendFileSync(join(directory, RISK_EXAM_ANSWERS), "\n" + JSON.stringify(answer), { mode: 0o600 }),
      clear: () => writePrivateLines(directory, RISK_EXAM_ANSWERS, []),
    },
  };
}
