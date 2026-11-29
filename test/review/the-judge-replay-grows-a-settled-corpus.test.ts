import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { type JudgeVerdictFold } from "#src/lib/judge-calibration.js";
import {
  growSettledJudgeCorpus,
  readSettledJudgeCorpus,
  sampleSettledJudgeCorpus,
  updateSettledJudgeCorpus,
  type SettledInputKey,
} from "#src/lib/judge-replay-settled-corpus.js";
import { type TypedAnswerRow } from "#src/lib/typed-answer-scores.js";

const settled = "a".repeat(40);
const unsettled = "b".repeat(40);
const originalDigest = "1".repeat(64);
const safePrompt = "A worker updates product wording and leaves the rules for approval intact.";
const readRecordedPrompt = (key: SettledInputKey) => key.inputDigest === originalDigest ? safePrompt : undefined;

function answer(fields: Partial<TypedAnswerRow> = {}): TypedAnswerRow {
  return {
    role: "risk", question: "risk", model: "test-judge", source: "generative", modelSurface: "text",
    questionType: "choice", options: ["low", "high"], inputDigest: originalDigest, head: settled,
    answer: { kind: "single", option: "low" }, incumbent: "low", outcome: "low",
    ...fields,
  };
}

function evidence(typedAnswers: TypedAnswerRow[], outcomes: JudgeVerdictFold["outcomes"] = new Map([[settled, ["followup_fixed"]]])) {
  return { typedAnswers, outcomes };
}

test("W1-T14854 criterion 1: only a settled head and a declared role with recorded input add a case", () => {
  const grown = growSettledJudgeCorpus([], evidence([
    answer(), answer({ role: "fix-progress" }), answer({ head: unsettled }), answer({ inputDigest: "2".repeat(64) }),
  ]), readRecordedPrompt);
  assert.equal(grown.added, 1);
  assert.equal(grown.cases.length, 1);
  assert.equal(grown.cases[0]!.expected, "high");
  assert.deepEqual(grown.skipped, {
    "outcome-source-unavailable": 1, "outcome-unavailable": 1, "input-unavailable": 1,
  });
});

test("W1-T14854 criterion 2: duplicate inputs stay single and a later settlement replaces the expected option", () => {
  const first = growSettledJudgeCorpus([], evidence([answer(), answer({ model: "second-judge" })], new Map([[settled, ["clean"]]])), readRecordedPrompt);
  assert.equal(first.cases.length, 1);
  assert.equal(first.cases[0]!.expected, "low");
  assert.equal(first.skipped["input-already-settled"], 1);
  const later = growSettledJudgeCorpus(first.cases, evidence([], new Map([[settled, ["clean", "reverted"]]])), readRecordedPrompt);
  assert.equal(later.replaced, 1);
  assert.deepEqual(later.cases, [{ ...first.cases[0], expected: "high" }]);

  const newQuestions = growSettledJudgeCorpus(first.cases, evidence([answer({ question: "another-question" })]), readRecordedPrompt);
  assert.equal(newQuestions.cases.length, 2);
  assert.notEqual(newQuestions.cases[0]!.caseId, newQuestions.cases[1]!.caseId);
});

test("W1-T14854 criterion 3: a credential-shaped recorded input cannot enter the settled corpus", () => {
  const refused = growSettledJudgeCorpus([], evidence([answer()]), () => `a test input holding ghp_${"Z".repeat(36)}`);
  assert.deepEqual(refused.cases, []);
  assert.deepEqual(refused.skipped, { "input-refused": 1 });
});

test("W1-T14854 criterion 3: settled records are private and stay outside the repository", (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-settled-judge-corpus-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoRoot = join(root, "repo");
  const stateDir = join(root, "state");
  const wrongState = join(repoRoot, "state");
  mkdirSync(wrongState, { recursive: true });
  mkdirSync(stateDir);
  const location = { stateDir, repoRoot };
  assert.deepEqual(readSettledJudgeCorpus(location), []);
  const grown = updateSettledJudgeCorpus(location, evidence([answer()]), readRecordedPrompt);
  const directory = join(stateDir, "judge-replay");
  const path = join(directory, "settled-corpus-v1.ndjson");
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readSettledJudgeCorpus(location), grown.cases);
  assert.equal(updateSettledJudgeCorpus(location, evidence([answer()]), readRecordedPrompt).added, 0);

  assert.throws(() => updateSettledJudgeCorpus({ stateDir: wrongState, repoRoot }, evidence([answer()]), readRecordedPrompt),
    /state must be outside the repository/);
  assert.equal(existsSync(join(wrongState, "judge-replay")), false);
  const linkedState = join(root, "linked-state");
  mkdirSync(linkedState);
  symlinkSync(directory, join(linkedState, "judge-replay"), "dir");
  assert.throws(() => readSettledJudgeCorpus({ stateDir: linkedState, repoRoot }), /directory must be private and owned/);

  chmodSync(path, 0o644);
  assert.throws(() => readSettledJudgeCorpus(location), /file must be private and owned/);
});

test("W1-T14854 criterion 6: sampling is balanced, stable and bounded by the reservation", () => {
  const inputs = Array.from({ length: 12 }, (_, i) => answer({
    inputDigest: i.toString(16).padStart(64, "0"), head: i < 9 ? settled : unsettled,
  }));
  const pool = growSettledJudgeCorpus([], evidence(inputs, new Map([
    [settled, ["reverted"]], [unsettled, ["clean"]],
  ])), () => safePrompt).cases;
  assert.equal(pool.length, 12);

  const select = (items: typeof pool, budget: number) => sampleSettledJudgeCorpus(items, "fixed-digest", sample => sample.length * 0.25 <= budget);
  const sample = select(pool, 1);
  assert.equal(sample.length, 4);
  assert.equal(sample.filter(row => row.expected === "low").length, 2);
  assert.equal(sample.filter(row => row.expected === "high").length, 2);
  assert.deepEqual(select([...pool].reverse(), 1), sample);
  assert.equal(select(pool, 0.49).length, 0);
  assert.equal(select(pool, 3).length, 6);
  assert.equal(select(pool.filter(row => row.expected === "high"), 3).length, 0);
});
