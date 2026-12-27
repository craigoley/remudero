import assert from "node:assert/strict";
import { test } from "node:test";
import { collectWorkerResult, type ProviderExchangeBindingV1, type WorkerResult } from "#src/lib/worker.js";
import { workerExecutionEvidence } from "#src/lib/worker-execution-evidence.js";

const binding: ProviderExchangeBindingV1 = { runId: "run-1", canaryAttemptId: "canary-1", workerSpawnAttemptId: "spawn-1" };
const assistant = (model: string, extra: Record<string, unknown> = {}) => ({ type: "assistant", message: { model, content: [] }, ...extra });
const terminal = { type: "result", subtype: "success", is_error: false, result: "{}", session_id: "offline",
  total_cost_usd: 0, num_turns: 1, usage: { input_tokens: 0, output_tokens: 0,
    cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: {} };
async function* scripted(messages: unknown[]) { for (const message of messages) yield message; }
async function collect(messages: unknown[]) {
  return collectWorkerResult(scripted(messages), { childEnvKeys: [], providerExchangeBinding: binding });
}

test("W1-T11597: only a provider-originated assistant message with a real non-synthetic model, or an allowlisted provider response error actually received, seals provider-exchange evidence", async () => {
  const positive = await collect([assistant("claude-real"), terminal]);
  const receipt = positive.providerExchange;
  assert.deepEqual(receipt, { version: "canary-provider-exchange-v1", ...binding,
    outcome: "assistant-model", model: "claude-real" });
  const padded = await collect([assistant(" claude-real "), terminal]);
  assert.equal(padded.servedModel, " claude-real ");
  assert.equal(padded.providerExchange?.model, "claude-real");
  const providerError = await collect([assistant("<synthetic>", { error: "rate_limit" }), terminal]);
  assert.equal(providerError.providerExchange?.error, "rate_limit");
  // The reducer receives only scripted in-memory messages; no provider client or transport is constructed here.
});

test("W1-T11597 criterion 2: excluded signals including cloud_credential_error and unknown issue no provider exchange evidence in test/routing/model-canary-provider-exchange-provenance.test.ts", async () => {
  const excluded: unknown[][] = [
    [assistant("<synthetic>", { error: "cloud_credential_error" }), terminal],
    [assistant("<synthetic>", { error: "unknown" }), terminal],
    [assistant("claude-real", { error: "cloud_credential_error" }), terminal],
    [assistant("claude-real", { error: "unknown" }), terminal],
    [assistant("<synthetic>", { isApiErrorMessage: true }), terminal],
    [{ type: "assistant", message: { content: [] }, isApiErrorMessage: true }, terminal],
    [assistant("<synthetic>"), terminal],
    [assistant("  <synthetic>  "), terminal],
    [],
    [terminal],
    [{ type: "system", subtype: "query_start" }],
    [{ type: "system", subtype: "query_start" }, terminal],
    [{ type: "system", subtype: "init" }, terminal],
  ];
  for (const messages of excluded) assert.equal((await collect(messages)).providerExchange, undefined);
  for (const failure of ["aborted", "timed out", "local spawn failed", "tool failed"]) {
    async function* interrupted() { throw new Error(failure); }
    await assert.rejects(collectWorkerResult(interrupted(), { childEnvKeys: [], providerExchangeBinding: binding }));
  }
  async function* assistantThenAbort() { yield assistant("claude-real"); throw new Error("aborted before terminal result"); }
  await assert.rejects(collectWorkerResult(assistantThenAbort(), { childEnvKeys: [], providerExchangeBinding: binding }));
  // Abort, timeout, local spawn/tool failure, bare api-error flag, empty/query-start-only and ambiguous streams are absent.
});

test("W1-T11597 criterion 3: workerExecutionEvidence providerInvoked contract is unchanged in test/routing/model-canary-provider-exchange-provenance.test.ts", () => {
  const ordinary = { provider: "claude", servedModel: "claude-real", servedModelReason: undefined,
    workerDurationMs: 0, workerFirstTextMs: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    tokenUsageState: "observed", notStarted: undefined } as unknown as WorkerResult;
  const evidence = workerExecutionEvidence("spawn-1", ordinary);
  assert.deepEqual(evidence.providerInvoked, { state: "unavailable", reason: "provider-invocation-not-individually-observed" });
  const abandoned = workerExecutionEvidence("spawn-abandoned", { ...ordinary, notStarted: "admission-abandoned" });
  assert.deepEqual(abandoned.providerInvoked, { state: "observed", value: false });
  assert.deepEqual(binding, { runId: "run-1", canaryAttemptId: "canary-1", workerSpawnAttemptId: "spawn-1" });
});

test("W1-T11597 criterion 4: sealed evidence binds run canary attempt and worker spawn attempt in test/routing/model-canary-provider-exchange-provenance.test.ts", async () => {
  const result = await collect([assistant("claude-real"), terminal]);
  const token = result.providerExchange;
  assert.ok(token);
  assert.deepEqual(token, { version: "canary-provider-exchange-v1", ...binding,
    outcome: "assistant-model", model: "claude-real" });
});

test("W1-T11597 criterion 5: offline provider exchange controls use zero transport and zero spend in test/routing/model-canary-provider-exchange-provenance.test.ts", async () => {
  const observed = await collect([assistant("claude-offline-model"), terminal]);
  assert.equal(observed.providerExchange?.model, "claude-offline-model");
  assert.equal(observed.sdkReportedUsageRatedUsd, 0);
  // This path consumes an in-memory script and does not construct a provider transport or billing client.
});
