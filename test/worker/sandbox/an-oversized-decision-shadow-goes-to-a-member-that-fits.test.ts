/**
 * W1-T15906 — a judge-shadow request too large for the drawn or named decision model goes to another member whose
 * context window and learned per-minute limit hold it. Nothing is cut, and no cap is added. Every decision request and
 * cash spawn here is a fake: no network and no paid call runs.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";

import { CASH_RESPONSES_DEPLOYMENTS, CashResponsesConversation } from "#src/lib/cash-responses.js";
import type { Config } from "#src/lib/config.js";
import { DEFAULT_CASH_KEY_ENV } from "#src/lib/config-schema.js";
import type { askDecisionModel, DecisionAnsweredRow } from "#src/lib/decision-model.js";
import { memberMisfit, renderedCashPrompt, shadowJudgeCall, shadowMountsRoot, type JudgeShadowPoolMember, type ShadowJudgeCall } from "#src/lib/judge-shadow.js";
import { loadMounts, mountsPath, MountsError, validateMounts, type DecisionCandidate, type JudgeMount } from "#src/lib/mounts.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { SpawnWorkerArgs } from "#src/lib/worker.js";
import { CASH_TPM_STATE_FILE, cashFirstTurnBody, clearOpenWeightAbsence, markOpenWeightDeploymentAbsent, resetLearnedCashCapacity, openWeightEstimatedTokens, selectOpenWeightModel } from "#src/lib/worker-provider.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TABLE = parseYaml(readFileSync(mountsPath(REPO_ROOT), "utf8")) as Record<string, unknown>;
const MOUNTS = loadMounts(mountsPath(REPO_ROOT));
const ROWS = TABLE.decision_models as Record<string, Record<string, unknown>>;
/** W1-T17480: the live file no longer declares decision-1 (systemone-eastus2). These draws keep it as a fixture row of
 *  their own: a second 32,768-token SystemOne member beside decision-1-1. */
const DECISIONS = validateMounts({ ...TABLE, decision_models: { ...ROWS,
  "systemone-eastus2": { ...ROWS["systemone-1-1-eastus2"], deployment: "decision-1" } } }).decision_models!;
const LIVE = MOUNTS.decision_models!;
const decisionMember = (name: string): JudgeShadowPoolMember => {
  const candidate = DECISIONS[name]!;
  return { key: `decisions:${name}`, name, arm: { provider: "decisions", deployment: candidate.deployment, candidate } };
};
const cashMember = (deployment: string): JudgeShadowPoolMember => ({ key: `cash:${deployment}`, name: deployment, arm: { provider: "cash", deployment } });
/** DeepSeek-V4-Flash declares a 1,000,000-token window; Azure enforces its 20,000-token per-minute quota per request. */
const DEEPSEEK = "DeepSeek-V4-Flash";
const deepseekLearned = (deployment: string) => (deployment === DEEPSEEK ? 20_000 : undefined);
/** The CI judge's routine PR-diff prompt size: 11,860 tokens raw, 20,120 with the reply allowance once the worker
 *  appends its instructions — past DeepSeek's learned 20,000 tokens a minute, though the raw prompt is not. */
const CI_DIFF = (i: number) => `case ${i} `.padEnd(47_440, "x");
/** About 50,000 tokens by the openweight estimate: more than decision-1's 32,768, well inside a large cash window. */
const BIG = (i: number) => `case ${i} `.padEnd(200_000, "x");
const SMALL = (i: number) => `case ${i} `.padEnd(4_000, "x");

interface Seen { asked: Array<{ name: string; input: string }>; spawned: Array<{ model: string; prompt: string }>; rows: Array<Record<string, unknown>> }

