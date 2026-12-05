import assert from "node:assert/strict";
import { test } from "node:test";
import { curatedCandidates, nextRunnable, runDrain, runnableCandidateIds, runnableCandidates, tallyDispatchFilters } from "#src/lib/drain.js";
import { buildPlanFrontier } from "#src/lib/panel-graph.js";
import { loadPlanFromYaml, type Task } from "#src/lib/plan.js";
import { assertLintClean, lintTask } from "#src/lib/task-linter.js";

function planWith(...records: Array<Pick<Task, "id" | "status"> & Partial<Task>>) {
  return loadPlanFromYaml(JSON.stringify(records.map((record) => ({
    title: "Return a named widget",
    repo: "remudero",
    type: "implement",
    verify: "auto",
    origin: "architect",
    files: ["src/lib/widget.ts"],
    acceptance: [{ claim: "Returns the widget", proof: "unit test: returns the widget" }],
    ...record,
  }))), "dispatch plan fixture");
}

test("W1-T16030 criterion 1: dispatch selectors refuse closed records without merge credit", async () => {
  const plan = planWith(
    { id: "W1-T1", status: "done", verify: "human" },
    { id: "W1-T2", status: "merged" },
    { id: "W1-T3", status: "done", dispatch_hold: true },
    { id: "W1-T4", status: "merged", pr: 42 },
    { id: "W1-T5", status: "queued" },
    // The ops W1-T13699/W1-T13598 shape origin/main dispatched: verify auto, no hold, nothing else refusing it.
    { id: "W1-T6", status: "done" },
  );
  const ids = plan.tasks.map((task) => task.id);
  const noCredit = () => false;
  // origin/main never read `status: done`, so the same record at `queued` is origin/main's answer: dispatchable.
  const mainShape = planWith({ id: "W1-T6", status: "queued" });
  assert.deepEqual(runnableCandidates(mainShape, noCredit, 5).map(({ id }) => id), ["W1-T6"]);
  assert.equal(nextRunnable(mainShape, noCredit)?.id, "W1-T6");
  const alone = planWith({ id: "W1-T6", status: "done" });
  const aloneTally = tallyDispatchFilters();
  assert.deepEqual(runnableCandidates(alone, noCredit, 5, { onFiltered: aloneTally.onFiltered }), []);
  assert.equal(nextRunnable(alone, noCredit), undefined);
  assert.deepEqual(runnableCandidateIds(alone, noCredit), new Set());
  assert.deepEqual(curatedCandidates(alone, ["W1-T6"], [], noCredit, 5), []);
  const aloneNamed = Object.entries(aloneTally.snapshot()).filter(([, bucket]) => bucket.count > 0);
  assert.deepEqual(aloneNamed, [["status-done-without-credit", { count: 1, ids: ["W1-T6"], truncated: 0 }]],
    "the eligible closed record is refused under exactly one name");

  assert.deepEqual(runnableCandidates(plan, noCredit, 5).map(({ id }) => id), ["W1-T5"]);
  assert.equal(nextRunnable(plan, noCredit)?.id, "W1-T5");
  assert.deepEqual(runnableCandidateIds(plan, noCredit), new Set(["W1-T5"]));

  // A closed record origin/main's curated pass would pick keeps its slot, so the budget must cover every record.
  assert.deepEqual(curatedCandidates(plan, ids, [], noCredit, ids.length).map(({ id }) => id), ["W1-T5"]);

  // onFiltered names the refusal once per pass, through the daemon's selector and the curated one.
  const namedBy = (select: (opts: { onFiltered: ReturnType<typeof tallyDispatchFilters>["onFiltered"] }) => unknown) => {
    const tally = tallyDispatchFilters();
    select({ onFiltered: tally.onFiltered });
    return tally.snapshot()["status-done-without-credit"];
  };
  const named = { count: 5, ids: ["W1-T1", "W1-T2", "W1-T3", "W1-T4", "W1-T6"], truncated: 0 };
  assert.deepEqual(namedBy((opts) => runnableCandidates(plan, noCredit, 5, opts)), named);
  assert.deepEqual(namedBy((opts) => curatedCandidates(plan, ids, [], noCredit, ids.length, opts)), named);

  // The serial curated drain (nextCurated) passes over the closed record and dispatches the queued one only.
  const ran: string[] = [];
  await runDrain(plan, {
    refreshMerged: () => noCredit,
    runOne: async (id) => {
      ran.push(id);
      return { taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" };
    },
  }, { curated: ["W1-T6", "W1-T5"], max: 2 });
  assert.deepEqual(ran, ["W1-T5"]);

  // The operator's panel (GET /v1/plan/view's frontier) names the refusal and its closing form, through the
  // dispatcher's own onFiltered — no row is handed to it. The queued record stays the dispatcher's next pick.
  const frontier = buildPlanFrontier(planWith(
    { id: "W1-T5", status: "queued" },
    { id: "W1-T6", status: "done" },
  ), noCredit, 5, []);
  assert.deepEqual(frontier.map(({ id, runnable, reasonKind, reason }) => ({ id, runnable, reasonKind, reason })), [
    { id: "W1-T5", runnable: true, reasonKind: "file-order", reason: "head of file order — the dispatcher's next pick" },
    {
      id: "W1-T6",
      runnable: false,
      reasonKind: "blocked",
      reason: "status: done with no merged credit for W1-T6 — held; close it as blocked with a retirement",
    },
  ]);
});

test("W1-T16030 criterion 2: lint warns a done record without merged credit or a retirement", () => {
  const { tasks: [done, merged, blocked, withPr] } = planWith(
    { id: "W1-T1", status: "done" },
    { id: "W1-T2", status: "merged" },
    { id: "W1-T3", status: "blocked", retirement: "closed" },
    { id: "W1-T4", status: "done", pr: 42 },
  );
  const doneWarnings = (task: Task, opts?: Parameters<typeof lintTask>[1]) =>
    lintTask(task, opts).violations.filter(({ check }) => check === "status-done-without-retirement");
  const result = lintTask(done);
  assert.equal(result.ok, true);
  const findings = doneWarnings(done);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, "warn");
  assert.match(findings[0].message, /W1-T1\b/);
  assert.match(findings[0].message, /status: blocked with a retirement/);
  for (const task of [merged, blocked]) {
    assertLintClean(task);
    assert.equal(doneWarnings(task).length, 0);
  }

  // A `pr:` number names a pull request, not a merge (#21704 review): PR #42 may have closed unmerged.
  const prOnly = doneWarnings(withPr);
  assert.equal(prOnly.length, 1);
  assert.match(prOnly[0].message, /W1-T4\b/);
  // Merged credit is the evidence lint-plan already injects for the post-merge checks.
  const credit = (merged: boolean, statusResolvable = true) =>
    ({ postMergeAmendment: { statusResolvable, merged, followUpFiled: false } });
  assert.equal(doneWarnings(withPr, credit(true)).length, 0);
  assert.equal(doneWarnings(done, credit(true)).length, 0);
  assert.equal(doneWarnings(withPr, credit(false)).length, 1);
  assert.equal(doneWarnings(withPr, credit(true, false)).length, 1);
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
  const filtered = tallyDispatchFilters();
  const reads: string[] = [];
  const selected = runnableCandidates(plan, (id) => { reads.push(id); return credited.has(id); }, 6, {
    ...filtered,
    isCreditIndeterminate: (id) => id === "W1-T6",
  });

  assert.deepEqual(selected.map(({ id }) => id), ["W1-T1"]);
  // origin/main reads each record's merged credit once per pass; the closed-status arm adds no read.
  assert.deepEqual([...reads].sort(), plan.tasks.map(({ id }) => id).sort());
  const reasons = filtered.snapshot();
  assert.deepEqual(reasons["already-merged"].ids, [...credited]);
  assert.deepEqual(reasons.blocked.ids, ["W1-T2"]);
  assert.deepEqual(reasons["credit-indeterminate"].ids, ["W1-T6"]);
});

