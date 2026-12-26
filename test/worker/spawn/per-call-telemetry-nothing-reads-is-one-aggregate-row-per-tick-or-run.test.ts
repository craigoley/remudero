/**
 * W1-T14006: `spawn.routed`, `github.pace.loop_wait` and `worker.tool_lineage` wrote one ledger row per call
 * (measured over 7 days to 2026-12-26: about 181,000, 200 and 37,000 rows a day). Each is now one summary row per
 * daemon tick or per worker run, with each call's line in a side file no ledger reader opens. No reader decides on
 * them by name; a reader of every step, such as the operator activity feed, now lists the summaries in their place.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { systemClock } from "#src/lib/clock.js";
import { daemonBoot, drainGhPaceLoopWaits, runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { requestStop, stopDetail } from "#src/lib/fleet-control.js";
import {
  createGhCallPacer,
  summarizeGhPaceLoopWaits,
  takeGhPaceLoopWaits,
  withDaemonGhTransportFloor,
} from "#src/lib/github-transport.js";
import { meaningOfStep } from "#src/lib/ledger-steps.js";
import { loadPlan } from "#src/lib/plan.js";
import {
  appendTelemetryDetail,
  execFileRouted,
  flushSpawnRoutedSummary,
  installedSpawnHelper,
  installSpawnHelper,
  runRouted,
  startSpawnHelper,
  summarizeRoutedSpawns,
  TELEMETRY_DETAIL_DAY_BOUND_BYTES,
} from "#src/lib/spawn-helper.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { createWorkerToolLineage } from "#src/lib/worker-tool-lineage.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

type Row = { step: string } & Record<string, unknown>;
type Group = Record<string, unknown> & { count: number };

const capture = (): { rows: Row[]; log: (step: string, extra?: Record<string, unknown>) => void } => {
  const rows: Row[] = [];
  return { rows, log: (step, extra) => { rows.push({ step, ...extra }); } };
};
const of = (rows: readonly Row[], step: string): Row[] => rows.filter((row) => row.step === step);
const jsonLines = (path: string): Array<Record<string, any>> =>
  readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));

function temp(t: TestContext, name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** One pacer wait of `waitMs`, slept on the daemon loop, so the transport records it. */
async function loopWait(waitMs: number): Promise<void> {
  let now = 0;
  const pacer = createGhCallPacer({ minGapMs: 100, now: () => now, sleepSync: (ms) => { now += ms; } });
  pacer.wait();
  now += 100 - waitMs;
  await withDaemonGhTransportFloor(() => pacer.wait(), {});
}

/** `runDaemon` for one tick per entry of `between`, plus one; each entry runs in the sleep after its tick, and
 *  `atStop` in the last sleep, after which no tick runs again. */
async function ticks(t: TestContext, stateDir: string, log: (step: string, extra?: Record<string, unknown>) => void,
  between: Array<() => Promise<void>>, atStop: () => Promise<void> = async () => {}): Promise<void> {
  const planDir = temp(t, "telemetry-plan");
  writeFileSync(join(planDir, "tasks.yaml"), "- id: M\n  title: merged\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n");
  let polls = 0;
  await runDaemon(loadPlan(join(planDir, "tasks.yaml")), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => id === "M",
    runOne: async (id) => { throw new Error(`falsifier: ${id} dispatched`); },
    log,
    checkStop: () => stopDetail(planDir),
    sleep: async () => {
      const next = between[polls++];
      if (next) return next();
      await atStop();
      requestStop(planDir, "test done polling");
    },
    // The production CLI gives the daemon its state directory on this dependency.
    plainBackfill: { stateDir, readProposals: () => [], summarize: async () => undefined } as unknown as DaemonDeps["plainBackfill"],
  });
}

