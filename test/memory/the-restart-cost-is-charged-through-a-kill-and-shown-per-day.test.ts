import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRestartHistoryLines, runDaemon } from "#src/lib/daemon.js";
import { rotateLedger } from "#src/lib/ledger.js";
import type { Plan, Task } from "#src/lib/plan.js";
import {
  accountIdleLaneMinutes, chargeRestartGap, lastIdleLaneRecord, newIdleLaneAccount, summarizeIdleLaneAccount,
} from "#src/lib/idle-lane-accounting.js";
import { buildStatusBoard, renderStatusBoardText } from "#src/lib/status-board.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const MINUTE = 60_000;
const NOW = Date.parse("2026-11-02T12:00:00.000Z");
const threeSlots = { dispatchable: 0, busyLanes: 1, capacity: 4 };
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * MINUTE).toISOString();

test("W1-T11139 criterion 1: a killed daemon's open checkpoint is charged through the next boot", () => {
  const checkpoint = { step: "lane.idle_changed", at_ms: NOW - 20 * MINUTE, checkpoint: true,
    idle_slots: 2, capacity: 4, dispatchable: 1, cause: "wip_limit" };
  const previous = { step: "daemon.boot", ts: at(50) };
  const current = { step: "daemon.boot", ts: at(0) };
  const history = [previous, checkpoint, current].map((row) => JSON.stringify(row));
  const last = lastIdleLaneRecord(history);
  const recovered = chargeRestartGap(newIdleLaneAccount(NOW + 3 * MINUTE), last, NOW);
  const firstSample = accountIdleLaneMinutes(recovered, { ...threeSlots, atMs: NOW + 5 * MINUTE });
  const summary = summarizeIdleLaneAccount(firstSample, NOW + 5 * MINUTE);
  assert.equal(summary.minutes_by_cause.restart, 25, "the boot-to-first-sample interval remains restart time");
  assert.equal(summary.slot_minutes_by_cause.restart, 50);

  // A boot that dies before sampling has no durable account row. Its in-memory restart charge
  // must not advance the checkpoint, or the next boot loses the interval from the prior sample.
  const tenMinuteCheckpoint = { ...checkpoint, at_ms: NOW - 10 * MINUTE };
  const killedBoot = { step: "daemon.boot", ts: at(10) };
  const nextKilledBoot = { step: "daemon.boot", ts: at(0) };
  const afterKilledBoot = lastIdleLaneRecord(
    [tenMinuteCheckpoint, killedBoot, nextKilledBoot].map((row) => JSON.stringify(row)));
  assert.equal(afterKilledBoot?.atMs, NOW - 10 * MINUTE);
  const nextBootAt = NOW + 10 * MINUTE;
  const afterBoot = chargeRestartGap(newIdleLaneAccount(nextBootAt), afterKilledBoot, nextBootAt);
  assert.equal(afterBoot.idleMsByCause.restart, 20 * MINUTE,
    "the second boot charges from the last durable checkpoint, including the killed boot's unflushed gap");
  assert.equal(afterBoot.holding, "restart");
  const afterFirstSample = accountIdleLaneMinutes(afterBoot, { ...threeSlots, atMs: NOW + 80 * MINUTE });
  const loopSummary = summarizeIdleLaneAccount(afterFirstSample, NOW + 80 * MINUTE);
  assert.equal(loopSummary.minutes_by_cause.restart, 90,
    "a crash before first sampling preserves the full checkpoint-to-sample interval across boots");
  assert.equal(loopSummary.slot_minutes_by_cause.restart, 180);
});

function onePlan(): Plan {
  const task: Task = {
    id: "A", title: "a", repo: "remudero", type: "implement", verify: "auto",
    risk: "low", depends_on: [], status: "queued", attempts: 0,
  };
  return { tasks: [task], byId: new Map([[task.id, task]]) };
}

