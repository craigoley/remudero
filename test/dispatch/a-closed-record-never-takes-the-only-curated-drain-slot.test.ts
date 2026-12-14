/**
 * W1-T16854: a closed task record (status done or merged, no merged credit) never takes the only slot of a curated
 * drain pass.
 *
 * W1-T16030 keeps such a record in the curated pick list at its place and withholds it afterwards, and W1-T16812 gave
 * the daemon's selector (runnableCandidates) a second pass without closed records when withholding left a pass with a
 * startable task empty. The curated lane selector (curatedCandidates, called by `rmd drain --curated` with two or more
 * lanes) had no second pass: a closed record first in the curated list took a one-slot pass and the drain stopped with
 * no runnable task while a queued curated task waited. These suites drive the selector directly and through the lane
 * drain's own pass, with records shaped as W1-T16812's suite builds them and the production filter tally.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { curatedCandidates, runDrain, tallyDispatchFilters, type NextRunnableOpts } from "#src/lib/drain.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { assertLintClean, taskRulingPin } from "#src/lib/task-linter.js";

function task(id: string, overrides: Partial<Task> = {}): Task {
  const value: Task = {
    id, title: id, repo: "remudero", type: "implement", verify: "auto", risk: "low",
    status: "queued", attempts: 0, origin: "architect", depends_on: [],
    files: [`src/${id}.ts`], priority: 1,
    acceptance: [{ claim: "the selector returns curated tasks", proof: "grep: curatedCandidates in src/lib/drain.ts" }],
    ...overrides,
  };
  // A machine filing reaches verify:auto only through a pinned proceed ruling (Law 5), as the released records did.
  if (value.author_class === "machine") {
    value.risk_ruling = {
      verdict: "low", action: "proceed", confidence: 0.9, reasons: ["one slow test, its own file"],
      judged_at: "2026-10-07T12:00:00.000Z", pin: taskRulingPin(value),
    };
  }
  assertLintClean(value);
  return value;
}

// W1-T16812's production shapes: a record a gardener retired as done with no merged credit (machine-authored, priority
// 2.5), and one the stride order puts first. Fake ids, never a real retired record's.
const closedMachine = task("W1-T98201", {
  status: "done", author_class: "machine", origin: "ci-learning:9362:test-slow", priority: 2.5,
});
const closedHead = task("W1-T98202", { status: "done", priority: 0.5 });
const closedMerged = task("W1-T98203", { status: "merged", priority: 0.5 });
const ordinary = task("W1-T98204", { priority: 3 });
const another = task("W1-T98205", { priority: 2 });

const plan = (tasks: readonly Task[]): Plan => ({ tasks: [...tasks], byId: new Map(tasks.map((t) => [t.id, t])) });
const notMerged = () => false;
const ids = (tasks: readonly Task[]) => tasks.map((t) => t.id);

/** A curated pass with the production filter tally: the picks, and every id the pass named, by reason. */
function curatedPass(tasks: readonly Task[], curated: readonly string[], limit: number,
  opts: NextRunnableOpts & { attempted?: readonly string[]; merged?: ReadonlySet<string> } = {}) {
  const tally = tallyDispatchFilters();
  const { attempted = [], merged = new Set<string>(), ...rest } = opts;
  const picks = curatedCandidates(plan(tasks), curated, attempted, (id) => merged.has(id), limit,
    { ...rest, onFiltered: tally.onFiltered });
  const named = Object.fromEntries(Object.entries(tally.snapshot())
    .filter(([, entry]) => entry.ids.length > 0).map(([reason, entry]) => [reason, entry.ids]));
  return { picks: ids(picks), named };
}

interface LanePass { ran: string[]; stopReason: string; sets: unknown[] }

/** `rmd drain --curated` at two lanes: runDrainLanes' own pass, its partition and its dispatch rows. */
async function drainCurated(tasks: readonly Task[], curated: string[], max: number): Promise<LanePass> {
  const ran: string[] = [];
  const sets: unknown[] = [];
  const merged = new Set<string>();
  const summary = await runDrain(plan(tasks), {
    refreshMerged: () => (id) => merged.has(id),
    log: (step, extra) => { if (step === "dispatch.concurrent_set") sets.push(extra?.tasks); },
    runOne: async (id) => {
      ran.push(id);
      merged.add(id);
      return { taskId: id, runId: `run-${id}`, merged: true, costUsd: 0, verdict: "merged" };
    },
  }, { laneCount: 2, max, curated });
  return { ran, stopReason: summary.stopReason, sets };
}

