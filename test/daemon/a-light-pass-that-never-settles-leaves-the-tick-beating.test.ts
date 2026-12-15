import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Test-only ledger rows the harness writes beside the daemon's own, so the order of a pass's start and settle is visible. */
const PASS_STARTED = "test.light_pass.started";
const PASS_SETTLED = "test.light_pass.settled";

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
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    checkStop: () => stop ? "fixture cleanup" : undefined,
    sleep: () => {
      if (stop) return Promise.resolve();
      const sleep = deferred<void>();
      sleeps.push(sleep);
      return sleep.promise;
    },
    sweepLight: async () => {
      logs.push({ step: PASS_STARTED });
      await sweepLight();
      logs.push({ step: PASS_SETTLED });
    },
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

const heldInFlight = (row: { step: string; extra?: Record<string, unknown> }) =>
  row.step === "daemon.sweep_light.held" && row.extra?.reason === "pass_in_flight";

test("W1-T16908: the next tick starts a new light pass once the last one settled", async () => {
  {
    let passes = 0;
    const h = await harness(async () => { passes++; });
    try {
      await h.started;
      for (let i = 0; i < 4; i++) await h.tick();
      assert.ok(passes >= 2, `a settled light pass frees the next tick's (passes ${passes})`);
      assert.equal(h.logs.some((row) => row.step === "daemon.sweep_light.held" && row.extra?.reason === "pass_in_flight"), false);
    } finally {
      await h.cleanup();
    }
  }

  // The transition itself: a pass that is still running holds the ticks that find it (they beat on and start none),
  // and the first tick after it settles starts the next one. Before this change the tick awaited the pass inline,
  // so no tick ran while it was open and the trail read start, settled, start with no hold between.
  const gates: Array<ReturnType<typeof deferred<void>>> = [];
  let released = false;
  const gated = await harness(() => {
    if (released) return Promise.resolve();
    const gate = deferred<void>();
    gates.push(gate);
    return gate.promise;
  });
  try {
    await gated.started;
    for (let i = 0; i < 6; i++) await gated.tick();
    assert.equal(gates.length, 1, "a tick that finds the first pass still open starts no second one");
    assert.ok(gated.logs.some(heldInFlight), "a tick that found the first pass still open beat and held as pass_in_flight");
    gates[0]!.resolve();
    for (let i = 0; i < 6; i++) await gated.tick();
    assert.ok(gates.length >= 2, `the tick after the first pass settled started a new one (passes ${gates.length})`);
    const trail = gated.logs.flatMap((row) =>
      heldInFlight(row) ? ["held"] : row.step === PASS_STARTED ? ["start"] : row.step === PASS_SETTLED ? ["settled"] : []);
    const collapsed = trail.filter((mark, i) => mark !== trail[i - 1]);
    assert.deepEqual(collapsed.slice(0, 4), ["start", "held", "settled", "start"],
      `held while open, then a new pass on the tick after it settled (trail ${trail.join(",")})`);
  } finally {
    released = true;
    for (const gate of gates) gate.resolve();
    await gated.cleanup();
  }
});

test("W1-T16908: a light pass that never settles leaves the in-flight tick beating", async () => {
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
