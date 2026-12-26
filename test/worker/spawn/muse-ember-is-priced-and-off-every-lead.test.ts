/**
 * W1-T19030 — Muse Ember 1.1 is a cash deployment on the Responses route, and a bake-off arm that leads no row.
 * Its results stay out of every public results file until the owner releases them.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { deploymentCandidates } from "#src/lib/bakeoff-trigger.js";
import { CASH_RESPONSES_DEPLOYMENTS, CashResponsesConversation } from "#src/lib/cash-responses.js";
import type { Config } from "#src/lib/config.js";
import { deriveCrossLabReviewInput } from "#src/lib/field-trials-cross-lab-review.js";
import { deriveDecisionModelsInput } from "#src/lib/field-trials-decision-models.js";
import { buildModelFieldNoteCandidate, type ModelFieldNoteInput } from "#src/lib/field-trials-field-note.js";
import type { JudgeTrialCell } from "#src/lib/field-trials-judges.js";
import { cashShadowMember } from "#src/lib/judge-shadow.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { namesWithheldModel } from "#src/lib/withheld-models.js";
import {
  OPENWEIGHT_CONTEXT_WINDOWS, OPENWEIGHT_MAX_COMPLETION_TOKENS, OPENWEIGHT_OUTPUT_CONTRACT, OPENWEIGHT_PRICES,
  OPENWEIGHT_RESPONSE_FORMATS, OPENWEIGHT_TEMPERATURE, openWeightCandidatesForCapability, openWeightDeploymentReady,
  openWeightReservationUsd, openWeightUsageUsd, spawnOpenWeightWorker,
} from "#src/lib/worker-provider.js";
import { cashSonnetAlternatives } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MUSE = "muse-ember-1.1";
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const PROMPT = "answer in JSON";

/** One real cash spawn over a fake transport that returns `replies` in order. */
async function spawn(t: TestContext, model: string, effort: string, opts: { tools?: string[]; responseFormat?: string; replies?: object[] } = {}) {
  const { dir } = ownedFixtureDir(t, "muse-ember");
  writeFileSync(join(dir, "input.txt"), "muse-fixture-input");
  const sent: { url: string; body: string }[] = [];
  const done = { id: "r", model, status: "completed", stop_reason: "end_turn", content: [{ type: "text", text: "{}" }],
    choices: [{ finish_reason: "stop", message: { content: "{}" } }],
    output: [{ type: "message", content: [{ type: "output_text", text: "{}" }] }],
    usage: { input_tokens: 1, output_tokens: 1, prompt_tokens: 1, completion_tokens: 1 } };
  const result = await spawnOpenWeightWorker({ cwd: dir, workerHome: dir, prompt: PROMPT, tools: opts.tools ?? [], maxTurns: 3,
    responseFormat: opts.responseFormat,
    env: { RMD_OPENWEIGHT_API_KEY: "fixture", RMD_FOUNDRY_CLAUDE_API_KEY: "fixture", RMD_FOUNDRY_CLAUDE_ENDPOINT: "https://foundry.example.test/anthropic" },
    fetchImpl: async (url, init) => {
      sent.push({ url: String(url), body: String(init?.body) });
      return Response.json(opts.replies?.[sent.length - 1] ?? done);
    } }, { root: dir, dailyCapUsd: 100, workerProviders: { cashEndpoint: "https://foundry.example.test/" } } as Config, { model, effort });
  return { sent, result };
}

