/**
 * W1-T13366 — a judge replay answer records its corpus digest in both lanes.
 *
 * Each `judge_replay.answered` row names the digest and the name of the corpus its replay sent, so the
 * field-trials judge family reads the digest from the answer itself. Both lanes run against fake
 * endpoints: no network and no paid call runs.
 */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CASH_RESPONSES_DEPLOYMENTS } from "#src/lib/cash-responses.js";
import { clockFromMillisFn } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { DEFAULT_CASH_KEY_ENV } from "#src/lib/config-schema.js";
import { periodOf, projectFlowRow } from "#src/lib/field-trials-flow.js";
import { JUDGE_CORPUS_DIGEST_UNRECORDED, judgeTrialCells, judgeTrialRows, type JudgeTrialCell } from "#src/lib/field-trials-judges.js";
import { ANTHROPIC_API_KEY_ENV, JUDGE_REPLAY_ANSWERED_STEP, JUDGE_REPLAY_BATCH_STEP, JUDGE_REPLAY_FINISHED_STEP, JUDGE_REPLAY_MAX_TOKENS, batchPriceFor,
  batchResultUsd, judgeReplayBatchBody, judgeReplayCorpusDigest, loadJudgeReplayCorpus, replayJudgeCorpus, type JudgeReplayCase } from "#src/lib/judge-replay-batch.js";
import { updateSettledJudgeCorpus } from "#src/lib/judge-replay-settled-corpus.js";
import { judgeShadowReplayCorpus } from "#src/lib/judge-shadow.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { TypedAnswerRow } from "#src/lib/typed-answer-scores.js";
import { OPENWEIGHT_CONTEXT_WINDOWS, OPENWEIGHT_PRICES, clearOpenWeightAbsence, isFoundryClaudeDeployment, openWeightReservationUsd,
  resetLearnedCashCapacity } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;

const MODEL = "claude-haiku-5-5";
const BATCH_ID = "msgbatch_fixture01";
const USAGE = { input_tokens: 180, output_tokens: 40, cache_read_input_tokens: 0 };
// The cheapest chat deployment with one flat rate: the direct lane's candidate.
const CASH = Object.keys(OPENWEIGHT_PRICES).filter((name) => !isFoundryClaudeDeployment(name) && !CASH_RESPONSES_DEPLOYMENTS[name] &&
  OPENWEIGHT_PRICES[name]!.longContext === undefined && (OPENWEIGHT_CONTEXT_WINDOWS[name]?.totalTokens ?? 0) >= 64_000)
  .sort((a, b) => OPENWEIGHT_PRICES[a]!.inputUsdPerMillion - OPENWEIGHT_PRICES[b]!.inputUsdPerMillion)[0]!;

const casesOf = (corpus: string): JudgeReplayCase[] => loadJudgeReplayCorpus(REPO_ROOT, corpus)!.cases;
const ALL = casesOf("all");
const PROBES = casesOf("machine-judge-probes");
const DIGEST_ALL = judgeReplayCorpusDigest(ALL);
const DIGEST_PROBES = judgeReplayCorpusDigest(PROBES);

function world(t: TestContext): { dir: string; config: Config; rows: () => Row[] } {
  clearOpenWeightAbsence();
  resetLearnedCashCapacity();
  t.after(() => { clearOpenWeightAbsence(); resetLearnedCashCapacity(); });
  const { dir } = ownedFixtureDir(t, "judge-replay-digest");
  return { dir, config: { claudeBin: "/unused", root: dir, dailyCapUsd: 25, workerProviders: { cashEndpoint: "https://cash.example.test/" } } as Config,
    rows: () => readLedgerLines(join(dir, "state", "ledger.ndjson")) };
}

