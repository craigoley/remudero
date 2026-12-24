import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import {
  DEFERRAL_RETRY_MS, startGardenOffLoop, type GardenPassOutcome, type RegisteredGardenName,
} from "#src/lib/garden-registry.js";

// OBSERVED 2026-12-24: in three of four daemon starts every garden's first ask was refused behind the restarting reviews.
// The minute-paced gardens asked again at once. The hourly ones waited an hour, and the next restart often came first:
// the flow garden went 19 hours without a turn while 35 other garden passes were admitted.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.UTC(2026, 11, 24, 12, 5);
const REFUSED: GardenPassOutcome = { kind: "deferred", reason: "admission-rank" };

function loop(t: TestContext, name: RegisteredGardenName, outcomes: GardenPassOutcome[]) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: NOW });
  const asks: number[] = [];
  const garden = startGardenOffLoop(name, MINUTE, {
    clock: clockFromMillisFn(() => Date.now()), log: () => undefined,
    spawnPass: async (_name, _args, signal) => {
      asks.push((Date.now() - NOW) / MINUTE);
      const outcome = outcomes.shift() ?? 0;
      if (typeof outcome === "number") signal.admitted?.();
      return outcome;
    },
  });
  t.after(() => garden.stop());
  const minutes = async (count: number) => {
    await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < count; i++) {
      t.mock.timers.tick(MINUTE);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { asks, minutes };
}

const RETRY = DEFERRAL_RETRY_MS / MINUTE;

test("W1-T18671 criterion 1: an hourly gardener refused at its first ask asks again after the retry delay", async (t) => {
  for (const name of ["flow", "fix-lane", "papercuts"] as const) {
    await t.test(name, async (st) => {
      const { asks, minutes } = loop(st, name, [REFUSED, REFUSED, 0]);
      await minutes(HOUR / MINUTE - 1);
      assert.deepEqual(asks, [0, RETRY, 2 * RETRY], "each refusal is asked again, and the pass that ran is not");
    });
  }
});

test("W1-T18671 criterion 2: a refused ask does not count as a run against a gardener's minimum gap", async (t) => {
  for (const name of ["efficiency", "issue-revalidation", "flow-remedy"] as const) {
    await t.test(name, async (st) => {
      const { asks, minutes } = loop(st, name, [REFUSED, 0]);
      await minutes(RETRY + 20);
      assert.deepEqual(asks, [0, RETRY], "the re-ask runs, and its run then holds the full gap");
    });
  }
});

test("W1-T18671 criterion 3: a gardener whose pass ran, or failed, waits for its own next check", async (t) => {
  for (const [name, exit] of [["flow", 0], ["flow", 1], ["efficiency", 0], ["efficiency", 1]] as const) {
    await t.test(`${name} exit ${exit}`, async (st) => {
      const { asks, minutes } = loop(st, name, [exit]);
      await minutes(HOUR / MINUTE - 1);
      assert.deepEqual(asks, [0]);
    });
  }
});

test("W1-T18671 criterion 4: a gardener that already asks every minute gains no extra ask from a refusal", async (t) => {
  const { asks, minutes } = loop(t, "plan", [REFUSED, REFUSED, REFUSED, REFUSED, REFUSED, REFUSED, REFUSED]);
  await minutes(6);
  assert.deepEqual(asks, [0, 1, 2, 3, 4, 5, 6]);
});
