import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDigest, renderDigest, summarize } from "#src/lib/digest.js";
import { collectWorkerResult, workerLedgerFields } from "#src/lib/worker.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const since = "2026-12-01T00:00:00.000Z";
const ts = "2026-12-01T01:00:00.000Z";

async function worker(runId: string, model: string, stop?: string, category?: string | null) {
  async function* messages() {
    yield { type: "assistant", message: { model, content: [] } };
    if (category !== undefined) yield {
      type: "system", subtype: "model_refusal_no_fallback", original_model: model, api_refusal_category: category,
    };
    yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: runId,
      num_turns: 1, total_cost_usd: 0.01, ...(stop === undefined ? {} : { stop_reason: stop }) };
  }
  const result = await collectWorkerResult(messages(), { childEnvKeys: [], model: "requested-alias", effort: "high" });
  // spawnWorker supplies the provider when wrapping the collected Claude result.
  return { ts, run_id: runId, step: "implement.done", ...workerLedgerFields({ ...result, provider: "claude" }) };
}

test("W1-T5442: the digest splits early stops and safeguard refusals by served model", async (t) => {
  const opus = await worker("R1", "claude-opus", "end_turn", "cyber");
  const sonnet = await worker("R2", "claude-sonnet", "tool_use", "bio");
  const cash = { ...await worker("R3", "claude-opus", "refusal", null), provider: "cash" };
  const healthy = await worker("R4", "claude-opus", "end_turn");
  const fixture = writeLedger([
    opus, cash, healthy,
    { ts, run_id: "R1", step: "verdict", verdict: "no_pr" },
    { ts, run_id: "R2", step: "verdict", verdict: "no_pr" },
    { ts, run_id: "R3", step: "fallback_push.cause", cause: "undetermined" },
    { ts, run_id: "R3", step: "pr.opened", pr_url: "https://example.com/pull/1" },
    { ts, run_id: "R4", step: "verdict", verdict: "merged" },
  ], { scope: t, rotations: [
    { at: "2026-12-01T02:00:00.000Z", rows: [opus, { ts, run_id: "R1", step: "run.start", task_class: "src" }] },
    { at: "2026-12-01T03:00:00.000Z", gz: true, rows: [sonnet,
      ...["R2", "R3", "R4"].map((run_id) => ({ ts, run_id, step: "run.start", task_class: "src" }))] },
  ] });
  const text = buildDigest(fixture.path, since);
  assert.match(text, /worker stops by run: R1 \[provider=claude, served model=claude-opus\]: early stops 100.0% \(1\/1 known, 0 unknown\); safeguard refusals cyber=1/);
  assert.match(text, /R2 \[provider=claude, served model=claude-sonnet\]: early stops 0.0% \(0\/1 known, 0 unknown\); safeguard refusals bio=1/);
  assert.match(text, /R3 \[provider=cash, served model=claude-opus\]: early stops 100.0%.*safeguard refusals unknown=1/);
  assert.match(text, /worker stops by class: src \[provider=cash, served model=claude-opus\]/);
  assert.match(text, /src \[provider=claude, served model=claude-opus\]: early stops 50.0% \(1\/2 known, 0 unknown\); safeguard refusals cyber=1 \(1 unknown\/2 workers\)/);
  assert.equal(text.includes("requested-alias"), false);
});

test("W1-T5442: a row that predates the capture fields counts as unknown, not zero", async () => {
  const old = await worker("old", "claude-opus");
  assert.equal(Object.hasOwn(old, "final_stop_reason"), false);
  assert.equal(Object.hasOwn(old, "safeguard_refusal_category"), false);
  const lines = [old, { ts, run_id: "old", step: "verdict", verdict: "no_pr" }];
  const summary = summarize(lines, since);
  const grain = summary.workerStops!.byRun.old[JSON.stringify(["claude", "claude-opus"])];
  assert.deepEqual(grain, { workers: 1, earlyStops: 0, stopKnown: 0, stopUnknown: 1,
    refusals: Object.create(null), refusalUnknown: 1 });
  assert.match(renderDigest(summary), /early stops UNKNOWN \(0\/0 known, 1 unknown\); safeguard refusals UNKNOWN \(1 unknown\/1 workers\)/);
  const mixed = summarize([...lines, await worker("old", "claude-opus", "tool_use", "cyber")], since);
  assert.match(renderDigest(mixed), /early stops 0.0% \(0\/1 known, 1 unknown\); safeguard refusals cyber=1 \(1 unknown\/2 workers\)/);
});

test("worker stop coverage excludes restatements and leaves unobserved outcomes unknown", async () => {
  const result = await worker("pending", "claude-opus", "end_turn");
  const lines = [result,
    { ts, run_id: "pending", step: "fallback_push.cause" },
    { ts, run_id: "pending", step: "verdict", model: "requested-alias", effort: "high" },
  ];
  const totals = summarize(lines, since).workerStops!;
  assert.equal(totals.byRun.pending[JSON.stringify(["claude", "claude-opus"])].workers, 1);
  assert.equal(totals.byRun.pending[JSON.stringify(["claude", "claude-opus"])].stopUnknown, 1);
  const missingOutcome = summarize([result, { ts, run_id: "pending", step: "fallback_push.cause" }], since);
  assert.match(renderDigest(missingOutcome), /early stops UNKNOWN/);
  const noIdentity = { ...result, served_model: null, provider: undefined };
  assert.ok(summarize([noIdentity], since).workerStops!.byClass.unknown[JSON.stringify(["unknown", "unknown"])]);
  assert.equal(summarize([], since).workerStops, undefined);
  assert.equal(summarize([{ ...result, ts: "2026-11-01" }], since).workerStops, undefined);
});