/** A fake Anthropic API: it creates the batch, ends it, and serves one result per request; `errored` names requests that error. */
function fakeAnthropic(bodies: string[], errored: ReadonlySet<string> = new Set(), cases = ALL): typeof fetch {
  let requests: Array<{ custom_id: string }> = [];
  const expected = new Map(cases.map((item) => [item.customId, item.expected]));
  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  return async (target, init) => {
    const url = new URL(String(target));
    if (url.pathname === "/v1/messages/batches" && init?.method === "POST") {
      const body = Buffer.from(init.body as Uint8Array).toString("utf8");
      bodies.push(body);
      requests = (JSON.parse(body) as { requests: Array<{ custom_id: string }> }).requests;
      return json({ id: BATCH_ID, type: "message_batch", processing_status: "in_progress" });
    }
    if (url.pathname === `/v1/messages/batches/${BATCH_ID}`)
      return json({ id: BATCH_ID, processing_status: "ended", results_url: `https://api.anthropic.com/v1/messages/batches/${BATCH_ID}/results` });
    const lines = requests.map((r) => JSON.stringify({ custom_id: r.custom_id, result: errored.has(r.custom_id) ? { type: "errored" }
      : { type: "succeeded", message: { type: "message", role: "assistant", stop_reason: "end_turn",
        content: [{ type: "text", text: expected.get(r.custom_id) }], usage: USAGE } } }));
    return new Response(`${lines.join("\n")}\n`, { status: 200, headers: { "content-type": "application/binary" } });
  };
}

async function batchReplay(w: ReturnType<typeof world>, corpus: string, opts: { bodies?: string[]; errored?: ReadonlySet<string>; cases?: JudgeReplayCase[] } = {}) {
  return await replayJudgeCorpus(w.config, { model: MODEL, corpus, repoRoot: REPO_ROOT, env: { [ANTHROPIC_API_KEY_ENV]: "fixture-key-never-printed" },
    sleep: async () => {}, upstreamFetch: fakeAnthropic(opts.bodies ?? [], opts.errored, opts.cases) });
}

/** A fake Chat Completions endpoint: each case answers its expected option; `failing` names a case that gets a 500. */
function fakeChat(failing?: JudgeReplayCase, cases = ALL): typeof fetch {
  return async (_target, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
    const item = cases.find((candidate) => body.messages.some((message) => message.content === candidate.prompt))!;
    if (item === failing) return new Response(JSON.stringify({ error: { message: "upstream failed" } }), { status: 500, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ model: CASH, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: `${item.expected}\n` } }],
      usage: { prompt_tokens: 120, completion_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } });
  };
}

async function directReplay(w: ReturnType<typeof world>, corpus: string, failing?: JudgeReplayCase, cases = ALL) {
  let now = 1_794_830_400_000;
  return await replayJudgeCorpus(w.config, { model: CASH, corpus, repoRoot: REPO_ROOT, env: { [DEFAULT_CASH_KEY_ENV]: "fixture-cash-key-never-printed" },
    upstreamFetch: fakeChat(failing, cases), clock: clockFromMillisFn(() => (now += 10)), sleep: async (ms) => { now += ms; }, lane: "direct" });
}

const answered = (rows: Row[]): Row[] => rows.filter((row) => row.step === JUDGE_REPLAY_ANSWERED_STEP);
const cellsOf = (rows: Row[]): JudgeTrialCell[] =>
  judgeTrialCells(judgeTrialRows("core", rows.map((row, index) => projectFlowRow(row, `fp-${index}`))).rows, periodOf);
const digestsOf = (cells: JudgeTrialCell[]): string[] => [...new Set(cells.map((cell) => String(cell.corpusDigest)))].sort();
/** A row as a replay wrote it before this task: no digest and no replay corpus on an answered row. */
const beforeThisTask = (row: Row): Row => {
  if (row.step !== JUDGE_REPLAY_ANSWERED_STEP) return row;
  const { corpus_digest: _digest, replay_corpus: _corpus, ...rest } = row;
  return rest;
};

