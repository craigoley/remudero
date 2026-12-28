import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { SCOUT_WINDOW_MS, readMergedCommits, scoutFilings, scoutGardenSpec, scoutShard, type ScoutSources, type ScoutSymptom } from "#src/lib/scout-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const NOW = Date.UTC(2026, 11, 28, 12);
const WRITER = "src/lib/widget.ts";
const STEP = "widget.sync_failed";
const row = (at: number, reason: string, step = STEP) => ({ step, ts: new Date(at).toISOString(), file: WRITER, reason });
const rowsSaying = (reason: string, step = STEP) => [0.9, 0.2, 0.1].map((w) => row(NOW - w * SCOUT_WINDOW_MS, reason, step));

const filed = (id: string, reasons: string[], over: { total?: number; files?: string[]; step?: string } = {}) => loadPlanFromYaml(
  scoutShard({ step: over.step ?? STEP, older: 1, newer: 1, total: over.total ?? 40, files: over.files ?? [WRITER], reasons }, id, [2]).text
    .replace("  status: queued", "  status: merged"), `plan/tasks.d/${id}.yaml`).tasks[0]!;

/** A repository whose history holds one build commit per id, months before the scout's own windows; returns each commit. */
function fixture(t: TestContext, rows: Record<string, unknown>[], tasks: ReturnType<typeof filed>[], built: string[]) {
  const { dir, git } = gitRepo({ scope: t, kind: "scout-returned" });
  for (const [path, text] of [[WRITER, "export const widget = 1;\n"], ["plan/tasks.yaml", "[]\n"]] as const) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const commits = built.map((id) => {
    git("commit", "--allow-empty", "-m", `fix: a build (${id})\n\nRemudero-Task: ${id}`);
    return git("rev-parse", "--short", "HEAD").trim();
  });
  const sources: Partial<ScoutSources> = {
    mergedTasks: () => new Map(), mergedLastDay: () => 5, openRunTasks: () => new Set(), pricedSteps: () => new Set(),
    ledger: (since, steps) => rows.filter((r) => String(r.ts) >= since && (steps === undefined || steps.includes(String(r.step)))),
    opsSnapshot: () => ({ outcome: "ok", plan: { tasks, byId: new Map(tasks.map((task) => [task.id, task])) } }) as unknown as OpsCatalogSnapshot,
  };
  const spec = scoutGardenSpec({ repoRoot: dir, stateDir: dir, clock: fixedClock(NOW), log: () => {},
    openWorkspace: () => { throw new Error("unexpected workspace"); } }, { mintTaskId: () => "W1-T99999", ...sources });
  return { dir, git, spec, commits };
}
const recordOf = (symptom: ScoutSymptom) => loadPlanFromYaml(scoutFilings([symptom], () => "W1-T99900")[0]!.text, "draft").tasks[0]!;

test("a step filed again names the merged fix that did not hold, its commit and both row counts", async (t) => {
  const f = fixture(t, rowsSaying("socket closed"), [filed("W1-T90001", ["socket closed"])], ["W1-T90001"]);
  const inventory = await f.spec.inventoryAsync!();
  const symptom = inventory.selected[0]!;
  assert.deepEqual(symptom.earlier!.map(({ merged, ...fix }) => fix), [{ task: "W1-T90001", commit: f.commits[0], rows: 40, sameReason: true }]);
  const record = recordOf(symptom);
  assert.match(record.rationale!, new RegExp(`W1-T90001 merged on \\d{4}-\\d{2}-\\d{2} as ${f.commits[0]}, filed at 40 rows in 7 days against 3 now, and its record quoted a reason the rows still give\\.`));
  assert.match(record.rationale!, new RegExp(`git show ${f.commits[0]}.*say in the pull request why the rows went on`, "s"));
  assert.equal(record.acceptance![0]!.claim, `${STEP} stops recurring: the case that W1-T90001 left open is fixed rather than its rows hidden`);
  assert.deepEqual((f.spec.scorecard!(inventory, undefined as never) as { returned?: unknown }).returned, [{ step: STEP, earlier: ["W1-T90001"] }]);
  assert.equal(scoutFilings([symptom], () => "W1-T99900")[0]!.refused, undefined, "the record still passes the plan lint");
});