test("W1-T16854 criterion 1: a closed record first in the curated list leaves the one slot to the queued task after it", async () => {
  for (const closed of [closedHead, closedMachine, closedMerged]) {
    const pass = curatedPass([closed, ordinary], [closed.id, ordinary.id], 1);
    assert.deepEqual(pass.picks, [ordinary.id], `the only slot goes to the queued task past ${closed.status} ${closed.id}`);
    assert.deepEqual(pass.named, { "status-done-without-credit": [closed.id] }, "the closed record is named once");
  }
  // The closed record shares the queued task's file: it can never start, so it holds nothing.
  const sharing = { ...closedHead, files: ordinary.files };
  assert.deepEqual(curatedPass([sharing, ordinary], [sharing.id, ordinary.id], 1).picks, [ordinary.id]);
  assert.deepEqual(curatedPass([sharing, ordinary, another], [sharing.id, ordinary.id, another.id], 2).picks,
    [ordinary.id, another.id], "a two-slot pass the closed record emptied picks again in curated order");
  // Two closed records ahead of the queued task.
  assert.deepEqual(curatedPass([closedHead, closedMachine, ordinary], [closedHead.id, closedMachine.id, ordinary.id], 1).picks,
    [ordinary.id]);

  // Through the lane drain: `rmd drain --curated` at two lanes with one start left runs a pass of one slot.
  const drained = await drainCurated([closedHead, ordinary], [closedHead.id, ordinary.id], 1);
  assert.deepEqual(drained.ran, [ordinary.id], "the drain starts the queued curated task");
  assert.deepEqual(drained.sets[0], [ordinary.id]);
  assert.notEqual(drained.stopReason, "no_runnable");
  // The closed record shares the queued task's file at two slots: the pass starts the queued task, not nothing.
  const shared = await drainCurated([sharing, ordinary], [sharing.id, ordinary.id], 2);
  assert.deepEqual(shared.ran, [ordinary.id]);
});

test("W1-T16854 criterion 2: the second pick keeps the curated rules and names nothing new when nothing can start", async () => {
  // Never an id outside the curated list: `outside` is queued, selectable and first by priority.
  const outside = task("W1-T98206", { priority: 0.1 });
  assert.deepEqual(curatedPass([outside, closedHead, ordinary], [closedHead.id, ordinary.id], 1).picks, [ordinary.id]);
  assert.deepEqual(curatedPass([outside, closedHead], [closedHead.id], 1),
    { picks: [], named: { "status-done-without-credit": [closedHead.id] } }, "nothing curated is left to pick");
  // Never an attempted, excluded or merged id, and never a refused one: the next curated id that passes.
  const attempted = task("W1-T98207");
  const excluded = task("W1-T98208");
  const merged = task("W1-T98209");
  const blocked = task("W1-T98210");
  const all = [closedHead, attempted, excluded, merged, blocked, ordinary];
  const curated = ids(all);
  const opts = {
    attempted: [attempted.id], merged: new Set([merged.id]), excludeIds: new Set([excluded.id]),
    isIndependentFailureBlocked: (id: string) => id === blocked.id,
  };
  assert.deepEqual(curatedPass(all, curated, 1, opts), {
    picks: [ordinary.id],
    named: { blocked: [blocked.id], "continued-this-pass": [excluded.id], "status-done-without-credit": [closedHead.id] },
  });
  // A merged-status record is closed too: it never fills the second pick.
  assert.deepEqual(curatedPass([closedHead, closedMerged, ordinary], [closedHead.id, closedMerged.id, ordinary.id], 1).picks,
    [ordinary.id]);
  // A record the first pick already named is named once, not again by the second: here the first pick takes the
  // closed record and a task on its file, names the continued one, and is emptied by withholding.
  const onClosedFile = task("W1-T98216", { files: closedHead.files });
  const twice = curatedPass([closedHead, excluded, onClosedFile, ordinary], [closedHead.id, excluded.id, onClosedFile.id, ordinary.id], 2,
    { excludeIds: new Set([excluded.id]) });
  assert.deepEqual(twice, {
    picks: [onClosedFile.id, ordinary.id],
    named: { "continued-this-pass": [excluded.id], "status-done-without-credit": [closedHead.id] },
  });

  // Nothing can start beside in-flight work: the pass stays empty and names exactly what origin/main named.
  const running = task("W1-T98211");
  const overlapsRunning = task("W1-T98212", { files: running.files });
  assert.deepEqual(curatedPass([closedHead, overlapsRunning], [closedHead.id, overlapsRunning.id], 1, { inFlight: [running] }),
    { picks: [], named: { "status-done-without-credit": [closedHead.id] } });
  // Every curated task past the closed record is refused: empty, and none of their refusals is named.
  const refusals: string[] = [];
  const refused = curatedPass([closedHead, blocked, attempted], [closedHead.id, blocked.id, attempted.id], 1, {
    isIndependentFailureBlocked: (id) => id === blocked.id, isCircuitTripped: (id) => id === attempted.id,
    onCircuitBreak: (t) => refusals.push(`circuit ${t.id}`), onPreconditionUnmet: (t) => refusals.push(`precondition ${t.id}`),
  });
  assert.deepEqual(refused, { picks: [], named: { "status-done-without-credit": [closedHead.id] } });
  assert.deepEqual(refusals, [], "no refusal callback fires for a record origin/main's pass never reached");
  // With a startable task past them, the second pick names those refusals once, as a pass without the closed record does.
  const reached: string[] = [];
  const startable = curatedPass([closedHead, blocked, attempted, ordinary], [closedHead.id, blocked.id, attempted.id, ordinary.id], 1, {
    isIndependentFailureBlocked: (id) => id === blocked.id, isCircuitTripped: (id) => id === attempted.id,
    onCircuitBreak: (t) => reached.push(`circuit ${t.id}`),
  });
  assert.deepEqual(startable, {
    picks: [ordinary.id], named: { blocked: [blocked.id], "status-done-without-credit": [closedHead.id] },
  });
  assert.deepEqual(reached, [`circuit ${attempted.id}`]);

  // Through the lane drain: the queued curated task runs once; the closed record and the uncurated task never run.
  const drained = await drainCurated([outside, closedHead, ordinary], [closedHead.id, ordinary.id], 3);
  assert.deepEqual(drained.ran, [ordinary.id]);
  assert.equal(drained.stopReason, "no_runnable");
  const nothingLeft = await drainCurated([outside, closedHead], [closedHead.id], 1);
  assert.deepEqual(nothingLeft, { ran: [], stopReason: "no_runnable", sets: [] });
});