/** One daemon lifetime over a shared ledger. `kill` drops every row written after the stop (no exit flush). */
async function lifetime(ledger: string[], startMs: number, firstSampleMs: number | undefined, end: "kill" | "stop") {
  const snapshot = [...ledger];
  let now = startMs;
  let sleeps = 0;
  let governorReads = 0;
  let dead = false;
  const ticks = firstSampleMs === undefined ? 0 : 1;
  const result = await runDaemon(onePlan(), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    runOne: async (id) => { throw new Error(`unexpected dispatch: ${id}`); },
    readLedgerLines: () => snapshot,
    now: () => new Date(now),
    sleep: async () => { sleeps++; },
    checkStop: () => {
      if (sleeps >= ticks) { dead = end === "kill"; return "operator stop"; }
      if (firstSampleMs !== undefined) now = firstSampleMs;
      return undefined;
    },
    checkQueueGovernor: () => ++governorReads % 2 === 0
      ? { deferred: true, observedOpenCount: 3, wipLimit: 3 } : undefined,
    log: (step, fields) => {
      if (!dead && step.startsWith("lane.idle")) ledger.push(JSON.stringify({ ts: new Date(now).toISOString(), step, ...fields }));
    },
  }, { laneCount: 3 });
  assert.equal(result.stopReason, "stopped");
}

test("W1-T11139 criterion 1: two kills inside one summary window lose no charged minute and charge none twice", async () => {
  const T0 = Date.parse("2026-11-02T10:00:00.000Z");
  const ledger: string[] = [];
  await lifetime(ledger, T0 - 30 * MINUTE, T0 - 30 * MINUTE, "kill"); // samples once, then SIGKILL
  await lifetime(ledger, T0 + 20 * MINUTE, T0 + 25 * MINUTE, "kill"); // boots, samples (anchor moves), SIGKILL
  const durable = ledger.map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(durable.filter((r) => r.step === "lane.idle_summary").length, 0, "fixture: no summary was due and no exit flushed");
  const bootCheckpoint = durable.find((r) => r.step === "lane.idle_checkpoint");
  assert.ok(bootCheckpoint, "the boot that recovered a charge writes it before any sample can move the anchor");
  assert.equal(bootCheckpoint.cause, "restart");
  await lifetime(ledger, T0 + 40 * MINUTE, undefined, "stop"); // boots and exits cleanly
  const summaries = ledger.map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((r) => r.step === "lane.idle_summary");
  assert.equal(summaries.length, 1);
  const summary = summaries[0]! as unknown as ReturnType<typeof summarizeIdleLaneAccount>;
  assert.equal(summary.window_start_ms, T0 - 30 * MINUTE, "the window opens at the first process's sample");
  assert.equal(summary.window_end_ms, T0 + 40 * MINUTE);
  assert.equal(summary.minutes_by_cause.restart, 70, "first sample to final exit, across both kills");
  assert.equal(summary.idle_minutes, 70, "every minute of the 70-minute span is charged exactly once");
  assert.equal(summary.slot_minutes_by_cause.restart, 210);
});

test("W1-T11139 criterion 1: a drain checkpoint a real rotation archived is still charged at the next boot", async (t) => {
  const dir = ownedFixtureDir(t, "restart-cost-rotation").dir;
  const ledgerPath = join(dir, "ledger.ndjson");
  const bootMs = Date.now();
  const checkpointAt = bootMs - 850 * MINUTE;
  // The killed process's last checkpoint: a freshness drain holding all three slots with the queue unread.
  writeFileSync(ledgerPath, JSON.stringify({ ts: new Date(checkpointAt).toISOString(), run_id: "killed", step: "lane.idle_changed",
    at_ms: checkpointAt, checkpoint: true, cause: "freshness_drain", idle_slots: 3, capacity: 3, dispatchable: 0, hold: null,
    open_window: { window_start_ms: checkpointAt - 30 * MINUTE, idle_ms_by_cause: { freshness_drain: 30 * MINUTE },
      slot_ms_by_cause: { freshness_drain: 90 * MINUTE }, holds: {}, capacity: 3 } }) + "\n");
  const ceiling = readFileSync(ledgerPath).length * 4;
  const noise = JSON.stringify({ step: "ci.polling", run_id: "noise", detail: "x".repeat(64) }) + "\n";
  for (let n = 0; n < Math.ceil(ceiling / noise.length) + 50; n++) writeFileSync(ledgerPath, noise, { flag: "a" });
  assert.equal(rotateLedger(ledgerPath, { ceilingBytes: ceiling }).rotated, true, "fixture: the ledger really rotated");
  assert.ok(!readFileSync(ledgerPath, "utf8").includes("lane.idle_changed"), "fixture: rotation took the checkpoint out of the live file");

  const rows: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const result = await runDaemon(onePlan(), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    runOne: async (id) => { throw new Error(`unexpected dispatch: ${id}`); },
    // The production pair: the live file, and the boot's archive union.
    readLedgerLines: () => readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean),
    readRestartHistory: () => readRestartHistoryLines(dir, bootMs),
    now: () => new Date(bootMs),
    sleep: async () => {},
    checkStop: () => "operator stop",
    log: (step, fields) => rows.push({ step, fields: fields ?? {} }),
  }, { laneCount: 3 });
  assert.equal(result.stopReason, "stopped");
  assert.ok(!rows.some((r) => r.step === "daemon.restart_history_unreadable"), "fixture: the archive union was readable");
  assert.equal(rows.find((r) => r.step === "lane.idle_checkpoint")?.fields.cause, "restart");
  const summaries = rows.filter((r) => r.step === "lane.idle_summary");
  assert.equal(summaries.length, 1);
  const summary = summaries[0]!.fields as unknown as ReturnType<typeof summarizeIdleLaneAccount>;
  assert.equal(summary.minutes_by_cause.restart, 850, "the archived checkpoint to the boot");
  assert.equal(summary.minutes_by_cause.freshness_drain, 30, "the drain minutes the checkpoint carried survive the rotation");
  assert.equal(summary.idle_minutes, 880);
  assert.equal(summary.slot_minutes_by_cause.restart, 2_550);
  assert.equal(summary.window_start_ms, checkpointAt - 30 * MINUTE);

  // Order-free: the archive union may come before or after the live rows; the newest record by its own time wins.
  const older = JSON.stringify({ step: "lane.idle_changed", at_ms: checkpointAt - MINUTE, idle_slots: 1, dispatchable: 1 });
  const newer = JSON.stringify({ step: "lane.idle_changed", at_ms: checkpointAt, idle_slots: 2, dispatchable: 1 });
  assert.equal(lastIdleLaneRecord([newer, older])?.idleSlots, 2);
  assert.equal(lastIdleLaneRecord([older, newer])?.idleSlots, 2);
});

