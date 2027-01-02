import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { benchmarkNonDispatchSpawn } from "#src/lib/benchmark-run.js";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { benchmarkEvidenceByLane, laneFieldCoverage, runEvidenceCoverageGardener } from "#src/lib/evidence-coverage-gardener.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { mcnemarExact } from "#src/lib/paired-trial.js";
import type { WorkerResult, WorkerSelectionAssignment } from "#src/lib/worker.js";
import { CASH_SERVED_MODEL_REASONS, CODEX_SESSION_SERVED_MODEL_REASONS, CODEX_SERVED_MODEL_REASON,
  cashServedModel, codexServedModel, withObservedServedModel } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const LANE = "paired-trial";
const PIN = "configured-model";
const MODEL = "provider-reported-model";
const NOW = "2026-12-05T00:00:00.000Z";
const GENERIC_REASON = "the provider reported no served model for this call";
type Row = Record<string, unknown>;

function selection(id: string, provider: "codex" | "cash" = "codex"): WorkerSelectionAssignment {
  return { id, version: 1, phase: "pre-execution",
    requested: { model: PIN, effort: "high", maxTurns: null }, selected: { model: PIN, provider, effort: "high" },
    routing: { mode: "mount-affinity", policy: { preference: "automatic", reservePercent: 5, provenance: "default" } },
    candidates: [] };
}

function assignment(id: string, lane = LANE): Row {
  return { step: "worker.assignment", lane, worker_assignment: selection(id) };
}

function attempt(id: string, fields: Row, lane = LANE): Row {
  return { step: "worker.attempt", lane, selection_assignment_id: id, success: true, model: PIN,
    requested_model: PIN, routed_model: PIN, ...fields };
}

test("test/routing/paired-trial-served-model-evidence.test.ts joins worker receipts with observed models and verified reasons", async (t) => {
  const root = ownedFixtureDir(t, "paired-trial-served-model").dir;
  const args = { cwd: root, config: { root } as Config, prompt: "sealed copy", settingsFile: "settings.json",
    permissionMode: "bypassPermissions" as const, model: PIN };
  const providerFailed = new Error("provider stopped");
  const observed = codexServedModel([MODEL]);
  const unnamed = codexServedModel([]);
  const returned: WorkerResult = { provider: "cash", sessionId: "", model: PIN, effort: "high",
    costUsd: 0, numTurns: 1, text: "", blocks: [], stderr: "", subtype: "success", isError: false, apiError: false,
    permissionDenials: [], childEnvKeys: [], modelUsage: {}, compactionEvents: [], qualitySuspect: false,
    tokens: { input: 2, output: 1, cacheRead: 0, cacheCreation: 0 } };
  for (const [id, evidence, throws] of [
    ["returned-model", cashServedModel([MODEL]), false],
    ["returned-reason", cashServedModel([undefined]), false],
    ["thrown-model", observed, true],
    ["thrown-reason", unnamed, true],
  ] as const) {
    const spawn = benchmarkNonDispatchSpawn(LANE, async (workerArgs) => {
      workerArgs.onSelectionAssignment?.(selection(id, throws ? "codex" : "cash"));
      if (throws) throw withObservedServedModel(providerFailed, evidence);
      return { ...returned, ...evidence };
    });
    if (throws) await assert.rejects(spawn(args), (error) => error === providerFailed);
    else await spawn(args);
  }

  const read = readLedgerUnionRecordsSync(join(root, "state"), { refuseIncomplete: true });
  assert.ok(read.ok);
  const attempts = read.rows.filter((row) => row.step === "worker.attempt");
  assert.deepEqual(attempts.map((row) => [row.selection_assignment_id, row.served_model, row.served_model_reason]), [
    ["returned-model", MODEL, undefined], ["returned-reason", null, CASH_SERVED_MODEL_REASONS.unnamed],
    ["thrown-model", MODEL, undefined], ["thrown-reason", null, CODEX_SERVED_MODEL_REASON],
  ]);

  const legacy = [
    assignment("unrecorded"), attempt("unrecorded", {}),
    assignment("generic"), attempt("generic", { served_model_reason: GENERIC_REASON }),
    assignment("unknown"), attempt("unknown", { served_model_reason: "unrecognized provider detail" }),
    assignment("unreadable"), attempt("unreadable", { served_model_reason: CODEX_SESSION_SERVED_MODEL_REASONS.unreadable }),
    assignment("known"), attempt("known", { served_model_reason: CODEX_SESSION_SERVED_MODEL_REASONS.unnamed }, "unknown"),
  ];
  const paired = benchmarkEvidenceByLane([...read.rows, ...legacy], NOW).get(LANE)!;
  assert.deepEqual(laneFieldCoverage(paired).servedModel, { observed: 2, denominator: 9 });
  assert.equal(paired.modelEvidence.servedDifferentFromSelected, 2);
  assert.deepEqual(paired.servedModelAbsences, { unresolved: 4, verifiedReasons: {
    [CASH_SERVED_MODEL_REASONS.unnamed]: 1, [CODEX_SERVED_MODEL_REASON]: 1, [CODEX_SESSION_SERVED_MODEL_REASONS.unnamed]: 1,
  } });
});

