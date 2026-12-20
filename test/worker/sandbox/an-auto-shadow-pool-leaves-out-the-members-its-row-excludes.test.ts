/**
 * W1-T15904 — a `shadow: auto` row may name pool members it never draws (`shadow_exclude`). The repo's fix-progress row
 * left decision-1 (systemone-eastus2) out of its pool (Craig, 2026-12-03); every other role's pool kept it. W1-T17480 took
 * decision-1 out of the repo's config, so the draws below exclude it from a fixture row of their own.
 * Every decision request and cash spawn here is a fake: no network and no paid call runs.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";

import type { Config } from "#src/lib/config.js";
import type { askDecisionModel, DecisionAnsweredRow } from "#src/lib/decision-model.js";
import { shadowJudgeCall, withoutExcludedMembers, type JudgeShadowPoolMember, type ShadowJudgeCall } from "#src/lib/judge-shadow.js";
import { loadMounts, mountsPath, MountsError, validateMounts, type DecisionCandidate, type JudgeMount } from "#src/lib/mounts.js";
import type { SpawnWorkerArgs } from "#src/lib/worker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TABLE = parseYaml(readFileSync(mountsPath(REPO_ROOT), "utf8")) as Record<string, unknown>;
const MOUNTS = loadMounts(mountsPath(REPO_ROOT));
const LIVE_ROWS = TABLE.decision_models as Record<string, Record<string, unknown>>;
/** W1-T17480: the live file no longer declares decision-1; this fixture table adds it back as a member to exclude. */
const DECISIONS = validateMounts({ ...TABLE, decision_models: { ...LIVE_ROWS,
  "systemone-eastus2": { ...LIVE_ROWS["systemone-1-1-eastus2"], deployment: "decision-1" } } }).decision_models!;
const ROW = { model: "haiku", effort: "low", max_turns: 400, context_budget: 60000 };
const decisionMember = (name: string): JudgeShadowPoolMember => {
  const candidate = DECISIONS[name]!;
  return { key: `decisions:${name}`, name, arm: { provider: "decisions", deployment: candidate.deployment, candidate } };
};
const cashMember = (deployment: string): JudgeShadowPoolMember => ({ key: `cash:${deployment}`, name: deployment, arm: { provider: "cash", deployment } });

/** One fix-progress shadow call over `pool`, every input; returns which members were asked. */
async function draws(mount: JudgeMount, pool: JudgeShadowPoolMember[], inputs: readonly string[]) {
  const asked: string[] = [];
  const spawned: string[] = [];
  for (const input of inputs) {
    const reply = (candidate: DecisionCandidate): DecisionAnsweredRow => ({ role: "fix-progress", input_digest: "d", candidate: candidate.name,
      deployment: candidate.deployment, shape: candidate.shape, model_surface: "decisions", outcome: "answered", served_model: null, latency_ms: 300,
      reserved_usd: 0.001, settled_usd: 0.0002, held_usd: 0, usage: null, question_count: 1, answers: [{ name: "fix_progress", outcome: "distribution",
        confidence: null, distribution: [{ option: "continue", probability: 0.7 }, { option: "change-approach", probability: 0.1 },
          { option: "escalate", probability: 0.1 }, { option: "harness", probability: 0.1 }] }] });
    const call: ShadowJudgeCall<string> = { role: "fix-progress", key: "PR1@abcdef1", mount, input,
      primaryArgs: { cwd: REPO_ROOT, prompt: input, tools: [] } as unknown as SpawnWorkerArgs, primary: { costUsd: 0.003 }, primaryAnswer: "continue",
      parse: (text) => text.trim(), agreementKey: (v) => v,
      spawn: async (args) => { spawned.push(args.routingTrial?.models?.[0] ?? "?"); return { sessionId: "s", costUsd: 0.0001, numTurns: 1, text: "continue", subtype: "success" } as never; },
      log: () => undefined,
      decisions: { config: () => ({ claudeBin: "/unused", root: "/unused" }) as Config, env: {}, learnedLimit: () => undefined,
        ask: async (_config, request: Parameters<typeof askDecisionModel>[1]) => { asked.push(request.candidate.name); return reply(request.candidate); },
        pool: () => pool } };
    await shadowJudgeCall(call);
  }
  return { asked, spawned };
}

const INPUTS = Array.from({ length: 60 }, (_, i) => `fix-progress case ${i}`);