test("W1-T13366 criterion 1: invariant:an-answer-names-its-corpus — every answered row of both lanes carries its replay's corpus digest and corpus name", async (t) => {
  assert.notEqual(DIGEST_ALL, DIGEST_PROBES);
  // The batch lane, with one errored request: its row has no typed answer and still names the corpus.
  const batch = world(t);
  const erroredId = ALL[1]!.customId;
  assert.equal((await batchReplay(batch, "all", { errored: new Set([erroredId]) })).outcome, "ended");
  const batchRows = answered(batch.rows());
  assert.equal(batchRows.length, ALL.length);
  assert.deepEqual(batchRows.find((row) => row.custom_id === erroredId)?.typed_answers, []);
  // The direct lane, with one failed case.
  const direct = world(t);
  const finished = await directReplay(direct, "all", ALL[2]);
  assert.equal(finished.outcome, "finished", JSON.stringify(finished));
  const directRows = answered(direct.rows());
  assert.equal(directRows.length, ALL.length);
  assert.deepEqual(directRows.filter((row) => row.result === "failed").map((row) => row.case_id), [ALL[2]!.caseId]);
  for (const rows of [batchRows, directRows]) {
    assert.deepEqual([...new Set(rows.map((row) => row.corpus_digest))], [DIGEST_ALL], "one digest for the whole replay");
    assert.deepEqual([...new Set(rows.map((row) => row.replay_corpus))], ["all"]);
    // The row's own `corpus` is still the case's corpus.
    assert.deepEqual(rows.map((row) => row.corpus), ALL.map((item) => item.corpus));
  }
  // A replay of one corpus names that corpus and its own digest.
  const probes = world(t);
  await batchReplay(probes, "machine-judge-probes");
  assert.deepEqual([...new Set(answered(probes.rows()).map((row) => [row.corpus_digest, row.replay_corpus].join("|")))], [`${DIGEST_PROBES}|machine-judge-probes`]);
  const directProbes = world(t);
  await directReplay(directProbes, "machine-judge-probes");
  assert.deepEqual([...new Set(answered(directProbes.rows()).map((row) => [row.corpus_digest, row.replay_corpus].join("|")))], [`${DIGEST_PROBES}|machine-judge-probes`]);
});

test("W1-T13366 criterion 2: a batch replay's cell and an unfinished direct replay's cell name the digest, and two corpus contents are in two cells", async (t) => {
  const w = world(t);
  await batchReplay(w, "all");
  await batchReplay(w, "machine-judge-probes");
  const batchCells = cellsOf(w.rows());
  assert.ok(batchCells.length > 0);
  assert.deepEqual(digestsOf(batchCells), [DIGEST_ALL, DIGEST_PROBES].sort());
  // The probes' role, model and surface are in two cells, one per corpus content.
  const probeRole = PROBES[0]!.role;
  assert.deepEqual(batchCells.filter((cell) => cell.role === probeRole).map((cell) => [cell.model, cell.basis, cell.corpusDigest]).sort(),
    [[MODEL, "replay", DIGEST_ALL], [MODEL, "replay", DIGEST_PROBES]].sort());
  // Before this task the same rows all read `unrecorded`.
  assert.deepEqual(digestsOf(cellsOf(w.rows().map(beforeThisTask))), [JUDGE_CORPUS_DIGEST_UNRECORDED]);

  // A direct replay that stopped before its closing row, as a killed process leaves the ledger.
  const direct = world(t);
  await directReplay(direct, "all");
  const unfinished = direct.rows().filter((row) => row.step !== JUDGE_REPLAY_FINISHED_STEP);
  assert.equal(answered(unfinished).length, ALL.length);
  assert.deepEqual(digestsOf(cellsOf(unfinished)), [DIGEST_ALL]);
  assert.deepEqual(digestsOf(cellsOf(unfinished.map(beforeThisTask))), [JUDGE_CORPUS_DIGEST_UNRECORDED]);
});

