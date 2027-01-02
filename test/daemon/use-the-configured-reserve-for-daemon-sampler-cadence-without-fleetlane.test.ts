import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runDaemon } from "#src/lib/daemon.js";
import type { UsageSnapshot } from "#src/lib/headroom.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// W1-T20746: the governor-off sampler bounds its next read by the operator's provider reserve. A daemon
// without `fleetLane` used a hardcoded 5 instead of the configured value.

const MINUTE = 60_000;
const START = Date.UTC(2026, 10, 20, 12);
const RESET = new Date(START + 24 * 60 * MINUTE).toISOString();
const WEEKLY = [80, 90, 95];

/** Run a daemon with no fleetLane under a HOME whose config sets `reservePercent`; return the read minutes. */
async function readMinutes(t: TestContext, reservePercent: number | undefined): Promise<number[]> {
  const { dir: home } = ownedFixtureDir(t, "sampler-reserve-home");
  const root = join(home, "Remudero");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  mkdirSync(root, { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({
    claudeBin: "/bin/true", root, ...(reservePercent === undefined ? {} : { workerProviders: { reservePercent } }),
  }));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
  });
  let nowMs = START;
  const reads: number[] = [];
  await runDaemon({ tasks: [], byId: new Map() }, {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => true,
    runOne: async () => { throw new Error("nothing is runnable"); },
    now: () => new Date(nowMs),
    checkStop: () => nowMs >= START + 11 * MINUTE ? "test done" : undefined,
    sleep: async () => { nowMs += MINUTE; },
    readUsage: (): UsageSnapshot => {
      const percentUsed = WEEKLY[Math.min(reads.length, WEEKLY.length - 1)]!;
      reads.push((nowMs - START) / MINUTE);
      return {
        billingMode: "subscription",
        session: { percentUsed: 1, resetsAt: RESET },
        weekly: [{ label: "all models", percentUsed, resetsAt: RESET }],
      };
    },
    log: () => {},
  }, { headroomEnabled: false });
  return reads;
}

test("W1-T20746 criterion 1: a daemon without fleetLane uses the configured reserve for sampler cadence", async t => {
  // Reserve 20 puts the ceiling at 80, so the 90% reading is already past it: the bound stays at the fallback.
  assert.deepEqual(await readMinutes(t, 20), [0, 5, 10]);
  // The default reserve of 5 leaves 5 points of distance at 2 points a minute: the next read comes at minute 8.
  assert.deepEqual(await readMinutes(t, undefined), [0, 5, 8]);
});
