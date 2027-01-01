import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import * as profiler from "#src/lib/loop-stall-profiler.js";
import type { LoopStallAttribution, StallFrameRef, StallLog } from "#src/lib/loop-stall-profiler.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const bootMs = Date.parse("2026-11-17T13:44:47Z");
const { foldLoopStallProfile, LOOP_STALL_ATTRIBUTION_MAX_CHAINS } = profiler;
const profileStep = profiler.DAEMON_LOOP_STALL_STEPS.profile;
const attributionStep = "daemon.loop_stall_attribution";
const frame = (name: string, line = 10, url = "file:///app.ts"): StallFrameRef => ({ function: name, line, url });
const scan = frame("scan");
const load = frame("load");

function profile(lagMs: number, unexplainedMs: number, inner?: StallFrameRef, outer = frame("tick")) {
  return {
    lag_ms: lagMs,
    unexplained_ms: unexplainedMs,
    top_chains: inner ? [
      { outermost: outer, innermost: inner, total_ms: 3 },
      { outermost: outer, innermost: frame("secondary"), total_ms: 1 },
    ] : [],
  };
}

test("W1-T13417 criterion 1: rank by total lag using the leading chain's innermost function, url and line", () => {
  let folded = foldLoopStallProfile(undefined, profile(100, 2, scan));
  const first = structuredClone(folded);
  const next = foldLoopStallProfile(folded, profile(100, 3, scan, frame("sweep")));
  assert.deepEqual(folded, first, "the prior fold stays unchanged");
  folded = next;
  for (const row of [
    profile(160, 5, load),
    profile(35, 7, frame("scan", 11)),
    profile(36, 11, frame("scan", 10, "file:///other.ts")),
    profile(45, 13, frame("parse")),
    profile(45, 1, frame("parse")),
    profile(45, 1, frame("parse")),
    profile(50, 50),
    { lag_ms: 10 }, // A historical row with no leading chain or unexplained counter.
  ]) folded = foldLoopStallProfile(folded, row);
  assert.deepEqual(folded, {
    stalls: 10, blocked_ms: 626, unexplained_ms: 103,
    overflow: { stalls: 0, total_ms: 0, longest_ms: 0 },
    chains: [
      { ...scan, stalls: 2, total_ms: 200, longest_ms: 100 },
      { ...load, stalls: 1, total_ms: 160, longest_ms: 160 },
      { ...frame("parse"), stalls: 3, total_ms: 135, longest_ms: 45 },
      { ...frame("scan", 10, "file:///other.ts"), stalls: 1, total_ms: 36, longest_ms: 36 },
      { ...frame("scan", 11), stalls: 1, total_ms: 35, longest_ms: 35 },
    ],
  });
});

type ProfileRow = Record<string, unknown> & { step?: string };

async function recordCycles(t: TestContext, cycles: ProfileRow[][], failFirstWrite = false) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let next = 0;
  let nowMs = bootMs;
  let pending: ProfileRow[] = [];
  let ledgerReads = 0;
  let attributionWrites = 0;
  const rows: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const readLoopTelemetry: DaemonDeps["readLoopTelemetry"] = Object.assign(
    () => ({ loop_delay_max_ms: 0, loop_delay_p99_ms: 0, sync_spawn_ms: 0 }),
    { observeLoopLag: (_reading: unknown, log: StallLog) => {
      for (const row of pending.splice(0)) log(row.step ?? profileStep, row, nowMs);
    } },
  );
  const summary = await runDaemon({ tasks: [], byId: new Map() }, {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    runOne: async () => { assert.fail("an empty plan cannot dispatch"); },
    now: () => new Date(nowMs),
    sleep: async () => {},
    checkStop: () => next >= cycles.length ? "finished fixture" : undefined,
    checkFreshness: () => {
      nowMs += 100;
      pending = cycles[next++]!.slice();
      t.mock.timers.tick(100);
      return { stale: false };
    },
    livenessPulse: true,
    readLoopTelemetry,
    readLedgerLines: () => { ledgerReads++; return []; },
    log: (step, fields = {}) => {
      if (step === attributionStep && ++attributionWrites === 1 && failFirstWrite) throw new Error("append failed");
      rows.push({ step, fields });
    },
  }, { pollIntervalMs: 100 });
  return { summary, rows, ledgerReads, attributionWrites };
}

