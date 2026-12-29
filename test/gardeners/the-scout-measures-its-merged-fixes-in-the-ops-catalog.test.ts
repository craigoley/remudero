import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { SCOUT_WINDOW_MS, scoutGardenSpec, scoutShard, type ScoutSources } from "#src/lib/scout-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const NOW = Date.UTC(2026, 11, 22, 12);
const WRITER = "src/lib/widget.ts";
const MERGED = NOW - 1.5 * SCOUT_WINDOW_MS;
const row = (step: string, at: number) => ({ step, ts: new Date(at).toISOString(), file: WRITER });

function fixture(t: TestContext, rows: Record<string, unknown>[], sources: Partial<ScoutSources> = {}) {
  const { dir } = gitRepo({ scope: t, kind: "scout-ops" });
  for (const [path, text] of [[WRITER, "export const widget = 1;\n"], ["plan/tasks.yaml", "[]\n"]] as const) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const reads: { since: string; steps?: readonly string[] }[] = [];
  const spec = scoutGardenSpec({
    repoRoot: dir, stateDir: dir, clock: fixedClock(NOW), log: () => {}, openWorkspace: () => { throw new Error("unexpected workspace"); },
  }, {
    mintTaskId: () => "W1-T99999", mergedTasks: () => new Map([["W1-T99201", MERGED], ["W1-T99202", MERGED]]), mergedLastDay: () => 5,
    pricedSteps: () => new Set(), openRunTasks: () => new Set(),
    ledger: (since, steps) => {
      reads.push({ since, steps });
      return rows.filter((r) => String(r.ts) >= since && (steps === undefined || steps.includes(String(r.step))));
    },
    ...sources,
  });
  return { dir, spec, reads };
}

const record = (id: string, step: string, status = "queued") => loadPlanFromYaml(
  scoutShard({ step, older: 1, newer: 1, total: 2, files: [WRITER] }, id, [2]).text.replace("  status: queued", `  status: ${status}`), `plan/tasks.d/${id}.yaml`).tasks[0]!;
const catalog = (...tasks: ReturnType<typeof record>[]) =>
  ({ outcome: "ok", plan: { tasks, byId: new Map(tasks.map((task) => [task.id, task])) } }) as unknown as OpsCatalogSnapshot;

test("the scout credits or debits its merged fixes recorded in the ops catalog", async (t) => {
  const rows = [
    ...[0.2, 0.4, 0.6].map((w) => row("stopped.sync_failed", MERGED - w * SCOUT_WINDOW_MS)),
    row("held.sync_failed", MERGED - 0.5 * SCOUT_WINDOW_MS), row("held.sync_failed", MERGED + 0.5 * SCOUT_WINDOW_MS),
  ];
  const ops = catalog(record("W1-T99201", "stopped.sync_failed", "merged"), record("W1-T99202", "held.sync_failed", "merged"));
  const f = fixture(t, rows, { opsSnapshot: () => ops });
  const inventory = await f.spec.inventoryAsync!();
  assert.deepEqual(inventory.tracked, [
    { step: "stopped.sync_failed", task: "W1-T99201", verdict: "credit", before: 3, after: 0 },
    { step: "held.sync_failed", task: "W1-T99202", verdict: "debit", before: 1, after: 1 },
  ]);
  // W1-T19759: the overseer's measured verdicts credit the class, so the scout hands it no count of its own.
  assert.equal(f.spec.metric, undefined);
  // The survival read reaches one window before the oldest merge it judges, and no further.
  assert.equal(f.reads.at(-1)!.since, new Date(MERGED - SCOUT_WINDOW_MS).toISOString());
});

test("a symptom a queued ops record already covers is not filed again", async (t) => {
  const rows = [0.9, 0.1].map((w) => row("open.sync_failed", NOW - w * SCOUT_WINDOW_MS));
  const without = fixture(t, rows, { opsSnapshot: () => undefined });
  assert.deepEqual((await without.spec.inventoryAsync!()).selected.map((s) => s.step), ["open.sync_failed"]);
  const held = await fixture(t, rows, { opsSnapshot: () => catalog(record("W1-T99203", "open.sync_failed")) }).spec.inventoryAsync!();
  assert.deepEqual(held.selected, []);
  assert.deepEqual(held.covered, ["open.sync_failed"]);
  assert.deepEqual(held.rederive, [], "an ops record is never rewritten from the public checkout");
});

test("the scout's queue bound is measured over the queue the ops catalog holds", async (t) => {
  // OBSERVED 2026-12-22: 14 tasks were left in the public plan, most with no priority, so the bound held every one of 50
  // uncovered symptoms while the real queue held 1,271 tasks, 8 of them unprioritized.
  const rows = [0.9, 0.1].map((w) => row("open.sync_failed", NOW - w * SCOUT_WINDOW_MS));
  const publicTask = "- id: W1-T99300\n  title: left behind\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n  risk: low\n  status: queued\n  files: [src/other.ts]\n  acceptance:\n    - claim: done\n      proof: \"grep: done in src/other.ts\"\n";
  const queued = Array.from({ length: 8 }, (_, i) => ({ ...record(`W1-T9921${i}`, `other${i}.sync_failed`), priority: 1 }));
  const opsSnapshots = { public: undefined, both: catalog(...queued) };
  const inventoryOver = async (ops: OpsCatalogSnapshot | undefined) => {
    const f = fixture(t, rows, { opsSnapshot: () => ops });
    writeFileSync(join(f.dir, "plan/tasks.yaml"), publicTask);
    return f.spec.inventoryAsync!();
  };
  const alone = await inventoryOver(opsSnapshots.public);
  assert.deepEqual([alone.unprioritizedShare, alone.blocked, alone.selected.length], [1, true, 0]);
  const both = await inventoryOver(opsSnapshots.both);
  assert.deepEqual([both.openQueue, both.blocked, both.selected.map((s) => s.step)], [9, false, ["open.sync_failed"]]);
});

test("the scout files nothing while the ops catalog cannot be read", async (t) => {
  const rows = [0.9, 0.1].map((w) => row("open.sync_failed", NOW - w * SCOUT_WINDOW_MS));
  const refused = fixture(t, rows, { opsSnapshot: () => ({ outcome: "unreadable" }) as unknown as OpsCatalogSnapshot });
  await assert.rejects(refused.spec.inventoryAsync!(), /ops catalog is unreadable \(unreadable\)/);
  // The production default: no destination reads the public plan alone, and a damaged one refuses on both paths.
  const off = fixture(t, rows);
  assert.equal((await off.spec.inventoryAsync!()).selected.length, 1);
  assert.equal(off.spec.inventory().selected.length, 1);
  writeFileSync(join(off.dir, "plan-destination.json"), "not JSON");
  await assert.rejects(off.spec.inventoryAsync!(), /plan destination is unreadable/);
  assert.throws(() => off.spec.inventory(), /needs its awaited read/);
});
