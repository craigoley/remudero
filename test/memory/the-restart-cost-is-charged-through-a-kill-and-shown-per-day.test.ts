import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import {
  accountIdleLaneMinutes, chargeRestartGap, lastIdleLaneRecord, newIdleLaneAccount, summarizeIdleLaneAccount,
} from "#src/lib/idle-lane-accounting.js";
import { buildStatusBoard, renderStatusBoardText } from "#src/lib/status-board.js";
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
  const last = lastIdleLaneRecord(history, NOW);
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
    [tenMinuteCheckpoint, killedBoot, nextKilledBoot].map((row) => JSON.stringify(row)), NOW);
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
