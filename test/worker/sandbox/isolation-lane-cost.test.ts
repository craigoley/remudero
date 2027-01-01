import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { benchmarkNonDispatchSpawn } from "#src/lib/benchmark-run.js";
import { benchmarkEvidenceByLane, laneFieldCoverage } from "#src/lib/evidence-coverage-gardener.js";
import { defaultExecutor, IsolationError, probeIsolation } from "#src/lib/isolation.js";
import { appendLedger } from "#src/lib/ledger.js";
import type { Config } from "#src/lib/config.js";
import type { spawnWorker, SpawnWorkerArgs, WorkerResult, WorkerSelectionAssignment } from "#src/lib/worker.js";

test("W1-T8953 criterion a: test/isolation-lane-cost.test.ts retains reported cost and excuses only named subscription gaps through the probe ledger reader", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-isolation-cost-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { root } as Config;
  const ledger = join(root, "state", "ledger.ndjson");
  const cases = [
    { id: "clean", provider: "cash", costUsd: 0.03, subtype: "success", isError: false },
    { id: "failed-paid", provider: "cash", costUsd: 0.012, subtype: "openweight_error", isError: true },
    { id: "measured-zero", provider: "cash", costUsd: 0, subtype: "cash_allowance_exhausted", isError: true },
    { id: "timed-out", provider: "codex", costUsd: 0, subtype: "error_exit_143", isError: true },
    { id: "subscription-unpriced", provider: "codex", costUsd: 0, subtype: "success", isError: false },
    { id: "subscription-priced", provider: "codex", costUsd: 0, notionalCostUsd: 0.02, subtype: "success", isError: false },
    { id: "no-envelope", provider: "cash", costUsd: 0, subtype: "", isError: true },
  ] as const;
  for (const entry of cases) {
    const selected: WorkerSelectionAssignment = {
      version: 1, id: entry.id, phase: "pre-execution",
      requested: { model: "requested", effort: "medium", maxTurns: 2 },
      selected: { provider: entry.provider, model: "served", effort: "medium" },
      routing: { mode: "mount-affinity", policy: { preference: "automatic", reservePercent: 5, provenance: "default" } },
      candidates: [],
    };
    const result = {
      ...entry, sessionId: entry.id, numTurns: 1,
      text: entry.isError ? "" : "aliases: 0\nfunctions: 0",
      blocks: [], stderr: entry.isError ? "worker timed out or failed" : "",
      apiError: false, permissionDenials: [], childEnvKeys: [],
      model: "served", routedModel: "served", servedModel: "served", effort: "medium",
      tokens: { input: 4, output: 2, cacheRead: 0, cacheCreation: 0 },
      modelUsage: {}, compactionEvents: [], qualitySuspect: false,
      selectionAssignmentId: selected.id, workerDurationMs: 11,
    } as WorkerResult;
    const raw = (async (args: SpawnWorkerArgs) => {
      args.onSelectionAssignment?.(selected);
      if (entry.id === "failed-paid") args.onModelFallbackAttempt?.({
        selectionAssignmentId: selected.id, model: "served", reason: "deployment-absent", result,
      });
      return result;
    }) as typeof spawnWorker;
    const run = () => probeIsolation({
      settingsFile: "unused",
      exec: defaultExecutor("unused", config, undefined, benchmarkNonDispatchSpawn("isolation", raw)),
      log: (step, fields) => appendLedger(ledger, { run_id: entry.id, task_id: "ISOLATION", step, ...fields }),
    });
    if (entry.isError) await assert.rejects(run, IsolationError);
    else assert.equal((await run()).costUsd, entry.costUsd);
  }
  const rows = readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
  const attempts = rows.filter(row => row.step === "worker.attempt");
  assert.equal(attempts.length, cases.length);
  assert.equal(rows.filter(row => row.step === "isolation.probe").length, cases.length);
  assert.equal(rows.filter(row => row.step === "isolation_preflight_failed").length, 4);
  const paid = attempts.find(row => row.selection_assignment_id === "failed-paid")!;
  assert.equal(paid.total_cost_usd, 0.012);
  assert.equal(paid.success, false);
  const measuredZero = attempts.find(row => row.selection_assignment_id === "measured-zero")!;
  assert.equal(measuredZero.total_cost_usd, 0);
  assert.equal(measuredZero.cost_unavailable_reason, undefined);
  const timedOut = attempts.find(row => row.selection_assignment_id === "timed-out")!;
  assert.equal(timedOut.total_cost_usd, undefined);
  assert.equal(timedOut.billing_mode, "subscription");
  assert.equal(timedOut.cost_unavailable_reason, "subscription-cost-not-reported");
  const noEnvelope = attempts.find(row => row.selection_assignment_id === "no-envelope")!;
  assert.equal(noEnvelope.total_cost_usd, undefined);
  assert.equal(noEnvelope.cost_unavailable_reason, "worker-result-envelope-not-reported");
  const priced = attempts.find(row => row.selection_assignment_id === "subscription-priced")!;
  assert.equal(priced.notional_cost_usd, 0.02);
  const snapshot = benchmarkEvidenceByLane(rows, new Date().toISOString()).get("isolation")!;
  assert.equal(snapshot.joinedTerminalOutcomes, cases.length);
  assert.deepEqual(snapshot.coverage.cost, {
    denominator: 7, observed: 4, noTerminal: 0, notRecorded: 1,
    excused: 2, excusedReasons: { "subscription-cost-not-reported": 2 },
  });
  assert.equal(snapshot.accounting.apiRequestCostUsd, 0.042);
  assert.equal(snapshot.accounting.subscriptionNotionalCostUsd, 0.02);
  assert.deepEqual(laneFieldCoverage(snapshot).cost, { observed: 4, denominator: 5 });
});

