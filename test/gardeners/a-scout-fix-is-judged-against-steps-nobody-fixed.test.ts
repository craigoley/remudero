import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AFTER_CHECK_STATE_FILE, AFTER_CHECK_VERDICT_STEP, afterCheckDueMs, afterCheckPass, measuredRemedies } from "#src/lib/after-check.js";
import { fixedClock } from "#src/lib/clock.js";
import { productionGardenerOverseerPorts, runGardenerOverseer } from "#src/lib/gardener-overseer.js";
import { foldGardenEffects, gardenEffectsPath, initialGardenState, readGardenEffects } from "#src/lib/gardener.js";
import type { Task } from "#src/lib/plan.js";
import { SCOUT_CLASSES, scoutAfterCheck } from "#src/lib/scout-gardener.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const MERGED = Date.parse("2026-12-10T00:00:00Z");
const DUE = afterCheckDueMs(MERGED);
const iso = (ms: number): string => fixedClock(ms).iso();
type Row = Record<string, unknown>;
type Filing = Partial<Task> & { merged?: number };

/** `before` rows over the week before the merge and `after` rows over the week that starts 12 hours after it. */
function rows(step: string, before: number, after: number): Row[] {
  const spread = (from: number, n: number): Row[] => Array.from({ length: n }, (_, i) => ({ ts: iso(from + Math.floor(((i + 0.5) * 7 * DAY) / n)), step }));
  return [...spread(MERGED - 7 * DAY, before), ...spread(MERGED + 12 * HOUR, after)];
}
/** 24 untouched steps; the first `falling` of them go from 20 rows to 10, the others stay. */
const untouched = (falling: number): Row[] => Array.from({ length: 24 }, (_, i) => rows(`other.step_${i}`, 20, i < falling ? 10 : 20)).flat();

function harness(t: TestContext, ledger: Row[], filings: Record<string, Filing>) {
  const { dir } = writeLedger([...ledger].sort((a, b) => String(a.ts).localeCompare(String(b.ts))), { scope: t, rotations: [] });
  const written: Row[] = [];
  const pass = (now: number) => afterCheckPass({
    stateDir: dir, clock: fixedClock(now), originCheck: scoutAfterCheck, credited: () => new Set(Object.keys(filings)),
    tasks: async () => Object.entries(filings).map(([id, { merged: _merged, ...task }]) => ({ id, ...task }) as Task),
    mergeLog: async () => Object.entries(filings).map(([id, { merged = MERGED }]) => `\x1e${iso(merged)}\nfix: a thing\n\nRemudero-Task: ${id}\n\x1d\n\nsrc/lib/a.ts\n`).join(""),
    record: (step, fields) => void written.push({ step, ...fields }),
    handoff: () => { throw new Error("nothing here is handed over"); },
  }).run();
  /** The production reader over this state directory, with an empty ledger window and no GitHub. */
  const oversee = (now: number): Row[] => {
    const logged: Row[] = [];
    const log = (step: string, extra?: Row): void => void logged.push({ step, ...extra });
    runGardenerOverseer({ ...productionGardenerOverseerPorts({ stateDir: dir, repoRoot: REPO_ROOT, owner: "o", repo: "r", fetch: () => { throw new Error("no read of GitHub"); }, log,
      clock: fixedClock(now), registeredGardenNames: () => ["scout"] }), readRows: () => [], closeIssue: () => undefined });
    return logged.filter((r) => r.step === "gardener_overseer.effect_verdict");
  };
  return { dir, pass, oversee, verdicts: () => written.filter((r) => r.step === AFTER_CHECK_VERDICT_STEP) };
}
const scout = (step: string, more: Filing = {}): Filing => ({ origin: `scout:${step}`, ...more });

test("W1-T19758 criterion 1: a merged scout filing is measured by the step its origin names", async (t) => {
  const box = harness(t, [...rows("build.refused", 40, 2), ...untouched(0)], { "W1-T1": scout("build.refused"), "W1-T2": { origin: "operator" } });
  await box.pass(DUE);
  assert.deepEqual(box.verdicts().map((v) => [v.checked_task, v.checked_step, v.verdict, v.before, v.after]), [["W1-T1", "build.refused", "fell", 40, 2]]);
  assert.deepEqual(measuredRemedies(box.dir, "2026-12-01"),
    [{ taskId: "W1-T1", origin: "scout:build.refused", before: 40, after: 2, compared: 24, fellAsFar: 0, verdict: "credit" }]);
});

