import assert from "node:assert/strict";
import { test } from "node:test";
import {
  curatedCandidates, nextRunnable, runDrain, runnableCandidateIds, runnableCandidates, tallyDispatchFilters,
} from "#src/lib/drain.js";
import { buildPlanFrontier } from "#src/lib/panel-graph.js";
import { loadPlanFromYaml, type Task } from "#src/lib/plan.js";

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
    // Its own file: on the closed records' file origin/main's partition would itself defer it behind W1-T2.
    { id: "W1-T5", status: "queued", files: ["src/lib/gadget.ts"] },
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
