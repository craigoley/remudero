// OBSERVED on core 2026-12-27: a restart 2 h 46 min into a measurement run came when only the last closing step was left. The
// complete report was thrown away, and the second attempt began at the first step.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Clock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { measurementCadenceChildLogPath, measurementCadenceChildMain, measurementCadenceChildRunner, noteMeasurementCadencePhase,
  readMeasurementCadenceCompletions, type MeasurementCadenceRunResult } from "#src/lib/measurement-cadence.js";
import { readMeasurementRunHistory } from "#src/lib/measurement-run-health.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { buildMeasurementCadenceDaemonHooks } from "#test/helpers/run-task-test.js";

type Hooks = Parameters<typeof buildMeasurementCadenceDaemonHooks>[0];
type Step = "report" | "calibration" | "pairs" | "exam";

/** The real runner, child body and cadence over one state directory; only the process and what each step would ask are fakes. */
function fleet(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}kept-report-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state"), statePath = join(stateDir, "measurement-cadence-child.json");
  mkdirSync(stateDir);
  writeFileSync(join(stateDir, "ledger.ndjson"), "");
  let alive = false, pid = 100, reports = 0;
  const runner = measurementCadenceChildRunner({ statePath, pollMs: 1, isAlive: () => alive, spawn: () => { alive = true; return ++pid; } });
  const start = (fire = false) => {
    const outcome = runner.start({ fire });
    if (outcome.kind !== "none") void outcome.settled?.catch(() => undefined);
    return outcome;
  };
  /** Runs the live attempt and answers the steps it ran. `cutAt` ends its process in that step: its state file stays as it was then. */
  const attempt = async (cutAt?: Step): Promise<Step[]> => {
    const steps: Step[] = [];
    let atDeath: string | undefined;
    const enter = (step: Step): void => {
      steps.push(step);
      if (step !== cutAt) return;
      atDeath = readFileSync(statePath, "utf8");
      throw new Error("the process ends here");
    };
    const hooks = buildMeasurementCadenceDaemonHooks({
      config: { root } as Config, modelTrials: [], recordFire: false, creditedMergedIds: () => new Set(), proofDebtInput: () => undefined,
      verifyHumanCadenceResult: async () => ({}), successorWatch: async () => ({}),
      measurementReport: async () => {
        enter("report");
        noteMeasurementCadencePhase("spend_per_merged");
        return { knowledge: { status: "measured" }, reportNumber: ++reports };
      },
      reviewerCalibration: (_config: Config, clock: Clock) => {
        enter("calibration");
        return { stateDir, clock, log: () => undefined, models: () => Promise.reject(new Error("no model in this fixture")) };
      },
      scoreShadowPairs: async () => { enter("pairs"); return 0; },
      get riskJudgeExam() { enter("exam"); return { spawn: () => assert.fail("no question is asked"), usage: async () => undefined }; },
    } as unknown as Hooks);
    const { runId } = JSON.parse(readFileSync(statePath, "utf8")) as { runId: string };
    await measurementCadenceChildMain(statePath, runId, hooks.runMeasurementCadence);
    alive = false;
    if (atDeath !== undefined) {
      writeFileSync(statePath, atDeath);
      writeFileSync(measurementCadenceChildLogPath(statePath), "");
    }
    return steps;
  };
  const result = async (outcome: ReturnType<typeof start>) => {
    assert.ok(outcome.kind !== "none" && outcome.settled);
    return await outcome.settled as MeasurementCadenceRunResult & { reportNumber: number };
  };
  return { stateDir, runner, start, attempt, result };
}

test("W1-T19261 criterion 1: a second attempt keeps the complete report and starts at the closing step that was cut off", async (t) => {
  const f = fleet(t);
  f.start(true);
  assert.deepEqual(await f.attempt("exam"), ["report", "calibration", "pairs", "exam"]);
  const second = f.start();
  assert.equal(second.kind, "restarted");
  assert.deepEqual(await f.attempt(), ["exam"], "no model is asked again about what the first attempt settled");
  const { reportNumber, stepHeapPeakMb } = await f.result(second);
  assert.equal(reportNumber, 1);
  assert.ok(stepHeapPeakMb?.spend_per_merged && stepHeapPeakMb.risk_judge_exam, "the result names the steps of both attempts");
  const [completion] = await readMeasurementCadenceCompletions(f.stateDir);
  assert.equal(completion?.attempt, 1, "the attempt that made the report is the one that completed it");

  const g = fleet(t);
  g.start(true);
  await g.attempt("calibration");
  g.start();
  assert.deepEqual(await g.attempt(), ["calibration", "pairs", "exam"], "a closing step that did not end is run again");
});

test("W1-T19261 criterion 2: a complete report counts when the last attempt dies too, and the next run makes its own", async (t) => {
  const f = fleet(t);
  f.start(true);
  await f.attempt("calibration");
  f.start();
  await f.attempt("calibration");
  const last = f.start(true);
  assert.equal(last.kind, "kept_report");
  assert.equal((await f.result(last)).reportNumber, 1);
  assert.equal(f.runner.pending(), false);
  const history = readMeasurementRunHistory(f.stateDir);
  assert.ok(history?.lastFinishedAt);
  assert.equal(history.unfinished, undefined, "the run is not counted as lost");

  const next = f.start(true);
  assert.equal(next.kind, "started");
  assert.deepEqual(await f.attempt(), ["report", "calibration", "pairs", "exam"]);
  assert.equal((await f.result(next)).reportNumber, 2);
});

test("W1-T19261: a run cut off before its report is complete starts over once and is then lost, as before", async (t) => {
  const f = fleet(t);
  f.start(true);
  await f.attempt("report");
  assert.equal(f.start().kind, "restarted");
  assert.deepEqual(await f.attempt("report"), ["report"]);
  assert.equal(f.start().kind, "discarded");
  assert.equal(readMeasurementRunHistory(f.stateDir)?.unfinished?.runs, 1);
});