test("W1-T13417 criterion 2: each cycle with new profiles writes one ranked lifetime row after its profiles", async (t) => {
  const { summary, rows } = await recordCycles(t, [
    [profile(60, 7, scan), profile(50, 9, load)],
    [],
    [profile(80, 12, load)],
  ]);
  assert.equal(summary.stopReason, "stopped");
  const relevant = rows.filter(({ step }) => [profileStep, attributionStep, "daemon.tick"].includes(step));
  assert.deepEqual(relevant.map(({ step }) => step), [
    "daemon.tick", profileStep, profileStep, attributionStep, "daemon.tick",
    "daemon.tick", profileStep, attributionStep, "daemon.tick",
  ]);
  const attributions = relevant.filter(({ step }) => step === attributionStep).map(({ fields }) => fields);
  assert.deepEqual(attributions, [
    {
      boot_at: new Date(bootMs).toISOString(), window_ms: 100, stalls: 2, blocked_ms: 110, unexplained_ms: 16,
      chains: [{ ...scan, stalls: 1, total_ms: 60, longest_ms: 60 }, { ...load, stalls: 1, total_ms: 50, longest_ms: 50 }],
      overflow: { stalls: 0, total_ms: 0, longest_ms: 0 },
    },
    {
      boot_at: new Date(bootMs).toISOString(), window_ms: 300, stalls: 3, blocked_ms: 190, unexplained_ms: 28,
      chains: [{ ...load, stalls: 2, total_ms: 130, longest_ms: 80 }, { ...scan, stalls: 1, total_ms: 60, longest_ms: 60 }],
      overflow: { stalls: 0, total_ms: 0, longest_ms: 0 },
    },
  ]);
});

test("W1-T13417 criterion 3: excess chains share one overflow line and tracked chains keep exact totals", () => {
  let folded: LoopStallAttribution | undefined;
  for (let line = 1; line <= LOOP_STALL_ATTRIBUTION_MAX_CHAINS + 2; line++) {
    folded = foldLoopStallProfile(folded, profile(line, 1, frame("scan", line)));
  }
  const cap = LOOP_STALL_ATTRIBUTION_MAX_CHAINS;
  folded = foldLoopStallProfile(folded, profile(1000, 2, frame("scan", 1)));
  folded = foldLoopStallProfile(folded, profile(2000, 3, frame("scan", cap + 1)));
  assert.ok(folded);
  assert.equal(folded.chains.length, cap);
  assert.deepEqual(folded.chains[0], { ...frame("scan", 1), stalls: 2, total_ms: 1001, longest_ms: 1000 });
  assert.deepEqual(folded.overflow, { stalls: 3, total_ms: 2003 + 2 * cap, longest_ms: 2000 });
  assert.equal(folded.blocked_ms, folded.chains.reduce((sum, chain) => sum + chain.total_ms, folded.overflow.total_ms));
  assert.equal(folded.unexplained_ms, cap + 7);
});

test("W1-T13417 criterion 3: folding adds no ledger reads and a failed fold or write costs one row", async (t) => {
  const unreadable = { lag_ms: 42, get top_chains(): never { throw new Error("cannot inspect chain"); } };
  const { summary, rows, ledgerReads, attributionWrites } = await recordCycles(t, [
    [unreadable],
    [profile(60, 7, scan)],
    [{ ...profile(90, 20, load), step: "runtime.loop_stall_profile" }],
    [profile(50, 9, load)],
  ], true);
  t.mock.timers.reset();
  const control = await recordCycles(t, [[], [], [], []]);
  assert.equal(ledgerReads, control.ledgerReads, "only the daemon's ordinary reads occur");
  assert.deepEqual(summary, control.summary);
  assert.equal(rows.filter(({ step }) => step === profileStep).length, 3);
  assert.equal(attributionWrites, 2, "the failed snapshot waits for another successful fold");
  const attributions = rows.filter(({ step }) => step === attributionStep);
  assert.equal(attributions.length, 1);
  assert.equal(attributions[0]?.fields.blocked_ms, 110);
  assert.equal(attributions[0]?.fields.stalls, 2);
});
