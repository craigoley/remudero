/**
 * W1-T19033: the daemon's memory census counted every plan it knew only from the book of reads as whole. Two hours after a
 * start core showed 18 plans at 796 MiB, though a reload shares every unchanged task with the plan before it. A shared
 * task now counts once, for as long as any plan that is still in memory holds it.
 *
 * @not-a-rule-suite: "census" here is the daemon's own memory census; this suite walks no population of the repository.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createPlanCopyBook } from "#src/lib/daemon-memory-census.js";
import { enterKeptRead, keptReads } from "#src/lib/kept-reads.js";
import { loadPlan, loadPlanReusingParses, mergePlanBlobsQuarantiningDuplicates, PlanBlobCache, type Plan } from "#src/lib/plan.js";
import { makeTempDir } from "#src/lib/tmp.js";

const task = (id: string, title = "fixture"): string =>
  `- id: ${id}\n  title: ${title}\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n  risk: medium\n  status: queued\n`;

/** A plan of a monolith with T1 and one file each for T2 and T3. */
function planDir(t: TestContext): { path: string; rewrite(id: string): void } {
  const dir = makeTempDir("shared-tasks");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "plan", "tasks.d"), { recursive: true });
  const path = join(dir, "plan", "tasks.yaml");
  const rewrite = (id: string, title?: string): void => writeFileSync(join(dir, "plan", "tasks.d", `${id}.yaml`), task(id, title));
  writeFileSync(path, task("T1"));
  rewrite("T2");
  rewrite("T3");
  return { path, rewrite: (id) => rewrite(id, "changed") };
}

const collect = async (): Promise<void> => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  // A WeakRef's target is kept to the end of the job that made or read it, so collect on a later turn.
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    gc();
  }
};
const census = (refs: readonly unknown[] = []) => {
  const size = createPlanCopyBook({ refs: () => refs, reads: () => keptReads("plan-read") }).holder().size?.();
  return [size?.entries, size?.parts?.distinct_tasks];
};

test("W1-T19033 criterion 1: a task that several plans in memory share counts once, also in a relabelled copy", async (t) => {
  const { path, rewrite } = planDir(t);
  const cache = new PlanBlobCache();
  const held: Plan[] = [loadPlanReusingParses(path, cache), loadPlanReusingParses(path, cache)];
  await collect();
  assert.deepEqual(census(), [2, 3], "an unchanged plan adds no task");
  assert.deepEqual(census([held[1]]), [2, 3], "nor when the daemon names one of them itself");
  rewrite("T3");
  held.push(loadPlanReusingParses(path, cache));
  assert.deepEqual(census(), [3, 4], "a changed file adds its own task only");
  const other = { tasks: [...held[0]!.tasks, { id: "unread" }] };
  assert.deepEqual(census([other]), [4, 5], "a plan composed of read tasks adds only what no read brought in");
  held.length = 0;
  await collect();
  // The same file read at two commits: every task is copied to carry the commit in its label, with all its texts shared.
  const blobs = (commit: string) => [{ label: `${commit}:plan/tasks.yaml`, text: task("T1") + task("T2") }];
  const relabelled = new PlanBlobCache();
  const [first, second] = ["a", "b"].map((commit) => mergePlanBlobsQuarantiningDuplicates(blobs(commit), relabelled).plan);
  assert.notEqual(first!.tasks[0], second!.tasks[0]);
  assert.deepEqual(census([first, second]), [2, 2]);
});

test("W1-T19033 criterion 2: a shared task still counts when the plan that first brought it in is gone, and a task parsed twice counts twice", async (t) => {
  const { path } = planDir(t);
  const cache = new PlanBlobCache();
  const held: Plan[] = [];
  // Not async, so this test keeps nothing of the first plan.
  (() => void loadPlanReusingParses(path, cache))();
  held.push(loadPlanReusingParses(path, cache));
  await collect();
  assert.deepEqual(census(), [1, 3], "the later plan holds the tasks the first one brought in");
  held.push(loadPlanReusingParses(path, cache));
  assert.deepEqual(census(), [2, 3], "and a further plan that shares them adds none");
  held.push(loadPlan(path), loadPlan(path));
  assert.deepEqual(census(), [4, 9], "a plan that shares nothing counts whole");
  held.length = 0;
  await collect();
  assert.deepEqual(census(), [0, 0], "and leaves the count once nothing holds it");
  const unnamed = enterKeptRead("plan-read", {}, { entries: 7, bytes: 0 });
  assert.deepEqual(census([]), [1, 7], "a read that names no items counts whole");
  assert.ok(unnamed);
});