test("W1-T11139 criterion 1: a carried window is read whole, kept through a busy checkpoint and never re-charged", () => {
  const window = { window_start_ms: NOW - 50 * MINUTE, idle_ms_by_cause: { wip_limit: 30 * MINUTE },
    slot_ms_by_cause: { wip_limit: 60 * MINUTE }, holds: {}, capacity: 4 };
  const checkpoint = { step: "lane.idle_changed", at_ms: NOW - 20 * MINUTE, checkpoint: true,
    idle_slots: 2, capacity: 4, dispatchable: 1, cause: "wip_limit", open_window: window };
  const read = (rows: object[]) => lastIdleLaneRecord(rows.map((row) => JSON.stringify(row)));
  const resumed = chargeRestartGap(newIdleLaneAccount(NOW), read([checkpoint]), NOW);
  const row = summarizeIdleLaneAccount(resumed, NOW);
  assert.equal(row.window_start_ms, NOW - 50 * MINUTE);
  assert.deepEqual([row.minutes_by_cause.wip_limit, row.minutes_by_cause.restart, row.idle_minutes], [30, 20, 50]);
  assert.equal(row.slot_minutes_by_cause.restart, 40);

  // A summary ending at or after the checkpoint already wrote its window: carrying it again would double-charge.
  for (const endMs of [NOW - 20 * MINUTE, NOW - 5 * MINUTE]) {
    const summarized = read([checkpoint, { step: "lane.idle_summary", window_end_ms: endMs }]);
    assert.equal(summarized?.openWindow, undefined);
    assert.equal(summarizeIdleLaneAccount(chargeRestartGap(newIdleLaneAccount(NOW), summarized, NOW), NOW).idle_minutes, (NOW - endMs) / MINUTE);
  }

  // A busy checkpoint charges no gap, but the minutes it carried are still restored.
  const busy = read([{ ...checkpoint, idle_slots: 0, cause: null }]);
  assert.equal(busy?.openWindow?.idleMsByCause.wip_limit, 30 * MINUTE);
  assert.equal(summarizeIdleLaneAccount(chargeRestartGap(newIdleLaneAccount(NOW), busy, NOW), NOW).idle_minutes, 30);

  // Whole shape: any one bad field voids the carried window rather than half-reading it.
  for (const bad of [
    { ...window, idle_ms_by_cause: { wip_limit: 30 * MINUTE, not_a_cause: 1 } },
    { ...window, slot_ms_by_cause: { wip_limit: -1 } },
    { ...window, idle_ms_by_cause: { wip_limit: "30" } },
    { ...window, window_start_ms: NOW },
    { ...window, holds: { wip_limit: "x" } },
    { ...window, capacity: "4" },
    [window],
  ]) {
    assert.equal(read([{ ...checkpoint, open_window: bad }])?.openWindow, undefined, JSON.stringify(bad));
  }
  assert.equal(read([{ ...checkpoint, checkpoint: undefined }])?.openWindow, undefined, "only a checkpoint carries a window");
});