test("paired-trial served-model diagnostics preserve advisory coverage accounting", (t) => {
  const stateDir = ownedFixtureDir(t, "paired-trial-coverage-floor").dir;
  const joined = Array.from({ length: 20 }, (_, i) => {
    const id = String(i);
    const fields = i < 17 ? { served_model: MODEL, served_model_reason: CODEX_SERVED_MODEL_REASON }
      : { served_model: null, served_model_reason: i < 19 ? CODEX_SERVED_MODEL_REASON : GENERIC_REASON };
    return [assignment(id), attempt(id, { ...fields, tokens: { input: 2, output: 1 }, total_cost_usd: 1 })];
  }).flat();
  const rows = [...joined, assignment("pending"), attempt("unmatched", { served_model_reason: CODEX_SERVED_MODEL_REASON }),
    assignment("review", "review"), attempt("review", { served_model_reason: CODEX_SERVED_MODEL_REASON }, "review")];
  const byLane = benchmarkEvidenceByLane(rows, NOW);
  assert.deepEqual(laneFieldCoverage(byLane.get(LANE)!), {
    assignment: { observed: 20, denominator: 21 }, outcome: { observed: 20, denominator: 21 },
    servedModel: { observed: 17, denominator: 20 }, tokens: { observed: 20, denominator: 20 }, cost: { observed: 20, denominator: 20 },
  });
  assert.deepEqual(laneFieldCoverage(byLane.get("review")!).servedModel, { observed: 0, denominator: 1 });
  assert.equal(byLane.get("review")!.servedModelAbsences, undefined);

  const filed: string[] = [];
  const logs: Row[] = [];
  const pass = runEvidenceCoverageGardener({ stateDir, clock: fixedClock(Date.parse(NOW)), readRows: () => ({ ok: true, rows }),
    file: (followup) => filed.push(followup.raw), log: (step, fields) => logs.push({ step, ...fields }) });
  const diagnostics = { unresolved: 1, verifiedReasons: { [CODEX_SERVED_MODEL_REASON]: 2 } };
  assert.deepEqual(pass, {
    ran: true, deferred: 0, failed: [], updated: [], filed: ["evidence-coverage-paired-trial-served-model"],
    gaps: [{ lane: LANE, field: "servedModel", kind: "below-floor", observed: 17, denominator: 20,
      floor: 0.9, firstSeenAt: NOW, servedModelAbsences: diagnostics }],
    insufficient: ["assignment", "outcome", "servedModel", "tokens", "cost"].map((field) => ({ lane: "review", field, denominator: 1 })),
    servedModelAbsences: diagnostics,
  });
  assert.deepEqual(logs.find((row) => row.step === "evidence_coverage.pass")?.paired_trial_served_model_absences, diagnostics);
  assert.equal(filed.length, 1);
  assert.match(filed[0]!, /17\/20 joined worker calls \(85\.0%\).*2 verified absences.*1 unresolved/);
  assert.match(filed[0]!, /This follow-up never gates a PR or blocks work/);

  assert.deepEqual(mcnemarExact([{ paid: "pass", control: "fail" }, { paid: "pass", control: "pass" }]),
    { pairs: 2, bothPass: 1, paidOnly: 1, controlOnly: 0, bothFail: 0, discordant: 1, pValue: 1 });
});

const SUFFIXED_MIXED = `${CASH_SERVED_MODEL_REASONS.mixed}: model-a, model-b`;

function absencesOf(reasons: readonly string[]) {
  const rows = reasons.flatMap((reason, i) => [assignment(String(i)), attempt(String(i), { served_model_reason: reason })]);
  return benchmarkEvidenceByLane(rows, NOW).get(LANE)!.servedModelAbsences;
}

test("W1-T20736 criterion 1: a suffixed mixed reason counts as a verified absence under the bare reason", () => {
  assert.deepEqual(absencesOf([SUFFIXED_MIXED]), { unresolved: 0, verifiedReasons: { [CASH_SERVED_MODEL_REASONS.mixed]: 1 } });
});

test("W1-T20736 criterion 2: two different suffixed mixed reasons land in one verified key", () => {
  assert.deepEqual(absencesOf([SUFFIXED_MIXED, `${CASH_SERVED_MODEL_REASONS.mixed}: model-c, model-d`]),
    { unresolved: 0, verifiedReasons: { [CASH_SERVED_MODEL_REASONS.mixed]: 2 } });
});

test("W1-T20736 criterion 3: an exact listed reason keeps its own verified key", () => {
  const listed = [CODEX_SERVED_MODEL_REASON, CODEX_SESSION_SERVED_MODEL_REASONS.unnamed,
    CASH_SERVED_MODEL_REASONS.noResponse, CASH_SERVED_MODEL_REASONS.unnamed, CASH_SERVED_MODEL_REASONS.mixed,
    "no assistant message in the stream reported a real model before the call ended"];
  // The suffixed row joins the exact mixed row; every other key stays its own.
  assert.deepEqual(absencesOf([...listed, SUFFIXED_MIXED]), { unresolved: 0,
    verifiedReasons: { ...Object.fromEntries(listed.map((reason) => [reason, 1])), [CASH_SERVED_MODEL_REASONS.mixed]: 2 } });
});

test("W1-T20736 criterion 4: an unlisted served-model reason stays unresolved", () => {
  const unlisted = [GENERIC_REASON, `${CASH_SERVED_MODEL_REASONS.mixed} without the separator`,
    `${CASH_SERVED_MODEL_REASONS.unnamed}: model-a`];
  assert.deepEqual(absencesOf([...unlisted, SUFFIXED_MIXED]),
    { unresolved: 3, verifiedReasons: { [CASH_SERVED_MODEL_REASONS.mixed]: 1 } });
});
