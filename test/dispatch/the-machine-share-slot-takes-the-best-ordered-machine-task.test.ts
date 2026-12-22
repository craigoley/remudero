/**
 * W1-T13992: the reserved machine start takes the best-ordered machine task that can start now.
 *
 * The share (operator ruling 2026-11-15, "Always reserve 1 in 4") moved the oldest eligible machine task to the front.
 * On 2026-12-21 that was W1-T16578 on src/cli/commands/fix.ts. A running build held the file, so the start went to
 * ordinary work, twice, and no other released machine task was tried.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { DispatchScoreInputs, DispatchValueContext } from "#src/lib/dispatch-value.js";
import { MACHINE_DISPATCH_SHARE, nextRunnable, runnableCandidates, type MachineShareInput, type MachineShareMove } from "#src/lib/drain.js";
import { loadPlan, type Plan, type Task } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const HOUR = 3_600_000;
const FIX = "src/cli/commands/fix.ts";
const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function shard(id: string, over: { machine?: boolean; priority?: number; file?: string } = {}): string {
  return [
    `- id: ${id}`, `  title: ${id}`, "  repo: remudero", "  type: implement", `  priority: ${over.priority ?? 1}`, "  depends_on: []",
    "  verify: auto", "  status: queued", `  files: [${over.file ?? `src/${id}.ts`}]`, ...(over.machine ? ["  author_class: machine"] : []),
  ].join("\n");
}

function planOf(...shards: string[]): Plan {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t13992-plan-`));
  dirs.push(dir);
  const file = join(dir, "tasks.yaml");
  writeFileSync(file, shards.join("\n") + "\n");
  return loadPlan(file);
}

const notMerged = () => false;
const ids = (tasks: readonly Task[]) => tasks.map((t) => t.id);
const task = (plan: Plan, id: string): Task => plan.byId.get(id)!;
const starts = (operator: number, machine = 0) => [
  ...Array.from({ length: operator }, (_, i) => ({ taskId: `W1-T${900 + i}`, authorClass: undefined })),
  ...Array.from({ length: machine }, (_, i) => ({ taskId: `W1-T${800 + i}`, authorClass: "machine" })),
];

/** Below the share by default, with every move the pass reports. */
function share(over: Partial<MachineShareInput> = {}): { machineShare: MachineShareInput; moves: Array<{ id: string } & MachineShareMove> } {
  const moves: Array<{ id: string } & MachineShareMove> = [];
  return { moves, machineShare: { queueJudgeStaleMs: HOUR, starts: starts(4), onMoved: (t, move) => moves.push({ id: t.id, ...move }), ...over } };
}

/** A ready cost-of-delay context: each task's stride pass (lower starts sooner) and filing age. */
function context(entries: Array<[string, { pass: number; age: number }]>): DispatchValueContext {
  const inputs = (filing_age_ms: number): DispatchScoreInputs => ({
    priority_head_start: 1, filing_age_ms, median_wait_ms: HOUR, urgency: 1, dependent_value: 0, starts: 0,
  });
  return {
    scoreByClass: new Map(), openDependentFanoutByTaskId: new Map(),
    stridePassByTaskId: new Map(entries.map(([id, e]) => [id, e.pass])),
    costOfDelayInputsByTaskId: new Map(entries.map(([id, e]) => [id, inputs(e.age)])),
  };
}

test("W1-T13992 criterion 1: the reserved start takes the first machine task in dispatch order, not the oldest", () => {
  const plan = planOf(shard("W1-T1"), shard("W1-T40", { machine: true }), shard("W1-T50", { machine: true }));
  const dispatchValueContext = context([
    ["W1-T1", { pass: 1, age: HOUR }], ["W1-T40", { pass: 60, age: 1000 * HOUR }], ["W1-T50", { pass: 3, age: 2 * HOUR }],
  ]);
  const { machineShare } = share();
  assert.deepEqual(ids(runnableCandidates(plan, notMerged, 3, { machineShare, dispatchValueContext })), ["W1-T50", "W1-T1", "W1-T40"]);
  assert.equal(nextRunnable(plan, notMerged, { machineShare, dispatchValueContext })?.id, "W1-T50");
});

test("W1-T13992 criterion 2: without a cost-of-delay context the pick is the first machine task in the fallback order", () => {
  const plan = planOf(shard("W1-T1"), shard("W1-T40", { machine: true, priority: 3 }), shard("W1-T50", { machine: true, priority: 2 }));
  for (let pass = 0; pass < 3; pass++) {
    assert.equal(nextRunnable(plan, notMerged, { machineShare: share().machineShare })?.id, "W1-T50", "priority 2 sorts ahead of priority 3");
  }
});

