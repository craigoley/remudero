import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { benchmarkNonDispatchSpawn, benchmarkRunAttemptReceipt, benchmarkWorkerAttemptResources } from "#src/lib/benchmark-run.js";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { benchmarkEvidenceByLane, EVIDENCE_COVERAGE_FLOORS, judgeCoverageCell, laneFieldCoverage,
  runEvidenceCoverageGardener } from "#src/lib/evidence-coverage-gardener.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { mcnemarExact } from "#src/lib/paired-trial.js";
import { workerExecutionEvidence, type WorkerExecutionEvidenceV1 } from "#src/lib/worker-execution-evidence.js";
import { collectWorkerResult, type WorkerResult, type WorkerSelectionAssignment } from "#src/lib/worker.js";
import { parseCodexJsonl } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const AS_OF = "2026-12-16T00:00:00.000Z";
const SINCE = "2026-12-09T00:00:00.000Z";
const usage = { input_tokens: 37, output_tokens: 11, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 };

function selection(id: string, provider: "claude" | "codex" = "claude"): WorkerSelectionAssignment {
  return { version: 1, id, phase: "pre-execution", requested: { model: "pin", effort: "high", maxTurns: 2 },
    selected: { provider, model: "pin", effort: "high" }, candidates: [],
    routing: { mode: "mount-affinity", policy: { preference: "automatic", reservePercent: 5, provenance: "default" } } };
}

test("test/routing/paired-trial-token-accounting.test.ts W1-T18345 criterion b: parser replay retains absence reasons and the joined advisory denominator", async t => {
  const root = ownedFixtureDir(t, "paired-trial-token-accounting").dir;
  const args = { cwd: root, config: { root } as Config, prompt: "sealed copy", settingsFile: "settings.json",
    permissionMode: "bypassPermissions" as const };
  // Substitute window: parser-generated calls, not a replay of retained fleet history.
  const cases = [
    { id: "measured-control", reported: usage, subtype: "success", reason: undefined },
    { id: "observed-empty-subtype", reported: usage, subtype: "", reason: undefined },
    { id: "sdk-partial", reported: { input_tokens: 19 }, subtype: "success", reason: "worker-token-usage-partial" },
    { id: "sdk-unavailable", reported: {}, subtype: "success", reason: "worker-token-usage-unavailable" },
    { id: "empty-subtype-partial", reported: { input_tokens: 19 }, subtype: "", reason: "worker-token-usage-partial" },
    { id: "empty-subtype-unavailable", reported: {}, subtype: "", reason: "worker-token-usage-unavailable" },
    { id: "codex-partial", reported: usage, subtype: "success", reason: "worker-token-usage-partial" },
    { id: "codex-unavailable", reported: usage, subtype: "success", reason: "worker-token-usage-unavailable" },
    { id: "missing-envelope", reported: usage, subtype: "success", reason: "worker-result-envelope-not-reported" },
  ];
  for (const entry of cases) {
    async function* stream() {
      if (entry.id === "missing-envelope") return;
      yield { type: "result", subtype: entry.subtype, is_error: false, session_id: entry.id, result: "copy",
        total_cost_usd: 0, num_turns: 1, usage: entry.reported };
    }
    const result: WorkerResult = { ...await collectWorkerResult(stream(), { childEnvKeys: [] }),
      provider: "claude", selectionAssignmentId: entry.id };
    if (entry.id.startsWith("codex-")) {
      const parsed = parseCodexJsonl((entry.id === "codex-partial" ? [
        { type: "turn.completed", usage: { input_tokens: 31, output_tokens: 17, cached_input_tokens: 3 } },
        { type: "turn.started" },
      ] : [{ type: "turn.failed", error: { message: "quota refused" } }]).map(event => JSON.stringify(event)).join("\n"));
      Object.assign(result, { provider: "codex", tokens: parsed.tokens, tokenUsageState: parsed.tokenUsageState,
        subtype: parsed.subtype, isError: parsed.isError });
    }
    result.executionEvidence = workerExecutionEvidence(entry.id, result, selection(entry.id, result.provider as "claude" | "codex"));
    await benchmarkNonDispatchSpawn("paired-trial", async input => {
      input.onSelectionAssignment?.(selection(entry.id, result.provider as "claude" | "codex"));
      return result;
    })(args);
  }
  const failure = new Error("provider stopped before returning");
  await assert.rejects(benchmarkNonDispatchSpawn("paired-trial", async input => {
    input.onSelectionAssignment?.(selection("thrown", "codex"));
    throw failure;
  })(args), error => error === failure);
  await benchmarkNonDispatchSpawn("paired-trial", async input => {
    input.onSelectionAssignment?.(selection("fallback-no-result", "codex"));
    const attempt = { selectionAssignmentId: "fallback-no-result", model: "pin", reason: "deployment-absent" as const };
    input.onModelFallbackAttempt?.(attempt);
    input.onModelFallbackAttempt?.(attempt);
    throw failure;
  })(args).then(() => assert.fail("the successor must throw"), error => assert.equal(error, failure));
  const read = readLedgerUnionRecordsSync(join(root, "state"), { refuseIncomplete: true });
  assert.ok(read.ok);
  const attempts = read.rows.filter(row => row.step === "worker.attempt");
  assert.equal(attempts.length, 12);
  const rows = read.rows.map(row => ({ ...row, ts: row.selection_assignment_id === "thrown" ? AS_OF : SINCE }));
  const snapshot = benchmarkEvidenceByLane(rows, AS_OF).get("paired-trial")!;
  t.diagnostic(JSON.stringify({ window: [SINCE, AS_OF], tokens: laneFieldCoverage(snapshot).tokens,
    missing: snapshot.coverage.tokens.notRecorded,
    measuredIds: attempts.filter(row => row.tokens !== undefined).map(row => row.selection_assignment_id) }));
  for (const [id, reason] of [...cases.map(entry => [entry.id, entry.reason]),
    ["thrown", "spawn-threw-before-result"], ["fallback-no-result", "deployment-absent"]]) {
    const row = attempts.find(row => row.selection_assignment_id === id)!;
    assert.ok(row, String(id));
    assert.equal(row.tokens_unavailable_reason, reason, String(id));
    if (reason) {
      assert.equal(row.tokens, undefined, String(id));
      assert.deepEqual((row.benchmark_run as NonNullable<ReturnType<typeof benchmarkRunAttemptReceipt>>).tokens,
        { state: "unavailable", reason });
    }
    if (row.token_usage_state === "partial") assert.equal(
      (row.execution_evidence as WorkerExecutionEvidenceV1).execution.tokenUsage.state, "partial");
  }
  assert.equal(snapshot.terminalsWithoutAssignment, 1, "the successor's throw cannot steal the fallback assignment");
  assert.deepEqual(snapshot.duplicates, { assignmentRows: 0, terminalRows: 0 });
  assert.deepEqual(laneFieldCoverage(snapshot).tokens, { observed: 2, denominator: 11 });
  assert.equal(snapshot.coverage.tokens.notRecorded, 9);
  assert.equal(rows[0]!.ts, SINCE);
  assert.ok(rows.some(row => row.ts === AS_OF));
});

