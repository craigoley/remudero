import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { clockFromMillisFn, systemClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { DEFAULT_CASH_KEY_ENV } from "#src/lib/config-schema.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { judgeReplayCommand, judgeReplayCorpusDigest, loadJudgeReplayCorpus, replayJudgeCorpus } from "#src/lib/judge-replay-batch.js";
import { judgeShadowReplayCorpus } from "#src/lib/judge-shadow.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { emptyJudgeVerdictFold, foldJudgeVerdictRow, growPrivateRiskReplayAtMeasurement, type JudgeVerdictFold } from "#src/lib/judge-calibration.js";
import { runShadowJudge, shadowJudgeSampled } from "#src/lib/shadow-judge.js";
import { VERDICT_OUTCOME_STEP } from "#src/lib/verdict-calibration.js";
import {
  growCapturedRiskCorpus,
  growSettledJudgeCorpus,
  hasCapturedRiskInputs,
  recordRiskReplayPair,
  readSettledJudgeCorpus,
  sampleSettledJudgeCorpus,
  updateSettledJudgeCorpus,
  type SettledInputKey,
} from "#src/lib/judge-replay-settled-corpus.js";
import { type TypedAnswerRow } from "#src/lib/typed-answer-scores.js";
import { recordCashCapacity, resetLearnedCashCapacity } from "#src/lib/worker-provider.js";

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

  // Keep the owner's access identical so only the group read bit can cause refusal.
  chmodSync(path, 0o700);
  assert.deepEqual(readSettledJudgeCorpus(location), grown.cases);
  chmodSync(path, 0o740);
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

  const select = (items: typeof pool, budget: number) => sampleSettledJudgeCorpus(items, "fixed-digest", () => 0.25, sample => sample.length * 0.25 <= budget);
  const sample = select(pool, 1);
  assert.equal(sample.length, 4);
  assert.equal(sample.filter(row => row.expected === "low").length, 2);
  assert.equal(sample.filter(row => row.expected === "high").length, 2);
  assert.deepEqual(select([...pool].reverse(), 1), sample);
  assert.equal(select(pool, 0.49).length, 0);
  assert.equal(select(pool, 3).length, 6);
  assert.equal(select(pool.filter(row => row.expected === "high"), 3).length, 0);
});

test("W1-T14854 criterion 7: a live paired risk answer captures a scrubbed prompt and grows only after settlement", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-settled-live-risk-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const location = { stateDir: join(root, "state"), repoRoot: join(root, "checkout") };
  mkdirSync(location.stateDir);
  mkdirSync(location.repoRoot);
  const fold = emptyJudgeVerdictFold();
  const rows: Record<string, unknown>[] = [];
  const capture = recordRiskReplayPair(location, () => safePrompt, (step, fields) => {
    const row = { step, ...fields };
    rows.push(row);
    foldJudgeVerdictRow(fold, row);
  });
  assert.equal(hasCapturedRiskInputs(location), false);
  const key = Array.from({ length: 1024 }, (_, i) => "fixture-" + i + ":" + settled)
    .find(candidate => shadowJudgeSampled("risk:" + candidate));
  assert.ok(key);
  const primary = { model: "primary", effort: "low", maxTurns: 1, contextBudget: 1000 } as const;
  const result = await runShadowJudge({
    surface: "risk", key,
    primaryMount: primary, primaryDecision: "low",
    mounts: [primary, { ...primary, model: "fixture-shadow" }],
    log: capture,
    judge: async () => ({ decision: "low", servedModel: "fixture-shadow" }),
  });
  assert.equal(result, undefined);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.step, "shadow_judge.paired");
  assert.match(String(rows[0]!.input_digest), /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(rows), /worker updates product wording/);
  assert.equal(fold.typedAnswers[0]!.inputDigest, rows[0]!.input_digest);
  assert.equal(growCapturedRiskCorpus(location, fold).cases.length, 0);

  foldJudgeVerdictRow(fold, { step: VERDICT_OUTCOME_STEP, head_sha: settled, outcome: "followup_fixed" });
  const grown = growCapturedRiskCorpus(location, fold);
  assert.equal(grown.added, 1);
  assert.equal(grown.cases[0]!.expected, "high");
  assert.equal(grown.cases[0]!.prompt, safePrompt);
  assert.deepEqual(readSettledJudgeCorpus(location), grown.cases);
  const input = join(location.stateDir, "judge-replay", "risk-inputs-v1", String(rows[0]!.input_digest));
  assert.equal(statSync(input).mode & 0o777, 0o600);
  assert.equal(readFileSync(input, "utf8"), safePrompt);
  capture("shadow_judge.paired", { ...rows[0]!, input_digest: undefined });
  assert.equal(growCapturedRiskCorpus(location, fold).added, 0);
});

