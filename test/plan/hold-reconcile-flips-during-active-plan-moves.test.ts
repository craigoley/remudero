import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { planReconcileCadence } from "#src/lib/measurement-cadence.js";
import { readPlanMoveActive, writePlanMoveActive } from "#src/lib/plan-reconcile.js";
import { createPlanTaskMover, runPlanTaskMoveTick, type PlanTaskMovePorts } from "#src/lib/plan-task-move-janitor.js";
import { moveWorld, OPS, PUBLIC, record } from "#test/helpers/plan-move-world.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const A = "W1-T1", B = "W1-T2", OTHER = "W1-T3";

async function fixture(t: TestContext, duringApply: (reconcile: () => ReturnType<typeof planReconcileCadence>, text: (id: string) => string) => void) {
  const w = moveWorld(t, { [A]: record(A), [B]: record(B) });
  const state = ownedFixtureDir(t, "reconcile-move-hold").dir;
  const path = (id: string) => join(state, `${id}.yaml`);
  for (const id of [A, B, OTHER]) writeFileSync(path(id), record(id));
  const text = (id: string) => readFileSync(path(id), "utf8");
  const reconcile = () => planReconcileCadence({
    shards: [A, B, OTHER].map(taskId => ({ taskId, text: text(taskId), path: path(taskId) })),
    isCreditedMerged: () => true, threshold: 1, moving: readPlanMoveActive(state),
    land: writes => { for (const write of writes) writeFileSync(path(write.taskId), write.text); },
  });
  let closed = false;
  const ports: PlanTaskMovePorts = {
    readSwitch: () => ({ move: { outcome: "on", repository: OPS, checkoutDir: "" }, dispatch: { outcome: "on", repository: OPS, checkoutDir: "" } }),
    readOpsCatalog: () => "ok",
    readHeads: async ops => ({ ops, publicRepository: PUBLIC, publicCommit: w.main("public"), opsCommit: w.main("ops"), key: "pin" }),
    move: async (_pin, apply) => {
      if (closed) return { status: 0, out: { step: "none" } };
      if (apply) duringApply(reconcile, text);
      return w.run(apply);
    },
    readPull: async () => ({ state: closed ? "CLOSED" : "OPEN" }),
    onMain: async () => true,
  };
  const mover = createPlanTaskMover(ports);
  const tick = () => runPlanTaskMoveTick({ opsDispatchHold: undefined, log: () => {}, publishActiveIds: ids => writePlanMoveActive(state, ids) }, mover);
  assert.equal((await tick()).outcome, "step");
  assert.deepEqual(mover.memory.activeIds, [A, B], "the real mover's batch supplies the held IDs");
  return { reconcile, text, tick, settle: () => { closed = true; } };
}

test("active plan moves hold only their task's public reconcile flip and name the hold", async t => {
  const f = await fixture(t, reconcile => {
    const result = reconcile();
    assert.deepEqual(result.taskIds, [OTHER]);
    assert.deepEqual(result.held, [A, B].map(taskId => ({ taskId, rule: "plan-move-in-flight" })));
    assert.equal(result.status, "landed");
  });
  assert.deepEqual(f.reconcile().held, [A, B].map(taskId => ({ taskId, rule: "plan-move-in-flight" })));
});

test("a settled plan move releases the held reconcile flip on the next pass", async t => {
  const f = await fixture(t, reconcile => { assert.equal(reconcile().held?.length, 2); });
  f.settle();
  await f.tick();
  const result = f.reconcile();
  assert.deepEqual(result.taskIds, [A, B]);
  assert.equal(result.held, undefined);
  assert.equal(result.status, "landed");
  assert.equal(f.reconcile().status, "clear");
});

test("an active plan move keeps its public record stable until it settles", async t => {
  const f = await fixture(t, (reconcile, text) => {
    reconcile();
    assert.equal(text(A), record(A));
    assert.equal(text(B), record(B));
    assert.equal(text(OTHER), record(OTHER).replace("status: queued", "status: merged"));
  });
  await f.tick();
  f.reconcile();
  assert.equal(f.text(A), record(A));
  f.settle();
  await f.tick();
  f.reconcile();
  assert.equal(f.text(A), record(A).replace("status: queued", "status: merged"));
});

test("an unreadable active move record holds every reconcile flip", t => {
  const state = ownedFixtureDir(t, "unreadable-reconcile-move-hold").dir;
  writeFileSync(join(state, "plan-task-move-active.json"), "{");

  const moving = readPlanMoveActive(state);
  assert.equal(moving.has(A), true);
  assert.equal(moving.has(OTHER), true);
});
