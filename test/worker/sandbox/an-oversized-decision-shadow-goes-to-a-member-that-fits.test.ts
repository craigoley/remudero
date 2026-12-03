/**
 * W1-T15906 — a judge-shadow request too large for the drawn or named decision model goes to another member whose
 * context window and learned per-minute limit hold it. Nothing is cut, and no cap is added. Every decision request and
 * cash spawn here is a fake: no network and no paid call runs.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";

import type { Config } from "#src/lib/config.js";
import { DEFAULT_CASH_KEY_ENV } from "#src/lib/config-schema.js";
import type { askDecisionModel, DecisionAnsweredRow } from "#src/lib/decision-model.js";
import { memberMisfit, shadowJudgeCall, type JudgeShadowPoolMember, type ShadowJudgeCall } from "#src/lib/judge-shadow.js";
import { loadMounts, mountsPath, MountsError, validateMounts, type DecisionCandidate, type JudgeMount } from "#src/lib/mounts.js";
import type { SpawnWorkerArgs } from "#src/lib/worker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TABLE = parseYaml(readFileSync(mountsPath(REPO_ROOT), "utf8")) as Record<string, unknown>;
const MOUNTS = loadMounts(mountsPath(REPO_ROOT));
const DECISIONS = MOUNTS.decision_models!;
const decisionMember = (name: string): JudgeShadowPoolMember => {
  const candidate = DECISIONS[name]!;
  return { key: `decisions:${name}`, name, arm: { provider: "decisions", deployment: candidate.deployment, candidate } };
};
/** About 50,000 tokens by the openweight estimate: more than decision-1's 32,768, well inside a large cash window. */
const BIG = (i: number) => `case ${i} `.padEnd(200_000, "x");
const SMALL = (i: number) => `case ${i} `.padEnd(4_000, "x");

interface Seen { asked: Array<{ name: string; input: string }>; spawned: Array<{ model: string; prompt: string }>; rows: Array<Record<string, unknown>> }

async function run(role: ShadowJudgeCall<string>["role"], mount: JudgeMount, input: string,
  seams: { pool?: JudgeShadowPoolMember[]; alternatives?: JudgeShadowPoolMember[]; learnedLimit?: (deployment: string) => number | undefined }, seen: Seen) {
  const reply = (candidate: DecisionCandidate): DecisionAnsweredRow => ({ role, input_digest: "d", candidate: candidate.name, deployment: candidate.deployment,
    shape: candidate.shape, model_surface: "decisions", outcome: "answered", served_model: null, latency_ms: 300, reserved_usd: 0.001, settled_usd: 0.0002,
    held_usd: 0, usage: null, question_count: 1, answers: [{ name: "x", outcome: "distribution", confidence: null,
      distribution: [{ option: "low", probability: 0.9 }, { option: "high", probability: 0.1 }] }] });
  await shadowJudgeCall({ role, key: "W1-T1:abcdef1", mount, input,
    primaryArgs: { cwd: REPO_ROOT, prompt: input, tools: [] } as unknown as SpawnWorkerArgs, primary: { costUsd: 0.003 }, primaryAnswer: "low",
    parse: (text) => text.trim(), agreementKey: (v) => v,
    spawn: async (args) => { seen.spawned.push({ model: args.routingTrial?.models?.[0] ?? "?", prompt: String(args.prompt) }); return { sessionId: "s", costUsd: 0.001, numTurns: 1, text: "low", subtype: "success" } as never; },
    log: (step, fields) => seen.rows.push({ step, ...fields }),
    decisions: { config: () => ({ claudeBin: "/unused", root: "/unused", workerProviders: { cashEndpoint: "https://default.example.test",
      cashDeploymentEndpoints: { "gpt-6.1-terra": { endpoint: "https://named.example.test", keyEnv: "NAMED_KEY" } } } }) as unknown as Config,
      env: { [DEFAULT_CASH_KEY_ENV]: "fake", NAMED_KEY: "fake" }, learnedLimit: seams.learnedLimit ?? (() => undefined),
      ask: async (_config, request: Parameters<typeof askDecisionModel>[1]) => { seen.asked.push({ name: request.candidate.name, input: String(request.input) }); return reply(request.candidate); },
      ...(seams.pool === undefined ? {} : { pool: () => seams.pool! }), ...(seams.alternatives === undefined ? {} : { alternatives: () => seams.alternatives! }) } });
}
const fresh = (): Seen => ({ asked: [], spawned: [], rows: [] });
const AUTO: JudgeMount = { ...MOUNTS.fix_progress_judge!, shadow: { provider: "auto", deployment: "auto" } };
const NAMED: JudgeMount = { ...MOUNTS.risk_judge!, shadow: { provider: "decisions", deployment: "decision-1", candidate: DECISIONS["systemone-eastus2"]! } };

test("W1-T15906 criterion 1: both Microsoft decision models declare a 32,768-token context, and a bad context_tokens is refused", () => {
  assert.equal(DECISIONS["systemone-eastus2"]!.contextTokens, 32768);
  assert.equal(DECISIONS["systemone-1-1-eastus2"]!.contextTokens, 32768);
  assert.equal(DECISIONS["decisions-eastus"]!.contextTokens, undefined, "a row that declares none says nothing about its context");
  const rows = TABLE.decision_models as Record<string, Record<string, unknown>>;
  for (const bad of [0, -1, 1.5, "32k"]) {
    assert.throws(() => validateMounts({ ...TABLE, decision_models: { ...rows, "systemone-eastus2": { ...rows["systemone-eastus2"], context_tokens: bad } } }), MountsError);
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
});

test("W1-T15906 criterion 5: invariant:no-input-cap — the member that answers gets the whole request, never a cut one", async () => {
  const seen = fresh();
  const input = BIG(4);
  await run("risk-judge", NAMED, input, { alternatives: [decisionMember("decisions-eastus")] }, seen);
  assert.equal(seen.asked.length, 1);
  assert.equal(seen.asked[0]!.input.length, input.length);
  assert.equal(seen.asked[0]!.input, input);
});
