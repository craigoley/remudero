import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { benchmarkNonDispatchSpawn } from "../src/lib/benchmark-run.js";
import { spawnFlightJudgeWorker } from "../src/lib/flight-judge.js";
import { spawnSpecialistWorker } from "../src/lib/specialist-panel.js";
import { runOpenWeightWalkingLadder, spawnWorker } from "../src/lib/worker.js";
import { clearOpenWeightAbsence, foundryClaudeLadder } from "../src/lib/worker-provider.js";
import type { Config } from "../src/lib/config.js";
import type { SpawnWorkerArgs, WorkerResult, WorkerSelectionAssignment } from "../src/lib/worker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { spendRoleOf } from "#src/lib/spend-rows.js";
import { captureGardenerSpendSource, foldGardenerSpend } from "#src/lib/gardener-spend.js";
import { workerExecutionEvidence } from "#src/lib/worker-execution-evidence.js";
import { benchmarkEvidenceByLane, laneFieldCoverage, runEvidenceCoverageGardener } from "#src/lib/evidence-coverage-gardener.js";
import { fixedClock } from "#src/lib/clock.js";
import { collectWorkerResult } from "#src/lib/worker.js";
import { CASH_SERVED_MODEL_REASONS, CODEX_SERVED_MODEL_REASON, cashServedModel, codexServedModel, withObservedServedModel } from "#src/lib/worker-provider.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/** The Foundry deployment a sonnet spawn from this checkout starts on: the committed table picks it, so it moves with the lead. */
const SONNET = foundryClaudeLadder("sonnet", "balanced", loadMounts(mountsPath(REPO_ROOT)).capabilities)[0]!;

function assignment(id: string, provider: WorkerSelectionAssignment["selected"]["provider"], model: string): WorkerSelectionAssignment {
  return { version: 1, id, phase: "pre-execution",
    requested: { model: "requested", effort: "medium", maxTurns: 2 },
    selected: { provider, model, effort: "medium" },
    routing: { mode: "mount-affinity", policy: { preference: "automatic", reservePercent: 5, provenance: "default" } },
    candidates: [] };
}