async function run(role: ShadowJudgeCall<string>["role"], mount: JudgeMount, input: string,
  seams: { pool?: JudgeShadowPoolMember[]; alternatives?: JudgeShadowPoolMember[] | (() => JudgeShadowPoolMember[]); learnedLimit?: (deployment: string) => number | undefined;
    cwd?: string; spawn?: (args: SpawnWorkerArgs) => Record<string, unknown> | void; stateRoot?: string; env?: NodeJS.ProcessEnv }, seen: Seen) {
  const reply = (candidate: DecisionCandidate): DecisionAnsweredRow => ({ role, input_digest: "d", candidate: candidate.name, deployment: candidate.deployment,
    shape: candidate.shape, model_surface: "decisions", outcome: "answered", served_model: null, latency_ms: 300, reserved_usd: 0.001, settled_usd: 0.0002,
    held_usd: 0, usage: null, question_count: 1, answers: [{ name: "x", outcome: "distribution", confidence: null,
      distribution: [{ option: "low", probability: 0.9 }, { option: "high", probability: 0.1 }] }] });
  await shadowJudgeCall({ role, key: "W1-T1:abcdef1", mount, input,
    primaryArgs: { cwd: seams.cwd ?? REPO_ROOT, prompt: input, tools: [] } as unknown as SpawnWorkerArgs, primary: { costUsd: 0.003 }, primaryAnswer: "low",
    parse: (text) => text.trim(), agreementKey: (v) => v,
    spawn: async (args) => { const over = seams.spawn?.(args); seen.spawned.push({ model: args.routingTrial?.models?.[0] ?? "?", prompt: String(args.prompt) });
      return { sessionId: "s", costUsd: 0.001, numTurns: 1, text: "low", subtype: "success", ...over } as never; },
    log: (step, fields) => seen.rows.push({ step, ...fields }),
    decisions: { config: () => ({ claudeBin: "/unused", root: seams.stateRoot ?? "/unused", workerProviders: { cashEndpoint: "https://default.example.test",
      cashDeploymentEndpoints: { "gpt-6.1-terra": { endpoint: "https://named.example.test", keyEnv: "NAMED_KEY" } } } }) as unknown as Config,
      env: seams.env ?? { [DEFAULT_CASH_KEY_ENV]: "fake", NAMED_KEY: "fake" },
      ...(seams.stateRoot === undefined ? { learnedLimit: seams.learnedLimit ?? (() => undefined) } : {}),
      ask: async (_config, request: Parameters<typeof askDecisionModel>[1]) => { seen.asked.push({ name: request.candidate.name, input: String(request.input) }); return reply(request.candidate); },
      ...(seams.pool === undefined ? {} : { pool: () => seams.pool! }), ...(seams.alternatives === undefined ? {} : { alternatives: typeof seams.alternatives === "function" ? seams.alternatives : () => seams.alternatives as JudgeShadowPoolMember[] }) } });
}
const fresh = (): Seen => ({ asked: [], spawned: [], rows: [] });
const AUTO: JudgeMount = { ...MOUNTS.fix_progress_judge!, shadow: { provider: "auto", deployment: "auto" } };
const NAMED: JudgeMount = { ...MOUNTS.risk_judge!, shadow: { provider: "decisions", deployment: "decision-1", candidate: DECISIONS["systemone-eastus2"]! } };

test("W1-T15906 criterion 1: both Microsoft decision models declare a 32,768-token context, and a bad context_tokens is refused", () => {
  // W1-T17480: decision-1 left the live file; decision-1-1, the Microsoft model that stays, declares the same context.
  assert.equal(LIVE["systemone-eastus2"], undefined);
  assert.equal(LIVE["systemone-1-1-eastus2"]!.contextTokens, 32768);
  assert.equal(LIVE["decisions-eastus"]!.contextTokens, undefined, "a row that declares none says nothing about its context");
  for (const bad of [0, -1, 1.5, "32k"]) {
    assert.throws(() => validateMounts({ ...TABLE, decision_models: { ...ROWS, "systemone-1-1-eastus2": { ...ROWS["systemone-1-1-eastus2"], context_tokens: bad } } }), MountsError);
  }
  assert.equal(memberMisfit(decisionMember("systemone-eastus2").arm, SMALL(0), undefined), undefined, "a small request fits");
  assert.match(memberMisfit(decisionMember("systemone-eastus2").arm, BIG(0), undefined) ?? "", /holds 32768 tokens; the request needs about 50\d\d\d/);
});

