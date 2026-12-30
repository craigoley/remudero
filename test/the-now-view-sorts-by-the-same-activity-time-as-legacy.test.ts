/**
 * The now view dates a task by its newest changed row of ANY step, as legacy does (W1-T14398). The board keeps only the
 * steps a reader decides on, so a task whose newest row is of a step it drops (`incident.event`) was dated by an older
 * row and sorted below tasks legacy sorted under it; a `sweep.disposed` row repeating its pull request's last
 * disposition is no change, and must move no task's time on either side.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { createLedgerProjector, openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { createNowView, type NowViewContext, type NowViewData } from "#src/lib/now-view.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { acquireLease } from "#src/lib/read-model-db.js";
import type { GitHub } from "#src/lib/status.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

const T0 = Date.parse("2026-11-22T02:00:00.000Z");
const at = (secondsAgo: number): string => new Date(T0 - secondsAgo * 1_000).toISOString();
const task = (id: string): Task => ({ id, title: `${id} title`, repo: "remudero", depends_on: [], type: "implement", risk: "medium", verify: "auto", status: "queued", attempts: 0 });
const planOf = (tasks: Task[]): Plan => ({ tasks, byId: new Map(tasks.map((t) => [t.id, t])) });
const GITHUB = {
  readFailed: () => false, prByRef: () => null, findMergedByTrailer: () => null, findMergedByHeadBranch: () => [],
  listMergedHeadBranches: () => [], listOpenHeadBranches: () => [], headRefName: () => undefined, prBody: () => undefined,
  issueByUrl: () => null,
} as unknown as GitHub;

const TASKS = ["W1-T1", "W1-T2", "W1-T3"].map(task);
const sweep = (secondsAgo: number, taskId: string, disposition: string): Record<string, unknown> =>
  ({ ts: at(secondsAgo), step: "sweep.disposed", task_id: taskId, pr_number: 5, disposition, host: "h1" });

/** W1-T1: an `incident.event` (a step the board does not keep) is its newest row. W1-T2: its PR's sweep repeats after
 *  its last change. W1-T3: a plain `implement.done`, between the two. */
const ROWS: Record<string, unknown>[] = [
  { ts: at(200), step: "implement.done", task_id: "W1-T1", host: "h1" },
  { ts: at(10), step: "incident.event", task_id: "W1-T1", host: "h1" },
  sweep(300, "W1-T2", "blocked"),
  { ts: at(250), step: "implement.done", task_id: "W1-T2", host: "h1" },
  sweep(5, "W1-T2", "blocked"),
  { ts: at(100), step: "implement.done", task_id: "W1-T3", host: "h1" },
];

