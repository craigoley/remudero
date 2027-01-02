import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { recordBenchmarkWorkerAttempt } from "#src/lib/benchmark-run.js";
import { benchmarkEvidenceByLane, laneFieldCoverage } from "#src/lib/evidence-coverage-gardener.js";
import type { WorkerResult } from "#src/lib/worker.js";

type Row = Record<string, unknown>;
const AS_OF = "2026-12-13T12:00:00.000Z";

function assignment(id: string): Row {
  return {
    step: "worker.assignment", lane: "run-task",
    worker_assignment: { id, selected: { provider: "codex", model: "served" } },
  };
}

describe("test/gardeners/run-task-cost-evidence.test.ts", () => {
  test("priced subscription attempts reach cost coverage through the production recorder", async () => {
    const rows: Row[] = [];
    const cases = [
      { id: "priced", provider: "codex", costUsd: 0, notionalCostUsd: 0.125 },
      { id: "priced-zero", provider: "codex", costUsd: 0, notionalCostUsd: 0 },
      { id: "unpriced", provider: "codex", costUsd: 0 },
      { id: "api", provider: "cash", costUsd: 0.25, notionalCostUsd: 99 },
      { id: "api-zero", provider: "cash", costUsd: 0 },
    ] as const;
    for (const entry of cases) {
      rows.push(assignment(entry.id));
      const result = {
        ...entry, sessionId: entry.id, subtype: "success", numTurns: 1,
        text: "", blocks: [], stderr: "", isError: false, apiError: false,
        permissionDenials: [], childEnvKeys: [], model: "served", servedModel: "served",
        effort: "medium", tokens: { input: 4, output: 2, cacheRead: 0, cacheCreation: 0 },
        modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        selectionAssignmentId: entry.id, workerDurationMs: 11,
      } as WorkerResult;
      await recordBenchmarkWorkerAttempt(async () => result,
        (step, fields) => rows.push({ step, lane: "run-task", ...fields }),
        () => ({ id: entry.id }), () => {});
    }
    const priced = rows.find(row => row.step === "worker.attempt" && row.selection_assignment_id === "priced")!;
    assert.equal(priced.notional_cost_usd, 0.125);
    assert.equal(Object.hasOwn(priced, "total_cost_usd"), false);
    const snapshot = benchmarkEvidenceByLane(rows, AS_OF).get("run-task")!;
    assert.equal(snapshot.joinedTerminalOutcomes, 5);
    assert.deepEqual(snapshot.coverage.cost, { denominator: 5, observed: 4, noTerminal: 0, notRecorded: 1 });
    assert.deepEqual(laneFieldCoverage(snapshot).cost, { observed: 4, denominator: 5 });
    assert.deepEqual(snapshot.accounting, {
      source: "worker-result-estimate-not-invoice",
      apiRequestsWithCost: 2, apiRequestCostUsd: 0.25,
      subscriptionCallsWithNotionalCost: 2, subscriptionNotionalCostUsd: 0.125,
      unclassifiedCostRows: 0,
    });
  });

  test("billing modes select supported prices and retain missing or invalid prices as unobserved", async (t) => {
    const cases: Array<{ name: string; fields: Row; cost?: number }> = [
      { name: "subscription notional wins", fields: { billing_mode: "subscription", total_cost_usd: 8, notional_cost_usd: 0.125 }, cost: 0.125 },
      { name: "subscription explicit zero wins", fields: { billing_mode: "subscription", total_cost_usd: 8, notional_cost_usd: 0 }, cost: 0 },
      { name: "legacy subscription total", fields: { billing_mode: "subscription", total_cost_usd: 0.25 }, cost: 0.25 },
      { name: "legacy subscription zero", fields: { billing_mode: "subscription", total_cost_usd: 0 }, cost: 0 },
      { name: "Codex placeholder zero", fields: { provider: "codex", billing_mode: "subscription", total_cost_usd: 0 } },
      { name: "Codex total has no legacy fallback", fields: { provider: "codex", billing_mode: "subscription", total_cost_usd: 0.5 } },
      { name: "API uses total", fields: { billing_mode: "api", total_cost_usd: 0.5, notional_cost_usd: 9 }, cost: 0.5 },
      { name: "API total zero", fields: { billing_mode: "api", total_cost_usd: 0, notional_cost_usd: 9 }, cost: 0 },
      { name: "API ignores notional alone", fields: { billing_mode: "api", notional_cost_usd: 0.5 } },
      { name: "unknown mode retains total", fields: { total_cost_usd: 0.5, notional_cost_usd: 9 }, cost: 0.5 },
      { name: "unknown mode retains zero", fields: { billing_mode: "unknown", total_cost_usd: 0 }, cost: 0 },
      { name: "unknown mode ignores notional", fields: { notional_cost_usd: 0.5 } },
      { name: "subscription missing both", fields: { billing_mode: "subscription" } },
    ];
    for (const invalid of [undefined, null, -1, Number.NaN, Number.POSITIVE_INFINITY, "0.5"]) {
      cases.push(
        { name: `invalid explicit notional ${String(invalid)}`, fields: { billing_mode: "subscription", total_cost_usd: 1, notional_cost_usd: invalid } },
        { name: `invalid legacy total ${String(invalid)}`, fields: { billing_mode: "subscription", total_cost_usd: invalid } },
        { name: `invalid API total ${String(invalid)}`, fields: { billing_mode: "api", total_cost_usd: invalid, notional_cost_usd: 1 } },
        { name: `invalid unknown total ${String(invalid)}`, fields: { total_cost_usd: invalid, notional_cost_usd: 1 } },
      );
    }
    for (const entry of cases) await t.test(entry.name, () => {
      const snapshot = benchmarkEvidenceByLane([
        assignment(entry.name),
        { step: "worker.attempt", lane: "run-task", selection_assignment_id: entry.name, ...entry.fields },
      ], AS_OF).get("run-task")!;
      const observed = entry.cost === undefined ? 0 : 1;
      assert.deepEqual(snapshot.coverage.cost, { denominator: 1, observed, noTerminal: 0, notRecorded: 1 - observed });
      assert.deepEqual(laneFieldCoverage(snapshot).cost, { observed, denominator: 1 });
      const api = entry.fields.billing_mode === "api";
      const subscription = entry.fields.billing_mode === "subscription";
      assert.deepEqual(snapshot.accounting, {
        source: "worker-result-estimate-not-invoice",
        apiRequestsWithCost: api ? observed : 0,
        apiRequestCostUsd: api && observed ? entry.cost : 0,
        subscriptionCallsWithNotionalCost: subscription ? observed : 0,
        subscriptionNotionalCostUsd: subscription && observed ? entry.cost : 0,
        unclassifiedCostRows: !api && !subscription ? observed : 0,
      });
    });
  });

  test("subscription prices preserve assignment lanes and attempt precedence over verdicts", () => {
    const snapshot = benchmarkEvidenceByLane([
      assignment("joined"), assignment("in-flight"),
      { step: "verdict", lane: "terminal-lane", selection_assignment_id: "joined", billing_mode: "api", total_cost_usd: 9 },
      { step: "worker.attempt", lane: "terminal-lane", selection_assignment_id: "joined", billing_mode: "subscription", notional_cost_usd: 0.125 },
      { step: "worker.attempt", lane: "run-task", selection_assignment_id: "unmatched", billing_mode: "subscription", notional_cost_usd: 8 },
    ], AS_OF);
    const lane = snapshot.get("run-task")!;
    assert.equal(lane.joinedTerminalOutcomes, 1);
    assert.equal(lane.terminalsWithoutAssignment, 1);
    assert.deepEqual(lane.coverage.cost, { denominator: 2, observed: 1, noTerminal: 1, notRecorded: 0 });
    assert.deepEqual(laneFieldCoverage(lane).cost, { observed: 1, denominator: 1 });
    assert.equal(lane.accounting.subscriptionCallsWithNotionalCost, 1);
    assert.equal(lane.accounting.subscriptionNotionalCostUsd, 0.125);
    assert.equal(lane.accounting.apiRequestsWithCost, 0);
    assert.equal(snapshot.get("terminal-lane")!.joinedTerminalOutcomes, 0);
  });
});
