import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A daemon with one lane held in flight, whose light pass is supplied by the test. */
async function harness(sweepLight: () => Promise<void>) {
  const [daemon, plan, tmp] = await Promise.all([
    import("#src/lib/daemon.js"),
    import("#src/lib/plan.js"),
    import("#src/lib/tmp.js"),
  ]);
  const root = mkdtempSync(join(tmpdir(), `${tmp.RMD_TMP_PREFIX}light-pass-hang-`));
  const path = join(root, "tasks.yaml");
  writeFileSync(path, "- id: A\n  title: A\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n" +
    "  status: queued\n  files: [src/A.ts]\n");
  const logs: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const sleeps: Array<ReturnType<typeof deferred<void>>> = [];
  const lane = deferred<void>();
  const started = deferred<void>();
  let stop = false;
  let complete = false;
  const run = daemon.runDaemon(plan.loadPlan(path), {
    refreshMerged: () => () => false,
    checkStop: () => stop ? "fixture cleanup" : undefined,
    sleep: () => {
      if (stop) return Promise.resolve();
      const sleep = deferred<void>();
      sleeps.push(sleep);
      return sleep.promise;
    },
    sweepLight,
    log: (step, extra) => logs.push({ step, extra }),
    runOne: async (id) => {
      started.resolve();
      await lane.promise;
      return { taskId: id, runId: id, merged: true, verdict: "merged", costUsd: 0 };
    },
  }, { freshnessMinLifetimeMs: 0, laneCount: 1, pollIntervalMs: 10, max: 1 });
  void run.then(() => { complete = true; });
  return {
    logs, started: started.promise,
    tick: async () => { await flush(); sleeps.shift()?.resolve(); await flush(); await flush(); },
    cleanup: async () => {
      stop = true;
      lane.resolve();
      for (let i = 0; i < 20 && !complete; i++) {
        for (const sleep of sleeps.splice(0)) sleep.resolve();
        await flush();
      }
      await run;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("W1-T16908: the next tick starts a new light pass once the last one settled", async () => {
  {
    let settledPasses = 0;
    const settled = await harness(async () => { settledPasses++; });
    try {
      await settled.started;
      for (let i = 0; i < 4; i++) await settled.tick();
      assert.ok(settledPasses >= 2, `a settled light pass frees the next tick's (passes ${settledPasses})`);
      assert.equal(settled.logs.some((row) => row.step === "daemon.sweep_light.held" && row.extra?.reason === "pass_in_flight"), false);
    } finally {
      await settled.cleanup();
    }
  }

  let passes = 0;
  const h = await harness(() => { passes++; return new Promise<void>(() => {}); });
  try {
    await h.started;
    for (let i = 0; i < 6; i++) await h.tick();
    const alive = h.logs.filter((row) => row.step === "daemon.alive" && row.extra?.phase === "dispatch").length;
    assert.ok(passes >= 1, "the tick started its light pass");
    assert.ok(alive >= 3, `the tick kept beating while its light pass hung (daemon.alive ${alive})`);
    assert.equal(passes, 1, "a tick that finds its light pass still running starts no second one");
    assert.ok(h.logs.some((row) => row.step === "daemon.sweep_light.held" && row.extra?.reason === "pass_in_flight"));
  } finally {
    await h.cleanup();
  }
});