test("W1-T16030 criterion 3: a closed record keeps its lane, so queued selection matches origin/main at the same lane budget", () => {
  const records = (closedStatus: Task["status"]) => planWith(
    { id: "W1-T1", status: closedStatus, files: ["src/lib/a.ts"] },
    { id: "W1-T2", status: "queued", files: ["src/lib/a.ts", "src/lib/b.ts"] },
    { id: "W1-T3", status: "queued", files: ["src/lib/b.ts"] },
    { id: "W1-T4", status: "queued", files: ["src/lib/d.ts"] },
  );
  const noCredit = () => false;
  // origin/main never read `status: done`, so the same record at `queued` is origin/main's answer. The queued
  // picks must be origin/main's picks without the closed record: no extra queued task in the closed record's lane.
  const onMain = runnableCandidates(records("queued"), noCredit, 2).map(({ id }) => id);
  assert.deepEqual(onMain, ["W1-T1", "W1-T3"]);
  const plan = records("done");
  assert.deepEqual(runnableCandidates(plan, noCredit, 2).map(({ id }) => id), ["W1-T3"]);
  for (const limit of [1, 3, 4]) {
    const mainPicks = runnableCandidates(records("queued"), noCredit, limit).map(({ id }) => id);
    assert.deepEqual(runnableCandidates(plan, noCredit, limit).map(({ id }) => id),
      mainPicks.filter((id) => id !== "W1-T1"), `natural lanes at limit ${limit}`);
  }

  const curated = plan.tasks.map(({ id }) => id);
  const curatedOnMain = curatedCandidates(records("queued"), curated, [], noCredit, 2).map(({ id }) => id);
  assert.deepEqual(curatedOnMain, ["W1-T1", "W1-T2"]);
  assert.deepEqual(curatedCandidates(plan, curated, [], noCredit, 2).map(({ id }) => id), ["W1-T2"]);
  // A record this drain already continued past is still named continued-this-pass when queued; a closed one is
  // named once, as the closed record it is, and takes no slot (origin/main skipped it too).
  const continued = tallyDispatchFilters();
  const afterContinue = curatedCandidates(plan, curated, [], noCredit, 2, {
    onFiltered: continued.onFiltered,
    excludeIds: new Set(["W1-T1", "W1-T2"]),
  });
  assert.deepEqual(afterContinue.map(({ id }) => id), ["W1-T3", "W1-T4"]);
  assert.deepEqual(continued.snapshot()["continued-this-pass"].ids, ["W1-T2"]);
  assert.deepEqual(continued.snapshot()["status-done-without-credit"].ids, ["W1-T1"]);
});