test("W1-T14006 criterion 1: spawn.routed and pacing waits are one summary row per daemon tick, counted by route and call site", async (t) => {
  takeGhPaceLoopWaits();
  installSpawnHelper(undefined);
  const stateDir = temp(t, "telemetry-state");
  const { rows, log } = capture();
  // The production boot installs the helper; the production tick loop switches the tally on and flushes it.
  await daemonBoot(log, {});
  const helper = installedSpawnHelper();
  t.after(() => { helper?.stop(); installSpawnHelper(undefined); });

  const spawnTwice = async (): Promise<void> => {
    await runRouted({ file: "true" });
    await runRouted({ file: "true" });
  };
  // Before the loop runs nothing would flush a tally, so a call writes its own row.
  await runRouted({ file: "true" });
  assert.equal(of(rows, "spawn.routed").length, 1);
  rows.length = 0;
  for (const waitMs of [8, 25]) await loopWait(waitMs);
  await ticks(t, stateDir, log, [
    async () => {
      await spawnTwice();
      await execFileRouted("git", ["--version"], { encoding: "utf8" });
      await loopWait(62);
    },
    spawnTwice,
  ], async () => { await runRouted({ file: "true" }); await loopWait(40); });

  assert.deepEqual(of(rows, "spawn.routed"), [], "no call writes its own row");
  assert.deepEqual(of(rows, "github.pace.loop_wait"), [], "no wait writes its own row");

  const spawned = of(rows, "spawn.routed_summary");
  assert.equal(spawned.length, 3, "one row for each tick that spawned, and one for what the last tick left, at the stop");
  const trueGroups = spawned.map((row) => (row.by_via_command as Group[]).find((g) => g.command === "true"));
  assert.deepEqual(trueGroups.map((g) => [g?.via, g?.count]), [["helper", 2], ["helper", 2], ["helper", 1]]);
  assert.ok((spawned[0]!.by_via_command as Group[]).some((g) => g.command === "git" && g.count === 1));
  for (const row of spawned) {
    const groups = row.by_via_command as Array<Group & { sync_ms_sum: number; sync_ms_max: number }>;
    assert.equal(row.calls, groups.reduce((n, g) => n + g.count, 0));
    assert.ok(Math.abs((row.sync_ms_sum as number) - groups.reduce((n, g) => n + g.sync_ms_sum, 0)) < 0.02);
    assert.equal(row.sync_ms_max, Math.max(...groups.map((g) => g.sync_ms_max)));
  }

  const paced = of(rows, "github.pace.loop_wait_summary");
  assert.deepEqual(paced.map((row) => [row.waits, row.wait_ms_sum, row.wait_ms_max]), [[2, 33, 25], [1, 62, 62], [1, 40, 40]]);
  const sites = paced[0]!.by_call_site as Array<Group & { call_site: string }>;
  assert.equal(sites.reduce((n, site) => n + site.count, 0), 2);
  assert.ok(sites.every((site) => site.call_site.startsWith("test/worker/spawn/")));
  assert.deepEqual(summarizeGhPaceLoopWaits([
    { step: "github.pace.loop_wait", wait_ms: 3, call_site: "a.ts:1" },
    { step: "github.pace.loop_wait", wait_ms: 4, call_site: "a.ts:1" },
    { step: "github.pace.loop_wait", wait_ms: 0, call_site: "a.ts:1", lock: "own-async-read" },
  ]).by_call_site, [
    { call_site: "a.ts:1", count: 2, wait_ms_sum: 7, wait_ms_max: 4 },
    { call_site: "a.ts:1", lock: "own-async-read", count: 1, wait_ms_sum: 0, wait_ms_max: 0 },
  ], "a call site's lock-free and locked waits are counted apart");

  const detail = (rowsNamed: Row[]) => jsonLines(join(stateDir, String(rowsNamed[0]!.detail_file)));
  assert.equal(detail(spawned).length, spawned.reduce((n, row) => n + (row.calls as number), 0), "a line for every call");
  assert.deepEqual(detail(paced).map((line) => line.wait_ms), [8, 25, 62, 40]);
  // The stopped loop leaves the tally off again.
  await runRouted({ file: "true" });
  assert.equal(of(rows, "spawn.routed").length, 1);
});