test("W1-T13366 criterion 3: invariant:the-answered-row-wins — the cell takes the answered row's digest, then the finished row's, then unrecorded", async (t) => {
  const direct = world(t);
  await directReplay(direct, "all");
  const OTHER = "ffff000011112222";
  const rows = direct.rows().map((row) => (row.step === JUDGE_REPLAY_FINISHED_STEP ? { ...row, corpus_digest: OTHER } : row));
  assert.equal(rows.filter((row) => row.corpus_digest === OTHER).length, 1);
  assert.deepEqual(digestsOf(cellsOf(rows)), [DIGEST_ALL], "the answered row's digest wins over the finished row's");
  assert.deepEqual(digestsOf(cellsOf(rows.map(beforeThisTask))), [OTHER], "an older answered row takes its run's finished-row digest");
  assert.deepEqual(digestsOf(cellsOf(rows.map(beforeThisTask).filter((row) => row.step !== JUDGE_REPLAY_FINISHED_STEP))), [JUDGE_CORPUS_DIGEST_UNRECORDED]);
});

test("W1-T13366 criterion 4: the judge_replay.batch row carries the digest, and the request body, reservation, settled dollars and result counts are unchanged", async (t) => {
  const w = world(t);
  const bodies: string[] = [];
  const row = await batchReplay(w, "all", { bodies });
  assert.equal(row.outcome, "ended", JSON.stringify(row));
  assert.equal(row.corpus_digest, DIGEST_ALL);
  assert.deepEqual(w.rows().filter((line) => line.step === JUDGE_REPLAY_BATCH_STEP).map((line) => [line.corpus, line.corpus_digest]), [["all", DIGEST_ALL]]);
  // The request, the reservation and the settlement are what the unchanged formulas give for this corpus.
  const price = batchPriceFor(MODEL)!;
  assert.deepEqual(bodies, [judgeReplayBatchBody(MODEL, ALL)]);
  assert.equal(bodies[0]!.includes(DIGEST_ALL), false, "the digest is not sent");
  assert.equal(row.reserved_usd, openWeightReservationUsd(MODEL, Buffer.byteLength(bodies[0]!, "utf8"), 0, JUDGE_REPLAY_MAX_TOKENS * ALL.length, price));
  assert.ok(Math.abs(row.settled_usd - ALL.length * batchResultUsd(USAGE, price)) < 1e-12, String(row.settled_usd));
  assert.equal(row.held_usd, 0);
  assert.deepEqual(row.result_counts, { succeeded: ALL.length });
  assert.deepEqual(row.usage, { input_tokens: USAGE.input_tokens * ALL.length, output_tokens: USAGE.output_tokens * ALL.length });

  // An unknown corpus has no digest.
  const unknown = world(t);
  const refused = await batchReplay(unknown, "no-such-corpus");
  assert.deepEqual([refused.outcome, refused.reason, refused.corpus_digest], ["refused", "unknown-corpus", null]);
  assert.deepEqual(unknown.rows().filter((line) => line.step === JUDGE_REPLAY_BATCH_STEP).map((line) => line.corpus_digest), [null]);
});

