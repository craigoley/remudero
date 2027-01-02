import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { benchmarkNonDispatchSpawn } from "#src/lib/benchmark-run.js";
import type { Config } from "#src/lib/config.js";
import { benchmarkEvidenceByLane, laneFieldCoverage } from "#src/lib/evidence-coverage-gardener.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { workerExecutionEvidence } from "#src/lib/worker-execution-evidence.js";
import type { WorkerResult, WorkerSelectionAssignment } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("test/routing/paired-trial-outcome-evidence.test.ts carries worker outcomes through the receipt join", async (t) => {
  const root = ownedFixtureDir(t, "paired-trial-outcome-evidence").dir;
  const lane = "paired-trial";
  const result: WorkerResult = {
    provider: "claude", sessionId: "", model: "pin", effort: "high", subtype: "", isError: false,
    apiError: false, costUsd: 0, numTurns: 1, text: "", blocks: [], stderr: "", permissionDenials: [],
    childEnvKeys: [], modelUsage: {}, compactionEvents: [], qualitySuspect: false,
    tokens: { input: 2, output: 1, cacheRead: 0, cacheCreation: 0 },
  };
  const assignment = (id: string, provider: "claude" | "cash" = "claude"): WorkerSelectionAssignment => ({
    id, version: 1, phase: "pre-execution", requested: { model: "pin", effort: "high", maxTurns: null },
    selected: { model: "pin", provider, effort: "high" }, candidates: [],
    routing: { mode: "mount-affinity", policy: { preference: "automatic", reservePercent: 5, provenance: "default" } },
  });
  const args = { cwd: root, config: { root } as Config, prompt: "sealed copy", settingsFile: "settings.json",
    permissionMode: "bypassPermissions" as const, model: "pin" };
  for (const [id, facts] of [
    ["returned-success", {}], ["returned-error", { isError: true }],
    ["returned-api-error", { apiError: true }],
    ["returned-refusal", { provider: "cash", subtype: "cash_allowance_exhausted", isError: true, budgetRefused: true }],
  ] as const) {
    const spawn = benchmarkNonDispatchSpawn(lane, async (workerArgs) => {
      const selected = assignment(id, "provider" in facts ? facts.provider : "claude");
      workerArgs.onSelectionAssignment?.(selected);
      const returned = { ...result, ...facts, selectionAssignmentId: id };
      return { ...returned, executionEvidence: workerExecutionEvidence(id, returned, selected) };
    });
    await spawn(args);
  }
  const withheld = benchmarkNonDispatchSpawn(lane, async () => {
    const returned = { ...result, notStarted: "fleet-hold" as const, subtype: "spawn_withheld" };
    return { ...returned, executionEvidence: workerExecutionEvidence("withheld", returned) };
  });
  await withheld(args);

  const read = readLedgerUnionRecordsSync(join(root, "state"), { refuseIncomplete: true });
  assert.ok(read.ok);
  assert.deepEqual(read.rows.filter((row) => row.step === "worker.attempt")
    .map((row) => [row.selection_assignment_id, row.success]), [
    ["returned-success", true], ["returned-error", false], ["returned-api-error", false], ["returned-refusal", false],
    [undefined, undefined],
  ]);

  const snapshot = benchmarkEvidenceByLane([...read.rows,
    { lane, step: "worker.assignment", worker_assignment: assignment("legacy-unknown") },
    { lane, step: "worker.attempt", selection_assignment_id: "legacy-unknown" },
    { lane, step: "worker.assignment", worker_assignment: assignment("missing") },
    { lane, step: "worker.attempt", selection_assignment_id: "different-assignment", success: true },
  ], new Date().toISOString()).get(lane)!;
  assert.deepEqual(snapshot.outcomes, { success: 1, failure: 3, unavailable: 2 });
  assert.deepEqual(laneFieldCoverage(snapshot).outcome, { observed: 4, denominator: 6 });
  assert.equal(snapshot.coverage.outcome.notRecorded, 1);
  assert.equal(snapshot.assignmentsWithoutTerminal, 1);
  assert.equal(snapshot.terminalsWithoutAssignment, 2);
});