test("W1-T16854 criterion 3: invariant curated-closed-parity-when-nonempty", async () => {
  // Withholding leaves a pick: origin/main's answer, frozen. The closed record keeps its slot and its file, so the
  // queued task sharing that file stays out of the pass, and no second pick replaces the withheld record.
  const onShared = task("W1-T98213", { files: ["src/shared.ts"] });
  const closedShared = task("W1-T98214", { status: "done", files: ["src/shared.ts"], priority: 0.5 });
  const elsewhere = task("W1-T98215");
  const tasks = [closedShared, onShared, elsewhere];
  for (const limit of [3, 4]) {
    assert.deepEqual(curatedPass(tasks, ids(tasks), limit),
      { picks: [elsewhere.id], named: { "status-done-without-credit": [closedShared.id] } }, `limit ${limit}`);
  }
  // A closed record past the pass's limit is never read, and one inside it with a pick left beside it holds its slot.
  assert.deepEqual(curatedPass([ordinary, closedHead, another], [ordinary.id, closedHead.id, another.id], 1).picks, [ordinary.id]);
  assert.deepEqual(curatedPass([ordinary, closedHead, another], [ordinary.id, closedHead.id, another.id], 2).picks, [ordinary.id]);
  // Through the lane drain at two slots: origin/main's first concurrent set less the closed record.
  const drained = await drainCurated([ordinary, closedHead, another], [ordinary.id, closedHead.id, another.id], 2);
  assert.deepEqual(drained.sets[0], [ordinary.id]);

  // A curated list with no closed record selects exactly as origin/main: its first `limit` curated ids that pass the
  // rules, in curated order, whatever their files, priorities or in-flight work. A seeded sweep against that model.
  let seed = 0x16854;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)];
  const paths = ["src/lib/a.ts", "src/lib/b.ts", "src/lib/c.ts"];
  let compared = 0;
  for (let n = 0; n < 200; n++) {
    const shape = Array.from({ length: 2 + Math.floor(random() * 5) }, (_, i) =>
      task(`W1-T${98300 + i}`, { files: [pick(paths)], priority: pick([0.5, 1, 2]) }));
    const curated = [...ids(shape), "W1-T98399"].sort(() => random() - 0.5).slice(0, 1 + Math.floor(random() * (shape.length + 1)));
    const attempted = shape.filter(() => random() < 0.2).map((t) => t.id);
    const merged = new Set(shape.filter(() => random() < 0.2).map((t) => t.id));
    const excluded = new Set(shape.filter(() => random() < 0.2).map((t) => t.id));
    const blockedIds = new Set(shape.filter(() => random() < 0.2).map((t) => t.id));
    const inFlight = random() < 0.4 ? [task("W1-T98390", { files: [pick(paths)] })] : [];
    const limit = 1 + Math.floor(random() * shape.length);
    const expected = [...new Set(curated)].filter((id) => shape.some((t) => t.id === id) && !attempted.includes(id) &&
      !merged.has(id) && !excluded.has(id) && !blockedIds.has(id)).slice(0, limit);
    const actual = curatedPass(shape, curated, limit, {
      attempted, merged, excludeIds: excluded, inFlight, isIndependentFailureBlocked: (id) => blockedIds.has(id),
    });
    assert.deepEqual(actual.picks, expected, JSON.stringify({ n, curated, attempted, merged: [...merged], limit }));
    if (expected.length > 0) compared++;
  }
  assert.ok(compared > 100, `the sweep compared nonempty passes: ${compared}`);
});
