import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { gardenEffectsPath, gardenStatePath, readGardenEffects, runGarden, writeGardenEffects, type GardenSpec } from "#src/lib/gardener.js";
import { runGardenerOverseer } from "#src/lib/gardener-overseer.js";
import { deliverEffects, QUEUE_JUDGE_NAME, type ScoredOutcome } from "#src/lib/queue-judge-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const at = "2026-12-30T00:00:00Z";
const outcomes: ScoredOutcome[] = [
  { task_id: "W1-T1", prediction_ts: at, class: "raise", verdict: "hit", observed: {} },
  { task_id: "W1-T2", prediction_ts: at, class: "lower", verdict: "miss", observed: {} },
];
const spec: GardenSpec<"raise" | "lower", object, never, never> = {
  name: QUEUE_JUDGE_NAME, classes: ["raise", "lower"], review: { raise: "measured later", lower: "measured later" },
  cheapFingerprint: () => "same", inventory: () => ({}), fingerprint: () => "same",
  candidates: () => [], scorecard: () => ({}), apply: () => undefined,
};

function waitingResultsSurvive(): void {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}own-results-`));
  try {
    const clock = fixedClock(Date.parse(at));
    deliverEffects(dir, outcomes, at);
    const path = gardenEffectsPath(dir, QUEUE_JUDGE_NAME);
    const before = readFileSync(path, "utf8");
    const deps = {
      stateDir: dir, clock, log: () => {},
      readRows: () => [{ step: "queue-judge.scorecard", ts: new Date(Date.parse(at) - 6 * 3_600_000).toISOString(), pr_url: "https://github.com/o/r/pull/7", acting: ["raise"] }],
      prInfo: () => ({ state: "merged" as const, title: "fix: ranking", paths: ["src/lib/queue-judge-gardener.ts"], mergedAt: new Date(Date.parse(at) - 5 * 3_600_000).toISOString() }),
      effectReading: () => ({ before: 100, after: 10, se: 20 }),
    };
    assert.equal(runGardenerOverseer(deps).ran, true);
    assert.equal(readFileSync(path, "utf8"), before);
    assert.equal(runGardenerOverseer(deps).ran, true);
    const gardenDeps = { stateDir: dir, repoRoot: dir, clock, log: () => {}, openWorkspace: (): never => { throw new Error("unexpected workspace"); } };
    const effects = readGardenEffects(path);
    runGarden(spec, gardenDeps);
    const folded = JSON.parse(readFileSync(gardenStatePath(dir, QUEUE_JUDGE_NAME), "utf8"));
    assert.equal(folded.foldedLegacyEffects.length, 2);
    assert.equal(folded.classes.raise.alpha, 4);
    assert.equal(folded.classes.lower.beta, 2);
    assert.equal(existsSync(path), false);
    writeGardenEffects(path, effects);
    runGarden(spec, gardenDeps);
    const replayed = JSON.parse(readFileSync(gardenStatePath(dir, QUEUE_JUDGE_NAME), "utf8"));
    assert.deepEqual(replayed.classes, folded.classes);
    assert.deepEqual(replayed.foldedLegacyEffects, folded.foldedLegacyEffects);
    runGardenerOverseer(deps);
    const overseerEffects = readGardenEffects(path);
    assert.equal(overseerEffects.length, 1, "the overseer outbox delivers after the own batch is consumed");
    assert.equal(overseerEffects[0].sequence, 1);
    runGarden(spec, gardenDeps);
    const afterOverseer = JSON.parse(readFileSync(gardenStatePath(dir, QUEUE_JUDGE_NAME), "utf8"));
    assert.equal(afterOverseer.classes.raise.alpha, 5);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("W1-T20282 an overseer pass completes while the queue judge's own results wait", waitingResultsSurvive);
test("W1-T20282 the queue judge's waiting results survive an overseer pass", waitingResultsSurvive);

test("W1-T20282 an unaccounted overseer result still stops the pass", () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}lost-result-`));
  try {
    for (const sequence of [undefined, 1]) {
      const path = gardenEffectsPath(dir, QUEUE_JUDGE_NAME);
      writeGardenEffects(path, [{ id: "effect:https://github.com/o/r/pull/7", actionClass: "raise", verdict: "credit", kind: "effect", at, ...(sequence ? { sequence } : {}) }]);
      const before = readFileSync(path, "utf8");
      assert.throws(() => runGardenerOverseer({ stateDir: dir, clock: fixedClock(Date.parse(at)), readRows: () => { assert.fail("must refuse before reading rows"); }, log: () => {} }), /receipt .*unavailable/);
      assert.equal(readFileSync(path, "utf8"), before);
      assert.equal(existsSync(join(dir, "gardener-overseer.json")), false);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
