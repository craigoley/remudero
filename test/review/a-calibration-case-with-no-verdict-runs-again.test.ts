import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import * as cal from "#src/lib/reviewer-calibration.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const SONNET: cal.CalibrationModel = { provider: "claude", model: "claude-sonnet-5-5" };
const SOL: cal.CalibrationModel = { provider: "codex", model: "gpt-6.2-sol" };

async function frozen(
  t: TestContext,
  result: (c: cal.CalibrationCase, model: cal.CalibrationModel) => cal.CalibrationCaseResult,
  models = [SONNET],
) {
  const outcomes: cal.CalibrationOutcomeInput[] = [];
  const reviewed = new Map<string, cal.CalibrationReviewedHead>();
  function addEscapes() {
    const offset = outcomes.length;
    for (let i = offset; i < offset + 20; i++) {
      const head = (i + 1).toString(16).padStart(40, "0");
      const merge = (i + 1000).toString(16).padStart(40, "0");
      outcomes.push({ task_id: `W1-T${9000 + i}`, head_sha: head, merge_sha: merge, outcome: "reverted" });
      reviewed.set(head, { prUrl: `https://github.com/acme/remudero/pull/${i + 1}`, risk: "high", incumbent: SONNET });
    }
  }
  addEscapes();
  const rows: Array<Record<string, unknown>> = [];
  const cases = () => rows.filter((r) => r.step === cal.REVIEW_CALIBRATION_CASE_STEP);
  const ports: cal.ReviewerCalibrationPorts = {
    stateDir: ownedFixtureDir(t, "calibration-retry").dir,
    clock: fixedClock(Date.parse("2026-12-01T00:00:00Z")),
    readOutcomes: async () => outcomes,
    readReviewedHeads: async () => reviewed,
    readPriorRows: async () => ({ cases: cases(), results: rows.filter((r) => r.step === cal.REVIEW_CALIBRATION_RESULT_STEP) }),
    models: async () => models,
    idleSignal: async () => ({
      liveness: { state: "up", quiet: true },
      headroom: { billingMode: "subscription", session: { percentUsed: 12 }, weekly: [{ label: "all models", percentUsed: 30 }] },
    }),
    runCase: async (c, m) => result(c, m),
    log: (row) => rows.push(row),
    cashCaseReserveUsd: 1,
    casesPerPass: 1,
  };
  const pass = () => cal.scoreReviewersAgainstKnownAnswers(ports);
  const first = await pass();
  assert.equal(first.epoch, 1);
  assert.equal(first.ran, 0);
  return { pass, cases, ports, addEscapes };
}

test("calibration retry criterion 1: a cut-off case runs again until it has a verdict", async (t) => {
  let attempts = 0;
  const { pass, cases } = await frozen(t, (c, m) => ++attempts <= 2
    ? cal.calibrationCaseResult(c, m, [], { code: 124 })
    : { verdict: c.expected, costUsd: 0 });

  for (let i = 0; i < 3; i++) assert.equal((await pass()).ran, 1);
  const [first, second, third] = cases();
  assert.ok(first && second && third);
  assert.deepEqual([second.case_id, third.case_id], [first.case_id, first.case_id]);
  assert.ok(cases().every((r) => r.provider === SONNET.provider && r.model === SONNET.model));
  assert.deepEqual(cases().map((r) => r.verdict), [null, null, "FAIL"]);
});

test("calibration retry criterion 2: a case that never gives a verdict stops after three runs", async (t) => {
  const { pass, cases } = await frozen(t, (c, m) => cal.calibrationCaseResult(c, m, [], { code: 124 }));

  for (let i = 0; i < 5; i++) {
    const result = await pass();
    assert.equal(result.epoch, 1);
    assert.equal(result.ran, 1, "each attempt consumes one slot in the pass");
  }
  const ids = cases().map((r) => r.case_id);
  assert.equal(ids.length, 5);
  assert.notEqual(ids[3], ids[0], "the fourth pass starts the next case");
  assert.deepEqual(ids, [ids[0], ids[0], ids[0], ids[3], ids[3]]);
  assert.ok(cases().every((r) => r.verdict === null));
});

test("calibration retry criterion 3: a case with a verdict is not run again", async (t) => {
  let solAttempts = 0;
  const { pass, cases } = await frozen(t, (c, m) => {
    if (m === SONNET) return { verdict: "PASS", costUsd: 0 };
    if (++solAttempts === 1) return cal.calibrationCaseResult(c, m, [], { code: 124 });
    return { verdict: "FAIL", costUsd: 0 };
  }, [SONNET, SOL]);

  for (let i = 0; i < 5; i++) {
    const result = await pass();
    assert.equal(result.epoch, 1);
    assert.equal(result.ran, 1);
  }
  const rows = cases();
  assert.equal(rows.length, 5);
  const first = rows[0]!.case_id;
  const next = rows[3]!.case_id;
  assert.notEqual(next, first);
  assert.deepEqual(rows.map((r) => [r.case_id, r.model, r.verdict]), [
    [first, SONNET.model, "PASS"],
    [first, SOL.model, null],
    [first, SOL.model, "FAIL"],
    [next, SONNET.model, "PASS"],
    [next, SOL.model, "FAIL"],
  ]);
});

test("a divergence incident holds the epoch until its last case exhausts its attempts", async (t) => {
  let pendingCase: string | undefined;
  const { pass, cases, ports, addEscapes } = await frozen(t, (c, m) => {
    if (m === SOL) {
      pendingCase ??= c.caseId;
      if (c.caseId === pendingCase) return cal.calibrationCaseResult(c, m, [], { code: 124 });
    }
    return { verdict: c.expected, costUsd: 0 };
  }, [SONNET, SOL]);
  ports.divergenceIncidents = async () => [{ id: "model-divergence", provider: SOL.provider, model: SOL.model, baselineModels: [SONNET.model] }];
  ports.capacity = async (provider) => ({ provider, readable: true, windows: [{ name: "weekly", usedPercent: 10 }] });
  ports.reservePercent = 20;
  ports.casesPerPass = 40;
  assert.equal((await pass()).ran, 40);
  assert.ok(pendingCase);

  addEscapes();
  ports.casesPerPass = 1;
  for (let i = 0; i < 2; i++) {
    const result = await pass();
    assert.equal(result.epoch, 1);
    assert.equal(result.ran, 1);
    assert.ok(result.decisions.every((d) => !d.decided));
  }
  assert.equal(cases().filter((r) => r.case_id === pendingCase && r.model === SOL.model && r.verdict === null).length, 3);
  const released = await pass();
  assert.equal(released.epoch, 2);
  assert.equal(released.ran, 0);
});
