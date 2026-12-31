import assert from "node:assert/strict";
import { test } from "node:test";
import { selectPlanTaskMigration, type MigrationSelection } from "#src/lib/plan-task-migration.js";
import { createPlanTaskMover, PLAN_MOVE_REFUSALS, PLAN_MOVE_STAND_DOWN, runPlanTaskMoveTick } from "#src/lib/plan-task-move-janitor.js";
import { moveWorld, OPS, PUBLIC, record, shard } from "#test/helpers/plan-move-world.js";
import { setProcessEnv } from "#test/helpers/process-env.js";

test("W1-T14983 criterion 1: an owned or public_dependants refusal names its owner or referrer", async t => {
  const w = moveWorld(t, {
    "W1-T1": record("W1-T1"),
    "W1-T2": record("W1-T2", "  depends_on: [W1-T1]\n"),
    "W1-T3": record("W1-T3"),
    "W1-T4": record("W1-T4"),
  });
  const claim = "refs/rmd-dispatch/W1-T2";
  const branch = "run-W1-T3-1795000000000";
  w.pub.origin.git("update-ref", claim, w.main("public"));
  w.pub.origin.git("update-ref", `refs/heads/${branch}`, w.main("public"));
  const pull = w.openPull("public", { head: "operator-fix", files: [shard("W1-T4")] });

  const dry = await w.run(false);
  assert.equal(dry.out.step, "none", dry.lines.join("\n"));
  assert.deepEqual(Object.fromEntries((dry.out.refusals as MigrationSelection["refused"]).map(refusal => [refusal.id, refusal])), {
    "W1-T1": { id: "W1-T1", reason: "public_dependants", referrer: "W1-T2" },
    "W1-T2": { id: "W1-T2", reason: "owned", owner: claim },
    "W1-T3": { id: "W1-T3", reason: "owned", owner: branch },
    "W1-T4": { id: "W1-T4", reason: "owned", owner: pull.number },
  });
});

test("W1-T14983 criterion 2: every counted refusal reason is itemized", async t => {
  const w = moveWorld(t, {
    "W1-T1": record("W1-T1").replace("status: queued", "status: done"),
    "W1-T2": record("W1-T2", "  retirement: closed\n"),
    "W1-T3": record("W1-T3").replace("repo: remudero", "repo: remudero-console"),
    "W1-T4": record("W1-T4", `  moved_from: remudero@${"a".repeat(40)}\n`),
    "W1-T5": record("W1-T5").replace("status: queued", "status: done"),
    "W1-T6": record("W1-T6"),
    "W1-T999": record("W1-T999"), // The fixture's merged GitHub run credits this id.
  });
  const claim = "refs/rmd-dispatch/W1-T6";
  w.pub.origin.git("update-ref", claim, w.main("public"));
  const on = { outcome: "on", repository: OPS, checkoutDir: w.ops.clone.dir } as const;
  const mover = createPlanTaskMover({
    readSwitch: () => ({ move: on, dispatch: on }),
    readOpsCatalog: () => "ok",
    readHeads: async () => ({ ops: on, publicRepository: PUBLIC, publicCommit: w.main("public"), opsCommit: w.main("ops"), key: "fixture" }),
    move: (_pin, apply) => w.run(apply),
    readPull: async () => ({ state: "OPEN" }),
    onMain: async () => true,
  });
  const rows: Record<string, unknown>[] = [];
  const tick = await runPlanTaskMoveTick({ opsDispatchHold: undefined, log: (step, data) => {
    if (step === PLAN_MOVE_STAND_DOWN || step === PLAN_MOVE_REFUSALS) rows.push(data);
  } }, mover);

  assert.deepEqual(tick, { outcome: "stand_down", reason: "nothing_to_move" });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0]!.refused_by_reason, { already_moved: 1, merged: 1, not_open: 2, owned: 1, retired: 1, target_not_bound: 1 });
  const refusals = rows[1]!.refusals as MigrationSelection["refused"];
  assert.equal(refusals.length, 7);
  assert.deepEqual(Object.fromEntries(refusals.map(({ id, reason }) => [id, reason])), {
    "W1-T1": "not_open", "W1-T2": "retired", "W1-T3": "target_not_bound", "W1-T4": "already_moved",
    "W1-T5": "not_open", "W1-T6": "owned", "W1-T999": "merged",
  });
  assert.equal(refusals.find(({ id }) => id === "W1-T6")?.owner, claim);
});

test("W1-T14983 criterion 3: selection and reasons are unchanged", async t => {
  const w = moveWorld(t, {
    "W1-T10": record("W1-T10"),
    "W1-T11": record("W1-T11", "  depends_on: [W1-T10]\n"),
    "W1-T20": record("W1-T20"),
    "W1-T21": record("W1-T21", "  depends_on: [W1-T20]\n  retirement: closed\n  superseded_by: W1-T22\n"),
    "W1-T22": record("W1-T22"),
    "W1-T30": record("W1-T30"),
    "W1-T31": record("W1-T31", "  depends_on: [W1-T30]\n"),
    "W1-T32": record("W1-T32", "  depends_on: [W1-T31]\n"),
    "W1-T999": record("W1-T999"),
  });
  for (const id of ["W1-T22", "W1-T32", "W1-T999"]) w.pub.origin.git("update-ref", `refs/rmd-dispatch/${id}`, w.main("public"));
  setProcessEnv(t, w.env);
  const selection = await selectPlanTaskMigration({
    publicRoot: w.pub.clone.dir, publicCommit: w.main("public"), publicRepo: PUBLIC,
    opsRoot: w.ops.clone.dir, opsCommit: w.main("ops"), opsRepo: OPS,
  }, async query => w.answer(query));

  assert.deepEqual(selection.batch.map(member => member.id), ["W1-T10", "W1-T11"]);
  assert.deepEqual(Object.fromEntries(selection.refused.map(({ id, reason }) => [id, reason])), {
    "W1-T20": "public_dependants", "W1-T21": "retired", "W1-T22": "owned",
    "W1-T30": "public_dependants", "W1-T31": "public_dependants", "W1-T32": "owned", "W1-T999": "merged",
  });
  assert.deepEqual(Object.fromEntries(selection.refused.filter(row => row.reason === "public_dependants").map(row => [row.id, row.referrer])), {
    "W1-T20": "W1-T21", "W1-T30": "W1-T32", "W1-T31": "W1-T32",
  });
});