test("W1-T19758 criterion 2: a fall that half of the untouched steps share is a debit, and a deeper one is a credit", async (t) => {
  // 20 to 10 rows is what the untouched steps did by themselves. The old rule credited a fall of one row.
  for (const [falling, after, verdict] of [[12, 10, "debit"], [11, 10, "credit"], [12, 9, "credit"], [0, 20, "debit"]] as const) {
    const box = harness(t, [...rows("build.refused", 20, after), ...untouched(falling)], { "W1-T1": scout("build.refused") });
    await box.pass(DUE);
    assert.deepEqual(measuredRemedies(box.dir, "2026-12-01").map((m) => m.verdict), [verdict], `${falling} untouched steps halved, the fixed one fell to ${after}`);
  }
});

test("W1-T19758 criterion 3: the overseer hands each measured filing to the scout's record once", async (t) => {
  const box = harness(t, [...rows("build.refused", 40, 2), ...rows("merge.failed", 20, 30), ...untouched(0)], { "W1-T1": scout("build.refused"), "W1-T2": scout("merge.failed") });
  await box.pass(DUE);
  const effects = box.oversee(DUE + HOUR);
  assert.deepEqual(effects.map((e) => [e.gardener, e.class, e.task_id, e.verdict, e.reason]), [
    ["scout", "file-uncovered-symptom", "W1-T1", "credit", "0 of 24 steps of a similar size that nobody fixed fell as far"],
    ["scout", "file-uncovered-symptom", "W1-T2", "debit", "24 of 24 steps of a similar size that nobody fixed fell as far"]]);
  assert.deepEqual(box.oversee(DUE + 2 * HOUR), [], "a verdict is issued once");
  const { state, applied } = foldGardenEffects(initialGardenState(SCOUT_CLASSES), readGardenEffects(gardenEffectsPath(box.dir, "scout")));
  assert.equal(applied.length, 2);
  assert.deepEqual(state.classes["file-uncovered-symptom"], { alpha: 4, beta: 2 });
  assert.deepEqual(measuredRemedies(box.dir, "2027-01-01"), [], "an old verdict is no longer offered");
});

test("W1-T19758 criterion 4: a filing whose success a row count cannot show is not measured", async (t) => {
  const investigation = { acceptance: [{ claim: "the code that writes build.refused is located and named", proof: "" }] } as Filing;
  for (const [why, task] of Object.entries<Filing>({ "an investigation": scout("build.refused", investigation), "a repeated ending": scout("repeat.build.refused"),
    "an alarm that writes a row on good days": scout("serve.cpu_budget"), "a step that is mostly normal waits": scout("automerge.direct_merge_preflight_refused"),
    "another gardener's origin": { origin: "ci-friction:check:lint" } })) assert.equal(scoutAfterCheck(task as Task), undefined, why);

  const shared = harness(t, [...rows("build.refused", 40, 2), ...rows("merge.failed", 4, 0), ...untouched(0)],
    { "W1-T1": scout("build.refused"), "W1-T2": scout("build.refused", { merged: MERGED - DAY }), "W1-T3": scout("merge.failed") });
  await shared.pass(DUE);
  assert.equal(shared.verdicts().length, 3);
  assert.deepEqual(measuredRemedies(shared.dir, "2026-12-01"), [], "two fixes of one step, and a step with too few rows, say nothing about one filing");
  assert.deepEqual(shared.oversee(DUE + HOUR), []);
});

test("W1-T19758 criterion 5: the first pass judges no filing whose windows ended long ago", async (t) => {
  const old = harness(t, [...rows("build.refused", 40, 2), ...untouched(0)], { "W1-T1": scout("build.refused") });
  await old.pass(DUE + 4 * DAY);
  assert.deepEqual(old.verdicts(), []);
});

test("W1-T19758 criterion 6: a record's own after_check is judged as before", async (t) => {
  const own = harness(t, [...rows("build.refused", 40, 2), ...rows("merge.failed", 20, 20), ...untouched(0)], { "W1-T1": scout("build.refused", { after_check: { step: "merge.failed" } }) });
  await own.pass(DUE);
  assert.deepEqual(own.verdicts().map((v) => [v.checked_step, v.verdict]), [["merge.failed", "did_not_fall"]]);
  const { judged } = JSON.parse(readFileSync(join(own.dir, AFTER_CHECK_STATE_FILE), "utf8")) as { judged: Record<string, Row> };
  assert.equal(judged["W1-T1"]!.remedy, undefined);
});
