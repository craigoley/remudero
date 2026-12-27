/**
 * W1-T19419: core #24760, head 6b5a2ab, 2026-12-27. ci-gate went red on a real test failure at 14:33:43. At 14:39:50 the
 * fleet posted the commit status remudero/ci-judge, and at 14:41:05 the sweep re-ran the gate for it. The gate reads check
 * runs only, so its answer could not change, and the repair waited.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { rollupFromRest } from "#src/lib/open-prs-rest.js";
import * as sweep from "#src/lib/sweep.js";

const at = (time: string) => `2026-12-27T${time}Z`;
const job = (id: number, name: string, conclusion: string, started: string, completed: string, run = 52121675085) => ({
  id, name, status: "completed", conclusion, started_at: at(started), completed_at: at(completed),
  details_url: `https://github.com/craigoley/remudero/actions/runs/${run}/job/${id}`,
});
const status = (context: string, time: string) => ({ context, state: "success", created_at: at(time), updated_at: at(time) });

const RED = [job(161167900001, "coverage-shard (6/24)", "failure", "14:19:26", "14:33:30"),
  job(161173504342, "ci-gate", "failure", "14:33:43", "14:34:05")];
const LATE_STATUSES = [status("remudero/ci-judge", "14:39:50"), status("security-merge-policy", "14:40:10")];
const RUNS = [{ id: 52121675085, workflow_id: 1 }, { id: 52121675099, workflow_id: 2 }];

test("W1-T19419 criterion 1: a commit status that turned green after a red ci-gate does not re-run the gate", () => {
  const rollup = rollupFromRest(RED, LATE_STATUSES, RUNS);
  assert.deepEqual(rollup.filter((c) => c.context).map((c) => [c.context, c.startedAt]),
    [["remudero/ci-judge", at("14:39:50")], ["security-merge-policy", at("14:40:10")]], "CONTROL: both statuses are later than the gate");
  assert.equal(sweep.staleCiGateTransition(rollup), undefined);
});

test("W1-T19419 criterion 2: a check run of another workflow that turned green after the gate still re-runs it, beside a later status", () => {
  const late = job(161175000001, "gate-monotonic", "success", "14:38:00", "14:38:20", 52121675099);
  const found = sweep.staleCiGateTransition(rollupFromRest([...RED, late], LATE_STATUSES, RUNS));
  assert.equal(found?.siblingName, "gate-monotonic", "the check run is the reason, never the later status");
  assert.equal(found?.siblingStartedAt, at("14:38:00"));
});