test("W1-T15906 criterion 2: an auto draw that cannot hold the request asks a pool member that can, and its row names the member it answers for", async () => {
  const pool = [decisionMember("systemone-eastus2"), decisionMember("decisions-eastus")];
  const seen = fresh();
  for (let i = 0; i < 24; i += 1) await run("fix-progress", AUTO, BIG(i), { pool }, seen);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!seen.asked.some((a) => a.name === "systemone-eastus2"), "decision-1 never gets a request it cannot hold");
  assert.equal(seen.asked.length, 24, "every call is still answered");
  const rerouted = seen.rows.filter((row) => row.rerouted_from !== undefined);
  assert.ok(rerouted.length > 0 && rerouted.length < 24, "only the draws that fell on decision-1 are rerouted");
  for (const row of rerouted) {
    assert.equal(row.step, "judge_shadow.compared");
    assert.equal(row.rerouted_from, "systemone-eastus2");
    assert.equal(row.shadow_model, "decisions-eastus");
    assert.match(String(row.rerouted_reason), /holds 32768 tokens/);
  }
  // A learned per-minute limit too small for the request reroutes the same way.
  const limited = fresh();
  for (let i = 0; i < 24; i += 1) await run("fix-progress", AUTO, SMALL(i), { pool, learnedLimit: (d) => (d === "decision-1" ? 100 : undefined) }, limited);
  assert.ok(!limited.asked.some((a) => a.name === "systemone-eastus2"));
  assert.ok(limited.rows.some((row) => /learned a limit of 100 tokens per minute/.test(String(row.rerouted_reason))));
  // A cash member is held to its learned per-minute limit too, with the reply allowance: DeepSeek's 1,000,000-token
  // window holds 100 KB, but its learned 20,000 tokens a minute does not, so it is never spawned for it.
  const cash = fresh();
  for (let i = 0; i < 24; i += 1) await run("fix-progress", AUTO, `case ${i} `.padEnd(100_000, "x"), { pool: [cashMember(DEEPSEEK), decisionMember("decisions-eastus")], learnedLimit: deepseekLearned }, cash);
  assert.deepEqual(cash.spawned, [], "DeepSeek gets no request its learned limit cannot hold");
  assert.equal(cash.asked.length, 24, "every call is still answered");
  const cashRerouted = cash.rows.filter((row) => row.rerouted_from === DEEPSEEK);
  assert.ok(cashRerouted.length > 0, "the draws that fell on DeepSeek are rerouted");
  for (const row of cashRerouted) assert.match(String(row.rerouted_reason), /DeepSeek-V4-Flash holds 20000 tokens \(its learned per-minute limit\); the request needs about 33461 with its reply/);
  // Without a learned limit the same request fits DeepSeek's window and goes to it whole.
  assert.equal(memberMisfit(cashMember(DEEPSEEK).arm, "x".repeat(100_000), undefined), undefined);
});

