import assert from "node:assert/strict";
import { test } from "node:test";
import { clusterRefusalReasons, holdTaskStatesOf, measureHoldAges, refusalClusterPorts, type RefusalClusterPorts } from "#src/lib/refusal-clusters.js";

type Row = Record<string, unknown>;
const now = new Date("2026-12-20T12:00:00Z");
const iso = (offset: number) => new Date(now.getTime() + offset).toISOString();
const queued = (...ids: string[]) => ({ merged: new Set<string>(), queued: new Set(ids) });

// Three resolved circuit-breaker waits of 10ms set the bound; the held task then sits open for 1000ms.
function history(open: string[]): Row[] {
  const rows: Row[] = [];
  for (let i = 0; i < 3; i++) {
    rows.push({ step: "dispatch.circuit_broken", task: `done-${i}`, ts: iso(-1000) },
      { step: "dispatch.breaker_released", task_id: `done-${i}`, ts: iso(-990) });
  }
  for (const task of open) rows.push({ step: "dispatch.circuit_broken", task, run_id: `trip-${task}`, ts: iso(-1000) });
  return rows;
}
const overdue = (rows: Row[], states?: ReturnType<typeof queued>) =>
  measureHoldAges(rows, [], now.getTime(), states)[2]!.overdue.map(h => h.taskId);

test("W1-T17658 criterion 1: a hold whose task has merged is never overdue", async () => {
  const rows = history(["merged-task", "live-task"]);
  assert.deepEqual(overdue(rows), ["merged-task", "live-task"]);
  const states = { merged: new Set(["merged-task"]), queued: new Set(["merged-task", "live-task"]) };
  assert.deepEqual(overdue(rows, states), ["live-task"]);
  const byLedger = [...rows, { step: "verdict.merged", task_id: "merged-task", ts: iso(-500) }];
  assert.deepEqual(overdue(byLedger, queued("merged-task", "live-task")), ["live-task"]);
  const byVerdict = [...rows, { step: "verdict", verdict: "merged", task_id: "merged-task", ts: iso(-500) }];
  assert.deepEqual(overdue(byVerdict, queued("merged-task", "live-task")), ["live-task"]);
  // The plan shard still reads queued and no ledger verdict has backfilled: only the merged PR knows.
  const shards = ["trailer-task", "branch-task", "live-task", "open-pr-task"].map(taskId =>
    ({ repository: "public", taskId, text: `- id: ${taskId}\n  status: queued\n` }));
  const prs = [
    { state: "MERGED", headRefName: "gate-side", body: "Remudero-Task: trailer-task\n" },
    { state: "MERGED", headRefName: "run-branch-task-1798115293542", body: "no trailer" },
    { state: "OPEN", headRefName: "run-open-pr-task-1798115293542", body: "Remudero-Task: open-pr-task\n" },
  ];
  const ports = refusalClusterPorts("/unused", "/unused", 0, { shards: async () => shards, mergedPrs: async () => prs });
  const fromPrs = await ports.taskStates!();
  assert.deepEqual([...fromPrs.merged].sort(), ["branch-task", "trailer-task"]);
  const gateRows = history(["trailer-task", "branch-task", "live-task", "open-pr-task"]);
  assert.deepEqual(measureHoldAges(gateRows, [], now.getTime(), fromPrs)[2]!.overdue.map(h => h.taskId), ["live-task", "open-pr-task"]);
  // An unreadable merged-PR list falls back to the plan's own statuses: nothing is wrongly ended.
  const blind = refusalClusterPorts("/unused", "/unused", 0, { shards: async () => shards, mergedPrs: async () => null });
  assert.deepEqual([...(await blind.taskStates!()).merged], []);
});

test("W1-T17658 criterion 2: a hold whose task left the queue is never overdue", async () => {
  const rows = history(["DAEMON", "live-task"]);
  assert.deepEqual(overdue(rows, queued("live-task")), ["live-task"]);
  // An ended hold does not join the resolved population either, so the bound is unchanged.
  const result = measureHoldAges(rows, [], now.getTime(), queued("live-task"))[2]!;
  assert.equal(result.resolvedCount, 3);
  assert.equal(result.basis, "kind");
  const shards = [
    { repository: "public", taskId: "live-task", text: "- id: live-task\n  status: queued\n" },
    { repository: "public", taskId: "gone", text: "- id: gone\n  status: queued\n  retirement: {reason: x}\n" },
    { repository: "public", taskId: "blocked", text: "- id: blocked\n  status: blocked\n" },
    { repository: "public", taskId: "shipped", text: "- id: shipped\n  status: merged\n" },
  ];
  const states = holdTaskStatesOf(shards);
  assert.deepEqual([...states.queued], ["live-task"]);
  assert.deepEqual([...states.merged], ["shipped"]);
  // The production port path: states come from the shards port and reach the hold reader.
  const opened: string[] = [];
  const ports: RefusalClusterPorts = {
    rows: async () => history(["DAEMON", "gone", "shipped", "live-task"]), shards: async () => shards,
    taskStates: async () => holdTaskStatesOf(shards), judge: async () => "[]", openIssues: async () => [],
    escalate: async e => { opened.push(e.detail); return "https://example.test/issues/1"; },
  };
  const run = await clusterRefusalReasons({ cwd: "/unused", stateDir: "/unused", now, windowMs: 60_000, ports });
  assert.equal(run.status, "measured");
  assert.deepEqual(run.holdAges[2]!.overdue.map(h => h.taskId), ["live-task"]);
  assert.equal(opened.length, 1);
  assert.doesNotMatch(opened[0]!, /DAEMON|gone|shipped/);
});

test("W1-T17658: with no overdue hold, the merged pull requests are never read", async () => {
  let reads = 0;
  const ports: RefusalClusterPorts = {
    rows: async () => history([]), shards: async () => [], taskStates: async () => { reads++; return queued(); },
    judge: async () => "[]", openIssues: async () => [], escalate: async () => "https://example.test/issues/1",
  };
  const run = await clusterRefusalReasons({ cwd: "/unused", stateDir: "/unused", now, windowMs: 60_000, ports });
  assert.equal(run.status, "measured");
  assert.equal(run.holdAges[2]!.resolvedCount, 3);
  assert.equal(reads, 0);
});

test("W1-T17658 invariant: a live hold past the bound is still overdue", () => {
  const rows = history(["live-task"]);
  const before = overdue(rows);
  const after = overdue(rows, queued("live-task"));
  assert.deepEqual(after, ["live-task"]);
  assert.deepEqual(after, before);
  assert.equal(measureHoldAges(rows, [], now.getTime(), queued("live-task"))[2]!.overdue[0]!.ageMs, 1000);
});
