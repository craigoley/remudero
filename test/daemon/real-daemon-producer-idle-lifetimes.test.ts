import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { runDaemon, runLanePool, type DaemonDeps } from "#src/lib/daemon.js";
import { createFixtureIdleSignal, withFixtureIdleSignal } from "#src/lib/fixture-idle-signal.js";
import { startReadPlane } from "#src/lib/read-plane.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const workerUrl = new URL(`data:text/javascript,${encodeURIComponent(`
  import { parentPort } from 'node:worker_threads';
  parentPort.on('message', ({ generation, input }) => {
    parentPort.postMessage({ kind: 'log', step: 'started' });
    Atomics.wait(new Int32Array(input.buffer), 0, 0);
    parentPort.postMessage(input.fallback ? { generation, error: 'worker refused' } : { generation, facts: true });
  });
`)}`);

test("W1-T19510 criterion 1: real daemon producer lifetimes hold and release the idle signal", { timeout: 10000 }, async (t) => {
  for (const fallback of [false, true]) await t.test(fallback ? "worker error and inline fallback" : "worker answer", async () => {
    const started = deferred<void>();
    const inline = deferred<boolean>();
    const fallbackStarted = deferred<void>();
    const buffer = new SharedArrayBuffer(4);
    const plane = startReadPlane<{ buffer: SharedArrayBuffer; fallback: boolean }, boolean>({
      workerUrl, workerInput: {},
      inline: () => { fallbackStarted.resolve(); return inline.promise; },
      log: step => { if (step === 'started') started.resolve(); },
    });
    const ids = ['A', 'B', 'C'];
    const tasks = ids.map(id => ({ id, title: id, repo: 'remudero', type: 'implement', verify: 'auto', risk: 'low',
      priority: 1, status: 'queued', attempts: 0, origin: 'architect', depends_on: [], files: [`src/${id}.ts`], acceptance: [] }));
    const plan = { tasks, byId: new Map(tasks.map(task => [task.id, task])) } as Parameters<typeof runDaemon>[0];
    const workers = new Map(ids.map(id => [id, deferred<RunResult>()]));
    const launched = new Set<string>();
    const merged = new Set<string>();
    const isMerged = (id: string) => merged.has(id);
    let stop: string | undefined;
    const run = runDaemon(plan, {
      ...hostIndependentDaemonDeps(),
      refreshMerged: () => isMerged,
      refreshMergedAsync: async () => isMerged,
      refreshMergedForRefill: async () => { await plane.read({ buffer, fallback }); return isMerged; },
      runOne: (id: string) => { launched.add(id); return workers.get(id)!.promise; },
      checkFreshness: () => ({ stale: false }), checkStop: () => stop,
      sleep: () => new Promise(resolve => setTimeout(resolve, 5)), log: () => {},
    } as unknown as DaemonDeps, { laneCount: 2, max: 3, pollIntervalMs: 1000 });
    const idle = run.idle;
    assert.ok(idle);
    const finish = (id: string) => {
      merged.add(id);
      workers.get(id)!.resolve({ taskId: id, runId: id, merged: true, costUsd: 0, verdict: 'merged' } as RunResult);
    };
    try {
      for (let i = 0; i < 1000 && launched.size < 2; i++) await turn();
      assert.equal(launched.size, 2);
      finish('A');
      await started.promise;
      const held = idle.snapshot();
      assert.equal(held.idle, false);
      for (const kind of ['refill ', 'own-read ', 'transport ']) assert.ok(held.outstanding.some(item => item.startsWith(kind)), kind);
      let quiet = false;
      const waiting = idle.waitIdle(5000).then(() => { quiet = true; });
      await turn();
      assert.equal(quiet, false);
      Atomics.store(new Int32Array(buffer), 0, 1);
      Atomics.notify(new Int32Array(buffer), 0);
      if (fallback) {
        await fallbackStarted.promise;
        const duringFallback = idle.snapshot();
        assert.equal(duringFallback.idle, false);
        assert.ok(duringFallback.outstanding.some(item => item.includes('(fallback answered)')));
        assert.equal(duringFallback.outstanding.some(item => item.startsWith('transport ')), false);
        inline.resolve(true);
      }
      await waiting;
      assert.equal(idle.snapshot().idle, true);
    } finally {
      stop = 'test cleanup';
      Atomics.store(new Int32Array(buffer), 0, 1);
      Atomics.notify(new Int32Array(buffer), 0);
      inline.resolve(true);
      for (const id of ids) finish(id);
      await plane.stop();
      await run;
    }
    assert.equal(idle.snapshot().idle, true);
  });
});


test("refill faults release the signal without hiding their outcome", async () => {
  for (const synchronous of [false, true]) {
    const idle = createFixtureIdleSignal('pool');
    const sibling = deferred<void>();
    const error = new Error('refill unavailable');
    const decided = deferred<void>();
    const pool = withFixtureIdleSignal(idle, () => runLanePool(
      [{ id: 'first' }, { id: 'sibling' }],
      id => id === 'first' ? Promise.resolve() : sibling.promise,
      () => {
        assert.equal(idle.snapshot().idle, false);
        decided.resolve();
        if (synchronous) throw error;
        return Promise.reject(error);
      }, undefined, () => true,
    ));
    await decided.promise;
    await idle.waitIdle(1000);
    sibling.resolve();
    const outcome = await pool;
    assert.equal(outcome.fault?.reason, error);
    assert.equal(outcome.fault?.phase, 'refill');
    assert.equal(idle.snapshot().idle, true);
  }
});
