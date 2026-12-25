// W1-T15747: the daemon writes the expedite settlement under its own run_id and names the build in build_run_id.
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { logExpeditePastWipSettled } from "#src/lib/drain.js";
import { appendLedger } from "#src/lib/ledger.js";
import { gatherRuns, parseLedger } from "#src/lib/retro.js";
import { makeTempDir } from "#src/lib/tmp.js";

const taskId = "W1-T900";
const buildRunId = "run-W1-T900-1";
const prUrl = "https://github.com/acme/remudero/pull/900";

test("the expedite settlement attributes its PR to its build run", (t) => {
  const dir = makeTempDir("expedite-settlement-attribution");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, "ledger.ndjson");
  appendLedger(ledger, { run_id: buildRunId, task_id: taskId, step: "run.start", type: "implement" });
  // The daemon's logger shape: its own run_id and task_id, with the row's own fields spread over them.
  logExpeditePastWipSettled(
    (step, extra = {}) => appendLedger(ledger, { run_id: "DAEMON-1", task_id: "DAEMON", step, lane: "daemon", ...extra }),
    taskId,
    { taskId, runId: buildRunId, prUrl, merged: false, costUsd: 0, verdict: "awaiting_merge" },
  );
  appendLedger(ledger, { run_id: "sweep-1", task_id: taskId, step: "verdict.merged", pr_url: prUrl });

  const runs = gatherRuns(parseLedger(readFileSync(ledger, "utf8")));

  assert.deepEqual(
    runs.map((r) => ({ runId: r.runId, taskId: r.taskId, prUrl: r.prUrl, verdict: r.verdict, match: r.creditMatch })),
    [{ runId: buildRunId, taskId, prUrl, verdict: "merged", match: "pr_url" }],
  );
});

test("a worker run with no pr.opened row takes its first pr_url row as its PR", () => {
  const later = "https://github.com/acme/remudero/pull/901";
  const [run] = gatherRuns([
    { run_id: buildRunId, task_id: taskId, step: "run.start", type: "implement" },
    { run_id: buildRunId, task_id: taskId, step: "review.posted", pr_url: prUrl },
    { run_id: "DAEMON-1", task_id: taskId, step: "dispatch.expedite_past_wip_settled", build_run_id: buildRunId, pr_url: later },
  ]);

  assert.equal(run?.prUrl, prUrl);
});
