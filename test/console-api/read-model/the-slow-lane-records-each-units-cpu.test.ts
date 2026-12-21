// W1-T17582: OBSERVED 2026-12-20 on the Azure host, the read-model child's slow-lane thread (rmd-rm-slowlane) ran 0.171
// cores and no ledger row said which unit spent it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Clock } from "#src/lib/clock.js";
import { runSlowLaneWorker, SLOW_LANE_UNITS_ROW_MS, type AnalyticsRefresh, type SlowLaneMessage } from "#src/lib/read-model-slow-lane.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

function harness() {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}slow-lane-units-`));
  mkdirSync(join(root, "state"), { recursive: true });
  const ledgerPath = join(root, "state", "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  let nowMs = Date.parse("2026-12-20T21:00:00.000Z");
  let cpuUs = 1_000_000;
  const clock: Clock = { now: () => nowMs, date: () => new Date(nowMs), iso: () => new Date(nowMs).toISOString() };
  let onMessage: ((msg: { type?: string; held?: unknown }) => void) | undefined;
  const posted: SlowLaneMessage[] = [];
  let next: (() => void) | undefined;
  const handle = runSlowLaneWorker({ on: (_event, run) => (onMessage = run), postMessage: (m) => void posted.push(m as SlowLaneMessage) },
    { accountUsage: { ledgerPath, root, accountFilePath: join(root, "absent.json") }, intervalMs: 60_000 },
    // Each CPU read costs 7 ms of thread CPU, so a unit's own reads (one before, one after each run) book it 7 ms a run.
    { clock, threadCpuUs: () => (cpuUs += 7_000), schedule: (run) => { next = run; return () => void (next = undefined); } });
  const units = (): number => posted.filter((m) => m.type === "unit").length;
  const settle = async (want: number): Promise<void> => {
    const deadline = Date.now() + 5_000;
    while (units() < want && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(units(), want, "the unit ran");
  };
  const rows = () => posted.flatMap((m) => m.type === "log" && m.step === "read_model.slow_lane_units" ? [m.extra] : []);
  return {
    handle, rows, settle, lease: () => onMessage?.({ type: "lease", held: true }), fire: () => next?.(),
    advance: (ms: number, cpu: number) => { nowMs += ms; cpuUs += cpu; },
    cleanup: () => { handle.stop(); rmSync(root, { recursive: true, force: true }); },
  };
}

test("W1-T17582 criterion 1: once a window has passed, the slow lane writes one read_model.slow_lane_units row naming each unit's runs, wall and thread CPU beside the thread's whole CPU", async () => {
  const h = harness();
  try {
    h.lease();
    await h.settle(1);
    assert.deepEqual(h.rows(), [], "no row before a window has passed");
    h.advance(SLOW_LANE_UNITS_ROW_MS, 250_000);
    h.fire();
    await h.settle(2);
    const rows = h.rows();
    assert.equal(rows.length, 1, JSON.stringify(rows));
    // Thread CPU from the window's opening read to its closing read: 5 reads after the opening one, plus 250 ms between passes.
    assert.equal(rows[0]!.cpuMs, 285, "the thread's CPU over the window");
    const units = rows[0]!.units as Array<Record<string, unknown>>;
    assert.equal(units.length, 1);
    assert.equal(units[0]!.unit, "credit-edge");
    assert.equal(units[0]!.runs, 2);
    assert.equal(units[0]!.failed, 0);
    assert.equal(units[0]!.cpuMs, 14, "the unit's own thread CPU: 7 ms in each of its 2 runs, not the 250 ms spent between passes");
    assert.equal(typeof units[0]!.ms, "number", "the unit's wall ms is carried");
    assert.deepEqual(rows[0]!.window, [Date.parse("2026-12-20T21:00:00.000Z"), Date.parse("2026-12-20T21:00:00.000Z") + SLOW_LANE_UNITS_ROW_MS]);
  } finally {
    h.cleanup();
  }
});

test("W1-T17582 criterion 2: invariant:passes-unchanged — inside one window the lane posts its unit messages as before and writes no units row", async () => {
  const h = harness();
  try {
    h.lease();
    await h.settle(1);
    h.advance(SLOW_LANE_UNITS_ROW_MS - 1, 10_000);
    h.fire();
    await h.settle(2);
    assert.deepEqual(h.rows(), []);
  } finally {
    h.cleanup();
  }
});

test("W1-T17582 criterion 1: background analytics scans are tallied after completion under their instance", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}slow-lane-analytics-tally-`));
  let nowMs = Date.parse("2026-12-20T21:00:00.000Z");
  let cpuUs = 1_000_000;
  const clock: Clock = { now: () => nowMs, date: () => new Date(nowMs), iso: () => new Date(nowMs).toISOString() };
  let onMessage: ((msg: { type?: string; held?: unknown; modes?: unknown; instances?: unknown }) => void) | undefined;
  const posted: SlowLaneMessage[] = [];
  let next: (() => void) | undefined;
  let finishScan!: () => void;
  const scanGate = new Promise<void>(resolve => { finishScan = resolve; });
  const refresh: AnalyticsRefresh = async stateDir => {
    if (stateDir.endsWith("console")) throw new Error("scan failed");
    await scanGate;
    return { progress: {} as never, scan: { mode: "full", rotationsRead: 1, rotationsRemaining: 0 } };
  };
  const handle = runSlowLaneWorker({ on: (_event, run) => (onMessage = run), postMessage: m => void posted.push(m as SlowLaneMessage) },
    { analytics: { instances: ["core", "console"].map(name => ({ name, stateDir: join(root, name) })), intervalMs: 20 * 60_000 }, intervalMs: 60_000 },
    { clock, threadCpuUs: () => cpuUs, analyticsRefresh: refresh,
      schedule: run => { next = run; return () => void (next = undefined); } });
  const settle = async (count: number): Promise<void> => {
    const deadline = Date.now() + 5_000;
    while (posted.filter(message => message.type === "unit").length < count && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(posted.filter(message => message.type === "unit").length, count, "the pass completed");
  };
  const rows = () => posted.flatMap(message => message.type === "log" && message.step === "read_model.slow_lane_units" ? [message.extra] : []);
  try {
    onMessage?.({ type: "views", modes: { analytics: "serve" } });
    onMessage?.({ type: "lease", held: true, instances: ["core", "console"] });
    await settle(1);
    assert.deepEqual(rows(), [], "the launcher finishing does not report an unfinished scan");
    nowMs += 30_000;
    cpuUs += 125_000;
    finishScan();
    await new Promise(resolve => setTimeout(resolve, 10));
    nowMs += SLOW_LANE_UNITS_ROW_MS - 30_000;
    cpuUs += 125_000;
    next?.();
    await settle(2);
    const row = rows()[0]!;
    assert.equal(rows().length, 1);
    assert.equal(row.cpuMs, 250);
    assert.deepEqual(row.window, [Date.parse("2026-12-20T21:00:00.000Z"), Date.parse("2026-12-20T21:00:00.000Z") + SLOW_LANE_UNITS_ROW_MS]);
    assert.deepEqual(row.units, [
      { unit: "analytics", instance: "core", runs: 1, failed: 0, ms: 30_000, cpuMs: 125 },
      { unit: "analytics", instance: "console", runs: 1, failed: 1, ms: 0, cpuMs: 0 },
    ]);
  } finally {
    handle.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