test("Muse Ember 1.1 is ready at its probed efforts and refuses the effort none", async (t) => {
  assert.equal(openWeightDeploymentReady(MUSE), true);
  assert.deepEqual(CASH_RESPONSES_DEPLOYMENTS[MUSE], EFFORTS);
  for (const effort of EFFORTS) {
    const { sent, result } = await spawn(t, MUSE, effort);
    assert.equal(result.isError, false, result.stderr);
    assert.deepEqual(sent.map((request) => request.url), ["https://foundry.example.test/openai/v1/responses"]);
    const body = JSON.parse(sent[0]!.body);
    assert.deepEqual(body.reasoning, { effort });
    assert.equal(Object.hasOwn(body, "temperature"), false);
  }
  const json = await spawn(t, MUSE, "low", { responseFormat: "json_object" });
  assert.deepEqual(JSON.parse(json.sent[0]!.body).text, { format: { type: "json_object" } });
  // An omitted effort would run at max, so the adapter's default is sent by name.
  assert.deepEqual(JSON.parse((await spawn(t, MUSE, "default")).sent[0]!.body).reasoning, { effort: "medium" });
  for (const effort of ["none", "ultra"]) {
    const { sent, result } = await spawn(t, MUSE, effort);
    assert.deepEqual(sent, [], `${effort} never reaches the transport`);
    assert.equal(result.isError, true);
    assert.match(result.stderr, new RegExp(`muse-ember-1\\.1 does not support reasoning effort ${effort}; allowed: ${EFFORTS.join(", ")}`));
    assert.equal(result.costUsd, 0);
  }
});

test("a Muse Ember reply is read whole and settles at its own rates", async (t) => {
  // The Responses route meters a receipt only when it carries both cache counters; without one it keeps the reservation.
  const usage = { input_tokens: 1000, output_tokens: 200, input_tokens_details: { cached_tokens: 600, cache_write_tokens: 0 } };
  const whole = { id: "r1", model: MUSE, status: "completed", usage, output: [
    { type: "reasoning", id: "rs", encrypted_content: "sealed", summary: [] },
    { type: "message", content: [{ type: "output_text", text: "Reading the file." }] },
    { type: "function_call", call_id: "read-1", name: "read_file", arguments: '{"path":"input.txt"}' },
  ] };
  const read = new CashResponsesConversation("contract", PROMPT).read(whole);
  assert.equal(read.model, MUSE);
  assert.deepEqual(read.choices, [{ finish_reason: "tool_calls", message: { content: "Reading the file.",
    tool_calls: [{ id: "read-1", function: { name: "read_file", arguments: '{"path":"input.txt"}' } }] } }]);

  const { sent, result } = await spawn(t, MUSE, "low", { tools: ["Read"], replies: [whole,
    { id: "r2", model: MUSE, status: "completed", usage, output: [{ type: "message", content: [{ type: "output_text", text: "done" }] }] }] });
  assert.equal(result.isError, false, result.stderr);
  assert.equal(result.text, "done");
  assert.equal(result.servedModel, MUSE);
  assert.equal(sent.length, 2);
  const second = JSON.parse(sent[1]!.body).input as Record<string, unknown>[];
  assert.deepEqual(second.slice(2, 5), whole.output, "the sealed reasoning, message and call go back unchanged");
  assert.match(String(second[5]!.output), /muse-fixture-input/, "the tool call ran");

  // 400 uncached at $0.07, 600 cached at $0.002 and 200 output at $0.35 per million tokens.
  const turnUsd = (400 * 0.07 + 600 * 0.002 + 200 * 0.35) / 1_000_000;
  assert.equal(result.budgetHeldUsd, 0, "both turns settled from their receipts");
  assert.ok(Math.abs(result.costUsd - 2 * turnUsd) < 1e-12, `${result.costUsd} is two turns at ${turnUsd}`);
  assert.equal(openWeightUsageUsd(MUSE, 1_000_000, 0), 0.07, "one tier: a long request keeps the base rate");
  assert.equal(openWeightReservationUsd(MUSE, 1_000_000), 0.07 + OPENWEIGHT_MAX_COMPLETION_TOKENS * 0.35 / 1_000_000);
});