function result(provider: "cash" | "codex", model: string, id: string, isError = false): WorkerResult {
  return { sessionId: id, costUsd: 0.25, numTurns: 1, text: "", blocks: [], stderr: "",
    subtype: isError ? "error" : "success", isError, apiError: false,
    permissionDenials: [], childEnvKeys: [], model, routedModel: model, servedModel: model,
    effort: "medium", provider, tokens: { input: 4, output: 2, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false,
    selectionAssignmentId: id, workerDurationMs: 11 } as WorkerResult;
}

function rows(root: string): Record<string, unknown>[] {
  return readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function args(root: string): SpawnWorkerArgs {
  return { cwd: root, permissionMode: "bypassPermissions", settingsFile: "settings.json", prompt: "sensitive-prompt-sentinel",
    config: { root } as Config };
}

test("W1-T10956: non-dispatch attempt receipts retain actual execution evidence without granting coding credit", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-execution-join-"));
  try {
    const selected = assignment("review-assignment", "cash", "cash-actual");
    const completed = result("cash", "cash-actual", selected.id);
    completed.servedModel = null;
    completed.servedModelReason = "provider response omitted identity";
    completed.tokenUsageState = "observed";
    completed.usageEstimateUsd = 0;
    completed.budgetReservedUsd = 0.5;
    completed.budgetSettledUsd = 0;
    completed.budgetHeldUsd = 0.5;
    completed.executionEvidence = workerExecutionEvidence("native-worker-spawn-1", completed, selected);
    const raw = (async (input: SpawnWorkerArgs) => {
      input.onSelectionAssignment?.(selected);
      return completed;
    }) as typeof spawnWorker;
    assert.equal(await benchmarkNonDispatchSpawn("review", raw)(args(root)), completed);
    const ledger = rows(root);
    const attempts = ledger.filter(row => row.step === "worker.attempt");
    assert.equal(attempts.length, 1);
    assert.deepEqual(attempts[0]!.execution_evidence, completed.executionEvidence);
    assert.equal(attempts[0]!.lane, "review");
    assert.equal(attempts[0]!.served_model, null);
    assert.equal(attempts[0]!.served_model_reason, "provider response omitted identity");
    assert.equal(ledger.filter(row => row.step === "verdict").length, 0);
    assert.doesNotMatch(JSON.stringify(attempts[0]!.benchmark_run), /native-worker-spawn-1|review-assignment/,
      "private identity stays on the enclosing ledger row, outside its public-safe benchmark envelope");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("W1-T17520 criterion 1", async (t) => {
  const { dir: root } = ownedFixtureDir(t, "main-repair-fix-served-model");
  const lane = "main-repair-fix";
  const routed = "routed-model";
  const generic = "the provider reported no served model for this call";
  const unknown = "unrecognized provider detail";
  const calls = [
    { id: "returned-model", provider: "cash", evidence: cashServedModel(["cash-reported"]) },
    { id: "returned-reason", provider: "cash", evidence: cashServedModel([undefined]) },
    { id: "thrown-model", provider: "codex", evidence: codexServedModel(["codex-reported"]), throws: true },
    { id: "thrown-reason", provider: "codex", evidence: codexServedModel([]), throws: true },
    { id: "generic", provider: "cash", evidence: { servedModel: null } },
    { id: "unknown", provider: "cash", evidence: { servedModel: null, servedModelReason: unknown } },
    { id: "legacy", provider: "cash", evidence: { servedModel: null } },
    ...Array.from({ length: 13 }, (_, i) => ({
      id: `observed-${i}`, provider: "cash" as const, evidence: cashServedModel(["cash-reported"]),
    })),
    { id: "review", provider: "cash", evidence: cashServedModel([undefined]) },
  ] as const;
  for (const call of calls) {
    const { id, provider, evidence } = call;
    const failure = new Error(id);
    const throws = "throws" in call;
    const spawn = benchmarkNonDispatchSpawn(id === "review" ? "review" : lane, async (input) => {
      input.onSelectionAssignment?.(assignment(id, provider, routed));
      if (throws) throw withObservedServedModel(failure, evidence);
      return { ...result(provider, routed, id), ...evidence };
    });
    const invocation = spawn({ ...args(root), model: "requested" });
    if (throws) await assert.rejects(invocation, (error) => error === failure);
    else await invocation;
  }

  const ledger = rows(root);
  const attempts = ledger.filter((row) => row.step === "worker.attempt" && row.lane === lane);
  assert.deepEqual(attempts.slice(0, 7).map((row) => [row.selection_assignment_id, row.served_model, row.served_model_reason]), [
    ["returned-model", "cash-reported", undefined],
    ["returned-reason", null, CASH_SERVED_MODEL_REASONS.unnamed],
    ["thrown-model", "codex-reported", undefined],
    ["thrown-reason", null, CODEX_SERVED_MODEL_REASON],
    ["generic", null, generic],
    ["unknown", null, unknown],
    ["legacy", null, generic],
  ]);
  // Historical attempts predate the served-model fields.
  delete attempts[6]!.served_model;
  delete attempts[6]!.served_model_reason;

  const clock = fixedClock(Date.parse("2026-12-05T00:00:00.000Z"));
  const snapshot = benchmarkEvidenceByLane(ledger, clock.iso());
  const repair = snapshot.get(lane)!;
  const diagnostics = { unresolved: 3, verifiedReasons: {
    [CASH_SERVED_MODEL_REASONS.unnamed]: 1, [CODEX_SERVED_MODEL_REASON]: 1,
  } };
  assert.deepEqual(repair.modelEvidence, { requestedDifferentFromSelected: 20, servedDifferentFromSelected: 15 });
  assert.deepEqual(laneFieldCoverage(repair).assignment, { observed: 20, denominator: 20 });
  assert.deepEqual(laneFieldCoverage(repair).servedModel, { observed: 15, denominator: 20 });
  assert.deepEqual(repair.servedModelAbsences, diagnostics);
  const review = snapshot.get("review")!;
  assert.deepEqual(laneFieldCoverage(review).servedModel, { observed: 0, denominator: 1 });
  assert.equal(review.servedModelAbsences, undefined);

  const filed: string[] = [];
  const logged: unknown[] = [];
  const pass = runEvidenceCoverageGardener({
    stateDir: join(root, "state"), clock, readRows: () => ({ ok: true, rows: ledger }),
    file: (followup) => { if (followup.field === "servedModel") filed.push(followup.raw); },
    log: (step, fields) => { if (step === "evidence_coverage.pass") logged.push(fields?.main_repair_fix_served_model_absences); },
  });
  assert.deepEqual(pass.gaps.find((gap) => gap.lane === lane && gap.field === "servedModel"), {
    lane, field: "servedModel", kind: "below-floor", observed: 15, denominator: 20,
    floor: 0.9, firstSeenAt: clock.iso(), servedModelAbsences: diagnostics,
  });
  assert.deepEqual(logged, [diagnostics]);
  assert.equal(filed.length, 1);
  assert.match(filed[0]!, /15\/20 joined worker calls \(75\.0%\).*2 verified absences.*3 unresolved/);
  assert.match(filed[0]!, /This follow-up never gates a PR or blocks work/);
});

test("non-dispatch benchmark attempts cover cash review triage and judge lanes", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-nondispatch-"));
  try {
    for (const [index, lane, provider] of [[0, "inbox-draft", "cash"], [1, "review", "codex"],
      [2, "triage", "codex"], [3, "verify-human-judge", "codex"]] as const) {
      const id = `assignment-${index}`;
      const raw = (async (input: SpawnWorkerArgs) => {
        input.onSelectionAssignment?.(assignment(id, provider, `model-${index}`));
        return result(provider, `model-${index}`, id);
      }) as typeof spawnWorker;
      const returned = await benchmarkNonDispatchSpawn(lane, raw)(args(root));
      assert.equal(returned.selectionAssignmentId, id, "instrumentation does not alter the worker result");
    }
    const ledger = rows(root);
    assert.equal(ledger.filter((row) => row.step === "worker.assignment").length, 4);
    const attempts = ledger.filter((row) => row.step === "worker.attempt");
    assert.equal(attempts.length, 4);
    assert.ok(attempts.every((row) => (row.benchmark_run as Record<string, unknown>)?.phase === "attempt"));
    assert.equal(ledger.filter((row) => row.step === "verdict").length, 0, "worker calls are not task outcomes");
    const cash = attempts.find((row) => row.lane === "inbox-draft")!;
    assert.deepEqual(((cash.benchmark_run as Record<string, unknown>).accounting as Record<string, unknown>).apiCostUsd,
      { state: "observed", value: 0.25 });
    assert.equal((((cash.benchmark_run as Record<string, unknown>).accounting as Record<string, unknown>)
      .subscriptionNotionalUsd as Record<string, unknown>).state, "unavailable");
    assert.doesNotMatch(JSON.stringify(ledger.map((row) => row.benchmark_run)), /sensitive-prompt-sentinel|assignment-0/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("fresh judge and specialist entrypoints record attempts through injected workers", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-judge-entrypoints-"));
  const mount = { model: "opus", effort: "medium" as const, maxTurns: 2, contextBudget: 1_000 };
  try {
    const fake = (async (input: SpawnWorkerArgs) => {
      const id = input.tools?.length ? "specialist-assignment" : "judge-assignment";
      input.onSelectionAssignment?.(assignment(id, "codex", "opus"));
      return result("codex", "opus", id);
    }) as typeof spawnWorker;
    const judge = await spawnFlightJudgeWorker({ input: { taskId: "T-JUDGE", goal: "assess",
      acceptanceCriteria: [], recentTurns: [] }, mount, cwd: root, settingsFile: "settings.json",
    config: { root } as Config }, fake);
    const specialist = await spawnSpecialistWorker({ input: { specialist: "security", taskId: "T-SPECIALIST",
      prUrl: "https://github.com/example/example/pull/1", triggers: [] }, mount, cwd: root,
    settingsFile: "settings.json", config: { root } as Config }, fake);
    assert.equal(judge.selectionAssignmentId, "judge-assignment");
    assert.equal(specialist.selectionAssignmentId, "specialist-assignment");
    const ledger = rows(root);
    assert.deepEqual(ledger.filter((entry) => entry.step === "worker.attempt").map((entry) => entry.lane),
      ["flight-judge", "specialist"]);
    assert.equal(ledger.filter((entry) => entry.step === "verdict").length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an auxiliary fallback caller hook failure leaves the worker and attempt intact", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-fallback-hook-"));
  const originalError = console.error;
  const warnings: string[] = [];
  console.error = (line: string) => { warnings.push(line); };
  try {
    const selected = assignment("fallback-hook-assignment", "cash", "cash-a");
    const final = result("cash", "cash-a", selected.id);
    const fake = (async (input: SpawnWorkerArgs) => {
      input.onSelectionAssignment?.(selected);
      input.onModelFallbackAttempt?.({ selectionAssignmentId: selected.id, model: "cash-a",
        reason: "deployment-absent", result: final });
      return final;
    }) as typeof spawnWorker;
    assert.equal(await benchmarkNonDispatchSpawn("review", fake)({ ...args(root),
      onModelFallbackAttempt: () => { throw new Error("observer failure"); } }), final);
    assert.equal(rows(root).filter((entry) => entry.step === "worker.attempt").length, 1,
      "replaying a terminal selection through the final result does not count it twice");
    assert.ok(warnings.some((line) => line.includes("benchmark.non_dispatch_fallback_hook_unavailable")));
  } finally { console.error = originalError; rmSync(root, { recursive: true, force: true }); }
});

test("codex subscription cost and token placeholders remain unknown while measured cash zero remains zero", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-cost-missingness-"));
  try {
    for (const [provider, lane] of [["codex", "review"], ["cash", "inbox-draft"]] as const) {
      const raw = (async (input: SpawnWorkerArgs) => {
        input.onSelectionAssignment?.(assignment(`${provider}-assignment`, provider, `${provider}-model`));
        return { ...result(provider, `${provider}-model`, `${provider}-assignment`), costUsd: 0,
          tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 } };
      }) as typeof spawnWorker;
      await benchmarkNonDispatchSpawn(lane, raw)(args(root));
    }
    const attempts = rows(root).filter((row) => row.step === "worker.attempt");
    const accounting = (provider: string) => (attempts.find((row) => row.lane ===
      (provider === "codex" ? "review" : "inbox-draft"))!.benchmark_run as Record<string, unknown>)
      .accounting as Record<string, unknown>;
    assert.deepEqual(accounting("codex").subscriptionNotionalUsd,
      { state: "unavailable", reason: "worker-cost-not-reported" });
    assert.deepEqual(accounting("cash").apiCostUsd, { state: "observed", value: 0 });
    const codex = attempts.find((row) => row.lane === "review")!.benchmark_run as Record<string, unknown>;
    const cash = attempts.find((row) => row.lane === "inbox-draft")!.benchmark_run as Record<string, unknown>;
    assert.deepEqual(codex.tokens, { state: "unavailable", reason: "worker-tokens-not-reported" });
    assert.deepEqual(cash.tokens, { state: "observed", value: { input: 0, output: 0 } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const resourceGapKeys = [
  "served_model_unavailable_reason", "billing_mode_unavailable_reason", "cost_unavailable_reason",
  "turns_unreported_reason", "model_steps_unreported_reason",
  "uncached_input_tokens_unreported_reason", "cached_input_tokens_unreported_reason",
];

function assertResourceGaps(row: Record<string, unknown>): void {
  const reason = "worker-result-fields-unavailable";
  assert.equal(row.benchmark_run_unavailable_reason, reason);
  for (const field of resourceGapKeys) assert.equal(row[field], reason, field);
  for (const field of ["served_model", "billing_mode", "turns", "model_steps", "uncached_input_tokens",
    "cached_input_tokens", "tokens", "total_cost_usd", "notional_cost_usd"]) {
    assert.equal(Object.hasOwn(row, field), false, field);
  }
}

test("benchmarkResourceGapFields names every count gap as the reason and never a zero", async () => {
  const { benchmarkResourceGapFields } = await import("#src/lib/benchmark-run.js");
  const reason = "resource-test-reason";
  assert.deepEqual(benchmarkResourceGapFields(reason), Object.fromEntries(resourceGapKeys.map((field) => [field, reason])));
});

test("a fallback resource fault names each count gap on its worker.attempt row", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-malformed-resource-"));
  const broken = { ...result("cash", "cash-a", "a1"), tokens: undefined } as unknown as WorkerResult;
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...parts: unknown[]) => { logged.push(parts.map(String).join(" ")); };
  try {
    const raw = (async (input: SpawnWorkerArgs) => {
      input.onSelectionAssignment?.(assignment("a1", "cash", "cash-a"));
      input.onModelFallbackAttempt?.({ selectionAssignmentId: "a1", model: "cash-a",
        reason: "deployment-absent", result: broken });
      return broken;
    }) as typeof spawnWorker;
    assert.equal(await benchmarkNonDispatchSpawn("review", raw)(args(root)), broken);
    const attempts = rows(root).filter((entry) => entry.step === "worker.attempt");
    assert.equal(attempts.length, 1, "the same malformed terminal envelope is retained once");
    assert.equal(attempts[0]!.worker_failure, "deployment-absent");
    assertResourceGaps(attempts[0]!);
    assert.equal(logged.filter((line) => line.includes("benchmark.non_dispatch_resource_unavailable")).length, 2);
    assert.ok(logged.every((line) => line.includes('"error_class":"TypeError"')
      && !line.includes("sensitive-prompt-sentinel")), "only a bounded error class is logged");
  } finally { console.error = originalError; rmSync(root, { recursive: true, force: true }); }
});

test("a final resource fault names each count gap on its worker.attempt row", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-final-resource-"));
  const selected = assignment("final-assignment", "codex", "codex-a");
  const broken = Object.defineProperty(result("codex", "codex-a", selected.id), "tokens", {
    get: () => { throw new TypeError("private usage failure"); },
  });
  const warn = t.mock.method(console, "error", () => {});
  try {
    const raw: typeof spawnWorker = async (input) => {
      input.onSelectionAssignment?.(selected);
      return broken;
    };
    assert.equal(await benchmarkNonDispatchSpawn("review", raw)(args(root)), broken);
    const attempts = rows(root).filter((entry) => entry.step === "worker.attempt");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]!.selection_assignment_id, selected.id);
    assert.equal(attempts[0]!.success, true);
    assertResourceGaps(attempts[0]!);
    assert.deepEqual(warn.mock.calls.map((call) => JSON.parse(String(call.arguments[0]))), [{
      event: "benchmark.non_dispatch_resource_unavailable", lane: "review",
      reason: "worker-result-fields-unavailable", error_class: "TypeError",
    }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("non-dispatch benchmark attempts separate fallback calls from task outcomes", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-fallback-"));
  try {
    for (const [id, provider, failed] of [["fallback-first", "codex", true], ["fallback-second", "cash", false]] as const) {
      const raw = (async (input: SpawnWorkerArgs) => {
        input.onSelectionAssignment?.(assignment(id, provider, id));
        return result(provider, id, id, failed);
      }) as typeof spawnWorker;
      await benchmarkNonDispatchSpawn("review", raw)(args(root));
    }
    const ledger = rows(root);
    const attempts = ledger.filter((row) => row.step === "worker.attempt");
    assert.deepEqual(attempts.map((row) => row.selection_assignment_id), ["fallback-first", "fallback-second"]);
    assert.deepEqual(attempts.map((row) => row.success), [false, true]);
    assert.deepEqual(attempts.map((row) => row.billing_mode), ["subscription", "api"]);
    assert.equal(ledger.some((row) => row.step === "verdict"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("cash ladder fallback attempts keep each selected model and cost on its own assignment", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-cash-rungs-"));
  clearOpenWeightAbsence();
  try {
    const raw = (async (input: SpawnWorkerArgs) => {
      let id = "rung-one";
      input.onSelectionAssignment?.(assignment(id, "cash", "cash-a"));
      return runOpenWeightWalkingLadder(async (selection) => {
        if (selection.model === "cash-a") return { ...result("cash", "cash-a", id, true),
          costUsd: 0, openWeightDeploymentAbsent: "cash-a" };
        id = "rung-two";
        input.onSelectionAssignment?.(assignment(id, "cash", "cash-b"));
        return result("cash", "cash-b", id);
      }, { model: "cash-a", effort: "medium", capability: "balanced", alternatives: ["cash-b"] } as never,
      (attempt) => input.onModelFallbackAttempt?.({ selectionAssignmentId: id,
        model: attempt.selection.model, reason: attempt.reason, result: attempt.result }));
    }) as typeof spawnWorker;
    const final = await benchmarkNonDispatchSpawn("inbox-draft", raw)(args(root));
    assert.equal(final.selectionAssignmentId, "rung-two");
    const ledger = rows(root);
    assert.deepEqual(ledger.filter((row) => row.step === "worker.assignment")
      .map((row) => (row.worker_assignment as WorkerSelectionAssignment).selected.model), ["cash-a", "cash-b"]);
    const attempts = ledger.filter((row) => row.step === "worker.attempt");
    assert.deepEqual(attempts.map((row) => row.selection_assignment_id), ["rung-one", "rung-two"]);
    assert.deepEqual(attempts.map((row) => row.success), [false, true]);
    assert.deepEqual(attempts.map((row) => row.total_cost_usd), [0, 0.25]);
    assert.equal(ledger.some((row) => row.step === "verdict"), false);
  } finally { clearOpenWeightAbsence(); rmSync(root, { recursive: true, force: true }); }
});

test("real cash worker boundary emits a distinct assignment for each walked model through the default sweep-fix spawn", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-real-cash-"));
  clearOpenWeightAbsence();
  try {
    const settingsFile = join(root, "settings.json");
    writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } }), "utf8");
    const models: string[] = [];
    const final = await benchmarkNonDispatchSpawn("sweep-fix")({
      cwd: REPO_ROOT,
      permissionMode: "bypassPermissions",
      settingsFile,
      prompt: "bounded cash request",
      model: "sonnet",
      effort: "low",
      mountProvider: "cash",
      config: { root, claudeBin: "/unused/claude", dailyCapUsd: { normal: 10, squeezed: 25 },
        workerProviders: { enabled: ["cash"], cashEndpoint: "https://example.test/" } } as Config,
      providerRouting: { spawnOpenWeight: async (_args: SpawnWorkerArgs, _config: Config,
        selection: { model: string; effort: string }) => {
        models.push(selection.model);
        return models.length === 1
          ? { ...result("cash", selection.model, "pending", true), costUsd: 0,
            openWeightDeploymentAbsent: selection.model }
          : result("cash", selection.model, "pending");
      } },
    } as never);
    assert.deepEqual(models, ["gpt-oss-120b", "gpt-6-luna"]);
    const ledger = rows(root);
    const assignments = ledger.filter((row) => row.step === "worker.assignment");
    const attempts = ledger.filter((row) => row.step === "worker.attempt");
    assert.deepEqual(assignments.map((row) => (row.worker_assignment as WorkerSelectionAssignment).selected.model), models);
    assert.deepEqual(attempts.map((row) => row.success), [false, true]);
    assert.deepEqual(attempts.map((row) => row.selection_assignment_id), assignments.map((row) =>
      (row.worker_assignment as WorkerSelectionAssignment).id));
    assert.equal(final.selectionAssignmentId, (assignments[1]!.worker_assignment as WorkerSelectionAssignment).id);
    assert.deepEqual(attempts.map(row => row.total_cost_usd), [0, 0.25]);
    const snapshot = benchmarkEvidenceByLane(ledger, new Date().toISOString()).get("sweep-fix")!;
    assert.equal(snapshot.joinedTerminalOutcomes, 2);
    assert.deepEqual(snapshot.outcomes, { success: 1, failure: 1, unavailable: 0 });
    assert.equal(snapshot.accounting.apiRequestCostUsd, 0.25);
  } finally { clearOpenWeightAbsence(); rmSync(root, { recursive: true, force: true }); }
});

test("real cash ladder continues when a fallback telemetry callback throws", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-cash-hook-"));
  const originalError = console.error;
  const warnings: string[] = [];
  console.error = (line: string) => { warnings.push(line); };
  clearOpenWeightAbsence();
  try {
    const settingsFile = join(root, "settings.json");
    writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } }), "utf8");
    const models: string[] = [];
    const final = await spawnWorker({
      cwd: REPO_ROOT, permissionMode: "bypassPermissions", settingsFile, prompt: "bounded cash request",
      model: "sonnet", effort: "low", mountProvider: "cash",
      config: { root, claudeBin: "/unused/claude", dailyCapUsd: { normal: 10, squeezed: 25 },
        workerProviders: { enabled: ["cash"], cashEndpoint: "https://example.test/" } } as Config,
      onModelFallbackAttempt: () => { throw new Error("observer failed"); },
      providerRouting: { spawnOpenWeight: async (_args: SpawnWorkerArgs, _config: Config,
        selection: { model: string; effort: string }) => {
        models.push(selection.model);
        return models.length === 1
          ? { ...result("cash", selection.model, "pending", true), costUsd: 0,
            openWeightDeploymentAbsent: selection.model }
          : result("cash", selection.model, "pending");
      } },
    } as never);
    assert.deepEqual(models, ["gpt-oss-120b", "gpt-6-luna"]);
    assert.equal(final.isError, false, "the telemetry sink cannot cancel the fallback rung");
    assert.ok(warnings.some((line) => line.includes("worker.openweight.rung_telemetry_unavailable")));
  } finally { clearOpenWeightAbsence(); console.error = originalError;
    rmSync(root, { recursive: true, force: true }); }
});

test("non-dispatch benchmark receipt failure preserves normal flow", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-sweep-write-failure-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const selected = assignment("unpersisted", "cash", "model");
  const returned = result("cash", "model", selected.id);
  const raw = (async (input: SpawnWorkerArgs) => {
    input.onSelectionAssignment?.(selected);
    return returned;
  }) as typeof spawnWorker;
  const thrown = new Error("worker failed");
  const failing = (async (input: SpawnWorkerArgs) => {
    input.onSelectionAssignment?.(selected);
    throw thrown;
  }) as typeof spawnWorker;
  for (const ledgerRoot of [root, "/dev/null"]) {
    const calls: WorkerSelectionAssignment[] = [];
    const input = { ...args(ledgerRoot), onSelectionAssignment: (value: WorkerSelectionAssignment) => { calls.push(value); } };
    assert.equal(await benchmarkNonDispatchSpawn("sweep-fix", raw)(input), returned,
      "an unavailable ledger root cannot fail or change the worker");
    await assert.rejects(benchmarkNonDispatchSpawn("sweep-fix", failing)(input),
      (error: unknown) => error === thrown, "telemetry cannot replace the worker's error");
    assert.deepEqual(calls, [selected, selected], "each original callback survives receipt failure");
  }
  const failed = rows(root).find(row => row.step === "worker.attempt" && row.success === false)!;
  assert.equal(failed.cost_unavailable_reason, "worker-result-not-reported");
  assert.equal(failed.total_cost_usd, undefined);
});

test("test/benchmark-nondispatch-attempts.test.ts: sweep-fix costs retain joins, buckets and missing reasons", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-sweep-cost-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = writeLedger([], { dir: join(root, "state") });
  // The SDK preserves a priced error result after its post-result throw; an empty stream supplies only placeholders.
  const subscription = await collectWorkerResult((async function* () {
    yield { type: "result", subtype: "success", total_cost_usd: 0.5, num_turns: 1 };
  })(), { childEnvKeys: [] });
  const sdkFailure = await collectWorkerResult((async function* () {
    yield { type: "result", subtype: "error_during_execution", is_error: true, total_cost_usd: 0.0625, num_turns: 1 };
    throw new Error("Claude Code returned an error result: provider failed");
  })(), { childEnvKeys: ["ANTHROPIC_API_KEY"] });
  const empty = await collectWorkerResult((async function* () {})(), { childEnvKeys: [] });
  assert.equal(empty.subtype, "error_incomplete_output");
  const cases = [
    { id: "empty", value: { ...empty, selectionAssignmentId: "empty" }, reason: "worker-result-envelope-not-reported" },
    { id: "paid", value: result("cash", "cash", "paid"), cost: 0.25 },
    { id: "failed", value: { ...result("cash", "cash", "failed", true), costUsd: 0.125 }, cost: 0.125 },
    { id: "zero", value: { ...result("cash", "cash", "zero"), costUsd: 0 }, cost: 0 },
    { id: "subscription", value: { ...subscription, selectionAssignmentId: "subscription" }, cost: 0.5 },
    { id: "sdk-failure", value: { ...sdkFailure, selectionAssignmentId: "sdk-failure" }, cost: 0.0625 },
    { id: "placeholder", value: { ...result("codex", "codex", "placeholder"), costUsd: 0 },
      reason: "subscription-cost-not-reported" },
    { id: "absent", value: { ...result("codex", "codex", "absent", true), costUsd: 0,
      outputRetention: { text: { state: "complete", bytesRead: 0 }, blocks: { state: "complete", bytesRead: 0 },
        stderr: { state: "complete", bytesRead: 0 }, originalSubtype: "error_exit_143",
        completion: { state: "absent", reason: "Codex stdout report is absent" } } satisfies NonNullable<WorkerResult["outputRetention"]> },
      reason: "codex-stdout-report-absent" },
  ];
  for (const entry of cases) {
    const raw = (async (input: SpawnWorkerArgs) => {
      input.onSelectionAssignment?.(assignment(entry.id, entry.value.provider ?? "claude", entry.value.model));
      return entry.value;
    }) as typeof spawnWorker;
    assert.equal(await benchmarkNonDispatchSpawn("sweep-fix", raw)(args(root)), entry.value);
  }
  const departed = { ...result("cash", "cash-a", "fallback-paid", true), costUsd: 0.375 };
  const final = { ...result("cash", "cash-b", "fallback-final"), costUsd: 0.625 };
  const fallbackCalls: string[] = [];
  const fallback = (async (input: SpawnWorkerArgs) => {
    input.onSelectionAssignment?.(assignment("fallback-paid", "cash", "cash-a"));
    const attempt = { selectionAssignmentId: "fallback-paid", model: "cash-a", reason: "draft-contract" as const, result: departed };
    input.onModelFallbackAttempt?.(attempt);
    input.onModelFallbackAttempt?.(attempt);
    input.onSelectionAssignment?.(assignment("fallback-missing", "cash", "cash-missing"));
    input.onModelFallbackAttempt?.({ selectionAssignmentId: "fallback-missing", model: "cash-missing", reason: "unsupported-response-format" });
    input.onSelectionAssignment?.(assignment("fallback-final", "cash", "cash-b"));
    return final;
  }) as typeof spawnWorker;
  assert.equal(await benchmarkNonDispatchSpawn("sweep-fix", fallback)({ ...args(root),
    onModelFallbackAttempt: attempt => { fallbackCalls.push(attempt.model); } }), final);
  assert.deepEqual(fallbackCalls, ["cash-a", "cash-a", "cash-missing"]);
  const failure = Object.assign(new Error("transport /private/worker/session sk-secretvalue"), { code: "EIO" });
  const throwing = (async (input: SpawnWorkerArgs) => {
    input.onSelectionAssignment?.(assignment("thrown", "codex", "codex"));
    throw failure;
  }) as typeof spawnWorker;
  await assert.rejects(benchmarkNonDispatchSpawn("sweep-fix", throwing)(args(root)), error => error === failure);
  const attempts = rows(root).filter(row => row.step === "worker.attempt");
  assert.equal(attempts.length, 12, "a repeated fallback callback writes no duplicate attempt");
  for (const entry of cases) {
    const row = attempts.find(row => row.selection_assignment_id === entry.id)!;
    assert.equal(row.total_cost_usd, entry.cost, entry.id);
    assert.equal(row.cost_unavailable_reason, entry.reason, entry.id);
  }
  assert.deepEqual(attempts.slice(8).map(row => [row.selection_assignment_id, row.total_cost_usd, row.cost_unavailable_reason]), [
    ["fallback-paid", 0.375, undefined], ["fallback-missing", undefined, "worker-result-not-reported"],
    ["fallback-final", 0.625, undefined], ["thrown", undefined, "worker-result-not-reported"],
  ]);
  const thrown = attempts.at(-1)!;
  assert.equal(thrown.pre_selection, false);
  assert.equal(thrown.error_class, "Error");
  assert.equal(thrown.error_code, "EIO");
  assert.equal(thrown.error_message, "transport <path> <secret>");
  assert.equal(thrown.worker_failure, "spawn-threw-before-result");
  assert.equal(rows(root).some(row => row.step === "verdict"), false, "advisory coverage emits no sweep outcome");
  const assigned = rows(root).filter(row => row.step === "worker.assignment");
  assert.deepEqual(attempts.map(row => row.selection_assignment_id),
    assigned.map(row => (row.worker_assignment as WorkerSelectionAssignment).id));
  // Retained receipts may predate both cost and billing metadata; replayed rows must not add charges.
  ledger.append([
    { step: "worker.assignment", lane: "sweep-fix", worker_assignment: assignment("legacy-missing", "claude", "claude") },
    { step: "worker.attempt", lane: "sweep-fix", selection_assignment_id: "legacy-missing" },
    { step: "worker.assignment", lane: "sweep-fix", worker_assignment: assignment("legacy-unclassified", "claude", "claude") },
    { step: "worker.attempt", lane: "sweep-fix", selection_assignment_id: "legacy-unclassified", success: true, total_cost_usd: 0.875 },
    assigned[0]!, attempts[0]!,
  ]);
  const snapshot = benchmarkEvidenceByLane(rows(root), new Date().toISOString()).get("sweep-fix")!;
  assert.equal(snapshot.assignments, 14);
  assert.equal(snapshot.joinedTerminalOutcomes, 14);
  assert.equal(snapshot.assignmentsWithoutTerminal, 0);
  assert.equal(snapshot.terminalsWithoutAssignment, 0);
  assert.deepEqual(snapshot.duplicates, { assignmentRows: 1, terminalRows: 1 });
  assert.deepEqual(snapshot.outcomes, { success: 6, failure: 7, unavailable: 1 });
  assert.deepEqual(snapshot.coverage.cost, { denominator: 14, observed: 8, noTerminal: 0, notRecorded: 6 });
  assert.deepEqual(snapshot.accounting, { source: "worker-result-estimate-not-invoice",
    apiRequestsWithCost: 6, apiRequestCostUsd: 1.4375,
    subscriptionCallsWithNotionalCost: 1, subscriptionNotionalCostUsd: 0.5, unclassifiedCostRows: 1 });
});