test("W1-T11139 criterion 1: an 850-minute freshness drain charges every idle slot even when the queue is unread", () => {
  const started = accountIdleLaneMinutes(newIdleLaneAccount(NOW), { ...threeSlots, atMs: NOW,
    cause: "wip_limit", freshnessDrain: true });
  const end = NOW + 850 * MINUTE;
  const finished = accountIdleLaneMinutes(started, { ...threeSlots, atMs: end, cause: "memory" });
  const summary = summarizeIdleLaneAccount(finished, end);
  assert.equal(summary.minutes_by_cause.freshness_drain, 850);
  assert.equal(summary.slot_minutes_by_cause.freshness_drain, 2_550);
  assert.equal(summary.minutes_by_cause.wip_limit, 0);
});

test("W1-T11139 criterion 2: status shows boots per day and first dispatch p50 for the instance's ledger", async (t) => {
  const row = (step: string, age: number, run_id: string, extra: Record<string, unknown> = {}) =>
    ({ step, ts: at(age), run_id, ...extra });
  const root = ownedFixtureDir(t, "restart-cost-board").dir;
  const board = (ledgerPath: string) => buildStatusBoard(root, ledgerPath, {
    repoDir: root, now: () => NOW, readPushedRunBranches: () => "",
    queryService: () => ({ running: false, pid: null }), resolveOriginMainSha: () => undefined,
  });
  const ledger = writeLedger([], { scope: t, rotations: [{ at: at(18), gz: true, rows: [
    row("daemon.boot_first_dispatch", 55, "gamma", { first_run_start_ms: 240_000 }),
    row("daemon.boot", 11_521, "old"),
    row("daemon.freshness_exit", 179, "old"),
    row("daemon.boot", 178, "alpha"),
    row("daemon.boot_first_dispatch", 176, "alpha", { first_run_start_ms: 120_000 }),
    row("daemon.memory_exit", 120, "alpha"),
    row("daemon.summary", 119, "alpha", { stopReason: "stopped" }),
    row("daemon.boot", 118, "beta"),
    row("daemon.boot_first_dispatch", 117, "beta", { first_run_start_ms: null }),
    row("daemon.boot", 59, "gamma"),
    row("daemon.boot_first_dispatch", 54, "gamma", { first_run_start_ms: 800_000 }),
    row("daemon.boot", -1, "future"),
  ] }] });
  const model = board(ledger.path);
  assert.deepEqual(model.restartCost?.byCause, { freshness: 1, memory: 1, unknown: 1 });
  assert.equal(model.restartCost?.bootsPerDay, 3 / 7);
  assert.equal(model.restartCost?.firstDispatchP50Ms, 180_000);
  assert.match(renderStatusBoardText(model), /boots\/day \(7d\): 0\.43 \[freshness 1, memory 1, unknown 1\] · boot to first dispatch p50: 3m0s/);
  assert.match(renderStatusBoardText(board(join(root, "unreadable", "ledger.ndjson"))), /boots\/day \(7d\): unknown · boot to first dispatch p50: unknown/);

  const cases = [
    { stopReason: "stopped", cause: "stop" },
    { stopReason: "max_reached", cause: "stop" },
    { stopReason: "stale", cause: "freshness" },
    { stopReason: "heap_pressure", cause: "heap" },
    { stopReason: "error", cause: "error" },
    { stopReason: "blocked", cause: "blocked" },
    { stopReason: "idle_starved", cause: "idle_starved" },
    { stopReason: "constructor", cause: "unknown" },
    { stopReason: undefined, cause: "unknown" },
  ];
  for (const { stopReason, cause } of cases) {
    await t.test(`attributes the next boot after summary stopReason ${String(stopReason)}`, (caseTest) => {
      const ledger = writeLedger([
        row("daemon.boot", 11_521, "prior"),
        row("daemon.summary", 2, "prior", { stopReason }),
        row("daemon.boot", 1, "next"),
      ], { scope: caseTest });
      const model = board(ledger.path);
      assert.deepEqual(model.restartCost?.byCause, { [cause]: 1 });
      assert.ok(renderStatusBoardText(model).includes(`boots/day (7d): 0.14 [${cause} 1]`));
    });
  }
});
