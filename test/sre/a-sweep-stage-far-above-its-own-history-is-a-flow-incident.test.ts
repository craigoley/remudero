// W1-T17574: a full-sweep stage that stays far above its own history for three passes is a flow incident.
// The fixture is the fleet's real sweep.full_prelude rows from 2026-12-14 to 2026-12-20 (ts, step, elapsed_ms,
// stages). On 2026-12-20 main_health went from seconds to 15-40 minutes a pass and nothing named it for hours.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { listFeedback } from "#src/lib/feedback.js";
import { evaluateFleetFlowDetectors, type FleetFlowRow } from "#src/lib/fleet-flow-detectors.js";
import { appendLedger } from "#src/lib/ledger.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { runSreLanePass, SRE_LANE_DETECTORS, SRE_LANE_FLOW_SLICE } from "#src/lib/sre-lane.js";
import {
  judgeSweepStages,
  SWEEP_STAGE_DETECTOR_ID,
  SWEEP_STAGE_POLICY,
  sweepStageRegressionDetector,
} from "#src/lib/sweep-stage-regression-detector.js";
import { createFullPreludeTimer } from "#src/lib/sweep.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const FIXTURE = join(REPO_ROOT, "test/fixtures/sweep-stage-timings/full-prelude-2026-12.ndjson");
const ROWS: FleetFlowRow[] = readFileSync(FIXTURE, "utf8").trim().split("\n").map((line) => JSON.parse(line));
const PASSES = ROWS.map((row) => Date.parse(String(row.ts)));
const at = (iso: string) => Date.parse(iso);
// The regression's run of slow passes: its first, second and third.
const FIRST_SLOW = "2026-12-20T10:51:02.123Z";
const SECOND_SLOW = "2026-12-20T11:46:22.203Z";
const THIRD_SLOW = "2026-12-20T13:01:22.970Z";

function stateDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-sweep-stage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The incident events a lane pass wrote to the state dir's live ledger. */
function incidentEvents(dir: string): Record<string, unknown>[] {
  return readFileSync(join(dir, LEDGER_FILENAME), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .filter((row) => row.step === "incident.event");
}

function judged(nowIso: string, stage: string, rows: readonly FleetFlowRow[] = ROWS) {
  const found = judgeSweepStages(rows, at(nowIso)).find((j) => j.stage === stage);
  assert.ok(found, `control: ${stage} is judged at ${nowIso}`);
  return found;
}

test("W1-T17574 replayed over the real sweep timings the detector raises main_health once at its third slow pass", async (t) => {
  assert.equal(ROWS.length, 636, "control: the fixture is the week's 636 real passes");
  assert.ok(ROWS.every((row) => row.step === "sweep.full_prelude" && String(row.ts) >= "2026-12-14" && String(row.ts) < "2026-12-21"));

  // Pure replay: the detector judged at every real pass, as a lane pass right after it would.
  const detector = sweepStageRegressionDetector();
  const firing = new Map<string, number>();
  for (const nowMs of PASSES) {
    const window = ROWS.filter((_, i) => PASSES[i]! > nowMs - SWEEP_STAGE_POLICY.longMs && PASSES[i]! <= nowMs);
    for (const finding of detector.evaluate(window, nowMs, [])) {
      if (finding.measured > 0 && !firing.has(`${finding.name} ${finding.subject}`)) firing.set(`${finding.name} ${finding.subject}`, nowMs);
    }
  }
  assert.deepEqual([...firing].map(([key, ms]) => [key, fixedClock(ms).iso()]), [
    [`${SWEEP_STAGE_DETECTOR_ID}:main_health stage=main_health since=${FIRST_SLOW}`, THIRD_SLOW],
  ]);

  // The same week through the real shared evaluator and its persisted store, at every pass and at a 15-minute lane
  // cadence: one incident event, at the third slow pass or the first lane pass after it.
  const TICK_MS = 15 * 60_000;
  const lanePasses = Array.from({ length: Math.floor((PASSES.at(-1)! - PASSES[0]!) / TICK_MS) + 1 }, (_, i) => PASSES[0]! + i * TICK_MS);
  const firstLanePassAfter = PASSES[0]! + Math.ceil((at(THIRD_SLOW) - PASSES[0]!) / TICK_MS) * TICK_MS;
  for (const [cadence, ticks, expected] of [["every pass", PASSES, at(THIRD_SLOW)], ["15 minutes", lanePasses, firstLanePassAfter]] as const) {
    const dir = stateDir(t);
    const written: Record<string, unknown>[] = [];
    const detectors = [sweepStageRegressionDetector()];
    for (const nowMs of ticks) {
      const events = await evaluateFleetFlowDetectors({ stateDir: dir, detectors, nowMs, readRows: () => ROWS, writeEvent: () => {} });
      written.push(...events.map((event) => ({ ...event, at: nowMs })));
    }
    assert.deepEqual(written.map((w) => [w.name, w.subject, fixedClock(Number(w.at)).iso()]), [
      [`${SWEEP_STAGE_DETECTOR_ID}:main_health`, `stage=main_health since=${FIRST_SLOW}`, fixedClock(expected).iso()],
    ], cadence);
    assert.equal(written[0]!.measured, 1_403_851 - 85_976, `${cadence}: the excess over the stage's own p90`);
  }
});

test("W1-T17574 a short spike, a small excess and a thin history raise no finding", () => {
  // A SHORT SPIKE: escalation_answers was slow for two passes (513 s against its own 73 s bound), then recovered.
  const spike = judged("2026-12-16T14:41:11.215Z", "escalation_answers");
  assert.equal(spike.slowPasses, 2, "control: two slow passes in a row");
  const next = PASSES.find((ms) => ms > at("2026-12-16T14:41:11.215Z"))!;
  assert.equal(judgeSweepStages(ROWS, next).find((j) => j.stage === "escalation_answers")!.slowPasses, 0);

  // A SMALL EXCESS: main_health stayed above its own p90 for three passes on 2026-12-15, by less than half a pass.
  const smallAt = PASSES.indexOf(at("2026-12-15T13:10:00.690Z"));
  for (const i of [smallAt - 2, smallAt - 1, smallAt]) {
    const small = judged(fixedClock(PASSES[i]!).iso(), "main_health");
    assert.ok(small.measuredMs > small.bound!, "control: above its own p90");
    assert.ok(small.measuredMs - small.bound! <= small.typicalMs! / 2, "control: by less than half a typical pass");
    assert.equal(small.slowPasses, 0);
  }

  // A THIN HISTORY: the regression's own three slow passes with only 17 earlier passes in the window.
  const third = PASSES.indexOf(at(THIRD_SLOW));
  const thin = judged(THIRD_SLOW, "main_health", ROWS.slice(third - 19, third + 1));
  assert.deepEqual([thin.bound, thin.slowPasses], [undefined, 0]);
  assert.equal(judged(THIRD_SLOW, "main_health").slowPasses, 3, "control: with its history the same pass is the third");

  // None of the three is a finding over the week's real rows: only main_health's run on 2026-12-20 is.
  const detector = sweepStageRegressionDetector();
  for (const [nowIso, rows] of [
    ["2026-12-16T14:41:11.215Z", ROWS], [fixedClock(next).iso(), ROWS], ["2026-12-15T13:10:00.690Z", ROWS],
    [THIRD_SLOW, ROWS.slice(third - 19, third + 1)],
  ] as const) {
    assert.deepEqual(detector.evaluate(rows, at(nowIso), []).filter((f) => f.measured > 0), [], nowIso);
  }
  // Rows that are no pass are not judged: another step, no time, no stages, or a stage time that is not a number.
  const odd: FleetFlowRow[] = [
    { ts: THIRD_SLOW, step: "sweep.full_tail", elapsed_ms: 1, stages: { main_health: 1 } },
    { ts: "never", step: "sweep.full_prelude", elapsed_ms: 1, stages: { main_health: 1 } },
    { ts: THIRD_SLOW, step: "sweep.full_prelude", elapsed_ms: "1", stages: { main_health: 1 } },
    { ts: THIRD_SLOW, step: "sweep.full_prelude", elapsed_ms: 1, stages: [1] },
    { ts: THIRD_SLOW, step: "sweep.full_prelude", elapsed_ms: 1, stages: { main_health: "1" } },
  ];
  assert.deepEqual(judgeSweepStages(odd, at(THIRD_SLOW)), []);
});

test("W1-T17574 the SRE lane turns a sweep-stage finding into one flow incident", async (t) => {
  assert.ok(SRE_LANE_DETECTORS.some((d) => d.id === SWEEP_STAGE_DETECTOR_ID), "registered beside the other flow detectors");
  assert.ok(SRE_LANE_FLOW_SLICE.steps.includes("sweep.full_prelude"), "the lane's flow slice reads its step");
  const dir = stateDir(t);
  const ledger = join(dir, LEDGER_FILENAME);
  // The week as the sweep writes it: its run envelope, and the third slow pass re-made by the real prelude timer.
  const third = ROWS.find((row) => row.ts === THIRD_SLOW)!;
  const stages = third.stages as Record<string, number>;
  const ticks = [0];
  for (const ms of Object.values(stages)) ticks.push(ticks.at(-1)!, ticks.at(-1)! + ms);
  ticks.push(Number(third.elapsed_ms));
  let written: Record<string, unknown> | undefined;
  const timer = createFullPreludeTimer((fields) => { written = fields; }, () => ticks.shift()!);
  for (const stage of Object.keys(stages)) await timer.time(stage, async () => undefined);
  timer.write(true);
  assert.deepEqual([written!.elapsed_ms, written!.stages], [third.elapsed_ms, third.stages], "control: the timer re-makes the real row");
  const append = (row: FleetFlowRow, fields: Record<string, unknown>) => appendLedger(ledger, {
    run_id: `SWEEP-${row.ts}`, task_id: "SWEEP", step: "sweep.full_prelude", lane: "sweep", ...fields,
  }, { clock: fixedClock(Date.parse(String(row.ts))) });
  for (const row of ROWS.filter((r) => String(r.ts) < THIRD_SLOW)) append(row, { elapsed_ms: row.elapsed_ms, stages: row.stages });

  const seen: string[] = [];
  const pass = (nowIso: string) => runSreLanePass({
    stateDir: dir, root: dir, mergedLastDay: () => 1, clock: fixedClock(at(nowIso)),
    readEvents: () => [], hasOpenTask: () => false, framesFor: () => [], mergedPrsSince: () => [], log: () => {},
    runbookPass: async (incident) => {
      seen.push(incident.name);
      return { outcome: "no_match", fileFeedback: true };
    },
  });
  // The second slow pass is not yet an incident; the lane learns its stored history from it.
  assert.equal((await pass(SECOND_SLOW)).filed, undefined);
  assert.deepEqual(incidentEvents(dir), []);
  append(third, written!);
  const result = await pass(THIRD_SLOW);

  const events = incidentEvents(dir);
  assert.equal(events.length, 1);
  const { message, fingerprint } = events[0]!;
  assert.deepEqual(events[0], {
    ...events[0], task_id: "INCIDENT", kind: "flow", source: "sre-lane", template_id: "sre-lane.flow-finding",
    name: `${SWEEP_STAGE_DETECTOR_ID}:main_health`, subject: `stage=main_health since=${FIRST_SLOW}`,
    population: "sweep-stage", measured: 1_403_851 - 85_976, ts: THIRD_SLOW,
  });
  assert.match(String(message),
    /^stage=main_health since=2026-12-20T10:51:02\.123Z measured_ms=1403851 bound_ms=85976 typical_pass_ms=\d+ slow_passes=3 /);
  assert.equal(result.filed, fingerprint);
  assert.deepEqual(seen, [`${SWEEP_STAGE_DETECTOR_ID}:main_health`]);
  assert.equal(listFeedback(dir).length, 1);
});