test("a recording refusal leaves the risk answer intact and exposes no prompt or private path", (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-settled-risk-refusal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const location = { stateDir: join(root, "state"), repoRoot: join(root, "checkout") };
  mkdirSync(location.stateDir);
  mkdirSync(location.repoRoot);
  const token = "ghp_" + "Z".repeat(36);
  const fields = { surface: "risk", primary_decision: "low", shadow_decision: "low" };
  const rows: Record<string, unknown>[] = [];
  const log = (step: string, values: Record<string, unknown>) => { rows.push({ step, ...values }); };
  recordRiskReplayPair(location, () => token, log)("shadow_judge.paired", fields);
  assert.deepEqual(rows[0], { step: "shadow_judge.paired", ...fields, replay_input_capture: "scrub-refused" });
  assert.equal(existsSync(join(location.stateDir, "judge-replay")), false);
  const wrong = { ...location, stateDir: location.repoRoot };
  recordRiskReplayPair(wrong, () => safePrompt, log)("shadow_judge.paired", fields);
  assert.deepEqual(rows[1], { step: "shadow_judge.paired", ...fields, replay_input_capture: "unavailable" });
  assert.equal(existsSync(join(location.repoRoot, "judge-replay")), false);
});

test("W1-T14854 criterion 7: the measurement grower joins archived live answers and writes aggregate counts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-settled-cadence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { root } as Config;
  const stateDir = join(root, "state");
  const repoRoot = join(root, "checkout");
  mkdirSync(stateDir);
  mkdirSync(repoRoot);
  const location = { stateDir, repoRoot };
  const archive = join(stateDir, "ledger.2026-11-27T10-26-00-000Z.ndjson.gz");
  recordRiskReplayPair(location, () => safePrompt, (step, fields) => {
    const row = { step, ...fields, ts: "2026-11-27T10:25:59.000Z" };
    // The torn row names the wanted step but does not prove it. Keep the intact row in the same archive.
    writeFileSync(archive, gzipSync('{"step":"shadow_judge.paired","surface":"risk"\n' + JSON.stringify(row) + "\n"));
  })("shadow_judge.paired", {
    surface: "risk", decision_key: "fixture:" + settled, shadow_model: "fixture-shadow", shadow_decision: "low",
  });

  const path = ledgerPathFor(config);
  writeFileSync(path, JSON.stringify({
    ts: "2026-11-27T10:26:01.000Z", step: VERDICT_OUTCOME_STEP, head_sha: settled, outcome: "clean",
  }) + "\n");
  await growPrivateRiskReplayAtMeasurement(config, systemClock, repoRoot);
  assert.equal(readSettledJudgeCorpus(location)[0]?.expected, "low");
  const text = readFileSync(path, "utf8");
  const summaries = text.trimEnd().split("\n").map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(row => row.step === "judge_replay.corpus_grown");
  assert.equal(summaries.length, 1);
  assert.deepEqual([summaries[0]!.added, summaries[0]!.replaced, summaries[0]!.cases], [1, 0, 1]);
  assert.doesNotMatch(JSON.stringify(summaries), /worker updates product wording|fixture-shadow|fixture:/);
  assert.equal(summaries[0]!.head_sha, undefined);
  assert.equal(summaries[0]!.input_digest, undefined);
  const messages: string[] = [];
  const stop = new Error("fixture stops before replay");
  await assert.rejects(judgeReplayCommand(["--lane", "direct", "--candidate", "fixture", "--corpus", "settled"],
    async () => { throw stop; },
    { config: () => config, repoRoot, err: line => messages.push(line) }), error => error === stop);
  assert.deepEqual(messages, ["rmd judge-replay: latest settled corpus measurement added 1 and corrected 0. Corpus size 1."]);
});

