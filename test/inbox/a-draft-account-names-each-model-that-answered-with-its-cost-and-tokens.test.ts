/**
 * 2026-12-09: each inbox.draft_account row splits its attempts, cost and tokens by the model that ran them. The beat's
 * cost per proposal rose while redrafts fell, and the account could not say whether a pricier model mix or more tokens
 * per attempt was the cause, because it carried neither the model nor the tokens.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { inboxDraftExampleFragmentYaml, runDraftRung, type Proposal } from "#src/lib/inbox.js";
import { draftAccountRow, draftFallthrough, draftModelKey, finalizeDraftAttempt, observeDraftFallback, type DraftAccounts } from "#src/lib/draft-account.js";
import type { WorkerResult } from "#src/lib/worker.js";

const BASE = inboxDraftExampleFragmentYaml();
const UNFIXABLE = BASE.replace("type: implement", "type: manual");
const proposal: Proposal = { id: "P7", summary: "tighten the guard", evidenceAnchors: [] };
const answer = (fragment: string) => `=== FRAGMENT START ===\n${fragment}\n=== FRAGMENT END ===\nSTAMP: tighten the guard`;

function worker(text: string, costUsd: number, model: string, tokens = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }): WorkerResult {
  return { sessionId: "fixture", costUsd, numTurns: 1, text, blocks: [], stderr: "", subtype: "success", isError: false,
    apiError: false, permissionDenials: [], childEnvKeys: [], model, routedModel: model, effort: "default",
    tokens, modelUsage: {}, compactionEvents: [], qualitySuspect: false };
}

test("a redrafted proposal's account splits attempts, cost and tokens by the model that answered each", async () => {
  const events: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const answers = [
    worker(answer(UNFIXABLE), 0.25, "gpt-6-luna", { input: 1000, output: 200, cacheRead: 5000, cacheCreation: 0 }),
    worker(answer(BASE), 0.75, "claude-test-large", { input: 3000, output: 400, cacheRead: 0, cacheCreation: 600 }),
  ];
  let spawns = 0;
  await runDraftRung([proposal], "- id: W1-T1\n", { spawn: async () => answers[spawns++], log: (step, extra) => events.push({ step, extra }) },
    "run-model-mix");
  const account = events.find((e) => e.step === "inbox.draft_account")?.extra;
  assert.equal(account?.attempts, 2);
  assert.equal(account?.cost_usd, 1);
  assert.equal(account?.tokens, 10200, "input, output, cache reads and cache writes of both attempts");
  assert.deepEqual(account?.model_attempts, { "gpt-6-luna": 1, "claude-test-large": 1 });
  assert.deepEqual(account?.model_cost_usd, { "gpt-6-luna": 0.25, "claude-test-large": 0.75 });
  assert.deepEqual(account?.model_tokens, { "gpt-6-luna": 6200, "claude-test-large": 4000 });
});

test("a rung that fell through keeps its cost and tokens on its own model, and the attempt goes to the model that answered", () => {
  const accounts: DraftAccounts = new Map();
  const fallthrough = draftFallthrough();
  observeDraftFallback(fallthrough, { ...worker("no markers", 0.2, "", { input: 700, output: 30, cacheRead: 0, cacheCreation: 0 }),
    model: null, routedModel: null, provider: "cash" }, "gpt-oss-120b");
  finalizeDraftAttempt(accounts, "P1", 1, fallthrough, { ...worker("answer", 0.3, "gpt-oss-20b"), provider: "cash" });
  const row = draftAccountRow(accounts.get("P1"), "P1", "k", { ok: true });
  assert.equal(row?.attempts, 1, "a fall-through inside one spawn is one attempt");
  assert.deepEqual(row?.model_attempts, { "gpt-oss-120b": 0, "gpt-oss-20b": 1 });
  assert.deepEqual(row?.model_cost_usd, { "gpt-oss-120b": 0.2, "gpt-oss-20b": 0.3 });
  assert.deepEqual(row?.model_tokens, { "gpt-oss-120b": 730, "gpt-oss-20b": 0 });

  // A spawn whose last rung fell through and whose answer ran no request: the attempt is the last rung's.
  const refusedAfterRung = draftFallthrough();
  observeDraftFallback(refusedAfterRung, { ...worker("no markers", 0.2, "gpt-oss-120b"), provider: "cash" });
  finalizeDraftAttempt(accounts, "P2", 1, refusedAfterRung, { ...worker("", 0, ""), provider: "cash", requestEfforts: [] });
  assert.deepEqual(draftAccountRow(accounts.get("P2"), "P2", "k", { ok: false })?.model_attempts, { "gpt-oss-120b": 1 });
});

test("a model key keeps only the characters the beat parses", () => {
  assert.equal(draftModelKey({ ...worker("", 0, "openai/gpt-6.2:latest \"x\""), servedModel: null }), "openai/gpt-6.2_latest__x_");
  assert.equal(draftModelKey({ ...worker("", 0, "a"), servedModel: "claude-served" }), "claude-served", "the served model comes first");
  assert.equal(draftModelKey({ ...worker("", 0, ""), model: null, routedModel: null, provider: undefined }), "unknown");
});
