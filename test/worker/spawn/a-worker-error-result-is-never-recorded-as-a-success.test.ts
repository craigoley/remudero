import assert from "node:assert/strict";
import { test } from "node:test";
import { collectWorkerResult, workerLedgerFields } from "#src/lib/worker.js";

const EXPIRED = "Failed to authenticate: OAuth session expired and could not be refreshed";

/** The Mac agent's recorded shape: a "success" envelope with no model and 0 tokens, then the SDK's error throw. */
async function* expiredStream(): AsyncGenerator<unknown> {
  yield {
    type: "result", subtype: "success", is_error: true, result: EXPIRED, session_id: "s-expired", total_cost_usd: 0, num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: {},
  };
  throw new Error(`Claude Code returned an error result: ${EXPIRED}`);
}

async function* servedStream(): AsyncGenerator<unknown> {
  yield { type: "assistant", message: { model: "claude-sonnet-5-5", content: [{ type: "text", text: "REVIEW_VERDICT 1: PASS" }] } };
  yield {
    type: "result", subtype: "success", is_error: false, result: "REVIEW_VERDICT 1: PASS", session_id: "s-ok", total_cost_usd: 0.42,
    num_turns: 3, usage: { input_tokens: 18, output_tokens: 3_360, cache_read_input_tokens: 237_764, cache_creation_input_tokens: 39_892 },
    modelUsage: {},
  };
}

test("W1-T15943 criterion 1: an error result is written as a failure with its error text", async () => {
  const r = await collectWorkerResult(expiredStream(), { childEnvKeys: [] });
  assert.notEqual(r.subtype, "success");
  assert.equal(r.subtype, "error_during_execution");
  assert.equal(r.isError, true);
  assert.match(r.text, /OAuth session expired/);
  assert.match(r.stderr, /OAuth session expired/, "the swallowed throw's message is kept");
  const row = workerLedgerFields(r) as Record<string, unknown>;
  assert.equal(row.verdict, "error_during_execution");
  assert.equal(r.outputRetention?.originalSubtype, "success", "the envelope's own word is still on record");

  // An is_error envelope with no throw at all is the same failure.
  async function* noThrow(): AsyncGenerator<unknown> {
    yield { type: "result", subtype: "success", is_error: true, result: EXPIRED, session_id: "s2", total_cost_usd: 0, num_turns: 0 };
  }
  assert.equal((await collectWorkerResult(noThrow(), { childEnvKeys: [] })).subtype, "error_during_execution");

  // The SDK's error-result throw marks it even when the envelope it followed said is_error false.
  async function* throwOnly(): AsyncGenerator<unknown> {
    yield { type: "result", subtype: "success", is_error: false, result: "", session_id: "s3", total_cost_usd: 0, num_turns: 0 };
    throw new Error(`Claude Code returned an error result: ${EXPIRED}`);
  }
  assert.equal((await collectWorkerResult(throwOnly(), { childEnvKeys: [] })).subtype, "error_during_execution");

  // A usage refusal is an error result too: its subtype is non-success, its verdict still names the refusal.
  async function* refused(): AsyncGenerator<unknown> {
    yield { type: "result", subtype: "success", is_error: false, result: "", session_id: "s4", total_cost_usd: 0, num_turns: 0 };
    throw new Error("Claude Code returned an error result: You've hit your session limit · resets 11:50am (UTC)");
  }
  const q = await collectWorkerResult(refused(), { childEnvKeys: [] });
  assert.equal(q.subtype, "error_during_execution");
  assert.equal((workerLedgerFields(q) as Record<string, unknown>).verdict, "usage_refused");
});

test("W1-T15943 criterion 2: a successful result still writes success with its model and tokens", async () => {
  const r = await collectWorkerResult(servedStream(), { childEnvKeys: [] });
  assert.equal(r.subtype, "success");
  assert.equal(r.isError, false);
  assert.equal(r.servedModel, "claude-sonnet-5-5");
  assert.deepEqual(r.tokens, { input: 18, output: 3_360, cacheRead: 237_764, cacheCreation: 39_892 });
  assert.equal((workerLedgerFields(r) as Record<string, unknown>).verdict, "success");

  // A process signal after a clean envelope is not an error result: the envelope's subtype stands.
  async function* thenSignal(): AsyncGenerator<unknown> {
    yield* servedStream();
    throw Object.assign(new Error("Claude Code process terminated by signal SIGTERM"), { signal: "SIGTERM" });
  }
  assert.equal((await collectWorkerResult(thenSignal(), { childEnvKeys: [] })).subtype, "success");
});