test("W1-T14006 criterion 2: a worker run writes one tool-lineage summary row, keeps its error rows, and records a delivery failure", (t) => {
  const drive = (root: string) => {
    const lineage = createWorkerToolLineage({ provider: "claude", root, runId: "run-1", taskId: "task-1" });
    lineage.observe({ type: "assistant", message: { id: "turn", content: [
      { type: "tool_use", id: "a", name: "Read" }, { type: "tool_use", id: "b", name: "Read" },
      { type: "tool_use", id: "c", name: "Grep" },
    ] } });
    lineage.observe({ type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "a", is_error: false }, { type: "tool_result", tool_use_id: "b", is_error: true },
    ] } });
    return { lineage, shadow: lineage.finish("stream-ended") };
  };

  const root = temp(t, "telemetry-lineage");
  const { lineage, shadow } = drive(root);
  const ledger = jsonLines(join(root, "state", "ledger.ndjson"));
  // Of six receipts, only the error result and the unfinished call write their own rows.
  assert.deepEqual(ledger.map((row) => row.step),
    ["worker.tool_lineage", "worker.tool_lineage", "worker.tool_lineage_summary", "worker.tool_lineage_shadow"]);
  assert.deepEqual(ledger.slice(0, 2).map((row) => [row.tool_lineage.state, row.tool_lineage.result, row.tool_lineage.reason]),
    [["joined", "error", undefined], ["unfinished", "unknown", "stream-ended"]]);
  const summary = ledger[2]!.tool_lineage_summary;
  assert.equal(summary.streamId, lineage.streamId);
  assert.equal(summary.receipts, 6);
  assert.deepEqual(summary.tools, [
    { tool: "Read", receipts: 4, states: { attempt: 2, joined: 2 }, results: { success: 1, error: 1 } },
    { tool: "Grep", receipts: 2, states: { attempt: 1, unfinished: 1 }, results: {} },
  ]);
  assert.deepEqual(summary.admissions, { unknown: 6 });
  assert.deepEqual(summary.reasons, { "stream-ended": 1 });
  assert.equal(summary.delivery, "written");
  assert.equal(shadow?.delivery, "written");
  const receipts = jsonLines(join(root, "state", summary.detail_file));
  assert.equal(receipts.length, 6);
  assert.ok(receipts.every((line) => line.tool_lineage.streamId === lineage.streamId && line.run_id === ledger[2]!.run_id));
  assert.deepEqual(ledger.slice(0, 2).map((row) => row.tool_lineage),
    receipts.map((line) => line.tool_lineage).filter((r) => r.result === "error" || r.reason !== undefined),
    "an error row carries the receipt unchanged");

  // The side file cannot be written: the failure is on both rows, and nothing throws.
  const blocked = temp(t, "telemetry-blocked");
  mkdirSync(join(blocked, "state"));
  writeFileSync(join(blocked, "state", "telemetry"), "not a directory");
  const failed = drive(blocked);
  assert.equal(failed.shadow?.delivery, "failed");
  assert.equal(failed.lineage.delivery.state, "failed");
  const failedRows = jsonLines(join(blocked, "state", "ledger.ndjson"));
  assert.equal(failedRows.filter((row) => row.step === "worker.tool_lineage").length, 2, "the error rows are still written");
  const failedSummary = failedRows.find((row) => row.step === "worker.tool_lineage_summary")!.tool_lineage_summary;
  assert.equal(failedSummary.delivery, "failed");
  assert.equal(failedSummary.detail_file, null);

  // A side file at its bound keeps nothing more: a short delivery, counted on the row.
  const full = temp(t, "telemetry-full");
  mkdirSync(join(full, "state", "telemetry"), { recursive: true });
  const day = systemClock.iso().slice(0, 10);
  const path = join(full, "state", "telemetry", `worker-tool-lineage.${day}.ndjson`);
  writeFileSync(path, "");
  truncateSync(path, TELEMETRY_DETAIL_DAY_BOUND_BYTES);
  assert.equal(drive(full).lineage.delivery.state, "failed");
  assert.equal(jsonLines(join(full, "state", "ledger.ndjson"))
    .find((row) => row.step === "worker.tool_lineage_summary")!.tool_lineage_summary.detail_dropped, 6);

  // The ledger cannot be written: finish still returns, naming the failed delivery.
  const noLedger = temp(t, "telemetry-no-ledger");
  mkdirSync(join(noLedger, "state", "ledger.ndjson"), { recursive: true });
  assert.equal(drive(noLedger).shadow?.delivery, "failed");

  // A run that called no tool writes no summary row.
  const quiet = temp(t, "telemetry-quiet");
  createWorkerToolLineage({ provider: "claude", root: quiet, runId: "run-2" }).finish("stream-ended");
  assert.deepEqual(jsonLines(join(quiet, "state", "ledger.ndjson")).map((row) => row.step), ["worker.tool_lineage_shadow"]);
});

