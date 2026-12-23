/**
 * W1-T18003: each worker call wrote its full execution evidence twice, on its `worker.attempt` row and on the row that
 * reports its result. A ledger rotation keeps result rows in the live file, so the second copy held 2.3 of 14 MB there.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
// @ts-expect-error -- plain .mjs script with no declaration file
import { censusWorkerMcpExposure } from "#scripts/worker-mcp-exposure-census.mjs";
import { benchmarkNonDispatchSpawn } from "#src/lib/benchmark-run.js";
import { reviewWithheldLadder } from "#src/lib/sweep.js";
import { collectWorkerResult, workerLedgerFields, type SpawnWorkerArgs, type spawnWorker, type WorkerResult,
  type WorkerSelectionAssignment } from "#src/lib/worker.js";
import { workerExecutionEvidence } from "#src/lib/worker-execution-evidence.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const ATTEMPT = "attempt-1", CONNECTOR_TOOL = "mcp__claude_ai_Claude_Docs__delete";
const assignment = (eligible: readonly string[]) => ({ version: 1, id: "assignment-1", phase: "pre-execution",
  requested: { model: "requested", effort: "medium", maxTurns: 2 }, selected: { provider: "claude", model: "opus", effort: "medium" },
  routing: { mode: "auction", policy: { preference: "automatic", reservePercent: 5, provenance: "default" },
    decision: { considered: ["claude", "codex"].map(provider => ({ provider, eligible: eligible.includes(provider) })) } },
  candidates: [] }) as unknown as WorkerSelectionAssignment;

/** One reviewer call as the fleet makes it: the attempt row the shared spawn wrapper writes, and the result it returns. */
async function call(t: TestContext, eligible: readonly string[] = ["claude", "codex"]): Promise<{ result: WorkerResult; attempt: Row }> {
  const selected = assignment(eligible);
  const { dir } = writeLedger([], { scope: t });
  const root = join(dir, "root");
  const raw = (async (args: SpawnWorkerArgs) => {
    args.onSelectionAssignment?.(selected);
    const result = await collectWorkerResult((async function* () {
      yield { type: "system", subtype: "init", mcp_servers: [], tools: ["Read", CONNECTOR_TOOL], plugins: [], skills: [], agents: [], plugin_errors: [] };
      yield { type: "result", subtype: "success", is_error: false, result: "ok", total_cost_usd: 0.5,
        usage: { input_tokens: 4, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
    })(), { childEnvKeys: [], model: "opus", effort: "medium" });
    Object.assign(result, { provider: "claude", routedModel: "opus", mcpBoundary: "strict", selectionAssignmentId: selected.id });
    result.executionEvidence = workerExecutionEvidence(ATTEMPT, result, selected);
    return result;
  }) as typeof spawnWorker;
  const result = await benchmarkNonDispatchSpawn("review", raw)({ cwd: dir, permissionMode: "bypassPermissions",
    settingsFile: "settings.json", prompt: "p", config: { root } } as unknown as SpawnWorkerArgs);
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line) as Row);
  const attempts = rows.filter(row => row.step === "worker.attempt");
  assert.equal(attempts.length, 1, "one call writes one attempt row");
  return { result, attempt: attempts[0]! };
}

test("W1-T18003 criterion 1: a result row names its attempt, and the attempt row holds the full evidence once", async t => {
  const { result, attempt } = await call(t);
  const row: Row = workerLedgerFields(result);
  assert.equal(row.execution_attempt_id, ATTEMPT);
  assert.equal((attempt.execution_evidence as Row).attemptId, row.execution_attempt_id, "the id joins the two rows");
  assert.deepEqual(attempt.execution_evidence, JSON.parse(JSON.stringify(result.executionEvidence)));
  for (const field of ["execution_evidence", "capability_contract", "sdk_init_summary", "plugin_inventory"]) {
    assert.equal(field in row, false, `${field} is not copied to the result row`);
  }
  for (const field of ["sdk_init_summary", "plugin_inventory"]) assert.ok(attempt[field], `${field} is on the attempt row`);
});

test("W1-T18003 criterion 2: the withheld-verdict ladder reads the same eligible providers from a new row and an old one", async t => {
  const pr = { prUrl: "https://github.com/acme/remudero/pull/1", headSha: "a".repeat(40), reviewInputDigest: "v1:input" };
  const withheld = ["first", "second"].map((runId): Row => ({ step: "review.semantic_incomplete", run_id: runId, pr_url: pr.prUrl,
    head_sha: pr.headSha, review_input_digest: pr.reviewInputDigest, reason: "timed out", provider: "claude", routed_model: "opus" }));
  const ladders: unknown[] = [];
  for (const eligible of [["claude", "codex"], ["claude"], []]) {
    const { result } = await call(t, eligible);
    const identity = { step: "review.reviewer", run_id: "second" };
    const row: Row = { ...identity, ...workerLedgerFields(result) };
    assert.equal(row.execution_evidence, undefined, "the new row leaves the ladder only the short list to read");
    const now = reviewWithheldLadder(pr, [...withheld, row]);
    assert.deepEqual(now, reviewWithheldLadder(pr, [...withheld, { ...identity, execution_evidence: result.executionEvidence }]));
    ladders.push(now);
  }
  assert.notDeepEqual(ladders[0], ladders[1], "the ladder does depend on who is eligible");
});

test("W1-T18003 criterion 3: the connector census still finds an exposed worker, from its attempt row", async t => {
  const { attempt } = await call(t);
  const census = censusWorkerMcpExposure([attempt]);
  assert.equal(census.strictRows, 1);
  assert.deepEqual(census.exposed.map((row: { tools: string[] }) => row.tools), [[CONNECTOR_TOOL]]);
});

test("W1-T18003 criterion 4: a result row still carries its own provider, model, price, usage and outcome", async t => {
  const row: Row = workerLedgerFields((await call(t)).result);
  assert.deepEqual([row.provider, row.model, row.routed_model, row.selection_assignment_id, row.total_cost_usd, row.verdict, row.mcp_boundary],
    ["claude", "opus", "opus", "assignment-1", 0.5, "success", "strict"]);
  assert.deepEqual(row.tokens, { input: 4, output: 2, cacheRead: 0, cacheCreation: 0 });
  assert.equal(typeof row.worker_duration_ms, "number");
});