test("W1-T15904 criterion 1: the repo's fix-progress row excludes decision-1 from its pool, and no other auto row excludes anything", () => {
  const arm = MOUNTS.fix_progress_judge!.shadow;
  assert.equal(arm?.provider, "auto");
  // W1-T17480: decision-1 left the config, so no pool can draw it and the row's exclusion went with it.
  assert.ok(!Object.values(MOUNTS.decision_models ?? {}).some((c) => c.deployment === "decision-1"), "no member deploys decision-1");
  assert.equal(arm?.provider === "auto" ? arm.exclude : undefined, undefined);
  for (const row of [MOUNTS.ci_judge, MOUNTS.verify_human_judge, MOUNTS.risk_judge]) {
    assert.equal(row?.shadow?.provider === "auto" ? row.shadow.exclude : undefined, undefined);
  }
  for (const arm of Object.values(MOUNTS.judge_shadows ?? {})) assert.equal(arm?.provider === "auto" ? arm.exclude : undefined, undefined);
});

test("W1-T15904 criterion 2: an excluding auto arm never draws the excluded member and still draws every other member", async () => {
  const pool = [decisionMember("systemone-eastus2"), decisionMember("decisions-eastus"), cashMember("gpt-oss-120b")];
  const mount: JudgeMount = { ...MOUNTS.fix_progress_judge!, shadow: { provider: "auto", deployment: "auto", exclude: ["systemone-eastus2"] } };
  const { asked, spawned } = await draws(mount, pool, INPUTS);
  assert.ok(!asked.includes("systemone-eastus2"), "decision-1 is never asked");
  assert.ok(asked.includes("decisions-eastus") && spawned.includes("gpt-oss-120b"), "the other members are still drawn");
  assert.equal(asked.length + spawned.length, INPUTS.length, "every call still asks one member");
  // The same pool without the exclusion draws decision-1 too: the exclusion is load-bearing.
  const open = await draws({ ...mount, shadow: { provider: "auto", deployment: "auto" } }, pool, INPUTS);
  assert.ok(open.asked.includes("systemone-eastus2"));
});

test("W1-T15904 criterion 3: a pool holding only excluded members asks the row's fallback, as an empty pool does", async () => {
  const mount: JudgeMount = { ...MOUNTS.fix_progress_judge!,
    shadow: { provider: "auto", deployment: "auto", exclude: ["systemone-eastus2"], fallback: { provider: "cash", deployment: "DeepSeek-V4-Flash" } } };
  const { asked, spawned } = await draws(mount, [decisionMember("systemone-eastus2")], INPUTS.slice(0, 3));
  assert.deepEqual(asked, []);
  assert.deepEqual(spawned, ["DeepSeek-V4-Flash", "DeepSeek-V4-Flash", "DeepSeek-V4-Flash"]);
});

test("W1-T15904 criterion 4: invariant:exclusion-is-per-role — another arm, or an auto arm with no exclusion, keeps the pool whole", () => {
  const pool = [decisionMember("systemone-eastus2"), decisionMember("decisions-eastus")];
  assert.deepEqual(withoutExcludedMembers(pool, { provider: "auto", deployment: "auto" }).map((m) => m.name), ["systemone-eastus2", "decisions-eastus"]);
  assert.deepEqual(withoutExcludedMembers(pool, { provider: "cash", deployment: "gpt-oss-120b" }).map((m) => m.name), ["systemone-eastus2", "decisions-eastus"]);
  assert.deepEqual(withoutExcludedMembers(pool, undefined).map((m) => m.name), ["systemone-eastus2", "decisions-eastus"]);
  assert.deepEqual(withoutExcludedMembers(pool, { provider: "auto", deployment: "auto", exclude: ["systemone-eastus2"] }).map((m) => m.name), ["decisions-eastus"]);
});

test("W1-T15904 criterion 5: shadow_exclude is refused beside a named shadow, and when it is empty or names no valid id", () => {
  const load = (row: Record<string, unknown>) => validateMounts({ ...TABLE, fix_progress_judge: { ...ROW, ...row } });
  assert.throws(() => load({ shadow: "systemone-eastus2", shadow_exclude: ["decisions-eastus"] }), (e) => e instanceof MountsError && /read only beside 'shadow: auto'/.test(e.message));
  assert.throws(() => load({ shadow_exclude: ["decisions-eastus"] }), MountsError);
  assert.throws(() => load({ shadow: "auto", shadow_exclude: [] }), MountsError);
  assert.throws(() => load({ shadow: "auto", shadow_exclude: "systemone-eastus2" }), MountsError);
  assert.throws(() => load({ shadow: "auto", shadow_exclude: ["bad id!"] }), MountsError);
  const ok = load({ shadow: "auto", shadow_exclude: ["systemone-eastus2", "systemone-eastus2"] }).fix_progress_judge!.shadow;
  assert.deepEqual(ok?.provider === "auto" ? ok.exclude : undefined, ["systemone-eastus2"], "a repeated name is kept once");
});
