import assert from "node:assert/strict";
import { test } from "node:test";
import { runDaemon } from "#src/lib/daemon.js";
import { measuredRestarts } from "#src/lib/deploy-judge.js";
import type { Plan } from "#src/lib/plan.js";
import { restartCycleRow, stoppedCycleRow } from "#src/lib/restart-cycle.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

type Row = Record<string, unknown>;
const epoch = Date.UTC(2026, 10, 30, 12);
const at = (ms: number) => new Date(epoch + ms).toISOString();
const row = (ms: number, step: string, fields: Row = {}): Row => ({ ts: at(ms), step, ...fields });

function lifetimes(end: Row[]): Row[] {
  return [
    row(0, "daemon.boot", { run_id: "DAEMON-old", head_sha: "aaa" }),
    row(50, "review.posted", { run_id: "DAEMON-old", pr_url: "https://github.com/o/r/pull/9" }),
    ...end,
    // The successor writes rows of its own before its daemon.boot row.
    row(390, "daemon.start", { run_id: "DAEMON-new" }),
    row(400, "daemon.boot", { run_id: "DAEMON-new", head_sha: "bbb" }),
  ];
}

async function bootCycles(rows: Row[]): Promise<Row[]> {
  const logs: Array<{ step: string; fields: Row }> = [];
  let tick = 0;
  const empty: Plan = { tasks: [], byId: new Map() };
  await runDaemon(empty, {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(epoch + 400 + tick * 100),
    readLedgerLines: () => rows.map(r => JSON.stringify(r)),
    refreshMerged: () => () => false,
    checkStop: () => tick > 1 ? "fixture done" : undefined,
    runOne: async () => { throw new Error("empty plan must not dispatch"); },
    log: (step, fields = {}) => { logs.push({ step, fields }); if (step === "daemon.tick") tick++; },
    sleep: async () => {},
  }, { pollIntervalMs: 1 });
  return logs.filter(r => r.step === "daemon.restart_cycle").map(r => r.fields);
}

test("W1-T15427 criterion 2: a boot whose predecessor wrote no end row is an unrecorded cycle", () => {
  const rows = lifetimes([row(120, "sweep.pass", { run_id: "DAEMON-old" })]);
  assert.equal(restartCycleRow(rows, epoch + 400), null, "no freshness cycle prices this boot");
  assert.deepEqual(stoppedCycleRow(rows, epoch + 400), {
    kind: "unrecorded", exit_at: null, started_at: at(400), predecessor_last_row_at: at(120),
    predecessor_run_id: "DAEMON-old", old_sha: "aaa", new_sha: "bbb", head_changed: true,
  });
});

test("W1-T15427 criterion 2: each other end row names its cycle kind", () => {
  for (const [step, kind] of [["daemon.signal_exit", "signal"], ["daemon.memory_exit", "memory"], ["daemon.stop", "stop"]]) {
    const cycle = stoppedCycleRow(lifetimes([row(300, step, { run_id: "DAEMON-old", signal: "SIGTERM" })]), epoch + 400);
    assert.equal(cycle?.kind, kind, step);
    assert.equal(cycle?.exit_at, at(300));
    assert.equal(cycle?.signal, kind === "signal" ? "SIGTERM" : undefined);
  }
  const freshness = lifetimes([row(300, "daemon.freshness_exit", { run_id: "DAEMON-old" })]);
  assert.equal(stoppedCycleRow(freshness, epoch + 400), null, "a freshness exit is restartCycleRow's cycle");
  assert.equal(restartCycleRow(freshness, epoch + 400)?.kind, "freshness");
  assert.equal(stoppedCycleRow([row(400, "daemon.boot")], epoch + 400), null, "a first boot has no predecessor");
});

test("W1-T15427 criterion 2: runDaemon writes the unrecorded cycle at boot, once", async () => {
  const rows = lifetimes([row(120, "sweep.pass", { run_id: "DAEMON-old" })]);
  const cycles = await bootCycles(rows);
  assert.deepEqual(cycles.map(c => [c.kind, c.started_at]), [["unrecorded", at(400)]]);
  rows.push(row(410, "daemon.restart_cycle", { ...cycles[0] }));
  assert.deepEqual(await bootCycles(rows), [], "a recorded cycle is not written again");
});

test("W1-T15427 criterion 2: a stopped cycle never prices a restart", () => {
  const stopped = stoppedCycleRow(lifetimes([row(300, "daemon.signal_exit", { signal: "SIGTERM" })]), epoch + 400);
  assert.ok(stopped);
  assert.equal("handed_off" in stopped, false);
  assert.equal("first_verdict_at" in stopped, false);
  assert.deepEqual(measuredRestarts([{ step: "daemon.restart_cycle", ...stopped }]), []);
});
