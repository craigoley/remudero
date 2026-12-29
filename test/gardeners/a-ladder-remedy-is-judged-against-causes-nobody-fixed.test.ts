import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CiFrictionRemedyTask, RemedyRound } from "#src/lib/ci-friction-remedy.js";
import { fixedClock } from "#src/lib/clock.js";
import { fixLaneGardenSpec } from "#src/lib/fix-lane-gardener.js";
import { flowGardenSpec, ladderResults } from "#src/lib/flow-remedy-gardener.js";
import { gardenEffectsPath, readGardenEffects } from "#src/lib/gardener.js";
import { ciFrictionEffectReading, overseerRowCut, runGardenerOverseer } from "#src/lib/gardener-overseer.js";
import { compareWithUntouched } from "#src/lib/remedy-effect.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const MERGED = Date.parse("2026-12-10T00:00:00Z");
const NOW = MERGED + 8 * DAY;
const iso = (ms: number): string => fixedClock(ms).iso();
const box = (): string => mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t19791-`));

/** `before` and `after` PR-hours of one cause, a day into each week. */
const hours = (key: string, before: number, after: number) => [
  { key, start: MERGED - 3 * DAY, end: MERGED - 3 * DAY + before * HOUR },
  { key, start: MERGED + 2 * DAY, end: MERGED + 2 * DAY + after * HOUR },
];
/** Six causes nobody fixed, `falling` of which halved. */
const others = (falling: number) => Array.from({ length: 6 }, (_, i) => hours(`other-${i}`, 10, i < falling ? 5 : 10)).flat();
const remedy = { taskId: "W1-T1", key: "own", mergedAt: iso(MERGED) };
const measure = (falling: number, after = 5, more: { taskId: string; key: string; mergedAt?: string }[] = [], now = NOW) =>
  ladderResults([...hours("own", 10, after), ...others(falling)], [remedy, ...more], now);

test("W1-T19791 criterion 1: a merged flow or fix-lane remedy credits nothing by its merge", () => {
  const deps = { stateDir: box(), repoRoot: box(), clock: fixedClock(NOW), log: () => {}, openWorkspace: () => { throw new Error("no landing"); } };
  const sources = { owner: "acme", repo: "demo", mintTaskId: () => "W1-T1", ledgerRecords: () => [], planState: () => ({ tasks: [] }), prOutcomes: () => new Map() };
  assert.deepEqual(flowGardenSpec(deps, sources).measuredLater, ["draft"]);
  assert.deepEqual(fixLaneGardenSpec(deps, sources).measuredLater, ["draft"]);
});

test("W1-T19791 criterion 2: a remedy is a credit only when fewer than half of the untouched causes fell as far", () => {
  assert.deepEqual(measure(2), [{ task_id: "W1-T1", cause: "own", before: 10, after: 5, compared: 6, fellAsFar: 2, verdict: "credit" }]);
  assert.equal(measure(3)[0]!.verdict, "debit", "half of them fell as far without a fix");
  assert.equal(measure(0, 10)[0]!.verdict, "debit", "a cause that did not fall");
  assert.equal(measure(2, 0)[0]!.verdict, "credit", "a cause that is gone is the best result, not a missing one");
});

test("W1-T19791 criterion 3: hours a hand action adds to a charge count, also where the charge lasted no time", () => {
  const hand = (key: string, at: number, hours: number) => ({ key, start: at, end: at, hours });
  const charges = [hand("own", MERGED - DAY, 4), hand("own", MERGED - 2 * DAY, 4), hand("own", MERGED + 2 * DAY, 4), ...others(0)];
  assert.deepEqual(ladderResults(charges, [remedy], NOW).map((r) => [r.before, r.after, r.verdict]), [[8, 4, "credit"]]);
});

test("W1-T19791 criterion 4: too little evidence gives no verdict", () => {
  assert.equal(compareWithUntouched({ before: 10, after: 0 }, Array.from({ length: 4 }, () => ({ before: 10, after: 10 }))).verdict, undefined);
  assert.equal(compareWithUntouched({ before: 0, after: 0 }, Array.from({ length: 9 }, () => ({ before: 10, after: 10 }))).verdict, undefined);
  assert.equal(compareWithUntouched({ before: 10, after: 0 }, Array.from({ length: 9 }, () => ({ before: 41, after: 41 }))).compared, 0, "a much larger cause is not alike");
  assert.deepEqual(measure(2, 5, [{ taskId: "W1-T2", key: "own", mergedAt: iso(MERGED + 3 * DAY) }]), [], "two remedies of one cause");
  assert.equal(measure(0, 5, [{ taskId: "W1-T2", key: "other-0", mergedAt: iso(MERGED + DAY) }])[0]!.compared, 5, "a cause with a remedy of its own is not untouched");
  assert.deepEqual(measure(2, 5, [], MERGED + 7 * DAY), [], "its week is not over");
  assert.deepEqual(measure(2, 5, [], MERGED + 15 * DAY), [], "its week ended long ago");
});

test("W1-T19791 criterion 5: the overseer hands a measured remedy to its gardener once", () => {
  const dir = box();
  const logged: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const results = [...measure(2), { task_id: "W1-T3", cause: "x", before: 1, after: 0, compared: 1, fellAsFar: 0 }];
  const card = (step: string) => overseerRowCut()({ step, ts: iso(NOW - HOUR), causes: 7, results });
  const run = (step: string) => runGardenerOverseer({ stateDir: dir, clock: fixedClock(NOW), log: (s, extra) => void logged.push({ step: s, extra }), readRows: () => [card(step), card(step)] });
  run("flow-remedy.scorecard");
  run("flow-remedy.scorecard");
  const verdicts = logged.filter((l) => l.step === "gardener_overseer.effect_verdict");
  assert.deepEqual(verdicts.map((v) => v.extra), [{ gardener: "flow-remedy", class: "draft", task_id: "W1-T1", verdict: "credit", before: 10, after: 5,
    reason: "2 of 6 causes of a similar size that nobody fixed fell as far" }]);
  assert.deepEqual(readGardenEffects(gardenEffectsPath(dir, "flow-remedy")).map((e) => [e.actionClass, e.verdict, e.kind]), [["draft", "credit", "effect"]]);
});

const PR = "https://github.com/acme/demo/pull/1";
/** Rounds of the fixed cause fall from 20 to 2; `falling` of six causes nobody fixed fall as far. */
function ciReading(falling: number) {
  const rounds: RemedyRound[] = [];
  const add = (causeKey: string, before: number, after: number) => {
    for (let i = 0; i < before; i++) rounds.push({ pr: i + 1, causeKey, at: iso(MERGED - 2 * DAY + i) });
    for (let i = 0; i < after; i++) rounds.push({ pr: i + 1, causeKey, at: iso(MERGED + 2 * DAY + i) });
  };
  add("own", 20, 2);
  for (let i = 0; i < 6; i++) add(`other-${i}`, 20, i < falling ? 2 : 20);
  // The one large cause keeps the total steady, so the share of `own` falls in both cases.
  add("large", 200, 200 + falling * 18);
  const task: CiFrictionRemedyTask = { id: "W1-T1", origin: "ci-friction:own", status: "merged", retired: false, files: ["src/a.ts"], mergedAt: iso(MERGED) };
  return ciFrictionEffectReading({ gardener: "ci-friction", url: PR, mergedAt: iso(MERGED) }, [{ step: "ci-friction.scorecard", pr_url: PR, untracked: "own" }],
    () => task, () => rounds, NOW, () => [task]);
}

test("W1-T19791 criterion 6: a ladder's scorecard carries the results of its merged remedies", () => {
  const sweep = (pr: number, at: number, reason: string) => ({ step: "sweep.disposed", ts: iso(at), pr_number: pr, blocker: "own-red", blocker_owner: "fix-lane", reason, disposition: "wait" });
  // Each cause holds one pull request for ten hours before the merge; the fixed one never comes back.
  const ledgerRecords = () => ["own", "a", "b", "c", "d", "e"].flatMap((reason, i) => [
    ...[MERGED - 3 * DAY, ...(i === 0 ? [] : [MERGED + 2 * DAY])].flatMap((at, j) => [sweep(10 * i + j + 1, at, reason), sweep(10 * i + j + 1, at + 10 * HOUR, reason)])]);
  const deps = { stateDir: box(), repoRoot: box(), clock: fixedClock(NOW), log: () => {}, openWorkspace: () => { throw new Error("no landing"); } };
  const spec = flowGardenSpec(deps, { owner: "acme", repo: "demo", mintTaskId: () => "W1-T2", ledgerRecords, prOutcomes: () => new Map(),
    ownerSearch: { filesContaining: () => [], fileExists: () => false },
    planState: () => ({ tasks: [{ id: "W1-T1", origin: "flow-blocker:own-red:own", status: "merged", retired: false, files: ["src/a.ts"], mergedAt: iso(MERGED) }] }) });
  const plan = { actions: [], acting: [] };
  assert.deepEqual(spec.scorecard(spec.inventory(), plan).results, [{ task_id: "W1-T1", cause: "own-red:own", before: 10, after: 0, compared: 5, fellAsFar: 0, verdict: "credit" }]);
});

test("W1-T19791 criterion 7: a CI friction remedy is no credit when half of the untouched causes fell as far", () => {
  assert.equal(ciReading(2)!.verdict, "credit");
  const matched = ciReading(3)!;
  assert.equal(matched.verdict, "debit");
  assert.match(matched.reason!, /3 of 6 causes of a similar size that nobody fixed fell as far/);
});