test("W1-T14006 criterion 3: per-call detail is a side file outside the ledger, named on each registered summary row", async (t) => {
  takeGhPaceLoopWaits();
  const root = temp(t, "telemetry-side");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const rotation = join(stateDir, "ledger.2026-01-01T00-00-00-000Z.ndjson");
  const history = ["spawn.routed", "github.pace.loop_wait", "worker.tool_lineage"].map((step) => `${JSON.stringify({ step })}\n`).join("");
  writeFileSync(rotation, history);

  const { rows, log } = capture();
  summarizeRoutedSpawns(true);
  const helper = startSpawnHelper({ log });
  t.after(() => { helper.stop(); summarizeRoutedSpawns(false); });
  await helper.run({ file: "true" });
  flushSpawnRoutedSummary(log, stateDir);
  await loopWait(8);
  drainGhPaceLoopWaits(log, stateDir);
  const lineage = createWorkerToolLineage({ provider: "cash-chat", root, runId: "run-3" });
  lineage.observe({ type: "tool_use", turnId: "t", id: "a", name: "read_file" });
  lineage.finish("stream-ended");

  const ledger = jsonLines(join(stateDir, "ledger.ndjson"));
  // The unfinished call leaves two receipts: its attempt, and its end.
  const named: Array<[string, unknown, number]> = [
    ["spawn.routed_summary", of(rows, "spawn.routed_summary")[0]?.detail_file, 1],
    ["github.pace.loop_wait_summary", of(rows, "github.pace.loop_wait_summary")[0]?.detail_file, 1],
    ["worker.tool_lineage_summary", ledger.find((row) => row.step === "worker.tool_lineage_summary")?.tool_lineage_summary.detail_file, 2],
  ];
  for (const [step, file, lines] of named) {
    assert.match(String(file), /^telemetry\/[a-z-]+\.\d{4}-\d{2}-\d{2}\.ndjson$/, step);
    assert.equal(jsonLines(join(stateDir, String(file))).length, lines, `${step}: the call's lines are in the side file`);
    assert.ok(meaningOfStep(step), `${step} is registered`);
  }
  assert.deepEqual(readdirSync(stateDir).filter((name) => name.startsWith("ledger")).sort(),
    ["ledger.2026-01-01T00-00-00-000Z.ndjson", "ledger.ndjson"], "no side file is a ledger or a rotation");
  assert.equal(readFileSync(rotation, "utf8"), history, "old rotations keep their per-call rows");
  assert.ok(!existsSync(join(stateDir, "telemetry", "ledger.ndjson")));

  const past = appendTelemetryDetail(stateDir, "bounded", [{ a: 1 }], "2026-01-02T00:00:00.000Z", 1);
  assert.deepEqual(past, { detail_file: "telemetry/bounded.2026-01-02.ndjson", detail_dropped: 1 });
  assert.ok(!existsSync(join(stateDir, past.detail_file)), "nothing is appended past the bound");
});

test("W1-T14006 criterion 4: error rows stay per call, no state directory keeps per-call rows, and a logger's throw costs nothing", async (t) => {
  takeGhPaceLoopWaits();
  const { rows, log } = capture();
  summarizeRoutedSpawns(true);
  const helper = startSpawnHelper({ log });
  t.after(() => { helper.stop(); summarizeRoutedSpawns(false); });

  // A fallback's row is written at once, unchanged, and the call is counted too.
  helper.noteDirect("/usr/bin/git", 1.234, "unsupported_encoding");
  assert.deepEqual([...rows], [{ step: "spawn.routed", via: "direct", sync_ms: 1.23, command: "git", reason: "unsupported_encoding" }]);
  await helper.run({ file: "true" });
  rows.length = 0;
  // With no state directory the detail has nowhere to go, so each call keeps its own row, never twice.
  flushSpawnRoutedSummary(log, undefined);
  assert.deepEqual(rows.map((row) => [row.step, row.via, row.command]), [["spawn.routed", "helper", "true"]]);
  await loopWait(8);
  rows.length = 0;
  drainGhPaceLoopWaits(log);
  assert.deepEqual(rows.map((row) => [row.step, row.wait_ms]), [["github.pace.loop_wait", 8]]);

  // A throwing logger costs neither a spawn's result nor the tick.
  const broken = () => { throw new Error("ledger down"); };
  const stateDir = temp(t, "telemetry-throw");
  const throwing = startSpawnHelper({ log: broken });
  t.after(() => throwing.stop());
  assert.equal((await throwing.run({ file: "true" })).exitCode, 0);
  assert.doesNotThrow(() => flushSpawnRoutedSummary(broken, stateDir));
  await loopWait(8);
  assert.doesNotThrow(() => drainGhPaceLoopWaits(broken, stateDir));

  // A side file that cannot be written is named on the summary row, which is still written.
  const unwritable = temp(t, "telemetry-unwritable");
  writeFileSync(join(unwritable, "telemetry"), "not a directory");
  rows.length = 0;
  await helper.run({ file: "true" });
  flushSpawnRoutedSummary(log, unwritable);
  assert.deepEqual(rows.map((row) => [row.step, row.calls, row.detail_file, row.detail_dropped]),
    [["spawn.routed_summary", 1, null, 1]]);
  assert.match(String(rows[0]!.detail_error), /ENOTDIR|EEXIST/);

  // Past the held-line cap the counts stay exact and the row says how many lines were dropped.
  rows.length = 0;
  for (let i = 0; i < 100_001; i++) helper.noteDirect("git", 0, "x");
  rows.length = 0;
  flushSpawnRoutedSummary(log, stateDir);
  assert.deepEqual([rows[0]!.calls, rows[0]!.detail_dropped], [100_001, 1]);
});
