import assert from "node:assert/strict";
import { test } from "node:test";
import {
  curatedCandidates, nextRunnable, runnableCandidateIds, runnableCandidates, tallyDispatchFilters,
  type DispatchFilterReason, type NextRunnableOpts,
} from "#src/lib/drain.js";
import { loadPlanFromYaml, type Plan, type Task } from "#src/lib/plan.js";
import { assertLintClean, lintTask } from "#src/lib/task-linter.js";

type Fixture = Pick<Task, "id" | "status"> & Partial<Task>;

function planWith(...records: Fixture[]): Plan {
  return loadPlanFromYaml(JSON.stringify(records.map((record) => ({
    title: `Return the widget for ${record.id}`,
    repo: "remudero",
    type: "implement",
    verify: "auto",
    origin: "architect",
    files: ["src/lib/widget.ts"],
    acceptance: [{ claim: "Returns the widget", proof: "unit test: returns the widget" }],
    ...record,
  }))), "dispatch plan fixture");
}

/** Every `onFiltered` call, in order, so a test can see the reason AND that it fired exactly once per id. */
function recordFiltered(): { calls: Array<[string, DispatchFilterReason]>; onFiltered: NonNullable<NextRunnableOpts["onFiltered"]> } {
  const calls: Array<[string, DispatchFilterReason]> = [];
  return { calls, onFiltered: (task, reason) => calls.push([task.id, reason]) };
}

const ids = (tasks: readonly Task[]): string[] => tasks.map(({ id }) => id);
const isClosed = (status: Task["status"]): boolean => status === "done" || status === "merged";

/**
 * The origin/main oracle. On origin/main nothing in the selector read `done`/`merged`, so a closed record
 * took exactly the path a queued one takes. Selecting over the same plan with every closed record read
 * as queued, then dropping those ids, is the queued batch origin/main chose.
 */
function originMainQueuedBatch(records: readonly Fixture[], limit: number, curated?: readonly string[]): string[] {
  const closed = new Set(records.filter((r) => isClosed(r.status)).map((r) => r.id));
  const asMain = planWith(...records.map((r) => (closed.has(r.id) ? { ...r, status: "queued" as const } : r)));
  const picked = curated ? curatedCandidates(asMain, curated, [], () => false, limit) : runnableCandidates(asMain, () => false, limit);
  return ids(picked).filter((id) => !closed.has(id));
}

test("W1-T16030 criterion 1: an uncredited done record is not returned and onFiltered names status-done-without-credit", () => {
  const records: Fixture[] = [
    { id: "W1-T1", status: "done" },
    { id: "W1-T2", status: "merged", pr: 42 },
    { id: "W1-T3", status: "queued", files: ["src/lib/other.ts"] },
  ];
  const plan = planWith(...records);
  const noCredit = () => false;

  // The discriminator: the very same record read as queued IS returned, so status alone is what holds it.
  assert.deepEqual(ids(runnableCandidates(planWith({ ...records[0], status: "queued" }), noCredit, 3)), ["W1-T1"]);

  const lanes = recordFiltered();
  assert.deepEqual(ids(runnableCandidates(plan, noCredit, 3, { onFiltered: lanes.onFiltered })), ["W1-T3"]);
  assert.deepEqual(lanes.calls, [["W1-T1", "status-done-without-credit"], ["W1-T2", "status-done-without-credit"]]);

  const head = recordFiltered();
  assert.equal(nextRunnable(plan, noCredit, { onFiltered: head.onFiltered })?.id, "W1-T3");
  assert.deepEqual(head.calls, [["W1-T1", "status-done-without-credit"], ["W1-T2", "status-done-without-credit"]]);
  assert.deepEqual(runnableCandidateIds(plan, noCredit), new Set(["W1-T3"]));

  const curated = recordFiltered();
  assert.deepEqual(ids(curatedCandidates(plan, ids(plan.tasks), [], noCredit, 3, { onFiltered: curated.onFiltered })), ["W1-T3"]);
  assert.deepEqual(curated.calls, [["W1-T1", "status-done-without-credit"], ["W1-T2", "status-done-without-credit"]]);

  const tally = tallyDispatchFilters();
  runnableCandidates(plan, noCredit, 3, tally);
  assert.deepEqual(tally.snapshot()["status-done-without-credit"], { count: 2, ids: ["W1-T1", "W1-T2"], truncated: 0 });
});

test("W1-T16030 criterion 1 class: the closed-status refusal is first-match whatever later arm would also refuse", () => {
  const plan = planWith(
    { id: "W1-T1", status: "done", dispatch_hold: true },
    { id: "W1-T2", status: "done" },
    { id: "W1-T3", status: "done", depends_on: ["W1-T9"] },
    { id: "W1-T9", status: "queued", files: ["src/lib/nine.ts"] },
  );
  for (const limit of [1, 4]) {
    const seen = recordFiltered();
    // W1-T2 is also continued this pass, so origin/main would have named it continued-this-pass.
    runnableCandidates(plan, () => false, limit, { onFiltered: seen.onFiltered, excludeIds: new Set(["W1-T2"]) });
    assert.deepEqual(seen.calls, [
      ["W1-T1", "status-done-without-credit"],
      ["W1-T2", "status-done-without-credit"],
      ["W1-T3", "status-done-without-credit"],
    ]);
  }
});