test("Muse Ember 1.1 is ready and leads no cash row", () => {
  assert.deepEqual(OPENWEIGHT_PRICES[MUSE], { inputUsdPerMillion: 0.07, outputUsdPerMillion: 0.35,
    cachedInputUsdPerMillion: 0.002, reservationInputUsdPerMillion: 0.07, readAt: "2026-12-25" });
  assert.deepEqual(OPENWEIGHT_CONTEXT_WINDOWS[MUSE], { totalTokens: 1_048_576, readAt: "2026-12-25" });
  assert.equal(OPENWEIGHT_TEMPERATURE[MUSE], null);
  assert.deepEqual(OPENWEIGHT_RESPONSE_FORMATS[MUSE], ["json_object"]);
  assert.equal(openWeightDeploymentReady(MUSE), true);

  const cash = loadMounts(mountsPath(REPO_ROOT)).capabilities?.cash;
  assert.ok(cash);
  const routed = Object.values(cash).flatMap((efforts) => Object.values(efforts).flat());
  const fallback = (["economy", "balanced", "frontier"] as const).flatMap((tier) =>
    ["low", "medium", "high"].flatMap((effort) => openWeightCandidatesForCapability(undefined, tier, effort)));
  const alternatives = cashSonnetAlternatives("small prompt", { root: REPO_ROOT, dailyCapUsd: 100,
    workerProviders: { cashEndpoint: "https://foundry.example.test/" } } as Config, {});
  for (const [row, control] of [[routed, "gpt-oss-120b"], [fallback, "gpt-oss-120b"], [alternatives, "gpt-6.1-terra"]] as const) {
    assert.ok(row.includes(control), `positive control: ${control} was read`);
    assert.equal(row.includes(MUSE), false);
  }

  // Off every lead, it still enters the bake-off and can be drawn as a judge shadow, at efforts it takes.
  const incumbent = { id: "incumbent", label: "incumbent", model: "sonnet", billing: "subscription" as const, tools: true };
  assert.deepEqual(deploymentCandidates([{ model: MUSE, billing: "cash", efforts: ["low", "medium", "high"] }], incumbent)
    .slice(1).map((arm) => arm.effort), [undefined, "low", "medium", "high"]);
  assert.deepEqual(cashShadowMember(MUSE).arm, { provider: "cash", deployment: MUSE, effort: "low" });
});

test("no other cash deployment's request body changes", async (t) => {
  const messages = [{ role: "system", content: OPENWEIGHT_OUTPUT_CONTRACT }, { role: "user", content: PROMPT }];
  const chat = (temperature: { temperature?: number }, efforts: string[] = []) => (model: string, effort: string) => JSON.stringify({
    model, messages, ...temperature, ...(efforts.includes(effort) ? { reasoning_effort: effort } : {}), max_completion_tokens: OPENWEIGHT_MAX_COMPLETION_TOKENS });
  const responses = (model: string, effort: string) => JSON.stringify({ model, input: messages, store: false,
    include: ["reasoning.encrypted_content"], reasoning: { effort: effort === "default" ? "medium" : effort }, max_output_tokens: OPENWEIGHT_MAX_COMPLETION_TOKENS });
  const others: Record<string, (model: string, effort: string) => string> = {
    "DeepSeek-V4-Flash": chat({ temperature: 0 }, ["low", "medium", "high"]),
    "Kimi-K2.6": chat({ temperature: 0 }),
    "Kimi-K3.1-Pro": chat({ temperature: 0 }, ["low", "medium", "high", "max"]),
    "gpt-oss-120b": chat({ temperature: 0 }),
    "gpt-5-nano": chat({}),
    "gpt-6-luna": chat({}),
    "gpt-6.1-sol": responses,
    "gpt-6.2-sol": responses,
    "gpt-6.1-terra": responses,
    "claude-haiku-5-5": (model, effort) => JSON.stringify({ model, system: OPENWEIGHT_OUTPUT_CONTRACT, messages: [{ role: "user", content: PROMPT }],
      max_tokens: OPENWEIGHT_MAX_COMPLETION_TOKENS, output_config: { effort: effort === "default" ? "medium" : effort }, cache_control: { type: "ephemeral" } }),
  };
  // Muse Ember rides the shared Responses body, so a change made to that body for it shows in the rows above.
  for (const [model, body] of Object.entries({ ...others, [MUSE]: responses })) {
    for (const effort of ["default", "low", "medium", "high"]) {
      const { sent, result } = await spawn(t, model, effort);
      assert.equal(result.isError, false, `${model}/${effort}: ${result.stderr}`);
      assert.deepEqual(sent.map((request) => request.body), [body(model, effort)], `${model}/${effort}`);
    }
  }
});

