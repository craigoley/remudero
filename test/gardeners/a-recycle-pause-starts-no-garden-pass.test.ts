import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { isRecyclePauseDetail, pauseDetail, pauseFilePath, requestPause } from "#src/lib/fleet-control.js";
import {
  createGardenFlightRegistry, gardenAndJudgeUnits, GARDEN_PASS_STEP, GARDEN_RECYCLE_PAUSE_STEP, RECYCLE_PAUSE_RETRY_MS,
  startGardenOffLoop, type GardenOffLoopWiring, type GardenPassOutcome, type GardenPassSpawn,
} from "#src/lib/garden-registry.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

// OBSERVED 2026-12-11 and again 2026-12-12: deploy/recycle-container.sh's PAUSE waited on garden children that had
// started after it (plan, papercuts, inbox and redesign at 03:17-03:23Z under a 03:16Z PAUSE), and no review was
// admitted for 50 minutes. W1-T16662: a recycle PAUSE starts no garden pass; a pass already running settles as before.

const HOUR = 60 * 60 * 1000;
const RECYCLE = "container recycle (deploy/recycle-container.sh)";
const settle = () => new Promise((resolve) => setImmediate(resolve));

type Row = { step: string; extra: Record<string, unknown> };

function daemonRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}recycle-garden-`));
  mkdirSync(join(root, "state"), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** The read the daemon wires: the pause file's own detail, judged by fleet-control. */
const recycleRead = (root: string) => () => isRecyclePauseDetail(pauseDetail(root));

function harness(t: TestContext, wiring: Partial<GardenOffLoopWiring> = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.UTC(2026, 11, 12, 3, 16) });
  const rows: Row[] = [];
  const spawned: string[] = [];
  const spawnPass: GardenPassSpawn = async (name) => (spawned.push(name), 0);
  const garden = startGardenOffLoop("plan", HOUR, {
    spawnPass, log: (step, extra = {}) => void rows.push({ step, extra }), clock: clockFromMillisFn(() => Date.now()), ...wiring,
  });
  t.after(() => garden.stop());
  const recycleRows = (outcome: string) => rows.filter((r) => r.step === GARDEN_RECYCLE_PAUSE_STEP && r.extra.outcome === outcome);
  return { rows, spawned, recycleRows };
}

test("W1-T16662 criterion 1: a container-recycle PAUSE spawns no due pass, records one deferral, and the pass starts on the first tick after it lifts", async (t) => {
  const dueProbes: Array<[string, Partial<GardenOffLoopWiring>]> = [
    ["no due probe", {}],
    ["a due probe that answers late", { due: async () => true }],
    ["a due probe that fails late", { due: async () => { throw new Error("probe unreadable"); } }],
  ];
  for (const [label, due] of dueProbes) {
    await t.test(label, async (st) => {
      const root = daemonRoot(st);
      requestPause(root, RECYCLE);
      assert.equal(recycleRead(root)(), true, "the daemon's read reports the recycle's own PAUSE");
      const { spawned, recycleRows } = harness(st, { ...due, recyclePaused: recycleRead(root) });
      await settle();
      assert.deepEqual(spawned, [], "a due pass under the recycle PAUSE spawns no child");
      for (let i = 0; i < 5; i++) {
        st.mock.timers.tick(RECYCLE_PAUSE_RETRY_MS);
        await settle();
      }
      assert.deepEqual(spawned, [], "every re-ask while the PAUSE holds spawns nothing");
      const deferred = recycleRows("deferred");
      assert.equal(deferred.length, 1, "one deferral row per PAUSE, not one per tick");
      assert.deepEqual(deferred[0]!.extra, { name: "plan", outcome: "deferred", reason: "recycle-pause" });

      rmSync(pauseFilePath(root));
      st.mock.timers.tick(RECYCLE_PAUSE_RETRY_MS);
      await settle();
      assert.deepEqual(spawned, ["plan"], "the first re-ask after the PAUSE lifts spawns the pass, well before the hourly tick");
    });
  }
});

test("W1-T16662 criterion 2: a running pass settles under the PAUSE, an operator PAUSE and a failing read schedule as before", async (t) => {
  await t.test("a pass already running when the recycle PAUSE engages runs to its settle and stays in the census", async (st) => {
    const root = daemonRoot(st);
    const flight = createGardenFlightRegistry();
    let finish: (outcome: GardenPassOutcome) => void = () => {};
    const signals: Array<{ readonly stopped: boolean }> = [];
    const spawned: string[] = [];
    st.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.UTC(2026, 11, 12, 3, 0) });
    const rows: Row[] = [];
    const garden = startGardenOffLoop("plan", HOUR, {
      flight, recyclePaused: recycleRead(root), clock: clockFromMillisFn(() => Date.now()),
      log: (step, extra = {}) => void rows.push({ step, extra }),
      spawnPass: (name, _args, signal) => {
        spawned.push(name);
        signals.push(signal);
        return new Promise<GardenPassOutcome>((resolve) => { finish = resolve; });
      },
    });
    st.after(() => garden.stop());
    await settle();
    assert.deepEqual(spawned, ["plan"], "no PAUSE yet: the pass starts");

    requestPause(root, RECYCLE);
    st.mock.timers.tick(HOUR);
    await settle();
    assert.equal(signals[0]!.stopped, false, "the PAUSE never stops a running pass");
    assert.deepEqual(gardenAndJudgeUnits(flight, undefined, Date.now()).map((u) => u.name), ["plan"],
      "the running pass stays in the paused daemon's census");

    finish(0);
    await settle();
    assert.equal(rows.filter((r) => r.step === GARDEN_PASS_STEP && r.extra.exit === 0).length, 1, "the pass settles as before");
    assert.deepEqual(gardenAndJudgeUnits(flight, undefined, Date.now()), [], "a settled pass leaves the census");

    st.mock.timers.tick(HOUR);
    await settle();
    assert.deepEqual(spawned, ["plan"], "the next due pass waits for the PAUSE to lift");
  });

  await t.test("an operator PAUSE is not a recycle PAUSE: gardens schedule as today", async (st) => {
    const root = daemonRoot(st);
    requestPause(root, "investigating deploy/recycle-container.sh");
    assert.equal(recycleRead(root)(), false, "an operator hold that names the script is still an operator hold");
    const { spawned, recycleRows } = harness(st, { recyclePaused: recycleRead(root) });
    await settle();
    assert.deepEqual(spawned, ["plan"]);
    assert.equal(recycleRows("deferred").length, 0);
  });

  await t.test("a pause read that throws schedules gardens as today and is ledgered once per streak", async (st) => {
    const { spawned, recycleRows } = harness(st, { recyclePaused: () => { throw new Error("EACCES: state/PAUSE"); } });
    await settle();
    assert.deepEqual(spawned, ["plan"], "an unreadable pause is not a PAUSE");
    st.mock.timers.tick(HOUR);
    await settle();
    assert.deepEqual(spawned, ["plan", "plan"], "every later due pass starts too");
    const failed = recycleRows("read-failed");
    assert.equal(failed.length, 1, "one row for the streak, not one per tick");
    assert.deepEqual(failed[0]!.extra, { name: "plan", outcome: "read-failed", error: "EACCES: state/PAUSE" });
  });
});