test("W1-T16030 criterion 2: lint warns a done record with no retirement, a PR number never counting as merge evidence", () => {
  const { tasks: [done, merged, blocked, withPr] } = planWith(
    { id: "W1-T1", status: "done" },
    { id: "W1-T2", status: "merged" },
    { id: "W1-T3", status: "blocked", retirement: "closed" },
    // A hand-build PR that closed unmerged still leaves its number behind; the linter makes no GitHub read.
    { id: "W1-T4", status: "done", pr: 42 },
  );
  for (const task of [done, withPr]) {
    const result = lintTask(task);
    assert.equal(result.ok, true);
    const findings = result.violations.filter(({ check }) => check === "status-done-without-retirement");
    assert.equal(findings.length, 1, task.id);
    assert.equal(findings[0].severity, "warn");
    assert.match(findings[0].message, new RegExp(`\\b${task.id}\\b`));
    assert.match(findings[0].message, /status: blocked with a retirement/);
  }
  for (const task of [merged, blocked]) {
    assertLintClean(task);
    assert.equal(lintTask(task).violations.some(({ check }) => check === "status-done-without-retirement"), false, task.id);
  }
});

test("W1-T16030 criterion 3: queued and credited records keep their existing filter outcomes", () => {
  const plan = planWith(
    { id: "W1-T1", status: "queued" },
    { id: "W1-T2", status: "queued", dispatch_hold: true },
    { id: "W1-T3", status: "queued" },
    { id: "W1-T4", status: "done" },
    { id: "W1-T5", status: "merged" },
    { id: "W1-T6", status: "queued" },
  );
  const credited = new Set(["W1-T3", "W1-T4", "W1-T5"]);
  const seen = recordFiltered();
  const selected = runnableCandidates(plan, (id) => credited.has(id), 6, {
    onFiltered: seen.onFiltered,
    isCreditIndeterminate: (id) => id === "W1-T6",
  });

  assert.deepEqual(ids(selected), ["W1-T1"]);
  assert.deepEqual(seen.calls.sort(), [
    ["W1-T2", "blocked"],
    ["W1-T3", "already-merged"],
    ["W1-T4", "already-merged"],
    ["W1-T5", "already-merged"],
    ["W1-T6", "credit-indeterminate"],
  ]);
});

test("W1-T16030 criterion 3: two lanes over done A and queued A+B, B, C select the same queued records as origin/main", () => {
  const records: Fixture[] = [
    { id: "W1-T10", status: "done", files: ["src/a.ts"] },
    { id: "W1-T11", status: "queued", files: ["src/a.ts", "src/b.ts"] },
    { id: "W1-T12", status: "queued", files: ["src/b.ts"] },
    { id: "W1-T13", status: "queued", files: ["src/c.ts"] },
  ];
  // origin/main packed done A and queued B; queued B must stay picked, A+B and C must stay unpicked.
  assert.deepEqual(originMainQueuedBatch(records, 2), ["W1-T12"]);

  const seen = recordFiltered();
  assert.deepEqual(ids(runnableCandidates(planWith(...records), () => false, 2, { onFiltered: seen.onFiltered })), ["W1-T12"]);
  assert.deepEqual(seen.calls, [["W1-T10", "status-done-without-credit"]]);
});

test("W1-T16030 criterion 3 class: queued selection matches origin/main across lanes, scopes and curated order", () => {
  const shapes: Array<{ name: string; records: Fixture[] }> = [
    { name: "closed record first", records: [
      { id: "W1-T10", status: "done", files: ["src/a.ts"] },
      { id: "W1-T11", status: "queued", files: ["src/a.ts", "src/b.ts"] },
      { id: "W1-T12", status: "queued", files: ["src/b.ts"] },
      { id: "W1-T13", status: "queued", files: ["src/c.ts"] },
    ] },
    { name: "closed record in the middle", records: [
      { id: "W1-T10", status: "queued", files: ["src/a.ts"] },
      { id: "W1-T11", status: "merged", files: ["src/b.ts"] },
      { id: "W1-T12", status: "queued", files: ["src/b.ts", "src/c.ts"] },
      { id: "W1-T13", status: "queued", files: ["src/c.ts"] },
    ] },
    { name: "closed record main would also have refused", records: [
      { id: "W1-T10", status: "done", dispatch_hold: true, files: ["src/a.ts"] },
      { id: "W1-T11", status: "queued", files: ["src/a.ts", "src/b.ts"] },
      { id: "W1-T12", status: "queued", files: ["src/b.ts"] },
      { id: "W1-T13", status: "queued", files: ["src/c.ts"] },
    ] },
    { name: "two closed records", records: [
      { id: "W1-T10", status: "done", files: ["src/a.ts"] },
      { id: "W1-T11", status: "done", files: ["src/c.ts"] },
      { id: "W1-T12", status: "queued", files: ["src/a.ts", "src/b.ts"] },
      { id: "W1-T13", status: "queued", files: ["src/b.ts"] },
      { id: "W1-T14", status: "queued", files: ["src/d.ts"] },
    ] },
  ];
  for (const { name, records } of shapes) {
    const plan = planWith(...records);
    for (const limit of [1, 2, 3, 4]) {
      assert.deepEqual(ids(runnableCandidates(plan, () => false, limit)), originMainQueuedBatch(records, limit), `${name}, ${limit} lane(s)`);
      const order = ids(plan.tasks);
      for (const curated of [order, [...order].reverse()]) {
        assert.deepEqual(ids(curatedCandidates(plan, curated, [], () => false, limit)), originMainQueuedBatch(records, limit, curated),
          `${name}, curated ${curated.join(",")}, ${limit} lane(s)`);
      }
    }
  }
});