test("W1-T14854 criterion 4: both replay lanes accept the private corpora with a separate digest", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-settled-replay-lanes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const fixture = loadJudgeReplayCorpus(REPO_ROOT, "all");
  assert.ok(fixture && fixture.cases.length > 0);
  const originalFixtureDigest = judgeReplayCorpusDigest(fixture.cases);
  const grown = updateSettledJudgeCorpus({ stateDir, repoRoot: REPO_ROOT }, evidence([answer()]), readRecordedPrompt);
  assert.equal(grown.added, 1);
  const privateOnly = loadJudgeReplayCorpus(REPO_ROOT, "settled", stateDir);
  const combined = loadJudgeReplayCorpus(REPO_ROOT, "all+settled", stateDir);
  assert.ok(privateOnly && combined);
  assert.equal(privateOnly.cases.length, 1);
  assert.deepEqual(combined.cases, [...fixture.cases, ...privateOnly.cases]);
  assert.equal(judgeReplayCorpusDigest(loadJudgeReplayCorpus(REPO_ROOT, "all", stateDir)!.cases, "all"), originalFixtureDigest);
  assert.notEqual(judgeReplayCorpusDigest(privateOnly.cases, "settled"), judgeReplayCorpusDigest(privateOnly.cases));
  assert.notEqual(judgeReplayCorpusDigest(combined.cases, "all+settled"), originalFixtureDigest);

  const config = { root } as Config;
  const stop = new Error("fixture stops before replay submission");
  for (const lane of ["batch", "direct"] as const) {
    for (const corpus of ["settled", "all+settled"] as const) {
      let accepted = false;
      const flag = lane === "batch" ? "--model" : "--candidate";
      await assert.rejects(judgeReplayCommand(["--lane", lane, flag, "fixture", "--corpus", corpus],
        async (receivedConfig, request) => {
          assert.equal(receivedConfig, config);
          assert.equal(request.lane, lane);
          assert.equal(request.corpus, corpus);
          accepted = true;
          throw stop;
        }, { config: () => config, repoRoot: REPO_ROOT, err: () => {} }), error => error === stop);
      assert.equal(accepted, true);
    }
  }
});

test("W1-T14854 criterion 5: the shadow pool still requests fixture corpora after live settlement", (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-settled-shadow-pool-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  assert.equal(updateSettledJudgeCorpus({ stateDir, repoRoot: REPO_ROOT }, evidence([answer()]), readRecordedPrompt).added, 1);

  for (const [role, expected] of [["risk-judge", "risk-judge-dispositions"], ["another-role", "all"]] as const) {
    const selected = judgeShadowReplayCorpus(role);
    assert.equal(selected, expected);
    const cases = loadJudgeReplayCorpus(REPO_ROOT, selected, stateDir);
    assert.ok(cases && cases.cases.length > 0);
    assert.deepEqual(cases, loadJudgeReplayCorpus(REPO_ROOT, selected));
  }
});

test("W1-T14854 criterion 6: a costly digest prefix does not hide a larger balanced sample", () => {
  const pool = (["low", "high"] as const).flatMap(expected =>
    Array.from({ length: 4 }, (_, index) => ({ caseId: expected + ":" + index, role: "risk" as const, expected })));
  const digest = "costly-first";
  const prefix = sampleSettledJudgeCorpus(pool, digest, () => 1, sample => sample.length <= 2);
  assert.equal(prefix.length, 2);
  const costly = new Set(prefix.map(item => item.caseId));
  const weight = (item: typeof pool[number]): number => costly.has(item.caseId) ? 0.8 : 0.2;
  const estimate = (sample: readonly typeof pool[number][]): number => sample.reduce((sum, item) => sum + weight(item), 0);
  assert.ok(estimate(prefix) > 1);
  const reserve = (sample: readonly typeof pool[number][]): boolean => estimate(sample) <= 1;
  const selected = sampleSettledJudgeCorpus(pool, digest, weight, reserve);
  assert.equal(selected.length, 4);
  assert.ok(reserve(selected));
  assert.equal(selected.filter(item => item.expected === "low").length, 2);
  assert.deepEqual(sampleSettledJudgeCorpus([...pool].reverse(), digest, weight, reserve), selected);
});

