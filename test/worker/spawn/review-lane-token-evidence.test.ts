import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { benchmarkNonDispatchSpawn } from "#src/lib/benchmark-run.js";
import * as coverage from "#src/lib/evidence-coverage-gardener.js";
import { collectWorkerResult, workerLedgerFields, type SpawnWorkerArgs, type WorkerResult,
  type WorkerSelectionAssignment, type spawnWorker } from "#src/lib/worker.js";
import { parseCodexJsonl } from "#src/lib/worker-provider.js";
import { workerExecutionEvidence } from "#src/lib/worker-execution-evidence.js";
import type { Config } from "#src/lib/config.js";

const usage = { input_tokens: 37, output_tokens: 11, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 };

async function sdkResult(id: string, reported: Record<string, number> | undefined = usage,
  failed = false): Promise<WorkerResult> {
  async function* stream() {
    yield { type: "result", subtype: failed ? "error_max_turns" : "success", is_error: failed,
      session_id: id, result: "review", total_cost_usd: 0, num_turns: 1, usage: reported };
  }
  return { ...await collectWorkerResult(stream(), { childEnvKeys: [] }), provider: "claude", selectionAssignmentId: id };
}

function assignment(result: WorkerResult): WorkerSelectionAssignment {
  return { version: 1, id: result.selectionAssignmentId!, phase: "pre-execution",
    requested: { model: result.model, effort: "medium", maxTurns: 2 },
    selected: { provider: result.provider!, model: result.model, effort: "medium" },
    routing: { mode: "mount-affinity", policy: { preference: "automatic", reservePercent: 5, provenance: "default" } },
    candidates: [] };
}

function args(root: string): SpawnWorkerArgs {
  return { cwd: root, prompt: "review", permissionMode: "bypassPermissions", settingsFile: "settings.json",
    config: { root } as Config, runId: "review-token-evidence" };
}

function rows(root: string): Record<string, any>[] {
  return readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
}

async function receipt(root: string, result: WorkerResult, lane = "review"): Promise<void> {
  const raw: typeof spawnWorker = async input => {
    input.onSelectionAssignment?.(assignment(result));
    result.executionEvidence = workerExecutionEvidence(`attempt-${result.selectionAssignmentId}`, result, assignment(result));
    return result;
  };
  assert.equal(await benchmarkNonDispatchSpawn(lane, raw)(args(root)), result);
}