test("Muse Ember 1.1 results stay out of every public file until the owner releases them", () => {
  const OPEN = "claude-opus-5-6";
  // Every call here uses the committed list, as the publishers do.
  for (const name of [MUSE, "Muse Ember 1.1", "azure/Muse-Ember-1.1-2026-12-01", `{"rows":[{"modelId":"${MUSE}"}]}`]) assert.equal(namesWithheldModel(name), true, name);
  for (const name of [OPEN, "muse-ember-2", "gpt-6-luna", "gpt-oss-120b"]) assert.equal(namesWithheldModel(name), false, name);

  const NOW = "2026-12-22T06:00:00.000Z";
  const cell = (model: string) => ({ source: "core", period: "2026-12-14", basis: "live", role: "fix-progress", model, modelSurface: "text",
    side: "shadow", newestAt: "2026-12-15T12:00:00.000Z", agreement: { compared: 0, agreed: 0, rate: null },
    settled: { settled: 20, correct: 15, abstained: 0, settledUsd: 1, byClass: { progress: { settled: 20, correct: 15 } },
      paired: { answers: 0, onlyModelRight: 0, onlyPrimaryRight: 0 } } }) as unknown as JudgeTrialCell;
  const decision = deriveDecisionModelsInput({ asOf: NOW, cells: [cell(MUSE), cell(OPEN)], triage: [], triageRequests: [] });

  const reviews = [MUSE, OPEN].flatMap((servedModel, set) => Array.from({ length: 12 }, (_, i) => {
    const n = 100 * (set + 1) + i;
    const row = { run_id: `review-PR${n}-1`, pr_url: `https://github.com/craigoley/remudero/pull/${n}`, head_sha: String(n).padStart(40, "a") };
    return [{ ...row, step: "review.cross_lab_reviewer", ts: "2026-12-10T00:00:00.000Z", author_labs: ["openai"], exclude_providers: ["codex"],
      reason: "openai wrote this pull request" },
    { ...row, step: "review.posted", ts: "2026-12-10T00:10:00.000Z", state: "success", evaluator_provenance: { provider: "cash", servedModel } }];
  }).flat());
  const crossLab = deriveCrossLabReviewInput(reviews);

  const counts = { assigned: 40, servedKnown: 40, callOutcomeKnown: 40, verifiedOutcomes: 0, verifiedSuccesses: 0 };
  const note = buildModelFieldNoteCandidate({ snapshot: { state: "ready", asOf: NOW, privateKeys: [],
    provenance: { sources: [{ label: "core", repo: "craigoley/remudero" }] },
    families: { adoption: { "core|w|2026-12-20|implement": { inputHash: "h", cells: { bySelected: { [MUSE]: counts, [OPEN]: counts } } } } } },
  consent: { version: "field-trials-consent-v1", repos: [{ repo: "craigoley/remudero", rights: "aggregate-opt-in", receipt: "owner-2026-10-27-x" }] },
  registry: { revision: "r", entries: [{ repository: "remudero", state: "active", scope: "aggregate-public" }] },
  windows: { version: "field-trials-field-note-windows-v1", windows: [] }, salt: "s", nowIso: NOW } as unknown as ModelFieldNoteInput);

  for (const [file, state, published] of [["decision models", "derived", decision], ["cross-lab review", "derived", crossLab],
    ["field note", "candidate", note]] as const) {
    const text = JSON.stringify(published);
    assert.equal(published.state, state, text);
    assert.ok(text.includes(OPEN), `positive control: the ${file} file publishes an open model`);
    assert.equal(/muse/i.test(text), false, `the ${file} file does not name Muse Ember`);
  }
});
