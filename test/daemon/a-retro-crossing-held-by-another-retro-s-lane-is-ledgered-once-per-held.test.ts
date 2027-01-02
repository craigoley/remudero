import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import { runDaemon } from "#src/lib/daemon.js";
import { acquireDrainLock } from "#src/lib/drain-lock.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { serializeRetroDispatch } from "#src/lib/retro.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const HELD = "daemon.retro_trigger.held";
const CROSSING = ["held", "held", "held", "free", "free", "free"] as const;

async function replayLaneTicks(ticks: readonly ("held" | "idle" | "free")[]) {
  const stateDir = mkdtempSync(join(tmpdir(), "rmd-retro-held-episode-"));
  const lockPath = join(stateDir, "retro.lock");
  let holder = acquireDrainLock(lockPath);
  const holderInfo = holder.info;
  const rows: { step: string; fields: Record<string, unknown>; tick: number }[] = [];
  const launchTicks: number[] = [];
  let tick = 0;
  let polls = 0;
  let laneFree = false;
  try {
    await runDaemon(loadPlanFromYaml("[]", "held retro crossing"), {
      ...hostIndependentDaemonDeps(),
      plainBackfill: { stateDir, readProposals: () => [] },
      refreshMerged: () => () => false,
      runOne: async () => assert.fail("the plan is empty"),
      sleep: async () => void (await nextTurn()),
      checkStop: () => tick >= ticks.length || ++polls > 20 ? "fixture finished" : undefined,
      checkRetroTrigger: () => {
        const state = ticks[tick++];
        if (state === "free") {
          holder.release();
          laneFree = true;
        } else if (laneFree) {
          holder = acquireDrainLock(lockPath);
          laneFree = false;
        }
        return { fire: state !== "idle", reason: "merges", mergesSinceMarker: 28, daysSinceMarker: 1 };
      },
      runRetroTrigger: async () => {
        const launchTick = tick;
        const result = await serializeRetroDispatch(lockPath, async () => {});
        assert.equal(result.kind, "completed", "a fired retro must acquire the real lane");
        launchTicks.push(launchTick);
      },
      log: (step, fields = {}) => rows.push({ step, fields, tick }),
    }, { pollIntervalMs: 1 });
    assert.equal(tick, ticks.length, "every scheduled tick ran");
    return { rows, launchTicks, holderInfo };
  } finally {
    holder.release();
    rmSync(stateDir, { recursive: true, force: true });
  }
}

test("W1-T20815 criterion 1: three ticks under one held lane ledger one daemon.retro_trigger.held row", async () => {
  const { rows, launchTicks } = await replayLaneTicks(CROSSING);
  assert.deepEqual(rows.filter((row) => row.step === HELD).map((row) => row.tick), [1]);
  assert.deepEqual(launchTicks, [4], "no retro ran during the three held ticks");
});

test("W1-T20815 criterion 2: the held crossing fires once on the first tick the lane is free", async () => {
  const { rows, launchTicks } = await replayLaneTicks(CROSSING);
  assert.deepEqual(rows.filter((row) => row.step === HELD || row.step === "retro_triggered")
    .map((row) => ({ step: row.step, tick: row.tick })), [
    { step: HELD, tick: 1 },
    { step: "retro_triggered", tick: 4 },
  ]);
  assert.deepEqual(launchTicks, [4]);
});

test("W1-T20815 criterion 3: the held row names the holder pid and host", async () => {
  const { rows, holderInfo } = await replayLaneTicks(CROSSING);
  assert.deepEqual(rows.filter((row) => row.step === HELD).map((row) => row.fields), [{
    reason: "another retro holds the lane",
    holder_pid: holderInfo.pid,
    holder_host: holderInfo.host,
  }]);
});

test("a non-firing decision ends the held episode while the same holder stays", async () => {
  const { rows, launchTicks } = await replayLaneTicks(["held", "held", "idle", "held", "held", "free", "free"]);
  assert.deepEqual(rows.filter((row) => row.step === HELD).map((row) => row.tick), [1, 4]);
  assert.deepEqual(launchTicks, [6]);
});

test("a free lane ends the held episode before the same holder takes it again", async () => {
  const { rows, launchTicks } = await replayLaneTicks(["held", "held", "free", "held", "held", "free"]);
  assert.deepEqual(rows.filter((row) => row.step === HELD).map((row) => row.tick), [1, 4]);
  assert.deepEqual(rows.filter((row) => row.step === "retro_triggered").map((row) => row.tick), [3]);
  assert.deepEqual(launchTicks, [3]);
});