test("review receipts preserve observed tokens on returned outcomes", async t => {
  const root = mkdtempSync(join(tmpdir(), "rmd-review-token-observed-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const provider of ["claude", "codex"] as const) {
    for (const failed of [false, true]) {
      const result = await sdkResult(`${provider}-${failed}`, usage, failed);
      if (provider === "codex") {
        const parsed = parseCodexJsonl(JSON.stringify({ type: "turn.completed",
          usage: { input_tokens: 47, output_tokens: 13, cached_input_tokens: 7 } }));
        Object.assign(result, { provider, tokens: parsed.tokens, tokenUsageState: parsed.tokenUsageState,
          subtype: failed ? "error_exit_1" : parsed.subtype });
      }
      assert.equal(result.tokenUsageState, "observed");
      await receipt(root, result);
      const row = rows(root).filter(row => row.step === "worker.attempt").at(-1)!;
      assert.deepEqual(row.tokens, result.tokens);
      assert.deepEqual(row.tokens, workerLedgerFields(result).tokens);
      assert.deepEqual(row.benchmark_run.tokens, { state: "observed",
        value: { input: result.tokens.input, output: result.tokens.output } });
      assert.equal(row.success, !failed);
    }
  }
  const zero = await sdkResult("observed-zero", { input_tokens: 0, output_tokens: 0,
    cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  await receipt(root, zero);
  assert.deepEqual(rows(root).at(-1)!.benchmark_run.tokens, { state: "observed", value: { input: 0, output: 0 } });
  async function* noEnvelope() {}
  await receipt(root, { ...await collectWorkerResult(noEnvelope(), { childEnvKeys: [] }),
    provider: "claude", selectionAssignmentId: "unmeasured-control" });
  const snapshot = coverage.benchmarkEvidenceByLane(rows(root), new Date().toISOString()).get("review")!;
  assert.deepEqual(coverage.laneFieldCoverage(snapshot).tokens, { observed: 5, denominator: 6 });
  assert.deepEqual(snapshot.outcomes, { success: 3, failure: 3, unavailable: 0 });
});

test("review receipts retain usage absence and failure reasons", async t => {
  const root = mkdtempSync(join(tmpdir(), "rmd-review-token-absent-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const partial = await sdkResult("partial", { input_tokens: 19 });
  const parsed = parseCodexJsonl([
    { type: "turn.completed", usage: { input_tokens: 31, output_tokens: 17, cached_input_tokens: 3 } },
    { type: "turn.started" },
  ].map(event => JSON.stringify(event)).join("\n"));
  const codexPartial = { ...await sdkResult("codex-partial"), provider: "codex" as const,
    tokens: parsed.tokens, tokenUsageState: parsed.tokenUsageState };
  assert.equal(codexPartial.tokenUsageState, "partial");
  const unavailable = await sdkResult("unavailable", {});
  const placeholder = { ...await sdkResult("placeholder", {}), provider: "codex" as const, tokenUsageState: undefined };
  async function* noEnvelope() {}
  const empty = { ...await collectWorkerResult(noEnvelope(), { childEnvKeys: [] }),
    provider: "claude" as const, selectionAssignmentId: "no-envelope" };
  assert.equal(empty.subtype, "error_incomplete_output");
  assert.equal(empty.outputRetention?.originalSubtype, "");
  for (const [result, reason] of [[partial, "worker-token-usage-partial"],
    [codexPartial, "worker-token-usage-partial"],
    [unavailable, "worker-token-usage-unavailable"], [placeholder, "worker-tokens-not-reported"],
    [empty, "worker-result-envelope-not-reported"]] as const) {
    await receipt(root, result);
    const row = rows(root).at(-1)!;
    assert.equal(row.tokens, undefined);
    assert.equal(row.tokens_unavailable_reason, reason);
    assert.deepEqual(row.benchmark_run.tokens, { state: "unavailable", reason });
    assert.equal(row.token_usage_state, result.tokenUsageState);
    if (result.tokenUsageState === "partial") assert.deepEqual(row.execution_evidence.execution.tokenUsage,
      { state: "partial", value: result.tokens });
  }
  const thrown = new Error("review stream failed before returning");
  const raw: typeof spawnWorker = async input => {
    input.onSelectionAssignment?.(assignment({ ...partial, selectionAssignmentId: "thrown" }));
    throw thrown;
  };
  await assert.rejects(benchmarkNonDispatchSpawn("review", raw)(args(root)), error => error === thrown);
  const row = rows(root).at(-1)!;
  assert.equal(row.worker_failure, "spawn-threw-before-result");
  assert.equal(row.error_message, thrown.message);
  assert.equal(row.tokens_unavailable_reason, "spawn-threw-before-result");
  assert.deepEqual(row.benchmark_run.tokens, { state: "unavailable", reason: "spawn-threw-before-result" });
  assert.equal(row.tokens, undefined);
  assert.deepEqual(coverage.laneFieldCoverage(coverage.benchmarkEvidenceByLane(rows(root), new Date().toISOString()).get("review")!).tokens,
    { observed: 0, denominator: 6 });
});

test("review coverage preserves attempt joins and advisory accounting", async t => {
  const root = mkdtempSync(join(tmpdir(), "rmd-review-token-joins-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = await sdkResult("fallback", { input_tokens: 23 }, true);
  first.executionEvidence = workerExecutionEvidence("fallback-attempt", first, assignment(first));
  const final = await sdkResult("successor");
  let fallbackCalls = 0;
  const raw: typeof spawnWorker = async input => {
    input.onSelectionAssignment?.(assignment(first));
    const attempt = { selectionAssignmentId: first.selectionAssignmentId!, model: first.model,
      reason: "deployment-absent" as const, result: first };
    input.onModelFallbackAttempt?.(attempt);
    input.onModelFallbackAttempt?.(attempt);
    input.onSelectionAssignment?.(assignment(final));
    return final;
  };
  assert.equal(await benchmarkNonDispatchSpawn("review", raw)({ ...args(root),
    onModelFallbackAttempt: () => { fallbackCalls++; } }), final);
  assert.equal(fallbackCalls, 2, "caller callbacks still run even when the receipt is deduplicated");
  const replayed = await sdkResult("fallback-returned");
  const replay: typeof spawnWorker = async input => {
    input.onSelectionAssignment?.(assignment(replayed));
    input.onModelFallbackAttempt?.({ selectionAssignmentId: replayed.selectionAssignmentId!, model: replayed.model,
      reason: "deployment-absent", result: replayed });
    return replayed;
  };
  assert.equal(await benchmarkNonDispatchSpawn("review", replay)(args(root)), replayed);
  async function* noEnvelope() {}
  await receipt(root, { ...await collectWorkerResult(noEnvelope(), { childEnvKeys: [] }),
    provider: "claude", selectionAssignmentId: "missing-envelope" });
  for (let i = 0; i < 16; i++) await receipt(root, await sdkResult(`missing-${i}`, {}));
  await receipt(root, await sdkResult("other-lane", { input_tokens: 29 }), "triage");
  const ledger = rows(root);
  const attempts = ledger.filter(row => row.step === "worker.attempt" && row.lane === "review");
  assert.equal(attempts.length, 20);
  assert.equal(ledger.filter(row => row.step === "worker.assignment" && row.lane === "review").length, 20);
  assert.ok(attempts.every(row => row.benchmark_run.assignmentJoin.state === "observed"));
  assert.deepEqual(attempts.slice(0, 2).map(row => row.selection_assignment_id), ["fallback", "successor"]);
  assert.deepEqual(attempts[0]!.execution_evidence.execution.tokenUsage, { state: "partial", value: first.tokens });
  const lanes = coverage.benchmarkEvidenceByLane(ledger, new Date().toISOString());
  const review = lanes.get("review")!;
  assert.equal(review.joinedTerminalOutcomes, 20);
  assert.equal(review.terminalsWithoutAssignment, 0);
  assert.deepEqual(review.duplicates, { assignmentRows: 0, terminalRows: 0 });
  assert.deepEqual(coverage.laneFieldCoverage(review).tokens, { observed: 2, denominator: 20 });
  assert.equal(coverage.EVIDENCE_COVERAGE_FLOORS.tokens, 0.9);
  assert.deepEqual(coverage.judgeCoverageCell(coverage.laneFieldCoverage(review).tokens, undefined, coverage.EVIDENCE_COVERAGE_FLOORS.tokens),
    { kind: "gap", gap: "below-floor" });
  const other = ledger.find(row => row.step === "worker.attempt" && row.lane === "triage")!;
  assert.equal(other.tokens_unavailable_reason, undefined);
  assert.deepEqual(other.benchmark_run.tokens, { state: "unavailable", reason: "worker-token-usage-partial" });
  assert.deepEqual(coverage.laneFieldCoverage(lanes.get("triage")!).tokens, { observed: 0, denominator: 1 });
});