test("test/isolation-lane-cost.test.ts keeps a spawn without a result missing with its reason", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-isolation-cost-throw-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const failure = new Error("worker transport failed");
  const raw = (async (args: SpawnWorkerArgs) => {
    args.onSelectionAssignment?.({
      version: 1, id: "thrown", phase: "pre-execution",
      requested: { model: "requested", effort: "medium", maxTurns: 2 },
      selected: { provider: "codex", model: "served", effort: "medium" },
      routing: { mode: "mount-affinity", policy: { preference: "automatic", reservePercent: 5, provenance: "default" } },
      candidates: [],
    });
    throw failure;
  }) as typeof spawnWorker;
  const exec = defaultExecutor("unused", { root } as Config, undefined, benchmarkNonDispatchSpawn("isolation", raw));
  await assert.rejects(exec, error => error === failure);
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line) as Record<string, unknown>);
  const attempt = rows.find(row => row.step === "worker.attempt")!;
  assert.equal(attempt.cost_unavailable_reason, "worker-result-not-reported");
  assert.equal(attempt.total_cost_usd, undefined);
  const snapshot = benchmarkEvidenceByLane(rows, new Date().toISOString()).get("isolation")!;
  assert.deepEqual(snapshot.coverage.cost, { denominator: 1, observed: 0, noTerminal: 0, notRecorded: 1 });
  assert.deepEqual(laneFieldCoverage(snapshot).cost, { observed: 0, denominator: 1 });
});

test("isolation missing Codex reports remain missing cost through the probe ledger reader", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-isolation-cost-report-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, "state", "ledger.ndjson");
  const cases = [
    { subtype: "error_exit_143", reason: "codex-stdout-report-absent" },
    { subtype: "", reason: "worker-result-envelope-not-reported" },
  ];
  for (const entry of cases) {
    const selected: WorkerSelectionAssignment = {
      version: 1, id: entry.reason, phase: "pre-execution",
      requested: { model: "requested", effort: "medium", maxTurns: 2 },
      selected: { provider: "codex", model: "served", effort: "medium" },
      routing: { mode: "mount-affinity", policy: { preference: "automatic", reservePercent: 5, provenance: "default" } },
      candidates: [],
    };
    const raw = (async (args: SpawnWorkerArgs) => {
      args.onSelectionAssignment?.(selected);
      return {
        provider: "codex", subtype: entry.subtype, isError: true, apiError: false,
        sessionId: entry.reason, text: "", blocks: [], stderr: "worker timed out",
        costUsd: 0, numTurns: 0, permissionDenials: [], childEnvKeys: [],
        model: "served", routedModel: "served", effort: "medium",
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
        modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        selectionAssignmentId: selected.id, workerDurationMs: 11, tokenUsageState: "unavailable",
        outputRetention: {
          text: { state: "complete", bytesRead: 0 }, blocks: { state: "complete", bytesRead: 0 },
          stderr: { state: "complete", bytesRead: 0 },
          completion: { state: "absent", reason: "Codex stdout report is absent" },
          originalSubtype: entry.subtype,
        },
      } as WorkerResult;
    }) as typeof spawnWorker;
    await assert.rejects(() => probeIsolation({
      settingsFile: "unused",
      exec: defaultExecutor("unused", { root } as Config, undefined, benchmarkNonDispatchSpawn("isolation", raw)),
      log: (step, fields) => appendLedger(ledger, { run_id: entry.reason, task_id: "ISOLATION", step, ...fields }),
    }), IsolationError);
  }
  const rows = readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
  const attempts = rows.filter(row => row.step === "worker.attempt");
  assert.equal(attempts.length, 2);
  for (const entry of cases) {
    const attempt = attempts.find(row => row.selection_assignment_id === entry.reason)!;
    assert.equal(attempt.billing_mode, "subscription");
    assert.equal(attempt.total_cost_usd, undefined);
    assert.equal(attempt.cost_unavailable_reason, entry.reason);
  }
  const snapshot = benchmarkEvidenceByLane(rows, new Date().toISOString()).get("isolation")!;
  assert.equal(snapshot.joinedTerminalOutcomes, 2);
  assert.deepEqual(snapshot.coverage.cost, { denominator: 2, observed: 0, noTerminal: 0, notRecorded: 2 });
  assert.deepEqual(laneFieldCoverage(snapshot).cost, { observed: 0, denominator: 2 });
});
