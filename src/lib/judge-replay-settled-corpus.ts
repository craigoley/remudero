import { createHash, randomUUID } from "node:crypto";
import {
  constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync, type Stats,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

import { withInflightLock } from "./inflight-lock.js";
import type { JudgeVerdictFold } from "./judge-calibration.js";
import { scrubRiskJudgeInput } from "./risk-judge.js";
import { VERDICT_OUTCOME_KINDS, type VerdictOutcomeKind } from "./verdict-calibration.js";

export const TYPED_ANSWER_OUTCOME_MAP: Readonly<Record<string, Readonly<Record<VerdictOutcomeKind, string>>>> = {
  risk: { reverted: "high", followup_fixed: "high", clean: "low" },
};

const HEAD_SHA_RE = /^[0-9a-f]{7,64}$/i;

export const SETTLED_OUTCOME_SOURCES = {
  risk: { options: TYPED_ANSWER_OUTCOME_MAP.risk!, defaultQuestion: "risk" },
} as const;

type SettledRole = keyof typeof SETTLED_OUTCOME_SOURCES;
type JudgeEvidence = Pick<JudgeVerdictFold, "typedAnswers" | "outcomes">;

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

/** Choose the largest balanced prefix whose lane-specific reservation fits. */
export function sampleSettledJudgeCorpus<T extends Pick<SettledJudgeCase, "caseId" | "role" | "expected">>(
  cases: readonly T[], corpusDigest: string, canReserve: (sample: readonly T[]) => boolean,
): T[] {
  const groups = new Map<string, Array<{ item: T; rank: string }>>();
  for (const { role } of cases) {
    for (const option of new Set(Object.values(SETTLED_OUTCOME_SOURCES[role].options))) {
      const key = `${role}:${option}`;
      if (!groups.has(key)) groups.set(key, []);
    }
  }
  for (const item of cases) {
    const rank = createHash("sha256").update(`${corpusDigest}:${item.caseId}`).digest("hex");
    groups.get(`${item.role}:${item.expected}`)?.push({ item, rank });
  }
  if (groups.size === 0) return [];
  const ordered = [...groups.keys()].sort().map(key => groups.get(key)!.sort((a, b) => a.rank.localeCompare(b.rank, "en")));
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

function readPrivateCases(directory: string): SettledJudgeCase[] {
  let file: number;
  try { file = openSync(join(directory, SETTLED_FILENAME), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    // The first pass begins with an empty corpus. Unreadable files and links surface as errors.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || !privateOwned(stat)) throw new Error("settled corpus file must be private and owned");
    const cases = readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => parseStoredCase(JSON.parse(line)));
    if (new Set(cases.map(item => item.caseId)).size !== cases.length) throw new Error("settled corpus contains duplicate cases");
    return cases;
  } finally {
    closeSync(file);
  }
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
    const staged = join(directory, `.settled-corpus-${randomUUID()}`);
    const file = openSync(staged, "wx", 0o600);
    try {
      try {
        writeFileSync(file, grown.cases.map(item => JSON.stringify(item) + "\n").join(""));
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      renameSync(staged, join(directory, SETTLED_FILENAME));
    } finally {
      rmSync(staged, { force: true });
    }
    return grown;
  }, { run_id: `settled-corpus-${randomUUID()}` });
}