test("Codex attempts preserve explicit notional pricing without turning it into cash or a served model", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-notional-receipt-"));
  try {
    const raw = (async (input: SpawnWorkerArgs) => {
      input.onSelectionAssignment?.(assignment("notional", "codex", "gpt-6.1-sol"));
      return { ...result("codex", "gpt-6.1-sol", "notional"), costUsd: 0, notionalCostUsd: 0.75,
        servedModel: null, servedModelReason: "CLI reports no served identity" };
    }) as typeof spawnWorker;
    await benchmarkNonDispatchSpawn("review", raw)(args(root));
    const receipt = rows(root).find(row => row.step === "worker.attempt")!;
    assert.equal(receipt.notional_cost_usd, 0.75);
    assert.equal(receipt.total_cost_usd, undefined);
    assert.equal(receipt.served_model, null);
    const accounting = (receipt.benchmark_run as Record<string, any>).accounting;
    assert.deepEqual(accounting.subscriptionNotionalUsd, { state: "observed", value: 0.75 });
    assert.equal(accounting.apiCostUsd.state, "unavailable");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("W1-T10668: outer fallback retains both selection receipts", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-outer-terminal-"));
  const settingsFile = join(root, "settings.json");
  writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true,
    allowUnsandboxedCommands: false } }));
  const models: string[] = [];
  const callbacks: NonNullable<Parameters<NonNullable<SpawnWorkerArgs["onModelFallbackAttempt"]>>[0]>[] = [];
  let successor: WorkerResult | undefined;
  clearOpenWeightAbsence();
  try {
    const returned = await benchmarkNonDispatchSpawn("inbox-draft", spawnWorker)({
      cwd: REPO_ROOT, permissionMode: "bypassPermissions", settingsFile, prompt: "bounded outer fallback fixture",
      model: "sonnet", effort: "low", mountProvider: "cash", cashSonnetEmergency: true,
      config: { root, claudeBin: "/unused/claude", dailyCapUsd: { normal: 10, squeezed: 25 },
        workerProviders: { enabled: ["cash"], cashEndpoint: "https://example.test/" } } as Config,
      onModelFallbackAttempt: (attempt) => {
        callbacks.push(attempt);
        assert.equal(models.length, 1, "the first terminal callback precedes the successor's adapter");
        assert.equal(rows(root).filter(row => row.step === "worker.attempt").length, 1);
      },
      providerRouting: { spawnOpenWeight: async (_args, _config, selection) => {
        models.push(selection.model);
        if (models.length === 1) return { ...result("cash", selection.model, "pending", true),
          costUsd: 0, budgetRefused: true, budgetReservedUsd: 0, budgetSettledUsd: 0,
          servedModel: null, sessionId: "", text: "", blocks: [],
          tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 } };
        successor = result("cash", selection.model, "pending");
        return successor;
      } },
    });
    const ledger = rows(root);
    const selections = ledger.filter(row => row.step === "worker.assignment");
    const attempts = ledger.filter(row => row.step === "worker.attempt");
    assert.deepEqual(models, [SONNET, "gpt-oss-120b"]);
    assert.equal(returned, successor, "the observer never replaces the actual successor result");
    assert.equal(callbacks.length, 1);
    assert.equal(callbacks[0]!.reason, "cash-sonnet-refused");
    assert.equal(callbacks[0]!.model, models[0]);
    assert.equal(callbacks[0]!.result?.budgetRefused, true);
    assert.deepEqual(ledger.map(row => row.step), ["worker.assignment", "worker.attempt", "worker.assignment", "worker.attempt"]);
    const ids = selections.map(row => (row.worker_assignment as WorkerSelectionAssignment).id);
    assert.equal(new Set(ids).size, 2);
    assert.deepEqual(attempts.map(row => row.selection_assignment_id), ids);
    assert.deepEqual(attempts.map(row => row.success), [false, true]);
    assert.equal(returned.selectionAssignmentId, ids[1]);
    assert.equal(callbacks[0]!.selectionAssignmentId, ids[0]);
    assert.ok(attempts.every(row => ((row.benchmark_run as Record<string, unknown>)
      .assignmentJoin as Record<string, unknown>).state === "observed"));
    assert.deepEqual(selections.map(row => row.run_id), attempts.map(row => row.run_id));
    assert.ok(attempts.every(row => spendRoleOf(row) !== "produced"),
      "coverage receipts must not become a second monetary producer");
  } finally { clearOpenWeightAbsence(); rmSync(root, { recursive: true, force: true }); }
});

