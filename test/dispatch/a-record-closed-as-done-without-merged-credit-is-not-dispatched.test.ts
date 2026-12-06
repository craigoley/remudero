// The per-criterion proofs live in the sibling `-criterion1/2/3` files; this one pins the headline shape alone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runnableCandidates, tallyDispatchFilters } from "#src/lib/drain.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";

test("W1-T16030: a done record with no merged credit is held, where the same record queued is dispatched", () => {
  const planAt = (status: "queued" | "done") => loadPlanFromYaml(JSON.stringify([{
    id: "W1-T1",
    status,
    title: "Return a named widget",
    repo: "remudero",
    type: "implement",
    verify: "auto",
    origin: "architect",
    files: ["src/lib/widget.ts"],
    acceptance: [{ claim: "Returns the widget", proof: "unit test: returns the widget" }],
  }])), "dispatch plan fixture");
  const noCredit = () => false;
  assert.deepEqual(runnableCandidates(planAt("queued"), noCredit, 5).map(({ id }) => id), ["W1-T1"]);
  const tally = tallyDispatchFilters();
  assert.deepEqual(runnableCandidates(planAt("done"), noCredit, 5, { onFiltered: tally.onFiltered }), []);
  assert.deepEqual(tally.snapshot()["status-done-without-credit"].ids, ["W1-T1"]);
});