function bodies(t: { after: (fn: () => void) => void }, rows: Record<string, unknown>[] = ROWS, label = "now-activity-sort"): { view: NowViewData; legacy: NowViewData } {
  const root = readModelFixtureDir(t, label).dir;
  const ledgerDir = join(root, "core", "state");
  mkdirSync(ledgerDir, { recursive: true });
  appendFileSync(join(ledgerDir, "ledger.ndjson"), rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
  const clock = fixedClock(T0);
  const db = openProjectorReadModel(join(root, "home"), "core", clock);
  onReadModelClose(t, () => db.close());
  const leased = acquireLease(db, { clock, ttlMs: 1e12 });
  assert.ok(leased.ok);
  const projector = createLedgerProjector({ ledgerDir, db, lease: leased.lease, clock });
  for (let i = 0; i < 20; i++) projector.tick();
  const plan = planOf(TASKS);
  const view = createNowView({
    instances: [{ name: "core", ledgerDir, repo: "o/r" }], clock,
    readPlan: () => plan,
    github: () => ({ github: GITHUB, generation: "g", source: { asOf: null, state: "fresh" } }),
    hostProbe: { readLive: () => [], diskFree: () => 1_000_000, rateLimit: () => 5_000 },
    dependencyGates: () => [], planBehind: () => ({ commits: 0 }), listGrilling: () => [],
  });
  const ctx: NowViewContext = { now: T0, switches: { views: { now: "shadow" } }, instances: [{
    state: { instance: "core", generation: Number(db.meta("generation")), lease: "held", failures: 0, tickedAt: T0, newestTs: null },
    db, lease: leased.lease,
  }] };
  const [body] = view.materialize(ctx);
  assert.ok(body, "the now body materialized");
  const legacy = view.legacy!(body.key, T0, body.data);
  assert.ok(legacy, "the shadow's legacy side was computed");
  return { view: body.data, legacy: legacy.data as NowViewData };
}

const activityOf = (data: NowViewData): Record<string, string | undefined> =>
  Object.fromEntries(data.board.tasks.map((row) => [row.taskId, row.lastActivityAt]));

test("W1-T14398 criterion 1: a task whose newest changed row is of a step the board drops sorts by that row's time", (t) => {
  const { view, legacy } = bodies(t);
  assert.equal(activityOf(view)["W1-T1"], at(10), "the view dates W1-T1 by its newest row, the dropped incident.event");
  assert.equal(activityOf(legacy)["W1-T1"], at(10), "legacy dates it by the same row");
  assert.equal(view.board.tasks[0]?.taskId, "W1-T1", "so it leads the recency order");
  assert.deepEqual(view.board.tasks.map((row) => row.taskId), legacy.board.tasks.map((row) => row.taskId), "in legacy's order");
});

test("W1-T14398 criterion 2: a repeated sweep disposition still moves no task's activity time", (t) => {
  const { view, legacy } = bodies(t);
  assert.equal(activityOf(view)["W1-T2"], at(250), "the view dates W1-T2 by its last change, not the sweep's repeat");
  assert.equal(activityOf(legacy)["W1-T2"], at(250), "legacy skips the repeat too");
  assert.deepEqual(view.board.tasks.map((row) => row.taskId), ["W1-T1", "W1-T3", "W1-T2"], "the repeat does not lift W1-T2 above W1-T3");
  // A changed disposition is a change: it does date the task.
  const changed = bodies(t, [...ROWS.slice(0, -1), sweep(5, "W1-T2", "merged"), ROWS.at(-1)!], "now-activity-changed");
  assert.equal(activityOf(changed.view)["W1-T2"], at(5), "a different disposition moves the time");
  assert.equal(activityOf(changed.legacy)["W1-T2"], at(5), "on both sides");
});

test("W1-T14398 criterion 3: on the fixture the view and legacy name the same lastActivityAt for every shown task", (t) => {
  const { view, legacy } = bodies(t);
  assert.deepEqual(Object.keys(activityOf(view)).sort(), TASKS.map((x) => x.id), "every task is shown");
  assert.deepEqual(activityOf(view), activityOf(legacy));
  assert.deepEqual(activityOf(view), { "W1-T1": at(10), "W1-T2": at(250), "W1-T3": at(100) });
});

test("W1-T19961 criterion 1: needs-you groups follow changes rather than the order of repeated sweeps", (t) => {
  const { view, legacy } = bodies(t, [
    { ...sweep(300, "W1-T1", "blocked"), pr_number: 1 },
    { ...sweep(290, "W1-T2", "blocked"), pr_number: 2 },
    { ts: at(200), step: "escalation.issue_opened", task_id: "W1-T1", issue_url: "https://github.com/o/r/issues/1", class: "MANUAL", host: "h1" },
    { ts: at(100), step: "escalation.issue_opened", task_id: "W1-T2", issue_url: "https://github.com/o/r/issues/2", class: "MANUAL", host: "h1" },
    { ...sweep(20, "W1-T2", "blocked"), pr_number: 2 },
    { ...sweep(10, "W1-T1", "blocked"), pr_number: 1 },
  ]);
  assert.deepEqual(view.board.groups.needsYou, ["W1-T2", "W1-T1"]);
  assert.deepEqual(legacy.board.groups.needsYou, view.board.groups.needsYou);
  assert.equal(activityOf(legacy)["W1-T1"], at(200));
  assert.equal(activityOf(legacy)["W1-T2"], at(100));
});
