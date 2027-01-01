import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { test, type TestContext } from "node:test";

import { runDaemon, type DaemonFreshness } from "#src/lib/daemon.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const [sibling, finishing, refill, grow] = ["W1-T11", "W1-T12", "W1-T13", "W1-T14"] as const;
const plan = loadPlanFromYaml([sibling, finishing, refill, grow].map(id =>
  `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  status: queued\n  files: [src/${id}.ts]\n`,
).join(""), "refill fixture");
const refillBranch = `run-${refill}-1798768090430`;
const closedRows = `${refillBranch}\ttrue\n`;
const pollIntervalMs = 1000;
const fresh = { stale: false } as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function settle() {
  // The in-flight ticker yields before starting its dispatch step and while the step settles.
  for (let turn = 0; turn < 4; turn++) await nextTurn();
}

async function inGapRefillPick(t: TestContext) {
  const started: string[] = [];
  const workers = new Map<string, ReturnType<typeof deferred<RunResult>>>();
  const merged = new Set<string>();
  const isMerged = (id: string) => merged.has(id);
  const sleepers: Array<() => void> = [];
  const closedRead = deferred<string>();
  const tickFreshness = deferred<DaemonFreshness>();
  const rows: Array<{ step: string; fields: Record<string, unknown> }> = [];
  let closedReads = 0;
  let selections = 0;
  let fits = 2;
  let now = Date.UTC(2026, 11, 31);
  let stopping = false;
  let holdTick = false;
  let tickWaiting = false;

  function finish(id: string) {
    merged.add(id);
    workers.get(id)!.resolve({ taskId: id, runId: id, merged: true, verdict: "merged", costUsd: 0 });
    workers.delete(id);
  }

  const run = runDaemon(plan, {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(now),
    sleep: (ms) => stopping ? Promise.resolve() : new Promise<void>(resolve => sleepers.push(() => {
      now += ms;
      resolve();
    })),
    checkStop: () => stopping ? "fixture finished" : undefined,
    checkFreshness: () => {
      if (!holdTick) return fresh;
      tickWaiting = true;
      return tickFreshness.promise;
    },
    refreshMerged: () => isMerged,
    refreshMergedAsync: async () => isMerged,
    refreshMergedForRefill: async () => {
      selections++;
      return isMerged;
    },
    readPushedRunBranches: () => `${"a".repeat(40)}\trefs/heads/${refillBranch}\n`,
    readClosedRunBranchPrs: () => ++closedReads === 2 ? closedRead.promise : Promise.resolve(closedRows),
    buildDispatchValueContext: () => {
      // Selection runs synchronously from this probe through reserving its pick. Resolving
      // freshness here queues the real tick's grow decision ahead of the refill's conclude.
      if (tickWaiting) {
        holdTick = false;
        tickFreshness.resolve(fresh);
      }
      return undefined;
    },
    laneGovernor: {
      mode: () => "enforce",
      cpuCount: () => 8,
      read: () => ({
        containerBaseMib: null, containerOnsetMib: null, containerArmCounts: false, containerBasis: "unbounded",
        hostBaseAvailableMib: 2048 + 1400 * (fits - workers.size) + 700,
        hostReserveMib: 2048, perLaneMib: 1400, containerPressed: false, highEvents: 0,
      }),
    },
    log: (step, fields = {}) => { rows.push({ step, fields }); },
    runOne: (id) => {
      started.push(id);
      const worker = deferred<RunResult>();
      workers.set(id, worker);
      return worker.promise;
    },
  }, { laneCount: 3, pollIntervalMs });
  const wake = () => { for (const done of sleepers.splice(0)) done(); };
  const logFields = (step: string) => rows.filter(row => row.step === step).map(row => row.fields);
  t.after(async () => {
    stopping = true;
    closedRead.resolve("");
    tickFreshness.resolve(fresh);
    for (const id of workers.keys()) finish(id);
    wake();
    await run;
  });

  await settle();
  assert.deepEqual(started, [sibling, finishing]);
  assert.equal(closedReads, 1, "the initial dispatch already read the closed PR");
  finish(finishing);
  await settle();
  assert.equal(closedReads, 2, "the refill reached the deferred closed-PR read");
  assert.deepEqual(started, [sibling, finishing], "the refill is still waiting for its read");

  holdTick = true;
  wake();
  await settle();
  assert.ok(tickWaiting, "the first dispatch tick reached its deferred freshness read");
  closedRead.resolve(closedRows);
  await settle();

  return {
    started, logFields,
    selections: () => selections,
    async nextTick() {
      fits = 3;
      wake();
      await settle();
    },
  };
}

test("W1-T20497 criterion 1: a grow declined under an in-gap refill pick is offered on the next dispatch tick", async (t) => {
  const h = await inGapRefillPick(t);
  assert.equal(h.selections(), 1, "only the refill selected on the first tick");
  assert.deepEqual(h.started, [sibling, finishing, refill]);
  assert.deepEqual(h.logFields("dispatch.lane_grow"), []);
  await h.nextTick();
  assert.deepEqual(h.logFields("dispatch.lane_grow"), [{ lane: 2, target: 3, in_flight: 2, task: grow }]);
  assert.deepEqual(h.started, [sibling, finishing, refill, grow]);
});

test("W1-T20497 criterion 3: a grow is declined while occupied lanes plus refill picks fill the target", async (t) => {
  const h = await inGapRefillPick(t);
  assert.deepEqual(h.logFields("dispatch.lane_target").map(row => [row.target, row.in_flight]), [[2, 0], [2, 1]],
    "the tick reads a target of two before the refill takes its lane");
  assert.equal(h.selections(), 1, "the refill pick takes the spare slot before grow starts a selection");
  assert.deepEqual(h.logFields("dispatch.lane_refilled"), [{ lane: 1, finished_task: finishing, next_task: refill }]);
  assert.deepEqual(h.logFields("dispatch.lane_grow"), []);
});