test("W1-T13992 criterion 3: the move row names the task oldest-first would have moved, only when it differs", () => {
  const plan = planOf(shard("W1-T1"), shard("W1-T40", { machine: true }), shard("W1-T50", { machine: true }));
  const row = (oldest: "W1-T40" | "W1-T50") => {
    const { machineShare, moves } = share();
    nextRunnable(plan, notMerged, { machineShare, dispatchValueContext: context([
      ["W1-T1", { pass: 1, age: HOUR }],
      ["W1-T40", { pass: 60, age: oldest === "W1-T40" ? 9 * HOUR : HOUR }], ["W1-T50", { pass: 3, age: oldest === "W1-T50" ? 9 * HOUR : HOUR }],
    ]) });
    return moves[0];
  };
  const same = { id: "W1-T50", share: MACHINE_DISPATCH_SHARE, machine_starts: 0, starts: 4, queue_judge_fresh: true, queue_judge_stale_ms: HOUR };
  assert.deepEqual(row("W1-T40"), { ...same, oldest_task_id: "W1-T40" });
  assert.deepEqual(row("W1-T50"), same);
});

test("W1-T13992 criterion 4: the share, its count, the resumable lead and the ordinary order are unchanged", () => {
  const plan = planOf(shard("W1-T1"), shard("W1-T2"), shard("W1-T3"), shard("W1-T40", { machine: true, priority: 3 }));
  const plain = ids(runnableCandidates(plan, notMerged, 4));
  assert.deepEqual(plain, ["W1-T1", "W1-T2", "W1-T3", "W1-T40"]);
  assert.equal(MACHINE_DISPATCH_SHARE, 0.25);
  assert.deepEqual(ids(runnableCandidates(plan, notMerged, 4, { machineShare: share({ starts: starts(3, 1) }).machineShare })), plain, "at the share nothing moves");
  assert.deepEqual(ids(runnableCandidates(plan, notMerged, 4, { machineShare: share({ starts: starts(4, 1) }).machineShare })),
    ["W1-T40", "W1-T1", "W1-T2", "W1-T3"], "below it, the ordinary tasks keep their own order");
  assert.deepEqual(ids(runnableCandidates(plan, notMerged, 4, { machineShare: share().machineShare, resumableTaskIds: new Set(["W1-T2"]) })),
    ["W1-T2", "W1-T40", "W1-T1", "W1-T3"], "a resumable task keeps its lead");
});

test("W1-T13992 criterion 6: when a running build holds the first machine task's file, the reserved start takes the next one that can start", () => {
  const plan = planOf(
    shard("W1-T1"), shard("W1-T9", { file: FIX }),
    shard("W1-T40", { machine: true, file: FIX }), shard("W1-T41", { machine: true, file: FIX }), shard("W1-T42", { machine: true }),
  );
  const { machineShare, moves } = share();
  const inFlight = [task(plan, "W1-T9")];
  assert.deepEqual(ids(runnableCandidates(plan, notMerged, 1, { machineShare, inFlight })), ["W1-T42"], "not the ordinary W1-T1");
  assert.equal(moves[0]?.id, "W1-T42");
  assert.equal(moves[0]?.startable, true);
  assert.equal(moves[0]?.machine_tried, 3);
  assert.deepEqual(moves[0]?.blocked, [
    { task_id: "W1-T40", held_by: ["W1-T9"], paths: [FIX] }, { task_id: "W1-T41", held_by: ["W1-T9"], paths: [FIX] },
  ]);
});

test("W1-T13992 criterion 6: a machine task already running never takes the reserved start again", () => {
  const plan = planOf(shard("W1-T1"), shard("W1-T40", { machine: true }), shard("W1-T41", { machine: true }));
  const { machineShare } = share();
  assert.deepEqual(ids(runnableCandidates(plan, notMerged, 1, { machineShare, inFlight: [task(plan, "W1-T40")] })), ["W1-T41"]);
});

test("W1-T13992 criterion 7: when no machine task can start, ordinary work starts and the row says what blocked each one", () => {
  // The blocked machine task already leads the order, so nothing moves: the row is still written.
  const plan = planOf(shard("W1-T40", { machine: true, file: FIX, priority: 0 }), shard("W1-T1"), shard("W1-T9", { file: FIX }));
  const { machineShare, moves } = share();
  assert.deepEqual(ids(runnableCandidates(plan, notMerged, 1, { machineShare, inFlight: [task(plan, "W1-T9")] })), ["W1-T1"]);
  assert.deepEqual(moves, [{
    id: "W1-T40", share: MACHINE_DISPATCH_SHARE, machine_starts: 0, starts: 4, queue_judge_fresh: true, queue_judge_stale_ms: HOUR,
    startable: false, machine_tried: 1, blocked: [{ task_id: "W1-T40", held_by: ["W1-T9"], paths: [FIX] }],
  }]);
});
