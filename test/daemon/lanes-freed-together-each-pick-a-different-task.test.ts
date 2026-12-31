// W1-T20460: lanes whose reads settle together each pick a different task. Over 2026-12-30 and 12-31 the daemon refused
// 117 starts as "already dispatched this phase", up to eight in one second, and each refused lane then sat empty. These
// drive the real runDaemon with the real lane governor. Only the worker spawn, the readings and the clock are faked.

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as drainMicrotasks } from "node:timers/promises";
import { test } from "node:test";

import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import type { LaneGovernorPorts, LaneMemoryReading } from "#src/lib/lane-governor.js";
import { loadPlan } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

type Line = { step: string; extra?: Record<string, unknown> };
const FIRST = ["A", "B", "C", "D"];

/** Room for four lanes and no more. */
const READING: LaneMemoryReading = {
  containerBaseMib: 2000, containerOnsetMib: 8379, containerArmCounts: true, containerBasis: "memory.high",
  hostBaseAvailableMib: 20_000, hostReserveMib: 2048, perLaneMib: 1400, containerPressed: false, highEvents: 10,
};

/** `files` says which file each waiting task edits. The first four run in the first phase. */
function plan(files: Record<string, string>) {
  const f = join(mkdtempSync(join(tmpdir(), "rmd-lanes-pick-")), "tasks.yaml");
  const task = (id: string, file: string) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [${file}]\n`;
  writeFileSync(f, [...FIRST.map((id) => task(id, `src/${id}.ts`)), ...Object.entries(files).map(([id, file]) => task(id, file))].join(""));
  return loadPlan(f);
}

const ok = (id: string): RunResult =>
  ({ taskId: id, merged: true, verdict: "merged", costUsd: 0, prUrl: `https://x/${id}` }) as unknown as RunResult;
const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await drainMicrotasks(); };

/** A runs on while B, C and D finish in one step, so three lanes choose their next task together. */
async function threeLanesFreedTogether(files: Record<string, string>, kick?: string) {
  const steps: Line[] = [];
  const started: string[] = [];
  const release = new Map<string, (r: RunResult) => void>();
  const merged = new Set<string>();
  const clock = { ms: Date.parse("2026-12-31T20:53:00Z") };
  const sleepers: Array<() => void> = [];
  let stop = false;
  const run = runDaemon(plan(files), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id: string) => merged.has(id),
    // The production reader is asynchronous, so each lane's selection resumes in a later step than it began in.
    readLiveState: async () => undefined,
    isOpenPr: () => undefined,
    log: (step: string, extra?: Record<string, unknown>) => steps.push({ step, extra }),
    runOne: (id: string) => {
      started.push(id);
      return new Promise<RunResult>((resolve) => release.set(id, resolve)).then((r) => { merged.add(id); return r; });
    },
    sleep: (ms: number) => new Promise<void>((resolve) => sleepers.push(() => { clock.ms += ms; resolve(); })),
    now: () => new Date(clock.ms),
    checkFreshness: () => ({ stale: false }),
    pendingKicks: () => (kick !== undefined && started.length === FIRST.length ? [{ taskId: kick, origin: "cli" }] : []),
    checkStop: () => (stop ? "operator stop" : undefined),
    laneGovernor: { mode: () => "enforce", read: () => READING, cpuCount: () => 8 } as LaneGovernorPorts,
  } as unknown as DaemonDeps, { laneCount: 4, pollIntervalMs: 1000 });
  const poll = async (): Promise<void> => { for (const wake of sleepers.splice(0)) wake(); await settle(); };
  await settle();
  assert.deepEqual(started, FIRST, "the first phase fills every lane");
  const from = steps.length;
  for (const id of ["B", "C", "D"]) release.get(id)!(ok(id));
  await settle();
  const refused = steps.slice(from).filter((l) => l.step === "dispatch.lane_refill_held").map((l) => l.extra!.reason);
  const startedTogether = started.slice(FIRST.length);
  const end = async (): Promise<void> => {
    stop = true;
    for (let i = 0; i < 20; i++) { for (const [id, done] of release) done(ok(id)); await poll(); }
    await run;
  };
  return { startedTogether, refused, end };
}

test("W1-T20460: three lanes freed in one tick start three different tasks", async () => {
  const h = await threeLanesFreedTogether({ E: "src/E.ts", F: "src/F.ts", G: "src/G.ts" });
  await h.end();
  assert.deepEqual(h.refused.filter((r) => r === "already dispatched this phase"), [], "no lane picks a task another lane took");
  assert.deepEqual([...h.startedTogether].sort(), ["E", "F", "G"]);
});

test("W1-T20460: lanes freed in one tick never pick two tasks that edit one file", async () => {
  const h = await threeLanesFreedTogether({ E: "src/shared.ts", F: "src/shared.ts", G: "src/G.ts" });
  await h.end();
  assert.deepEqual([...h.startedTogether].sort(), ["E", "G"], "F waits for E, and G takes the next lane");
  assert.deepEqual(h.refused.filter((r) => r === "file overlap at start" || r === "already dispatched this phase"), []);
});

test("W1-T20460: a lane with no task left to pick is still told so", async () => {
  const h = await threeLanesFreedTogether({ E: "src/E.ts" });
  await h.end();
  assert.deepEqual(h.startedTogether, ["E"], "one task starts once");
  assert.ok(h.refused.length >= 1 && h.refused.every((r) => r === "no disjoint runnable task within the lane budget"), JSON.stringify(h.refused));
});

test("W1-T20460: one kicked task is started by one lane, and the other lanes take other work", async () => {
  const h = await threeLanesFreedTogether({ E: "src/E.ts", F: "src/F.ts", G: "src/G.ts" }, "G");
  await h.end();
  assert.deepEqual(h.refused.filter((r) => r === "already dispatched this phase"), []);
  assert.equal(h.startedTogether[0], "G", "the kicked task goes first");
  assert.deepEqual([...h.startedTogether].sort(), ["E", "F", "G"]);
});