test("W1-T15906 criterion 2: a cash member is measured on the prompt the worker renders for it, not the raw prompt", async () => {
  const args = { prompt: CI_DIFF(0), tools: [] } as unknown as SpawnWorkerArgs;
  assert.equal(openWeightEstimatedTokens(Buffer.byteLength(CI_DIFF(0), "utf8")) + 8_000, 19_860, "the raw prompt alone would pass");
  assert.equal(openWeightEstimatedTokens(Buffer.byteLength(renderedCashPrompt(args), "utf8")) + 8_000, 20_120, "the rendered prompt does not");
  assert.match(memberMisfit(cashMember(DEEPSEEK).arm, CI_DIFF(0), { learnedLimit: deepseekLearned } as never) ?? "",
    /DeepSeek-V4-Flash holds 20000 tokens \(its learned per-minute limit\); the request needs about 20120 with its reply/);
  const pool = [cashMember(DEEPSEEK), decisionMember("systemone-eastus2")];
  const seen = fresh();
  for (let i = 0; i < 24; i += 1) await run("ci-judge", AUTO, CI_DIFF(i), { pool, learnedLimit: deepseekLearned }, seen);
  assert.deepEqual(seen.spawned, [], "DeepSeek is never sent a prompt the worker would refuse");
  assert.equal(seen.asked.length, 24, "the fitting SystemOne member answers every call");
  assert.ok(seen.asked.every((a) => a.name === "systemone-eastus2"));
  const rerouted = seen.rows.filter((row) => row.rerouted_from === DEEPSEEK);
  assert.ok(rerouted.length > 0, "the draws that fell on DeepSeek are rerouted");
  assert.ok(rerouted.every((row) => row.step === "judge_shadow.compared"));
});

/** What the worker returns when the transport's 429 shows the serialized request is over the deployment's limit. */
const transportShortfall = (deployment: string, estimatedTokens: number, limitTokens: number) =>
  ({ openWeightCapacityShortfall: { reason: "capacity_shortfall", deployment, estimatedTokens, limitTokens } });

test("W1-T15906 criterion 2: a member whose own transport refuses the request for its size hands it to a pool member that holds it", async () => {
  // The shadow cannot rebuild the worker's serialized body, so a draw that looked like a fit can still be refused by
  // the transport's own sizing; that refusal goes back into the fit loop over the members not yet tried.
  const pool = [cashMember(DEEPSEEK), decisionMember("systemone-eastus2")];
  const seen = fresh();
  for (let i = 0; i < 24; i += 1) {
    await run("ci-judge", AUTO, `case ${i} `.padEnd(45_100, "x"), { pool,
      spawn: (args) => (args.routingTrial?.models?.[0] === DEEPSEEK ? transportShortfall(DEEPSEEK, 12_204, 20_000) : undefined) }, seen);
  }
  const refusedDraws = seen.spawned.filter((s) => s.model === DEEPSEEK).length;
  assert.ok(refusedDraws > 0, "some draws fall on DeepSeek and are refused by its transport");
  assert.equal(seen.asked.length, 24, "every call is answered, the refused ones by SystemOne");
  assert.equal(seen.rows.length, 24);
  assert.ok(seen.rows.every((row) => row.step === "judge_shadow.compared"));
  const rerouted = seen.rows.filter((row) => row.rerouted_from === DEEPSEEK);
  assert.equal(rerouted.length, refusedDraws);
  for (const row of rerouted) {
    assert.equal(row.shadow_model, "systemone-eastus2");
    assert.equal(row.rerouted_reason, "DeepSeek-V4-Flash needs 20204 tokens (12204 of request and a 8000-token reply allowance); its limit is 20000");
  }
});

test("W1-T15906 criterion 2: a request refused by two members in turn keeps the first draw as rerouted_from and lists the second after it", async () => {
  const pool = [cashMember("gpt-oss-120b"), cashMember(DEEPSEEK), decisionMember("systemone-eastus2")];
  const seen = fresh();
  for (let i = 0; i < 40; i += 1) {
    await run("ci-judge", AUTO, `case ${i} `.padEnd(46_358, "x"), { pool, spawn: (args) => {
      const model = args.routingTrial?.models?.[0] ?? "?";
      return transportShortfall(model, 13_158, model === DEEPSEEK ? 20_000 : 16_000);
    } }, seen);
  }
  assert.equal(seen.rows.length, 40);
  assert.ok(seen.rows.every((row) => row.step === "judge_shadow.compared" && row.shadow_model === "systemone-eastus2"), "SystemOne answers every call");
  const twice = seen.rows.filter((row) => row.rerouted_through !== undefined);
  assert.ok(twice.length > 0, "some draws were refused by both cash members");
  for (const row of twice) {
    const through = row.rerouted_through as Array<{ name: string; reason: string }>;
    assert.equal(through.length, 1);
    assert.notEqual(row.rerouted_from, through[0]!.name, "the first refusal is kept, not overwritten by the second");
    assert.match(String(row.rerouted_reason), /needs 21158 tokens \(13158 of request and a 8000-token reply allowance\)/);
    assert.match(through[0]!.reason, /needs 21158 tokens \(13158 of request and a 8000-token reply allowance\)/);
  }
});

