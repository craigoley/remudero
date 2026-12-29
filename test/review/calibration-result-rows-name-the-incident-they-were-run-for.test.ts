/**
 * W1-T16383 — CALIBRATION RESULT ROWS NAME THE INCIDENT THEY WERE RUN FOR.
 *
 * Every reviewer and ledger seam is a fake; the epoch is frozen by the real pass into a real state directory.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";

import { clockFromMillisFn } from "#src/lib/clock.js";
import * as cal from "#src/lib/reviewer-calibration.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const INCIDENT_ID = "reviewer-model-divergence-gpt-6.2-sol";
const sha = (label: string): string => createHash("sha1").update(label).digest("hex");
const MODELS: cal.CalibrationModel[] = [
  { provider: "claude", model: "claude-sonnet-5-5" },
  { provider: "codex", model: "gpt-6.2-sol" },
];

function fakePorts(stateDir: string, rows: Row[], incidentId?: string): cal.ReviewerCalibrationPorts {
  const clock = clockFromMillisFn(() => T0);
  const outcomes: cal.CalibrationOutcomeInput[] = [];
  const reviewed = new Map<string, cal.CalibrationReviewedHead>();
  for (let i = 0; i < 40; i++) {
    const head = sha(`head-${i}`);
    outcomes.push({ task_id: `W1-T${9000 + i}`, head_sha: head, merge_sha: sha(`merge-${i}`), outcome: i < 20 ? "reverted" : "clean" });
    reviewed.set(head, { prUrl: `https://github.com/acme/remudero/pull/${100 + i}`, risk: "high", incumbent: MODELS[0]! });
  }
  return {
    stateDir,
    clock,
    readOutcomes: async () => outcomes,
    readReviewedHeads: async () => reviewed,
    readPriorRows: async () => ({ cases: rows.filter((r) => r.step === cal.REVIEW_CALIBRATION_CASE_STEP), results: [] }),
    models: async () => MODELS,
    idleSignal: async () => ({ liveness: { state: "up" } }),
    runCase: async (c) => ({ verdict: c.expected, costUsd: 0 }),
    log: (row) => rows.push(row),
    cashCaseReserveUsd: 1,
    casesPerPass: 2,
    ...(incidentId === undefined ? {} : { incidentId }),
  };
}

const results = (rows: Row[], outcome: string): Row[] => rows.filter((r) => r.step === cal.REVIEW_CALIBRATION_RESULT_STEP && r.outcome === outcome);

/** The freezing pass (`no-cases`), then a pass on a busy fleet: an idle-gate refusal and another `no-cases` row per model. */
async function busyPasses(t: TestContext, incidentId?: string): Promise<Row[]> {
  const stateDir = ownedFixtureDir(t, "w1t16383-busy").dir;
  const rows: Row[] = [];
  await cal.scoreReviewersAgainstKnownAnswers(fakePorts(stateDir, rows, incidentId));
  await cal.scoreReviewersAgainstKnownAnswers(fakePorts(stateDir, rows, incidentId));
  return rows;
}

/** The freezing pass, then a pass on a quiet fleet that runs cases and writes `scored` rows. */
async function scoringPasses(t: TestContext, incidentId?: string): Promise<Row[]> {
  const stateDir = ownedFixtureDir(t, "w1t16383-scoring").dir;
  const rows: Row[] = [];
  await cal.scoreReviewersAgainstKnownAnswers(fakePorts(stateDir, rows, incidentId));
  const quiet = fakePorts(stateDir, rows, incidentId);
  quiet.idleSignal = async () => ({ liveness: { state: "up", quiet: true }, headroom: { billingMode: "subscription", weekly: [{ label: "all models", percentUsed: 10 }] } });
  assert.equal((await cal.scoreReviewersAgainstKnownAnswers(quiet)).ran, 2);
  return rows;
}

test("a calibration pass run for an incident stamps its incident_id on every scored result row", async (t) => {
  const rows = await scoringPasses(t, INCIDENT_ID);
  const scored = results(rows, "scored");
  assert.equal(scored.length, MODELS.length);
  assert.ok(scored.every((r) => r.incident_id === INCIDENT_ID));
  // The freezing pass's `no-cases` rows are result rows too; case rows are unchanged.
  assert.ok(results(rows, "no-cases").every((r) => r.incident_id === INCIDENT_ID));
  const cases = rows.filter((r) => r.step === cal.REVIEW_CALIBRATION_CASE_STEP);
  assert.equal(cases.length, 2);
  assert.ok(cases.every((r) => !("incident_id" in r)));
});

test("a calibration pass run for an incident stamps its incident_id on its refused result row", async (t) => {
  const refused = results(await busyPasses(t, INCIDENT_ID), "refused");
  assert.equal(refused.length, 1);
  assert.equal(refused[0]!.incident_id, INCIDENT_ID);
});