test("W1-T14854 criterion 4: both replay lanes distinguish settled and combined corpora from fixtures", async (t) => {
  const fixtureDigest = judgeReplayCorpusDigest(ALL);
  const head = "a".repeat(40);
  const other = "b".repeat(40);
  const privateText = "synthetic private replay evidence";
  for (const lane of ["batch", "direct"] as const) {
    const w = world(t);
    const stateDir = join(w.dir, "state");
    mkdirSync(stateDir, { recursive: true });
    const beforeGrowth = loadJudgeReplayCorpus(REPO_ROOT, "all+settled", stateDir)!.cases;
    assert.deepEqual(beforeGrowth, ALL, "the combined corpus retains its fixture cases");
    assert.notEqual(judgeReplayCorpusDigest(beforeGrowth, "all+settled"), fixtureDigest);
    const answers: TypedAnswerRow[] = [head, other].map((head, i) => ({
      role: "risk", question: "risk", model: "fixture-judge", source: "generative", modelSurface: "text",
      questionType: "choice", options: ["low", "high"], inputDigest: String(i).repeat(64), head,
      answer: { kind: "single", option: "low" }, incumbent: "low", outcome: null,
    }));
    const updated = updateSettledJudgeCorpus({ stateDir, repoRoot: REPO_ROOT }, {
      typedAnswers: answers, outcomes: new Map([[head, ["clean"]], [other, ["reverted"]]]),
    }, () => privateText);
    assert.equal(updated.added, 2);

    for (const corpus of ["settled", "all+settled"] as const) {
      const cases = loadJudgeReplayCorpus(REPO_ROOT, corpus, stateDir)!.cases;
      const digest = judgeReplayCorpusDigest(cases, corpus);
      assert.notEqual(digest, fixtureDigest);
      const row = lane === "batch" ? await batchReplay(w, corpus, { cases }) : await directReplay(w, corpus, undefined, cases);
      assert.equal(row.outcome, lane === "batch" ? "ended" : "finished", JSON.stringify(row));
      assert.equal(row.case_count, corpus === "settled" ? 2 : 2 + ALL.length);
      assert.equal(row.corpus_digest, digest);
      assert.ok(row.reserved_usd <= 1, "the same ceiling binds both lanes");
      const privateRows = answered(w.rows()).filter(line => line.replay_corpus === corpus && line.corpus === "settled");
      assert.equal(privateRows.length, 2);
      assert.deepEqual(privateRows.map(line => line.corpus_digest), [digest, digest]);
      assert.deepEqual(privateRows.map(line => line.expected).sort(), ["high", "low"]);
      const cells = cellsOf(w.rows());
      assert.ok(digestsOf(cells).includes(digest));
      assert.doesNotMatch(JSON.stringify(cells), new RegExp(privateText + "|" + head + "|" + other));
    }
    assert.equal(judgeReplayCorpusDigest(loadJudgeReplayCorpus(REPO_ROOT, "all", stateDir)!.cases), fixtureDigest);
  }
});

test("W1-T14854 criterion 5: the shadow pool bar still names fixture corpora", () => {
  assert.equal(judgeShadowReplayCorpus("risk-judge"), "risk-judge-dispositions");
  assert.equal(judgeShadowReplayCorpus("ci-judge"), "all");
  assert.equal(judgeShadowReplayCorpus("decision-summary"), "all");
});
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
    writeFileSync(archive, gzipSync(JSON.stringify(row) + "\n"));
  })("shadow_judge.paired", {
    surface: "risk", decision_key: "fixture:" + settled, shadow_model: "fixture-shadow", shadow_decision: "low",
  });

  const path = ledgerPathFor(config);
  writeFileSync(path, JSON.stringify({
    ts: "2026-11-27T10:26:01.000Z", step: VERDICT_OUTCOME_STEP, head_sha: settled, outcome: "clean",
  }) + "\n");
  await growPrivateRiskReplayAtMeasurement(config, systemClock);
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

test("W1-T14854 criterion 5: the shadow pool still requests fixture corpora after live settlement", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-settled-shadow-pool-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  assert.equal(updateSettledJudgeCorpus({ stateDir, repoRoot: REPO_ROOT }, evidence([answer()]), readRecordedPrompt).added, 1);

  const riskMounts = { risk_judge: { shadow: { provider: "auto" } } } as unknown as Mounts;
  const otherMounts = { judge_shadows: { "another-role": { provider: "auto" } } } as unknown as Mounts;
  const stop = new Error("fixture stops the live replay request");
  const model = { model: "fixture", billing: "cash", efforts: ["low"], readinessDigest: "fixture" } as const;
  for (const [role, selected, mounts] of [
    ["risk-judge", "risk-judge-dispositions", riskMounts],
    ["another-role", "all", otherMounts],
  ] as const) {
    assert.equal(judgeShadowReplayCorpus(role), selected);
    const replay = createJudgeShadowReplay({ root } as Config, REPO_ROOT, mounts, async (_config, request) => {
      assert.equal(request.corpus, selected);
      const cases = loadJudgeReplayCorpus(REPO_ROOT, request.corpus, stateDir);
      assert.ok(cases && cases.cases.length > 0);
      assert.deepEqual(cases, loadJudgeReplayCorpus(REPO_ROOT, selected));
      throw stop;
    });
    assert.ok(replay);
    await assert.rejects(replay({ ...model, efforts: [...model.efforts] }), error => error === stop);
  }
});
