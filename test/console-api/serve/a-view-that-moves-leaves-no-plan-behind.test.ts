/**
 * W1-T18665: a view that moves to another thread leaves its inputs in the thread it left. The workstreams view reads
 * every instance's plan and pull requests, so a move left hundreds of megabytes that no view used.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createBoardSnapshotCache } from "#src/lib/board-snapshot-cache.js";
import { systemClock } from "#src/lib/clock.js";
import { releaseBoardSnapshots, snapshotGithub } from "#src/lib/now-view.js";
import { loadPlanQuarantiningDuplicates } from "#src/lib/plan.js";
import { createReadModelTicker, type ReadModelInstanceState, type ReadModelViewFactory, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import { packPlanBlobs } from "#src/lib/serve-plan-reload.js";
import { adoptThreadPlan, releaseThreadPlans, swapThreadPlanParser, threadPlan, threadPlanPin } from "#src/lib/thread-plan.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";

type TestCtx = { after: (fn: () => void) => void };
setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
/** A WeakRef read in a turn holds its target to the end of that turn, so each look waits for a new one. */
async function collected(ref: WeakRef<object>): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    await sleep(5);
    gc();
    await sleep(5);
    if (ref.deref() === undefined) return true;
  }
  return false;
}
const record = (id: string): string => `- id: ${id}\n  title: ${id} title\n  repo: remudero\n  depends_on: []\n  type: implement\n  risk: medium\n  verify: auto\n  status: queued\n`;

function planFile(t: TestCtx): { path: string; parses: () => number } {
  const path = join(readModelFixtureDir(t, "moved-view-plan").dir, "plan", "tasks.yaml");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, record("W1-T1"));
  let parses = 0;
  const prior = swapThreadPlanParser((p) => (parses++, loadPlanQuarantiningDuplicates(p)));
  onReadModelClose(t, () => swapThreadPlanParser(prior));
  return { path, parses: () => parses };
}

test("W1-T18665 criterion 2: a view that moves to the other lane leaves no plan in the thread it left", async (t) => {
  const { path, parses } = planFile(t);
  const stateDir = readModelFixtureDir(t, "moved-view").dir, ledgerDir = join(stateDir, "core");
  mkdirSync(ledgerDir);
  writeFileSync(join(ledgerDir, "ledger.ndjson"), "");
  switchViewsOn(stateDir, ["sample"], "shadow");
  let now = Date.parse("2026-12-24T12:00:00Z"), plan: WeakRef<object> | undefined; // expiring-fixture: exempt -- an injected manual clock
  const clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  const states: ReadModelWorkerMessage[] = [], posts: ReadModelWorkerMessage[] = [];
  const shared = { stateDir, instances: [{ name: "core", ledgerDir }], oracle: "off" as const, holder: "one-generation", clock };
  const projector = createReadModelTicker({ ...shared, views: [], post: (m) => void states.push(m) });
  const sample: ReadModelViewFactory = { name: "sample", create: () => {
    let read: object | undefined;
    return { name: "sample", version: 1, materialize: () => {
      read ??= threadPlan(path);
      plan ??= new WeakRef(read);
      now += 80;
      return [{ key: "", data: { read: read !== undefined }, sources: [] }];
    } };
  } };
  const fast = createReadModelTicker({ ...shared, views: [sample], viewsOnly: true, lane: "fast", passBudgetMs: 100, post: (m) => void posts.push(m) });
  onReadModelClose(t, () => { fast.release(); projector.release(); });
  projector.start();
  projector.tick();
  const state = states.findLast((m) => m.type === "state");
  assert.ok(state?.type === "state");
  fast.start();
  fast.observe(state.instances as ReadModelInstanceState[]);
  fast.tick();
  assert.ok(posts.some((m) => m.type === "view_lane" && m.heavy), "the build was too long for the fast lane");
  assert.equal(parses(), 1);
  assert.ok(await collected(plan!), "the plan went with the view");
});

test("W1-T18665 criterion 3: a released plan that a view still keeps is answered again without a parse, and one nobody keeps is parsed again", async (t) => {
  const { path, parses } = planFile(t);
  let kept: object | undefined = threadPlan(path);
  releaseThreadPlans();
  gc();
  await sleep(5);
  assert.equal(threadPlan(path), kept, "the same object");
  assert.equal(parses(), 1);
  const ref = new WeakRef(kept);
  kept = undefined;
  releaseThreadPlans();
  assert.ok(await collected(ref));
  assert.equal(threadPlan(path).tasks[0]!.id, "W1-T1");
  assert.equal(parses(), 2);
});

test("W1-T18665 criterion 3: a released plan that serve pinned to a commit is read from that commit again, never from the files", async (t) => {
  const { path } = planFile(t);
  const pin = { path, repoDir: dirname(path), ref: "pinned-commit" };
  adoptThreadPlan({ pin, text: packPlanBlobs([{ label: "pinned-commit:plan/tasks.yaml", text: record("W1-T2") }]) });
  const identity = threadPlanPin(path), ref = new WeakRef(threadPlan(path));
  releaseThreadPlans();
  assert.equal(threadPlanPin(path), identity, "a change key does not move");
  assert.ok(await collected(ref));
  assert.equal(threadPlan(path).tasks[0]!.id, "W1-T2");
});

test("W1-T18665 criterion 4: released pull requests are answered again while a gateway over them is kept, and are gone once none is", async (t) => {
  const root = readModelFixtureDir(t, "moved-view-board").dir;
  createBoardSnapshotCache(root, "o", "r").commitClosed([{ number: 1, url: "https://github.com/o/r/pull/1", state: "MERGED", headRefName: "b", headRefOid: "sha", body: "x", autoMergeRequest: null, title: "one", updatedAt: systemClock.iso() }]);
  let gateway: object | undefined = snapshotGithub(root, "o", "r").github;
  releaseBoardSnapshots();
  gc();
  await sleep(5);
  assert.equal(snapshotGithub(root, "o", "r").github, gateway, "the same gateway, so no projection is derived again");
  const ref = new WeakRef(gateway);
  gateway = undefined;
  releaseBoardSnapshots();
  assert.ok(await collected(ref));
});
