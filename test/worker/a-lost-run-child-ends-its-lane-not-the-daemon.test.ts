// W1-T18443: OBSERVED 2026-12-23, one run child exited 1 before it wrote a status. The daemon took that loss for its own failure,
// stopped with stopReason "error", and stayed down once Docker's restart budget was spent. A lost child now ends only its lane.
import assert from "node:assert/strict";
import { test } from "node:test";

import { LANE_DELIVERY_BACKOFF_FLOOR_MS, runDaemon } from "#src/lib/daemon.js";
import { laneDeliveryFailure, runDrain } from "#src/lib/drain.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { RunChildLostError } from "#src/lib/run-child.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const NOW = Date.UTC(2026, 11, 23, 17);
const LOST = "run child run-W9-T1-1 lost: the child exited (1) in state unreadable: missing: ENOENT: no such file or directory";
type Row = { step: string; extra: Record<string, unknown> };

const planOf = (ids: readonly string[]) => loadPlanFromYaml(ids.map((id) =>
  `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  verify: auto\n  risk: medium\n  depends_on: []\n  origin: test\n  status: queued\n  files: [src/${id}.ts]\n`).join(""), "lost-child.fixture.yaml");
const merged = (id: string): RunResult => ({ taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" });

/** One lane, three tasks. The first task's run fails with `failure` every time it is started. */
async function daemonWith(failure: Error, readLedgerLines: () => string[] = () => []) {
  const rows: Row[] = [];
  const calls: string[] = [];
  let idle = 0;
  const summary = await runDaemon(planOf(["W9-T1", "W9-T2", "W9-T3"]), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => calls.includes(id) && id !== "W9-T1",
    readLedgerLines,
    runOne: async (id) => {
      calls.push(id);
      if (id === "W9-T1") throw failure;
      return merged(id);
    },
    sleep: async () => { idle += 1; },
    checkStop: () => (idle > 2 ? "nothing left to start" : undefined),
    now: () => new Date(NOW),
    log: (step, extra = {}) => rows.push({ step, extra }),
  }, { laneCount: 1, max: 3, pollIntervalMs: 1 });
  return { summary, rows, calls };
}

test("W1-T18443: a lost run child ends its lane, and the daemon goes on to the other tasks", async () => {
  for (const loss of ["lost", "misidentified"] as const) {
    const { summary, rows, calls } = await daemonWith(new RunChildLostError(LOST, loss));
    assert.notEqual(summary.stopReason, "error", summary.stopDetail);
    assert.deepEqual(calls, ["W9-T1", "W9-T2", "W9-T3"], "the lane is filled again and the lost task waits");
    const failed = rows.filter((row) => row.step === "daemon.lane_failed").map((row) => row.extra);
    assert.deepEqual(failed.map((row) => [row.task, row.class, row.parked_until_ms]),
      [["W9-T1", "run_child_lost", NOW + LANE_DELIVERY_BACKOFF_FLOOR_MS]]);
    assert.match(String(failed[0]?.error), /^run child run-W9-T1-1 lost: the child exited \(1\)/, "the row says how it was lost");
    assert.ok(!rows.some((row) => row.extra.reason === "a lane rejected"), "no lane was closed");
  }
});

test("W1-T18443: a task whose child is lost again waits longer, also after a restart", async () => {
  const lost = new RunChildLostError(LOST, "lost");
  const first = await daemonWith(lost);
  const ledger = first.rows.map((row) => JSON.stringify({ step: row.step, ...row.extra }));
  const waiting = await daemonWith(lost, () => ledger);
  assert.ok(!waiting.calls.includes("W9-T1"), "the next boot leaves the task waiting");
  const expired = ledger.map((line) => line.replace(String(NOW + LANE_DELIVERY_BACKOFF_FLOOR_MS), String(NOW - 1)));
  const again = await daemonWith(lost, () => expired);
  assert.ok(again.calls.includes("W9-T1"), "the task is offered again once its wait is over");
  assert.equal(again.rows.find((row) => row.step === "daemon.lane_failed")?.extra.backoff_ms, 2 * LANE_DELIVERY_BACKOFF_FLOOR_MS);
});

test("W1-T18443: the daemon still stops on an error of its own", async () => {
  const lookalike = new Error(LOST);
  assert.equal(laneDeliveryFailure(lookalike), undefined, "the text alone never matches");
  for (const failure of [lookalike, new TypeError("x is not a function")]) {
    assert.equal((await daemonWith(failure)).summary.stopReason, "error", failure.message);
  }
});

test("W1-T18443: a drain passes over a task whose child was lost and goes on", async () => {
  const calls: string[] = [];
  const summary = await runDrain(planOf(["W9-T1", "W9-T2"]), {
    refreshMerged: () => (id) => calls.includes(id) && id !== "W9-T1",
    runOne: async (id) => {
      calls.push(id);
      if (id === "W9-T1") throw new RunChildLostError(LOST, "lost");
      return merged(id);
    },
    log: () => {},
  }, { max: 2 });
  assert.notEqual(summary.stopReason, "error", summary.stopDetail);
  assert.deepEqual(calls, ["W9-T1", "W9-T2"]);
});