function storedReplayCase(index: number, prompt: string, expected: "high" | "low") {
  const role = "risk";
  const question = "risk";
  const inputDigest = index.toString(16).padStart(16, "0");
  const caseId = createHash("sha256").update(JSON.stringify([role, question, inputDigest])).digest("hex");
  return { role, question, inputDigest, caseId, head: settled, prompt, expected };
}

function privateReplayFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-replay-private-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const directory = join(stateDir, "judge-replay");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return { root, stateDir, path: join(directory, "settled-corpus-v1.ndjson") };
}

test("W1-T14854 criterion 6: a corpus beyond the JavaScript call argument limit is readable", (t) => {
  const fixture = privateReplayFixture(t);
  const size = 160_000;
  const entries = Array.from({ length: size }, (_, index) => JSON.stringify(storedReplayCase(index, safePrompt, "high")));
  writeFileSync(fixture.path, entries.join("\n") + "\n", { mode: 0o600 });
  const loaded = loadJudgeReplayCorpus(REPO_ROOT, "settled", fixture.stateDir);
  assert.ok(loaded);
  assert.equal(loaded.unavailable, undefined);
  assert.equal(loaded.cases.length, size);
});

async function quotaReplay(t: TestContext, quotaKnown: boolean) {
  resetLearnedCashCapacity();
  t.after(resetLearnedCashCapacity);
  const fixture = privateReplayFixture(t);
  const large = "oversized synthetic case. " + safePrompt.repeat(1_800);
  const cases = quotaKnown
    ? [storedReplayCase(1, "short high case", "high"), storedReplayCase(2, large, "high"),
       storedReplayCase(3, "first short low case", "low"), storedReplayCase(4, "second short low case", "low")]
    : [storedReplayCase(1, "short high case", "high"), storedReplayCase(2, large, "low")];
  writeFileSync(fixture.path, cases.map(item => JSON.stringify(item)).join("\n") + "\n", { mode: 0o600 });

  const model = "gpt-oss-120b";
  const endpoint = "https://quota-replay.example.test/";
  const config = { root: fixture.root, dailyCapUsd: 25, workerProviders: { cashEndpoint: endpoint } } as Config;
  const headers = { "x-ratelimit-limit-tokens": "20000" };
  let now = 1_794_830_400_000;
  const clock = clockFromMillisFn(() => now);
  if (quotaKnown) {
    recordCashCapacity(config, model, new Headers(headers), { endpoint, clock });
    resetLearnedCashCapacity(); // The next replay must use the persisted reading before selecting cases.
  }
  const loaded = loadJudgeReplayCorpus(REPO_ROOT, "settled", fixture.stateDir);
  assert.ok(loaded);
  const sent: string[] = [];
  const row = await replayJudgeCorpus(config, {
    lane: "direct", model, corpus: "settled", repoRoot: REPO_ROOT, clock,
    env: { [DEFAULT_CASH_KEY_ENV]: "synthetic-replay-key" },
    sleep: async delay => { now += delay; },
    upstreamFetch: async (_target, request) => {
      const body = JSON.parse(String(request?.body)) as { messages: Array<{ content: string }> };
      const item = loaded.cases.find(candidate => body.messages.some(message => message.content === candidate.prompt));
      assert.ok(item);
      sent.push(item.expected);
      return new Response(JSON.stringify({
        model, choices: [{ finish_reason: "stop", message: { content: item.expected } }],
        usage: { prompt_tokens: 100, completion_tokens: 1 },
      }), { headers });
    },
  });
  assert.equal(row.too_large, 1);
  return { row, sent };
}

test("W1-T14854 criterion 6: known direct quota is applied before the balanced sample is selected", async (t) => {
  const { row, sent } = await quotaReplay(t, true);
  assert.deepEqual(sent, ["high", "low"]);
  assert.equal(row.case_count, 2);
  assert.equal(row.outcome, "finished");
});

test("W1-T14854 criterion 6: a quota learned after the first case marks the selected replay incomplete", async (t) => {
  const { row, sent } = await quotaReplay(t, false);
  assert.deepEqual(sent, ["high"]);
  assert.equal(row.case_count, 2);
  assert.equal(row.outcome, "stopped");
  assert.equal(row.reason, "quota-changed");
});