test("a calibration pass run without an incident writes result rows with no incident_id key", async (t) => {
  const stamped = [...(await busyPasses(t, INCIDENT_ID)), ...(await scoringPasses(t, INCIDENT_ID))];
  const plain = [...(await busyPasses(t)), ...(await scoringPasses(t))];
  const resultRows = (rows: Row[]): Row[] => rows.filter((r) => r.step === cal.REVIEW_CALIBRATION_RESULT_STEP);
  assert.deepEqual(new Set(resultRows(plain).map((r) => r.outcome)), new Set(["no-cases", "refused", "scored"]));
  assert.ok(resultRows(plain).every((r) => !("incident_id" in r)));
  // Positive control: the same passes do write the key once an incident is named, and no other key changes.
  assert.ok(resultRows(stamped).every((r) => r.incident_id === INCIDENT_ID));
  assert.deepEqual(
    resultRows(stamped).map((r) => Object.keys(r).filter((k) => k !== "incident_id")),
    resultRows(plain).map((r) => Object.keys(r)),
  );
});

async function scoringPassesWithOpenIncidents(t: TestContext, incidentId: string): Promise<Row[]> {
  const stateDir = ownedFixtureDir(t, "w1t19893-incidents").dir;
  const rows: Row[] = [];
  const ports: cal.ReviewerCalibrationPorts = {
    ...fakePorts(stateDir, rows, incidentId),
    divergenceIncidents: async () => [
      { id: INCIDENT_ID, ...MODELS[1]!, baselineModels: [MODELS[0]!.model] },
      { id: "reviewer-model-divergence-sonnet", ...MODELS[0]!, baselineModels: [MODELS[1]!.model] },
    ],
    capacity: async (provider) => ({ provider, readable: true, windows: [{ name: "weekly", usedPercent: 10 }] }),
    reservePercent: 20,
  };
  await cal.scoreReviewersAgainstKnownAnswers(ports);
  assert.equal((await cal.scoreReviewersAgainstKnownAnswers(ports)).ran, 2);
  return rows.filter((r) => r.step === cal.REVIEW_CALIBRATION_RESULT_STEP);
}

test("W1-T19893 criterion 1: an explicit incident selects its own baselines", async (t) => {
  const incidentId = "reviewer-model-divergence-sonnet";
  const rows = await scoringPassesWithOpenIncidents(t, incidentId);
  assert.equal(rows.length, 2 * MODELS.length);
  assert.deepEqual(new Set(rows.map((r) => r.outcome)), new Set(["no-cases", "scored"]));
  for (const row of rows) {
    assert.equal(row.incident_id, incidentId);
    assert.deepEqual(row.baseline_models, [MODELS[1]!.model]);
  }
});

test("W1-T19893 criterion 2: an unknown explicit incident has no baselines", async (t) => {
  const incidentId = "reviewer-model-divergence-closed";
  const rows = await scoringPassesWithOpenIncidents(t, incidentId);
  assert.equal(rows.length, 2 * MODELS.length);
  assert.deepEqual(new Set(rows.map((r) => r.outcome)), new Set(["no-cases", "scored"]));
  for (const row of rows) {
    assert.equal(row.incident_id, incidentId);
    assert.equal("baseline_models" in row, false);
  }
});

test("W1-T19893 criterion 3: role incident baselines remain on rows without an explicit incident", async (t) => {
  const stateDir = ownedFixtureDir(t, "w1t16383-open").dir;
  const rows: Row[] = [];
  const pass = async (usedPercent: number): Promise<Row[]> => {
    const from = rows.length;
    await cal.scoreReviewersAgainstKnownAnswers({
      ...fakePorts(stateDir, rows),
      divergenceIncidents: async () => [{ id: INCIDENT_ID, model: "gpt-6.2-sol", provider: "codex", baselineModels: ["claude-sonnet-5-5"] }],
      capacity: async (provider) => ({ provider, readable: true, windows: [{ name: "weekly", usedPercent }] }),
      reservePercent: 20,
    });
    return rows.slice(from).filter((r) => r.step === cal.REVIEW_CALIBRATION_RESULT_STEP);
  };
  const frozen = await pass(10); // freezes the epoch
  const refused = (await pass(95)).filter((r) => r.outcome === "refused");
  const scored = (await pass(10)).filter((r) => r.outcome === "scored");
  assert.ok(refused.length > 0);
  assert.equal(scored.length, MODELS.length);
  assert.ok([...refused, ...scored].every((r) => r.incident_id === INCIDENT_ID));
  assert.equal(frozen.length, MODELS.length);
  for (const row of [...frozen, ...scored]) {
    assert.equal(row.incident_id, INCIDENT_ID);
    assert.deepEqual(row.baseline_models, [MODELS[0]!.model]);
  }
});
