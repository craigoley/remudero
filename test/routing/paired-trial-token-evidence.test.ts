import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { benchmarkNonDispatchSpawn, type benchmarkRunAttemptReceipt } from "#src/lib/benchmark-run.js";
import type { Config } from "#src/lib/config.js";
import { benchmarkEvidenceByLane, laneFieldCoverage } from "#src/lib/evidence-coverage-gardener.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { workerExecutionEvidence, type WorkerExecutionEvidenceV1 } from "#src/lib/worker-execution-evidence.js";
import { collectWorkerResult, type WorkerResult, type WorkerSelectionAssignment } from "#src/lib/worker.js";
import { parseCodexJsonl } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

function selection(result: WorkerResult): WorkerSelectionAssignment {
  return { version: 1, id: result.selectionAssignmentId!, phase: "pre-execution",
    requested: { model: result.model, effort: "high", maxTurns: 2 },
    selected: { provider: result.provider!, model: result.model, effort: "high" }, candidates: [],
    routing: { mode: "mount-affinity", policy: { preference: "automatic", reservePercent: 5, provenance: "default" } } };
}

async function parsedResult(id: string, provider: "claude" | "codex", failed: boolean, zero = false, subtype = "") {
  async function* stream() {
    yield { type: "result", subtype, is_error: failed, session_id: id, result: "sealed copy",
      total_cost_usd: 0, num_turns: 1, usage: { input_tokens: zero ? 0 : 37, output_tokens: zero ? 0 : 11,
        cache_read_input_tokens: zero ? 0 : 5, cache_creation_input_tokens: zero ? 0 : 2 } };
  }
  const result: WorkerResult = { ...await collectWorkerResult(stream(), { childEnvKeys: [] }),
    provider, selectionAssignmentId: id };
  if (provider === "codex") {
    const parsed = parseCodexJsonl(JSON.stringify({ type: "turn.completed", usage: {
      input_tokens: zero ? 0 : 47, output_tokens: zero ? 0 : 13, cached_input_tokens: zero ? 0 : 7 } }));
    Object.assign(result, { tokens: parsed.tokens, tokenUsageState: parsed.tokenUsageState,
      subtype: failed ? "error_exit_1" : parsed.subtype });
  }
  result.executionEvidence = workerExecutionEvidence(id, result, selection(result));
  return result;
}

test("test/routing/paired-trial-token-evidence.test.ts W1-T18345 criterion a: returned pairs survive independently of subtype, including observed zeroes", async t => {
  const root = ownedFixtureDir(t, "paired-trial-token-evidence").dir;
  const expected: WorkerResult[] = [];
  for (const provider of ["claude", "codex"] as const) {
    for (const failed of [false, true]) {
      for (const zero of [false, true]) {
        const result = await parsedResult(`${provider}-${failed}-${zero}`, provider, failed, zero);
        assert.equal(result.tokenUsageState, "observed");
        if (provider === "claude") assert.equal(result.subtype, "");
        const spawn = benchmarkNonDispatchSpawn("paired-trial", async args => {
          args.onSelectionAssignment?.(selection(result));
          return result;
        });
        assert.equal(await spawn({ cwd: root, config: { root } as Config, prompt: "sealed copy",
          settingsFile: "settings.json", permissionMode: "bypassPermissions" }), result);
        expected.push(result);
      }
    }
  }
  // A normal envelope is the positive control for the existing writer path.
  const control = await parsedResult("measured-control", "claude", false, false, "success");
  await benchmarkNonDispatchSpawn("paired-trial", async args => {
    args.onSelectionAssignment?.(selection(control));
    return control;
  })({ cwd: root, config: { root } as Config, prompt: "control", settingsFile: "settings.json",
    permissionMode: "bypassPermissions" });
  expected.push(control);
  const read = readLedgerUnionRecordsSync(join(root, "state"), { refuseIncomplete: true });
  assert.ok(read.ok);
  const attempts = read.rows.filter(row => row.step === "worker.attempt");
  assert.equal(attempts.length, expected.length);
  for (const [i, row] of attempts.entries()) {
    const result = expected[i]!;
    const receipt = row.benchmark_run as NonNullable<ReturnType<typeof benchmarkRunAttemptReceipt>>;
    const evidence = row.execution_evidence as WorkerExecutionEvidenceV1;
    assert.equal(row.selection_assignment_id, result.selectionAssignmentId);
    assert.equal(row.token_usage_state, "observed");
    assert.deepEqual(row.tokens, result.tokens);
    assert.equal(row.tokens_unavailable_reason, undefined);
    assert.deepEqual(receipt.tokens, { state: "observed",
      value: { input: result.tokens.input, output: result.tokens.output } });
    assert.deepEqual(evidence.execution.tokenUsage, { state: "observed", value: result.tokens });
    assert.equal(receipt.assignmentJoin.state, "observed");
    assert.equal(row.success, !result.isError);
  }
  assert.deepEqual(laneFieldCoverage(benchmarkEvidenceByLane(read.rows, new Date().toISOString()).get("paired-trial")!).tokens,
    { observed: 9, denominator: 9 });
});

test("paired-trial token evidence survives fallback callbacks and a repeated final result", async t => {
  const root = ownedFixtureDir(t, "paired-trial-token-fallback").dir;
  const first = await parsedResult("fallback-observed", "claude", true);
  const final = await parsedResult("fallback-zero", "codex", false, true);
  let callbacks = 0;
  const spawn = benchmarkNonDispatchSpawn("paired-trial", async args => {
    for (const result of [first, final]) {
      args.onSelectionAssignment?.(selection(result));
      const attempt = { selectionAssignmentId: result.selectionAssignmentId!, model: result.model,
        reason: "deployment-absent" as const, result };
      args.onModelFallbackAttempt?.(attempt);
      args.onModelFallbackAttempt?.(attempt);
    }
    return final;
  });
  assert.equal(await spawn({ cwd: root, config: { root } as Config, prompt: "fallback",
    settingsFile: "settings.json", permissionMode: "bypassPermissions",
    onModelFallbackAttempt: () => { callbacks++; } }), final);
  assert.equal(callbacks, 4);
  const read = readLedgerUnionRecordsSync(join(root, "state"), { refuseIncomplete: true });
  assert.ok(read.ok);
  const attempts = read.rows.filter(row => row.step === "worker.attempt");
  assert.deepEqual(attempts.map(row => [row.selection_assignment_id, row.tokens,
    (row.benchmark_run as NonNullable<ReturnType<typeof benchmarkRunAttemptReceipt>>).tokens]),
    [first, final].map(result => [result.selectionAssignmentId, result.tokens, { state: "observed",
      value: { input: result.tokens.input, output: result.tokens.output } }]));
  const snapshot = benchmarkEvidenceByLane(read.rows, new Date().toISOString()).get("paired-trial")!;
  assert.deepEqual(laneFieldCoverage(snapshot).tokens, { observed: 2, denominator: 2 });
  assert.deepEqual(snapshot.duplicates, { assignmentRows: 0, terminalRows: 0 });
});