test("W1-T10668: canonical money is counted once", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-terminal-replay-"));
  let originalCalls = 0;
  try {
    const first = result("cash", "cash-a", "a", true);
    const second = result("cash", "cash-b", "b");
    const raw = (async (input: SpawnWorkerArgs) => {
      input.onSelectionAssignment?.(assignment("a", "cash", "cash-a"));
      input.onSelectionAssignment?.(assignment("b", "cash", "cash-b"));
      input.onModelFallbackAttempt?.({ selectionAssignmentId: "a", model: "cash-a", reason: "cash-sonnet-refused", result: first });
      input.onModelFallbackAttempt?.({ selectionAssignmentId: "a", model: "cash-a", reason: "cash-sonnet-refused", result: first });
      return second;
    }) as typeof spawnWorker;
    assert.equal(await benchmarkNonDispatchSpawn("triage", raw)({ ...args(root),
      onModelFallbackAttempt: () => { originalCalls += 1; } }), second);
    const ledger = rows(root);
    const attempts = ledger.filter(row => row.step === "worker.attempt");
    assert.deepEqual(attempts.map(row => row.selection_assignment_id), ["a", "b"]);
    assert.deepEqual(attempts.map(row => row.total_cost_usd), [0.25, 0.25]);
    assert.ok(attempts.every(row => ((row.benchmark_run as Record<string, unknown>)
      .assignmentJoin as Record<string, unknown>).state === "observed"),
      "a late terminal callback still joins its earlier durable assignment");
    assert.equal(attempts[0]!.run_id, "triage-a");
    assert.equal(originalCalls, 2, "deduplication does not suppress the existing caller's observer");
    const canonical = { step: "machine_judge.attempt_spend", model: "cash-a",
      billing_mode: "api", total_cost_usd: 0.25 };
    assert.equal(spendRoleOf(canonical), "produced");
    assert.deepEqual([canonical, ...attempts].filter(row => spendRoleOf(row) === "produced"), [canonical],
      "terminal coverage and canonical monetary producer ownership remain separate");

    const at = new Date().toISOString();
    const repository = "fixture/outer-fallback";
    const passId = "12345678-1234-4123-8123-123456789abc";
    const origin = { state: "linked", version: 1, name: "config", passId };
    const parent = { ts: at, step: "garden.lifecycle", name: "config", passId, repository,
      daemon_run_id: "fixture-generation", phase: "completed", exit: 0 };
    const priced = { ...canonical, ts: at, run_id: "priced-a", task_id: "FIXTURE", gardener_origin: origin };
    writeFileSync(join(root, "state", "gardener-runtime.json"), JSON.stringify({ version: 1, repository,
      daemonRunId: "fixture-generation", codeSha: null, configuredAt: at, observedAt: at,
      gardens: [{ name: "config", enabled: true, scope: "repository", cadenceMs: 1_000, phase: "completed",
        observedAt: at, passId, nextDueAt: null, queueMs: null, executionMs: null, exit: 0, reason: null,
        attempts: 1, completions: 1, failures: 0, lastCompletedAt: at, lastSuccessAt: at, lastFailureAt: null }] }));
    writeFileSync(join(root, "state", "ledger.ndjson"), [parent, priced, priced,
      ...attempts.map(row => ({ ...row, ts: at, gardener_origin: origin }))].map(row => JSON.stringify(row)).join("\n") + "\n");
    const spend = foldGardenerSpend(await captureGardenerSpendSource(join(root, "state"), undefined, { repository }), repository, at);
    assert.equal(spend.totalUsd, 0.25, "the real exact-parent collector retains canonical money once despite replayed coverage");
    assert.equal(spend.counts.priced, 1);

    const unknown = result("cash", "cash-unknown", "placeholder");
    delete unknown.selectionAssignmentId;
    const missing = (async (input: SpawnWorkerArgs) => {
      input.onModelFallbackAttempt?.({ model: "cash-unknown", reason: "cash-sonnet-refused", result: unknown });
      input.onModelFallbackAttempt?.({ model: "cash-unknown", reason: "cash-sonnet-refused", result: unknown });
      return unknown;
    }) as typeof spawnWorker;
    await benchmarkNonDispatchSpawn("review", missing)(args(root));
    const unjoined = rows(root).filter(row => row.step === "worker.attempt" && row.lane === "review");
    assert.equal(unjoined.length, 1);
    assert.deepEqual((unjoined[0]!.benchmark_run as Record<string, unknown>).assignmentJoin,
      { state: "unavailable", reason: "assignment-not-observed-in-run" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("W1-T10668: observer failures preserve flow and removal fails", async () => {
  for (const fault of ["caller", "resource", "ledger"] as const) {
    const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-outer-fault-"));
    const settingsFile = join(root, "settings.json");
    writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true,
      allowUnsandboxedCommands: false } }));
    if (fault === "ledger") mkdirSync(join(root, "state", "ledger.ndjson"), { recursive: true });
    const originalError = console.error;
    const warnings: string[] = [];
    const models: string[] = [];
    let callbacks = 0;
    console.error = (...parts: unknown[]) => { warnings.push(parts.map(String).join(" ")); };
    clearOpenWeightAbsence();
    try {
      const run = fault === "caller" ? spawnWorker : benchmarkNonDispatchSpawn("review", spawnWorker);
      const final = await run({
        cwd: REPO_ROOT, permissionMode: "bypassPermissions", settingsFile, prompt: "bounded outer fault fixture",
        model: "sonnet", effort: "low", mountProvider: "cash", cashSonnetEmergency: true,
        config: { root, claudeBin: "/unused/claude", dailyCapUsd: { normal: 10, squeezed: 25 },
          workerProviders: { enabled: ["cash"], cashEndpoint: "https://example.test/" } } as Config,
        onModelFallbackAttempt: () => { callbacks += 1; if (fault === "caller") throw new Error("caller observer unavailable"); },
        providerRouting: { spawnOpenWeight: async (_args, _config, selection) => {
          models.push(selection.model);
          if (models.length !== 1) return result("cash", selection.model, "pending");
          const first = { ...result("cash", selection.model, "pending", true),
            budgetRefused: true, budgetReservedUsd: 0, budgetSettledUsd: 0, costUsd: 0 };
          return fault === "resource" ? Object.defineProperty(first, "tokens", {
            get: () => { throw new TypeError("fixture usage unavailable"); },
          }) : first;
        } },
      });
      assert.deepEqual(models, [SONNET, "gpt-oss-120b"], "the successor runs with the same two adapter calls");
      assert.equal(final.isError, false);
      assert.equal(final.routedModel, models[1]);
      assert.equal(callbacks, 1, "removing only the outer observer loses this terminal notification, not the successor");
      const event = fault === "caller" ? "worker.outer_fallback_telemetry_unavailable"
        : fault === "resource" ? "benchmark.non_dispatch_resource_unavailable" : "benchmark.non_dispatch_attempt_unavailable";
      assert.ok(warnings.some(line => line.includes(event)), `${fault} failure has a bounded diagnostic`);
      if (fault === "resource") {
        const attempts = rows(root).filter(row => row.step === "worker.attempt");
        assert.equal(attempts.length, 2);
        assert.equal(attempts[0]!.benchmark_run_unavailable_reason, "worker-result-fields-unavailable");
        assert.equal(attempts[0]!.total_cost_usd, undefined);
        assert.equal(attempts[1]!.success, true);
      }
    } finally { clearOpenWeightAbsence(); console.error = originalError;
      rmSync(root, { recursive: true, force: true }); }
  }
});
test("W1-T10668: terminal invocation and price uncertainty stay explicit", async () => {
  const zeroWork = { ...result("cash", "pending", "pending", true), subtype: "error_budget_refused",
    numTurns: 0, costUsd: 0, budgetRefused: true, budgetReservedUsd: 0, budgetSettledUsd: 0,
    sessionId: "", servedModel: null, text: "", blocks: [],
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 } };
  const paidRefusal = { ...result("cash", "pending", "pending", true), budgetRefused: true,
    budgetReservedUsd: 0.75, budgetSettledUsd: 0 };
  const unknown = { ...result("cash", "pending", "pending", true), subtype: "", costUsd: 0 };
  const completed = result("cash", "pending", "pending");
  for (const [kind, first] of [["zero-work-refusal", zeroWork], ["paid-later-refusal", paidRefusal],
    ["unknown", unknown], ["completed", completed]] as const) {
    const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-terminal-evidence-"));
    const settingsFile = join(root, "settings.json");
    writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true,
      allowUnsandboxedCommands: false } }));
    const models: string[] = [];
    clearOpenWeightAbsence();
    try {
      const final = await benchmarkNonDispatchSpawn("inbox-draft", spawnWorker)({
        cwd: REPO_ROOT, permissionMode: "bypassPermissions", settingsFile, prompt: "bounded terminal evidence fixture",
        model: "sonnet", effort: "low", mountProvider: "cash", cashSonnetEmergency: true,
        config: { root, claudeBin: "/unused/claude", dailyCapUsd: { normal: 10, squeezed: 25 },
          workerProviders: { enabled: ["cash"], cashEndpoint: "https://example.test/" } } as Config,
        providerRouting: { spawnOpenWeight: async (_args, _config, selection) => {
          models.push(selection.model);
          return models.length === 1 ? first : result("cash", selection.model, "successor");
        } },
      });
      assert.equal(models[0], SONNET);
      assert.equal(models.length, kind === "completed" ? 1 : 2, "only the existing routing predicate chooses a successor");
      assert.equal(final.isError, false);
      const attempts = rows(root).filter(row => row.step === "worker.attempt");
      assert.equal(attempts.length, models.length);
      const terminal = attempts[0]!.terminal_evidence as Record<string, unknown>;
      assert.equal(terminal.state, "observed");
      assert.deepEqual(terminal.invocation, { state: "unavailable", reason: "provider-invocation-not-reported" },
        "routing, complete zero-work quality evidence and scalar prices never manufacture a transport receipt");
      if (kind === "zero-work-refusal") {
        assert.deepEqual(terminal.allowanceRefused, { state: "observed", value: true });
        assert.deepEqual(terminal.reservedUsd, { state: "observed", value: 0 });
        assert.deepEqual(terminal.settledUsd, { state: "observed", value: 0 });
        assert.deepEqual(terminal.resultSubtype, { state: "observed", value: "error_budget_refused" });
        assert.equal(attempts[0]!.total_cost_usd, 0, "preserve the existing explicit zero-work estimate");
      } else if (kind === "paid-later-refusal") {
        assert.deepEqual(terminal.allowanceRefused, { state: "observed", value: true });
        assert.deepEqual(terminal.reservedUsd, { state: "observed", value: 0.75 });
        assert.equal(attempts[0]!.total_cost_usd, 0.25, "a later allowance refusal does not erase prior reported cost");
      } else {
        assert.deepEqual(terminal.allowanceRefused, { state: "unavailable", reason: "terminal-field-not-reported" });
        assert.deepEqual(terminal.reservedUsd, { state: "unavailable", reason: "terminal-field-not-reported" });
        if (kind === "unknown") {
          assert.equal(attempts[0]!.total_cost_usd, undefined);
          assert.equal(attempts[0]!.tokens, undefined, "empty envelopes' defaults are not measurements");
        } else {
          assert.deepEqual(terminal.resultSubtype, { state: "observed", value: "success" });
          assert.deepEqual(terminal.isError, { state: "observed", value: false });
        }
      }
    } finally { clearOpenWeightAbsence(); rmSync(root, { recursive: true, force: true }); }
  }

  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-terminal-contract-"));
  try {
    // This is a projection-contract control. Only the worker's explicit admission marker establishes not-started.
    const notStarted = { ...result("cash", "pending", "pending", true), notStarted: "admission-abandoned" as const,
      subtype: "", costUsd: 0 };
    delete notStarted.selectionAssignmentId;
    const noCall = (async () => notStarted) as typeof spawnWorker;
    assert.equal(await benchmarkNonDispatchSpawn("review", noCall)(args(root)), notStarted);
    const stopped = rows(root).find(row => row.step === "worker.attempt")!;
    assert.deepEqual((stopped.terminal_evidence as Record<string, unknown>).invocation,
      { state: "observed", value: "not-started", reason: "admission-abandoned" });
    assert.equal(stopped.total_cost_usd, undefined);

    const bad = Object.defineProperty({ ...result("cash", "bad", "bad", true) }, "subtype",
      { get: () => { throw new TypeError("private terminal getter"); } });
    const good = result("codex", "subscription", "sub");
    good.costUsd = 0;
    good.notionalCostUsd = 0.75;
    const raw = (async (input: SpawnWorkerArgs) => {
      input.onSelectionAssignment?.(assignment("bad", "cash", "bad"));
      input.onModelFallbackAttempt?.({ selectionAssignmentId: "bad", model: "bad", reason: "cash-sonnet-refused", result: bad });
      input.onSelectionAssignment?.(assignment("invalid", "cash", "invalid"));
      input.onModelFallbackAttempt?.({ selectionAssignmentId: "invalid", model: "invalid", reason: "cash-sonnet-refused",
        result: { ...result("cash", "invalid", "invalid", true), subtype: "private invalid status",
          budgetRefused: "invalid", budgetReservedUsd: Number.NaN, budgetSettledUsd: -1 } as unknown as WorkerResult });
      input.onSelectionAssignment?.(assignment("no-result", "cash", "missing"));
      input.onModelFallbackAttempt?.({ selectionAssignmentId: "no-result", model: "missing", reason: "unsupported-response-format" });
      input.onSelectionAssignment?.(assignment("sub", "codex", "subscription"));
      return good;
    }) as typeof spawnWorker;
    assert.equal(await benchmarkNonDispatchSpawn("triage", raw)(args(root)), good);
    const ledger = rows(root).filter(row => row.step === "worker.attempt" && row.lane === "triage");
    assert.deepEqual(ledger[0]!.terminal_evidence, { state: "unavailable", reason: "worker-terminal-fields-unavailable" });
    assert.equal(ledger[0]!.benchmark_run_unavailable_reason, "worker-result-fields-unavailable");
    const invalid = ledger[1]!.terminal_evidence as Record<string, unknown>;
    for (const field of ["resultSubtype", "allowanceRefused", "reservedUsd", "settledUsd"])
      assert.deepEqual(invalid[field], { state: "unavailable", reason: "invalid-terminal-field" });
    assert.doesNotMatch(JSON.stringify(invalid), /private invalid status/);
    assert.deepEqual(ledger[2]!.terminal_evidence, { state: "unavailable", reason: "worker-result-not-reported" });
    assert.equal(ledger[2]!.total_cost_usd, undefined);
    assert.equal(ledger[3]!.billing_mode, "subscription");
    assert.equal(ledger[3]!.total_cost_usd, undefined);
    assert.equal(ledger[3]!.notional_cost_usd, 0.75);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("W1-T18353 criterion 1: paired-trial attempts keep each observed cost and name every unavailable one without an amount", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-benchmark-paired-cost-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const empty = await collectWorkerResult((async function* () {})(), { childEnvKeys: [] });
  const cases = [
    { id: "empty", value: { ...empty, selectionAssignmentId: "empty" }, reason: "worker-result-envelope-not-reported" },
    { id: "paid", value: result("cash", "cash", "paid"), cost: 0.25 },
    { id: "failed", value: { ...result("cash", "cash", "failed", true), costUsd: 0.125 }, cost: 0.125 },
    { id: "zero", value: { ...result("cash", "cash", "zero"), costUsd: 0 }, cost: 0 },
    { id: "placeholder", value: { ...result("codex", "codex", "placeholder"), costUsd: 0 }, reason: "subscription-cost-not-reported" },
  ];
  for (const entry of cases) {
    const raw = (async (input: SpawnWorkerArgs) => {
      input.onSelectionAssignment?.(assignment(entry.id, entry.value.provider ?? "claude", entry.value.model));
      return entry.value;
    }) as typeof spawnWorker;
    assert.equal(await benchmarkNonDispatchSpawn("paired-trial", raw)(args(root)), entry.value, "the worker's own result is returned");
  }
  const departed = { ...result("cash", "cash-a", "fallback-paid", true), costUsd: 0.375 };
  const final = { ...result("cash", "cash-b", "fallback-final"), costUsd: 0.625 };
  const fallback = (async (input: SpawnWorkerArgs) => {
    input.onSelectionAssignment?.(assignment("fallback-paid", "cash", "cash-a"));
    input.onModelFallbackAttempt?.({ selectionAssignmentId: "fallback-paid", model: "cash-a", reason: "draft-contract" as const, result: departed });
    input.onSelectionAssignment?.(assignment("fallback-missing", "cash", "cash-missing"));
    input.onModelFallbackAttempt?.({ selectionAssignmentId: "fallback-missing", model: "cash-missing", reason: "unsupported-response-format" });
    input.onSelectionAssignment?.(assignment("fallback-final", "cash", "cash-b"));
    return final;
  }) as typeof spawnWorker;
  assert.equal(await benchmarkNonDispatchSpawn("paired-trial", fallback)(args(root)), final);
  const failure = Object.assign(new Error("transport failed"), { code: "EIO" });
  const throwing = (async (input: SpawnWorkerArgs) => {
    input.onSelectionAssignment?.(assignment("thrown", "codex", "codex"));
    throw failure;
  }) as typeof spawnWorker;
  await assert.rejects(benchmarkNonDispatchSpawn("paired-trial", throwing)(args(root)), error => error === failure);
  const attempts = rows(root).filter(row => row.step === "worker.attempt");
  assert.equal(attempts.length, 9);
  for (const entry of cases) {
    const row = attempts.find(row => row.selection_assignment_id === entry.id)!;
    assert.equal(row.total_cost_usd, entry.cost, entry.id);
    assert.equal(row.cost_unavailable_reason, entry.reason, entry.id);
  }
  assert.deepEqual(attempts.slice(5).map(row => [row.selection_assignment_id, row.total_cost_usd, row.cost_unavailable_reason]), [
    ["fallback-paid", 0.375, undefined], ["fallback-missing", undefined, "worker-result-not-reported"],
    ["fallback-final", 0.625, undefined], ["thrown", undefined, "worker-result-not-reported"],
  ]);
  assert.equal(Object.hasOwn(attempts.at(-1)!, "total_cost_usd"), false, "a thrown attempt gains no synthetic amount");
  const snapshot = benchmarkEvidenceByLane(rows(root), new Date().toISOString()).get("paired-trial")!;
  assert.equal(snapshot.joinedTerminalOutcomes, 9);
  assert.deepEqual(snapshot.coverage.cost, { denominator: 9, observed: 5, noTerminal: 0, notRecorded: 4 });
});