test("W1-T16030 criterion 3: a closed record holds a lane only where origin/main would have picked it", () => {
  const records = (closedStatus: Task["status"]) => planWith(
    { id: "W1-T1", status: closedStatus, verify: "human", files: ["src/lib/a.ts"] },
    { id: "W1-T2", status: closedStatus === "queued" ? "queued" : "merged", dispatch_hold: true, files: ["src/lib/b.ts"] },
    { id: "W1-T3", status: "queued", files: ["src/lib/c.ts"] },
  );
  const noCredit = () => false;
  const plan = records("done");
  // Natural lanes: origin/main refuses verify:human and held records, so neither takes W1-T3's lane.
  assert.deepEqual(runnableCandidates(records("queued"), noCredit, 1).map(({ id }) => id), ["W1-T3"]);
  assert.deepEqual(runnableCandidates(plan, noCredit, 1).map(({ id }) => id), ["W1-T3"]);
  // Curated lanes: origin/main's curated pass reads neither verify nor hold, so it picks W1-T1 at limit 1. The
  // closed record keeps that slot and is withheld; W1-T3 is not promoted into it.
  const curated = plan.tasks.map(({ id }) => id);
  assert.deepEqual(curatedCandidates(records("queued"), curated, [], noCredit, 1).map(({ id }) => id), ["W1-T1"]);
  assert.deepEqual(curatedCandidates(plan, curated, [], noCredit, 1).map(({ id }) => id), []);
  assert.deepEqual(curatedCandidates(plan, curated, [], noCredit, 3).map(({ id }) => id), ["W1-T3"]);
});