test("paired-trial token accounting rejects incomplete pairs and explicit non-observations while preserving legacy receipts and other lanes", t => {
  const stateDir = ownedFixtureDir(t, "paired-trial-token-floor").dir;
  const pair = { input: 2, output: 1 };
  const evidence = [
    { tokens: pair, token_usage_state: "observed" },
    { tokens: { input: 0, output: 0 }, token_usage_state: "observed" },
    { tokens: pair }, { tokens: { input: 0, output: 0 } },
    { tokens: pair, token_usage_state: "partial" },
    { tokens: { input: 0, output: 0 }, token_usage_state: "unavailable" },
    { tokens: pair, token_usage_state: "invalid" },
    { tokens: { input: 2 }, token_usage_state: "observed" },
    { tokens: { output: 1 }, token_usage_state: "observed" },
    { tokens: { input: -1, output: 1 } }, { tokens: { input: 2, output: "1" } },
    {},
    ...Array.from({ length: 8 }, () => ({ token_usage_state: "unavailable" })),
  ];
  const rows: Record<string, unknown>[] = evidence.flatMap((fields, i) => [
    { step: "worker.assignment", lane: "paired-trial", worker_assignment: selection(String(i)) },
    { step: "worker.attempt", lane: "unknown", selection_assignment_id: String(i),
      success: true, served_model: "pin", total_cost_usd: 1, ...fields },
  ]);
  // Attempts win over verdicts, first terminal wins over duplicates, and only matched calls count.
  rows.push(rows[0]!, { ...rows[1]!, tokens: undefined },
    { step: "verdict", lane: "paired-trial", selection_assignment_id: "4", success: true, tokens: pair },
    { step: "worker.assignment", lane: "paired-trial", worker_assignment: selection("pending") },
    { step: "worker.attempt", lane: "paired-trial", selection_assignment_id: "unmatched", tokens: pair },
    { step: "worker.attempt", lane: "paired-trial", selection_assignment_id: "pending", assignment_observed: false, tokens: pair });
  for (const lane of ["review", "run-task", "triage", "sweep-fix", "isolation"]) {
    for (const [i, fields] of evidence.entries()) rows.push(
      { step: "worker.assignment", lane, worker_assignment: selection(`${lane}-${i}`) },
      { step: "worker.attempt", lane, selection_assignment_id: `${lane}-${i}`, ...fields });
  }
  const lanes = benchmarkEvidenceByLane(rows, AS_OF);
  const snapshot = lanes.get("paired-trial")!;
  assert.deepEqual(laneFieldCoverage(snapshot).tokens, { observed: 4, denominator: 20 });
  assert.equal(snapshot.assignmentsWithoutTerminal, 1);
  assert.equal(snapshot.terminalsWithoutAssignment, 2);
  assert.deepEqual(snapshot.duplicates, { assignmentRows: 1, terminalRows: 0 });
  assert.equal(lanes.get("unknown")!.duplicates.terminalRows, 1);
  for (const lane of ["review", "run-task", "triage", "sweep-fix", "isolation"]) {
    assert.deepEqual(laneFieldCoverage(lanes.get(lane)!).tokens, { observed: 4, denominator: 20 }, lane);
  }
  for (const [i, fields] of evidence.entries()) assert.equal(
    benchmarkRunAttemptReceipt({ step: "worker.attempt", ...fields })!.tokens.state,
    i < 4 ? "observed" : "unavailable");
  assert.equal(EVIDENCE_COVERAGE_FLOORS.tokens, 0.9);
  assert.deepEqual(judgeCoverageCell({ observed: 17, denominator: 20 }, undefined, EVIDENCE_COVERAGE_FLOORS.tokens),
    { kind: "gap", gap: "below-floor" });
  assert.deepEqual(judgeCoverageCell({ observed: 18, denominator: 20 }, undefined, EVIDENCE_COVERAGE_FLOORS.tokens),
    { kind: "healthy", ratio: 0.9 });
  const filed: string[] = [];
  const pass = runEvidenceCoverageGardener({ stateDir, clock: fixedClock(Date.parse(AS_OF)),
    readRows: () => ({ ok: true, rows }), file: followup => { if (followup.field === "tokens") filed.push(followup.raw); }, log() {} });
  const gap = pass.gaps.find(gap => gap.lane === "paired-trial" && gap.field === "tokens");
  assert.deepEqual([gap?.observed, gap?.denominator, gap?.floor], [4, 20, 0.9]);
  assert.ok(filed.every(raw => raw.includes("This follow-up never gates a PR or blocks work")));
  assert.ok(filed.some(raw => raw.includes("4/20 joined worker calls (20.0%)")));
  assert.deepEqual(mcnemarExact([{ paid: "pass", control: "fail" }, { paid: "pass", control: "pass" }]),
    { pairs: 2, bothPass: 1, paidOnly: 1, controlOnly: 0, bothFail: 0, discordant: 1, pValue: 1 });
});

test("paired-trial legacy Codex placeholders stay absent while genuine zeroes remain observed", async () => {
  async function* stream() {
    yield { type: "result", subtype: "success", is_error: false, session_id: "zero", result: "copy",
      total_cost_usd: 0, num_turns: 1, usage: { input_tokens: 0, output_tokens: 0,
        cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
  }
  const zero = { ...await collectWorkerResult(stream(), { childEnvKeys: [] }), provider: "codex" as const };
  assert.deepEqual(benchmarkWorkerAttemptResources(zero, "paired-trial").tokens, zero.tokens);
  const placeholder = benchmarkWorkerAttemptResources({ ...zero, tokenUsageState: undefined }, "paired-trial");
  assert.equal(placeholder.tokens, undefined);
  assert.equal(placeholder.tokens_unavailable_reason, "worker-tokens-not-reported");
  assert.deepEqual(benchmarkWorkerAttemptResources({ ...zero, tokenUsageState: undefined,
    tokens: { ...zero.tokens, input: 3 } }, "paired-trial").tokens, { ...zero.tokens, input: 3 });
});
