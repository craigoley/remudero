import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { AFTER_CHECK_STATE_FILE } from "#src/lib/after-check.js";
import { fixedClock } from "#src/lib/clock.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { loadPlanFromYaml, type Task } from "#src/lib/plan.js";
import { SCOUT_WINDOW_MS, scoutCoveredSteps, scoutFilings, scoutGardenSpec, scoutShard, type ScoutSources, type ScoutSymptom } from "#src/lib/scout-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const NOW = Date.UTC(2026, 11, 28, 12);
const STEP = "widget.sync_failed";
const WRITER = "src/lib/widget.ts";
const OTHER = "src/lib/gadget.ts";
interface Fix { id: string; step: string; file?: string; before?: number; after?: number; fellAsFar?: number; judged?: Record<string, unknown> }

/** A scout pass over one new failing step, with these earlier fixes merged and measured in the after-check's own state file. */
async function pass(t: TestContext, fixes: Fix[], built = fixes.map((f) => f.id)) {
  const { dir, git } = gitRepo({ scope: t, kind: "scout-held" });
  for (const [path, text] of [[WRITER, "export const widget = 1;\n"], [OTHER, "export const gadget = 1;\n"], ["plan/tasks.yaml", "[]\n"]] as const) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const commits = Object.fromEntries(built.map((id) => {
    git("commit", "--allow-empty", "-m", `fix: a build (${id})\n\nRemudero-Task: ${id}`);
    return [id, git("rev-parse", "--short", "HEAD").trim()];
  }));
  const tasks: Task[] = fixes.map(({ id, step, file = OTHER }) => loadPlanFromYaml(scoutShard({ step, older: 1, newer: 1, total: 40, files: [file], reasons: [] }, id, [2]).text
    .replace("  status: queued", "  status: merged"), `plan/tasks.d/${id}.yaml`).tasks[0]!);
  const judged = Object.fromEntries(fixes.map(({ id, step, before = 40, after = 2, fellAsFar = 1, judged: over }) => [id,
    { verdict: "fell", shared_with: [], day: "2026-12-01", remedy: { origin: `scout:${step}`, before, after, compared: 24, fell_as_far: fellAsFar }, ...over }]));
  writeFileSync(join(dir, AFTER_CHECK_STATE_FILE), JSON.stringify({ day: "2026-12-28", judged }));
  const rows = [0.9, 0.2, 0.1].map((w) => ({ step: STEP, ts: new Date(NOW - w * SCOUT_WINDOW_MS).toISOString(), file: WRITER, reason: "socket closed" }));
  const sources: Partial<ScoutSources> = {
    mergedTasks: () => new Map(), mergedLastDay: () => 5, openRunTasks: () => new Set(), pricedSteps: () => new Set(),
    ledger: (since, steps) => rows.filter((r) => r.ts >= since && (steps === undefined || steps.includes(r.step))),
    opsSnapshot: () => ({ outcome: "ok", plan: { tasks, byId: new Map(tasks.map((task) => [task.id, task])) } }) as unknown as OpsCatalogSnapshot,
  };
  const spec = scoutGardenSpec({ repoRoot: dir, stateDir: dir, clock: fixedClock(NOW), log: () => {}, openWorkspace: () => { throw new Error("unexpected workspace"); } },
    { mintTaskId: () => "W1-T99999", ...sources });
  const inventory = await spec.inventoryAsync!();
  return { symptom: inventory.selected.find((s) => s.step === STEP)!, commits, card: spec.scorecard(inventory, undefined as never) };
}
const recordOf = (symptom: ScoutSymptom) => {
  const [filing] = scoutFilings([symptom], () => "W1-T99900");
  assert.equal(filing!.refused, undefined, "the record passes the plan lint");
  return loadPlanFromYaml(filing!.text, "draft").tasks[0]!;
};

test("W1-T19760 criterion 1: a new record names a like fix that held, its commit and what it did to its rows", async (t) => {
  const { symptom, commits, card } = await pass(t, [{ id: "W1-T90001", step: "gadget.push_failed" }]);
  assert.equal(symptom.held?.task, "W1-T90001");
  const { rationale } = recordOf(symptom);
  assert.match(rationale!.replace(/\s+/g, " "), new RegExp(`A fix of a like failure held \\(that step ends in "failed" too\\): W1-T90001 merged on \\S+ as ${commits["W1-T90001"]}, ` +
    `and its rows went from 40 to 2 in a week, a fall that 1 of 24 steps nobody fixed matched\\..*git show ${commits["W1-T90001"]}`));
  assert.deepEqual((card as { shown_held?: unknown }).shown_held, [{ step: STEP, held: "W1-T90001" }]);
});

test("W1-T19760 criterion 2: a fix in the same file comes first, then the one whose fall fewest untouched steps matched", async (t) => {
  const word = { id: "W1-T90001", step: "gadget.push_failed", fellAsFar: 0 };
  const file = { id: "W1-T90002", step: "widget.read_refused", file: WRITER, fellAsFar: 5 };
  const byFile = (await pass(t, [word, file])).symptom;
  assert.deepEqual([byFile.held?.task, byFile.held?.alike], ["W1-T90002", { file: WRITER }]);
  assert.match(recordOf(byFile).rationale!.replace(/\s+/g, " "), /held \(it also changed src\/lib\/widget\.ts\)/);
  assert.equal((await pass(t, [{ ...word, fellAsFar: 5 }, { id: "W1-T90003", step: "gizmo.load_failed", fellAsFar: 2 }])).symptom.held?.task, "W1-T90003");
});

test("W1-T19760 criterion 3: a fix that did not hold, was never measured or is not alike is not named", async (t) => {
  // The same fix, held, measured, alike and on main, is named: each case below takes one of these away.
  assert.equal((await pass(t, [{ id: "W1-T90001", step: "gadget.push_failed" }])).symptom.held?.task, "W1-T90001");
  for (const [why, fix, built] of [
    ["half of the untouched steps fell as far", { id: "W1-T90001", step: "gadget.push_failed", fellAsFar: 12 }],
    ["too little evidence", { id: "W1-T90001", step: "gadget.push_failed", judged: { verdict: "not_measured", why: "logs-missing" } }],
    ["another word and another file", { id: "W1-T90001", step: "gadget.push_refused" }],
    ["the same step, which came back", { id: "W1-T90001", step: STEP }],
    ["its build is not on main", { id: "W1-T90001", step: "gadget.push_failed" }, []],
  ] as Array<[string, Fix, string[]?]>) {
    const { symptom, card } = await pass(t, [fix], built);
    assert.equal(symptom.held, undefined, why);
    assert.doesNotMatch(recordOf(symptom).rationale!, /like failure held/, why);
    assert.equal("shown_held" in card, false, why);
  }
});

test("W1-T19760 criterion 4: naming a like fix does not mark that fix's own step as covered", async (t) => {
  const { symptom } = await pass(t, [{ id: "W1-T90001", step: "gadget.push_failed" }]);
  const record = recordOf(symptom);
  assert.match(record.rationale!, /W1-T90001/, "the record names the fix");
  const covered = scoutCoveredSteps({ open: [record], all: [record], shards: new Map() } as never, new Map(), NOW, new Set());
  assert.deepEqual([covered.has(STEP), covered.has("gadget.push_failed")], [true, false]);
});
