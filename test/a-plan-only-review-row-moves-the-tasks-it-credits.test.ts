import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { BOARD_DERIVE_DEBOUNCE_MS, boardDirtForRow, canonicalProjection, createBoardProjection } from "#src/lib/board-projection.js";
import type { Clock } from "#src/lib/clock.js";
import { planOnlyReviewMarkers } from "#src/lib/ledger-carry.js";
import { createLedgerProjector, openProjectorReadModel } from "#src/lib/ledger-projector.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { acquireLease } from "#src/lib/read-model-db.js";
import { recordCredit, type CreditStore, type GitHub, type PrRef } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

const credited = "W1-T9449";
const unrelated = "W1-T9450";
const reviewTask = "PR-9449";
const pr: PrRef = {
  number: 9449, url: "https://github.com/o/r/pull/9449", state: "MERGED",
  headRefName: `run-${credited}-1`, headRefOid: "filing-head", body: `Remudero-Task: ${credited}`,
};
const tasks: Task[] = [credited, unrelated].map((id) => ({
  id, title: id, repo: "remudero", depends_on: [], type: "implement", risk: "medium",
  verify: "auto", status: "queued", attempts: 0,
}));
const plan: Plan = { tasks, byId: new Map(tasks.map((task) => [task.id, task])) };
const github: GitHub = {
  prByRef: (ref) => ref === pr.url || ref === pr.number ? pr : null,
  findMergedByTrailer: (id) => id === credited ? pr : null,
  findMergedByHeadBranch: () => [],
  headRefName: () => pr.headRefName,
  prBody: () => pr.body,
};

function proveReviewInvalidation(t: TestContext, marker: boolean): void {
  for (const durable of [false, true]) {
    const fixture = readModelFixtureDir(t, "board-plan-only-review");
    let now = Date.parse("2026-10-17T12:00:00Z");
    const clock: Clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
    const ledger = writeLedger([], { dir: fixture.dir });
    const db = openProjectorReadModel(fixture.dir, "core", clock);
    fixture.onClose(() => db.close());
    const lease = acquireLease(db, { clock, ttlMs: 60_000 });
    assert.ok(lease.ok);
    const projector = createLedgerProjector({ ledgerDir: fixture.dir, db, lease: lease.lease, clock });
    const credit: CreditStore = durable ? recordCredit({}, credited, {
      source: "head-branch", prUrl: pr.url, prNumber: pr.number, prState: "MERGED",
    }) : {};
    const logs: Array<{ step: string; extra: Record<string, unknown> }> = [];
    const options = {
      db, lease: lease.lease, ledgerPath: ledger.path, clock, readPlan: () => plan, github,
      githubGeneration: () => "unchanged", readCreditStore: () => credit, readCreditOverrideFile: () => "",
      oracleSlices: 1,
      log: (step: string, extra: Record<string, unknown>) => { logs.push({ step, extra }); },
    };
    const board = createBoardProjection(options);
    board.update();
    assert.equal(board.projections().get(credited)?.merged, true, "control: the PR initially credits the task");
    const other = board.projections().get(unrelated);
    const reads = db.prepare("SELECT keys FROM task_cross_read WHERE task_id = ?").get(credited);

    now += BOARD_DERIVE_DEBOUNCE_MS;
    ledger.append([{
      ts: clock.iso(), step: marker ? "review.plan_only_reviewed" : "review.posted",
      plan_only: true, pr_url: "https://github.com/o/r/pull/9999", head_sha: "unrelated-head",
    }]);
    projector.tick();
    const untouched = board.update();
    assert.deepEqual(untouched.rederived, [], "a review of another PR moves no recorded answer");

    now += BOARD_DERIVE_DEBOUNCE_MS;
    const review = {
      ts: clock.iso(), step: "review.posted", task_id: reviewTask, run_id: "review-run",
      plan_only: true, pr_url: pr.url, head_sha: pr.headRefOid,
    };
    const row: Record<string, unknown> = marker ? {
      ts: clock.iso(), step: "review.plan_only_reviewed",
      ...planOnlyReviewMarkers([{ step: review.step, json: review }], [])[0],
    } : review;
    if (marker) {
      assert.equal("task_id" in row, false, "rotation emits review_task_id without task_id");
      assert.equal(row.review_task_id, reviewTask);
    }
    ledger.append([row]);
    projector.tick();
    const update = board.update();
    assert.equal(update.oracle, undefined, "the append is handled before any oracle pass");
    assert.deepEqual(update.rederived, [credited]);
    assert.deepEqual(update.crossTask, { rows: 1, rederived: 1, reused: 1 });
    assert.equal(board.projections().get(unrelated), other, "the unrelated task reuses its projection");
    assert.equal(board.projections().get(credited)?.merged, false, "the review revokes the filing PR's credit");
    assert.deepEqual(untouched.crossTask, { rows: 1, rederived: 0, reused: 2 });
    assert.ok(JSON.parse(String(reads?.keys)).includes(`reviewed:${pr.url}`), "the real credit reader records its reviewed-head dependency");

    const fresh = createBoardProjection({ ...options, lease: undefined, codeVersion: "no-reuse-reference" });
    assert.equal(fresh.update().full, true, "control: the reference re-derives every task without reuse");
    for (const task of tasks) {
      assert.equal(canonicalProjection(board.projections().get(task.id)), canonicalProjection(fresh.projections().get(task.id)));
    }
    assert.deepEqual(board.oracle().mismatches, []);
    assert.deepEqual(logs.findLast((row) => row.step === "read_model.board_oracle")?.extra.cross_task,
      { rows: 2, rederived: 1, reused: 3 }, "the oracle reports the review rows' cross-task cost");
  }
}

test("W1-T9449: a plan-only review row re-derives the task its PR credits", (t) => {
  proveReviewInvalidation(t, false);
});

test("W1-T9449: a plan-only review marker with no task id re-derives the task its PR credits", (t) => {
  proveReviewInvalidation(t, true);
});

test("W1-T9449: review cross-task fallback respects the rule switch and named tasks", () => {
  for (const step of ["review.posted", "review.plan_only_reviewed"]) {
    const row = { step, plan_only: true, task_id: reviewTask };
    assert.equal(boardDirtForRow(row).all, true);
    assert.deepEqual(boardDirtForRow(row, { alias: true, crossTask: false }), { all: false, tasks: [reviewTask] });
  }
  assert.deepEqual(boardDirtForRow({ step: "review.posted", task_id: reviewTask }), { all: false, tasks: [reviewTask] });
});
