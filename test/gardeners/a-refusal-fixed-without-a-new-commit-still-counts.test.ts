import assert from "node:assert/strict";
import test from "node:test";

import { measureGateFireRates, type GateWindowPr } from "#src/lib/gate-fire-rate.js";
import { demotionCandidate } from "#src/lib/gate-gardener.js";

const edited = "acceptance-author-gate";
const quiet = "quiet-gate";
const alwaysRed = "always-red-gate";
const repaired = "repaired-gate";

function run(name: string, conclusion: string, minute = 0, duration = 1) {
  return {
    name,
    status: "COMPLETED",
    conclusion,
    startedAt: `2026-12-29T00:${String(minute).padStart(2, "0")}:00Z`,
    completedAt: `2026-12-29T00:${String(minute + duration).padStart(2, "0")}:00Z`,
  };
}

function measureWindow() {
  const prs: GateWindowPr[] = [
    { number: 1, merged: true, commits: [
      { sha: "first", rollup: [
        run(edited, "SUCCESS", 15, 3),
        run(edited, "FAILURE", 0, 5),
        run(quiet, "SUCCESS"),
        run(alwaysRed, "FAILURE"),
        run(repaired, "FAILURE"),
      ] },
      { sha: "second", rollup: [run(repaired, "SUCCESS")] },
    ] },
    { number: 2, commits: [{ sha: "third", rollup: [
      run(edited, "SUCCESS", 15, 3),
      run(quiet, "SUCCESS"),
      run(alwaysRed, "FAILURE"),
    ] }] },
  ];
  return measureGateFireRates({ prs });
}

test("W1-T19971: a refusal fixed without a new commit keeps the gate off the never-refused list", () => {
  const report = measureWindow();
  assert.deepEqual(report.neverFired, [quiet]);
  assert.equal(report.gates.find(({ gate }) => gate === edited)?.supersededRedRuns, 1);
});

test("W1-T19971: only a gate with no red run at all is proposed for demotion", () => {
  const report = measureWindow();
  assert.equal(demotionCandidate(report, new Set([edited])), undefined);
  assert.equal(demotionCandidate(report, new Set([quiet, edited]))?.target, quiet);
});

test("W1-T19971: the other counts of the window stay as they were", () => {
  const report = measureWindow();
  assert.deepEqual(report.gates.map(({ supersededRedRuns, ...counts }) => ({
    ...counts, supersededRedRuns,
  })), [
    { gate: edited, prs: 2, runs: 2, redRuns: 0, refusals: 0, repaired: 0, overridden: 0,
      minutes: 6, redMinutes: 0, redPrs: 0, redPrNumbers: [], supersededRedRuns: 1 },
    { gate: alwaysRed, prs: 2, runs: 2, redRuns: 2, refusals: 2, repaired: 0, overridden: 1,
      minutes: 2, redMinutes: 2, redPrs: 2, redPrNumbers: [1, 2], supersededRedRuns: undefined },
    { gate: quiet, prs: 2, runs: 2, redRuns: 0, refusals: 0, repaired: 0, overridden: 0,
      minutes: 2, redMinutes: 0, redPrs: 0, redPrNumbers: [], supersededRedRuns: undefined },
    { gate: repaired, prs: 1, runs: 2, redRuns: 1, refusals: 1, repaired: 1, overridden: 0,
      minutes: 2, redMinutes: 1, redPrs: 1, redPrNumbers: [1], supersededRedRuns: undefined },
  ]);
  assert.deepEqual(report.alwaysFired, [alwaysRed]);
});