test("W1-T15906 criterion 2: on a cold start the fit check reads the learned limits the host persisted", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15906-cold-`));
  resetLearnedCashCapacity();
  try {
    mkdirSync(join(stateRoot, "state"), { recursive: true });
    writeFileSync(join(stateRoot, "state", CASH_TPM_STATE_FILE), JSON.stringify({
      [JSON.stringify(["https://default.example.test", "decision-1"])]: { limitTokens: 100, observedAt: "2026-12-03T00:00:00.000Z", renewalSeconds: 60 } }));
    const config = () => ({ claudeBin: "/unused", root: stateRoot, workerProviders: { cashEndpoint: "https://default.example.test" } }) as unknown as Config;
    assert.match(memberMisfit(decisionMember("systemone-eastus2").arm, SMALL(0), { config, env: { [DEFAULT_CASH_KEY_ENV]: "fake" } } as never) ?? "",
      /decision-1 has learned a limit of 100 tokens per minute/, "the drawn member's own fit check reads the persisted limit");
    resetLearnedCashCapacity();
    const seen = fresh();
    for (let i = 0; i < 12; i += 1) await run("fix-progress", AUTO, SMALL(i), { pool: [decisionMember("systemone-eastus2"), decisionMember("decisions-eastus")], stateRoot }, seen);
    assert.ok(!seen.asked.some((a) => a.name === "systemone-eastus2"), "decision-1's persisted 100-token limit is read before the draw");
    assert.equal(seen.asked.length, 12);
    assert.ok(seen.rows.some((row) => /learned a limit of 100 tokens per minute/.test(String(row.rerouted_reason))));
  } finally {
    resetLearnedCashCapacity();
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("W1-T15906 criterion 3: the risk judge's named decision shadow hands a request it cannot hold to a member that can", async () => {
  const seen = fresh();
  await run("risk-judge", NAMED, BIG(1), { alternatives: [decisionMember("systemone-eastus2"), decisionMember("decisions-eastus")] }, seen);
  assert.deepEqual(seen.asked.map((a) => a.name), ["decisions-eastus"]);
  assert.equal(seen.rows.length, 1);
  assert.equal(seen.rows[0]!.rerouted_from, "systemone-eastus2");
  // A request decision-1 can hold stays with it.
  const small = fresh();
  await run("risk-judge", NAMED, SMALL(1), { alternatives: [decisionMember("decisions-eastus")] }, small);
  assert.deepEqual(small.asked.map((a) => a.name), ["systemone-eastus2"]);
  assert.equal(small.rows[0]!.rerouted_from, undefined);
});

test("W1-T15906 criterion 3: a named decision shadow hands a request no decision model holds to a ready cash deployment that can", async () => {
  const seen = fresh();
  const input = BIG(8);
  await run("risk-judge", NAMED, input, { alternatives: [decisionMember("systemone-1-1-eastus2"), cashMember(DEEPSEEK)] }, seen);
  assert.deepEqual(seen.asked, [], "no decision model that cannot hold it is asked");
  assert.equal(seen.spawned.length, 1, "the cash deployment is asked once");
  assert.equal(seen.spawned[0]!.model, DEEPSEEK);
  assert.equal(seen.spawned[0]!.prompt, input, "the whole request");
  assert.equal(seen.rows.length, 1);
  assert.equal(seen.rows[0]!.step, "judge_shadow.compared");
  assert.equal(seen.rows[0]!.rerouted_from, "systemone-eastus2");
  assert.match(String(seen.rows[0]!.rerouted_reason), /holds 32768 tokens/);
});

test("W1-T15906 criterion 3: the production risk-judge path runs from a state root with no mounts table and still reroutes", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15906-state-`));
  try {
    assert.equal(shadowMountsRoot(stateRoot, REPO_ROOT), REPO_ROOT, "a root without a mounts table falls back to the install checkout");
    assert.equal(shadowMountsRoot(REPO_ROOT, stateRoot), REPO_ROOT, "a root that holds one is read as given");
    assert.equal(shadowMountsRoot(stateRoot), REPO_ROOT, "the default install root is this checkout");
    // No alternatives seam: the real lookup reads the install checkout's decision models.
    const seen = fresh();
    await run("risk-judge", NAMED, BIG(5), { cwd: stateRoot }, seen);
    assert.equal(seen.rows.length, 1, "one row is written");
    assert.equal(seen.rows[0]!.rerouted_from, "systemone-eastus2");
    assert.ok(seen.asked.length + seen.spawned.length === 1 && !seen.asked.some((a) => a.name === "systemone-eastus2"));
    // A lookup that throws is a skipped row, never an unhandled rejection.
    const broken = fresh();
    await run("risk-judge", NAMED, BIG(6), { alternatives: () => { throw new Error("mounts table unreadable"); } }, broken);
    assert.deepEqual(broken.asked, []);
    assert.equal(broken.rows.length, 1);
    assert.equal(broken.rows[0]!.step, "judge_shadow.skipped");
    assert.match(String(broken.rows[0]!.reason), /holds 32768 tokens.*; the other members are unreadable: mounts table unreadable/);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("W1-T15906 criterion 3: a production reroute to a Responses cash deployment carries an effort the real cash selection accepts", async () => {
  // The spawn adapter runs the worker's own cash selection and request body on the args the code under test built:
  // a pinned Responses deployment at the shadow's `default` effort is refused there, and nothing would be sent.
  const stateRoot = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15906-cash-`));
  try {
    const selected: Array<{ model: string; effort: string }> = [];
    const realCashSelection = (args: SpawnWorkerArgs) => {
      const pinned = args.routingTrial?.models?.[0];
      const choice = selectOpenWeightModel(MOUNTS.capabilities, args.model, args.effort, Buffer.byteLength(String(args.prompt), "utf8"),
        { ready: () => true, ...(pinned === undefined ? {} : { bakeoffDeployment: pinned, only: [pinned] }) });
      if (CASH_RESPONSES_DEPLOYMENTS[choice.model] !== undefined) new CashResponsesConversation("contract", String(args.prompt)).body(choice.model, choice.effort, 1000, []);
      selected.push({ model: choice.model, effort: choice.effort });
    };
    const seen = fresh();
    for (let i = 0; i < 40; i += 1) await run("risk-judge", NAMED, BIG(100 + i), { cwd: stateRoot, spawn: realCashSelection }, seen);
    assert.equal(seen.rows.length, 40, "every call writes one row");
    assert.deepEqual(seen.rows.filter((row) => row.step === "judge_shadow.skipped").map((row) => row.reason), [], "no reroute is refused for its effort");
    const responses = selected.filter((s) => CASH_RESPONSES_DEPLOYMENTS[s.model] !== undefined);
    assert.ok(responses.length > 0, "the draw reaches a Responses deployment");
    for (const s of responses) assert.equal(s.effort, "low");
    assert.equal(selected.length, seen.spawned.length);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("W1-T15906 criterion 3: an alternative whose deployment answered 404 is passed over for one that can answer", async () => {
  // The key sendCashRequest marks for a decision request: the decisions surface, then "<endpoint> <shape path>".
  markOpenWeightDeploymentAbsent("gpt-6-luna", Date.now(), { surface: "decisions", route: "https://named.example.test openai/v1/decisions" });
  try {
    const seen = fresh();
    await run("risk-judge", NAMED, BIG(9), { alternatives: [decisionMember("decisions-eastus"), cashMember(DEEPSEEK)] }, seen);
    assert.deepEqual(seen.asked, [], "the absent decision model is not asked");
    assert.deepEqual(seen.spawned.map((s) => s.model), [DEEPSEEK], "the cash deployment that can answer is");
    assert.equal(seen.rows[0]!.rerouted_from, "systemone-eastus2");
    const none = fresh();
    await run("risk-judge", NAMED, BIG(10), { alternatives: [decisionMember("decisions-eastus")] }, none);
    assert.deepEqual(none.asked, []);
    assert.match(String(none.rows[0]!.reason), /no other member fits: decisions-eastus \(it answered 404 recently\)/);
  } finally {
    clearOpenWeightAbsence();
  }
});

test("W1-T15906 criterion 3: a mapped cash alternative whose key is not set is passed over, as the worker refuses it", async () => {
  const seen = fresh();
  await run("risk-judge", NAMED, `case 12 `.padEnd(150_884, "x"), { alternatives: [cashMember("gpt-6.1-terra"), cashMember(DEEPSEEK)],
    env: { [DEFAULT_CASH_KEY_ENV]: "fake" } }, seen);
  assert.deepEqual(seen.spawned.map((s) => s.model), [DEEPSEEK], "the deployment whose key resolves answers");
  assert.equal(seen.rows[0]!.rerouted_from, "systemone-eastus2");
  const none = fresh();
  await run("risk-judge", NAMED, `case 13 `.padEnd(150_884, "x"), { alternatives: [cashMember("gpt-6.1-terra")], env: { [DEFAULT_CASH_KEY_ENV]: "fake" } }, none);
  assert.deepEqual(none.spawned, []);
  assert.match(String(none.rows[0]!.reason), /no other member fits: gpt-6\.1-terra \(NAMED_KEY is not set\)/);
});

test("W1-T15906 criterion 4: when no member fits, nothing is sent and one skipped row names every member considered", async () => {
  const seen = fresh();
  await run("risk-judge", NAMED, BIG(2), { alternatives: [decisionMember("systemone-1-1-eastus2")] }, seen);
  assert.deepEqual(seen.asked, []);
  assert.deepEqual(seen.spawned, []);
  assert.equal(seen.rows.length, 1);
  assert.equal(seen.rows[0]!.step, "judge_shadow.skipped");
  assert.equal(seen.rows[0]!.refusal, "capacity");
  assert.match(String(seen.rows[0]!.reason), /no other member fits: systemone-1-1-eastus2 holds 32768 tokens/);
  const pooled = fresh();
  await run("fix-progress", AUTO, BIG(3), { pool: [decisionMember("systemone-eastus2")] }, pooled);
  assert.deepEqual(pooled.asked, []);
  assert.match(String(pooled.rows[0]!.reason), /no other member fits: no other member/);
  // Every member considered is named with its limit, a cash member's learned per-minute limit included.
  const both = fresh();
  await run("risk-judge", NAMED, `case 7 `.padEnd(200_000, "x"), { alternatives: [decisionMember("systemone-1-1-eastus2"), cashMember(DEEPSEEK)], learnedLimit: deepseekLearned }, both);
  assert.deepEqual(both.asked, []);
  assert.deepEqual(both.spawned, []);
  assert.equal(both.rows.length, 1);
  assert.match(String(both.rows[0]!.reason), /no other member fits: systemone-1-1-eastus2 holds 32768 tokens; .*; DeepSeek-V4-Flash holds 20000 tokens \(its learned per-minute limit\)/);
  // A CI-judge-sized diff that neither cash member holds once the worker renders it: nothing is sent, and the one
  // skipped row names both members with their learned limits.
  const learned = (deployment: string) => ({ [DEEPSEEK]: 20_000, "gpt-oss-120b": 16_000 } as Record<string, number>)[deployment];
  const cash = fresh();
  await run("ci-judge", AUTO, CI_DIFF(11), { pool: [cashMember(DEEPSEEK), cashMember("gpt-oss-120b")], learnedLimit: learned }, cash);
  assert.deepEqual(cash.spawned, []);
  assert.equal(cash.rows.length, 1);
  assert.equal(cash.rows[0]!.step, "judge_shadow.skipped");
  assert.match(String(cash.rows[0]!.reason), /DeepSeek-V4-Flash holds 20000 tokens/);
  assert.match(String(cash.rows[0]!.reason), /gpt-oss-120b holds 16000 tokens \(its learned per-minute limit\)/);
  // The reviewer's routine 46,358-byte CI diff: the prompt alone looks like it fits DeepSeek, but the first-turn body
  // its transport sizes does not; the fit check sizes that body, so nothing is sent.
  const diff = `case 14 `.padEnd(46_358, "x");
  const body = cashFirstTurnBody(DEEPSEEK, "default", renderedCashPrompt({ prompt: diff, tools: [] } as unknown as SpawnWorkerArgs), [], undefined);
  assert.ok(openWeightEstimatedTokens(Buffer.byteLength(diff, "utf8")) + 8_000 <= 20_000, "the raw prompt alone would pass");
  assert.ok(openWeightEstimatedTokens(Buffer.byteLength(body, "utf8")) + 8_000 > 20_000, "the serialized body does not");
  const sized = fresh();
  await run("ci-judge", AUTO, diff, { pool: [cashMember(DEEPSEEK), cashMember("gpt-oss-120b")], learnedLimit: learned }, sized);
  assert.deepEqual(sized.spawned, [], "nothing is sent when no member holds the serialized request");
  assert.equal(sized.rows.length, 1);
  assert.match(String(sized.rows[0]!.reason), new RegExp(`DeepSeek-V4-Flash holds 20000 tokens \\(its learned per-minute limit\\); the request needs about ${openWeightEstimatedTokens(Buffer.byteLength(body, "utf8")) + 8_000}`));
  assert.match(String(sized.rows[0]!.reason), /gpt-oss-120b holds 16000 tokens/);
  // No limit learned yet: each transport refuses in turn, and the one skipped row names both refusals.
  const cold = fresh();
  await run("ci-judge", AUTO, CI_DIFF(12), { pool: [cashMember(DEEPSEEK), cashMember("gpt-oss-120b")],
    spawn: (args) => { const model = args.routingTrial?.models?.[0] ?? "?"; return transportShortfall(model, 12_204, model === DEEPSEEK ? 20_000 : 16_000); } }, cold);
  assert.equal(cold.spawned.length, 2, "each member's transport is tried once");
  assert.equal(cold.rows.length, 1);
  assert.equal(cold.rows[0]!.step, "judge_shadow.skipped");
  assert.equal(cold.rows[0]!.refusal, "capacity");
  assert.match(String(cold.rows[0]!.reason), /DeepSeek-V4-Flash needs 20204 tokens \(12204 of request and a 8000-token reply allowance\); its limit is 20000/);
  assert.match(String(cold.rows[0]!.reason), /gpt-oss-120b needs 20204 tokens \(12204 of request and a 8000-token reply allowance\); its limit is 16000/);
});

test("W1-T15906 criterion 5: invariant:no-input-cap — the member that answers gets the whole request, never a cut one", async () => {
  const seen = fresh();
  const input = BIG(4);
  await run("risk-judge", NAMED, input, { alternatives: [decisionMember("decisions-eastus")] }, seen);
  assert.equal(seen.asked.length, 1);
  assert.equal(seen.asked[0]!.input.length, input.length);
  assert.equal(seen.asked[0]!.input, input);
});