test("a returned step says when today's rows give a reason the earlier record never quoted", async (t) => {
  const f = fixture(t, rowsSaying("disk full"), [filed("W1-T90001", ["socket closed"]), filed("W1-T90002", [])], ["W1-T90001", "W1-T90002"]);
  const symptom = (await f.spec.inventoryAsync!()).selected[0]!;
  assert.deepEqual(symptom.earlier!.map((fix) => [fix.task, fix.sameReason]), [["W1-T90002", undefined], ["W1-T90001", false]]);
  const record = recordOf(symptom);
  assert.match(record.rationale!, /W1-T90001 [^;]*quoted none of the reasons the rows give now/);
  assert.match(record.rationale!, /read those changes and their tests/);
  assert.match(record.acceptance![0]!.claim, /the case that W1-T90002 and W1-T90001 left open/);

  // The same failure on another pull request, commit and duration is the same reason.
  const again = fixture(t, rowsSaying("PR #24045 at 5e6f7a8b9: no answer in 5013 ms"), [filed("W1-T90001", ["PR #20415 at 1a2b3c4d5: no answer in 5012 ms"])], ["W1-T90001"]);
  assert.equal((await again.spec.inventoryAsync!()).selected[0]!.earlier![0]!.sameReason, true);
});

test("an investigation of a returned step is told of the earlier fix and still asked for no fix", () => {
  const symptom: ScoutSymptom = { step: STEP, older: 1, newer: 2, total: 9, files: [], reasons: [], earlier: [{ task: "W1-T90001", commit: "abc1234", merged: "2026-10-01" }] };
  const { rationale } = recordOf(symptom);
  assert.match(rationale!, /W1-T90001 merged on 2026-10-01 as abc1234/);
  assert.doesNotMatch(rationale!, /Your test must cover|say in the pull request why/);
});

test("a step with no merged fix is filed as before", async (t) => {
  // An earlier task that never merged, an investigation that changed no source, and another step's fix are no earlier fix.
  const other = "other.sync_failed";
  const f = fixture(t, [...rowsSaying("socket closed"), ...rowsSaying("socket closed", other)], [filed("W1-T90003", ["socket closed"]), filed("W1-T90004", ["socket closed"], { files: [] }),
    filed("W1-T90005", ["socket closed"], { step: other })], ["W1-T90004", "W1-T90005"]);
  const inventory = await f.spec.inventoryAsync!();
  assert.deepEqual(inventory.selected.map((s) => [s.step, s.earlier?.map((fix) => fix.task)]), [[other, ["W1-T90005"]], [STEP, undefined]]);
  assert.ok(!("returned" in f.spec.scorecard!({ ...inventory, selected: [inventory.selected[1]!] }, undefined as never)));
  const record = recordOf(inventory.selected[1]!);
  assert.equal(record.acceptance![0]!.claim, `${STEP} stops recurring: its cause is fixed rather than its rows hidden`);
  assert.doesNotMatch(record.rationale!, /fixed before/);
});

test("a merged commit is found whatever its age, by an exact trailer, from main when main exists", async (t) => {
  const f = fixture(t, [], [], ["W1-T90001", "W1-T900012", "W1-T90001"]);
  assert.deepEqual(await readMergedCommits(f.dir, ["W1-T90001", "W1-T90009", "not an id"]), new Map([["W1-T90001", { commit: f.commits[2], merged: f.git("show", "-s", "--format=%cd", "--date=format-local:%Y-%m-%d", "HEAD").trim() }]]));
  assert.deepEqual(await readMergedCommits(f.dir, ["not an id"]), new Map());
  f.git("update-ref", "refs/remotes/origin/main", f.commits[0]!);
  assert.equal((await readMergedCommits(f.dir, ["W1-T90001"])).get("W1-T90001")!.commit, f.commits[0]);
});
