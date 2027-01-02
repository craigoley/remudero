import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runDaemon } from "#src/lib/daemon.js";
import type { UsageSnapshot } from "#src/lib/headroom.js";
import { clearClaudeCapacityCache, readClaudeProviderCapacity } from "#src/lib/worker.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const MINUTE = 60_000;
const START = Date.UTC(2026, 10, 20, 12);
const RESET = new Date(START + 24 * 60 * MINUTE).toISOString();

function capacityReader(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "capacity-reuse");
  const ledger = writeLedger([], { dir: join(root, "state") });
  t.after(clearClaudeCapacityCache);
  const config = { claudeBin: "/unused", root, workerProviders: { reservePercent: 10, capacityCacheMs: MINUTE } };
  let opens = 0;
  return {
    config,
    ledgerPath: ledger.path,
    opens: () => opens,
    read: (elapsed: number, weekly?: number, forceRefresh = false, reset = RESET, account = "account") =>
      readClaudeProviderCapacity(config, {
        now: () => START + elapsed,
        forceRefresh,
        accountLabel: () => account,
        openSession: () => {
          opens++;
          return {
            usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => weekly === undefined ? undefined : {
              subscription_type: "max",
              rate_limits_available: true,
              rate_limits: {
                five_hour: { utilization: 1, resets_at: RESET },
                seven_day: { utilization: weekly, resets_at: reset },
              },
            },
            return: async () => undefined,
          };
        },
      }),
    rows: () => readFileSync(ledger.path, "utf8").split("\n").filter(Boolean)
      .map(line => JSON.parse(line)).filter(row => row.step === "provider.capacity_reuse"),
  };
}

test("W1-T13975 criterion 1: the tightest window's observed burn sets routing expiry", async t => {
  const reader = capacityReader(t);
  await reader.read(0, 40);
  await reader.read(MINUTE, 50);
  const cached = await reader.read(5 * MINUTE - 1, 70);
  assert.equal(cached.windows[1]?.usedPercent, 50);
  assert.equal(reader.opens(), 2);
  const refreshed = await reader.read(5 * MINUTE, 70);
  assert.equal(refreshed.windows[1]?.usedPercent, 70);
  assert.equal(reader.opens(), 3);
});

test("the fitted burn rate uses the median of pairwise slopes", async t => {
  const reader = capacityReader(t);
  for (const [i, weekly] of [10, 20, 55, 40].entries()) await reader.read(i * MINUTE, weekly, true);
  assert.equal((await reader.read(8 * MINUTE - 1, 60)).windows[1]?.usedPercent, 40);
  assert.equal((await reader.read(8 * MINUTE, 60)).windows[1]?.usedPercent, 60);
});

async function daemonReads(weekly: readonly number[], headroomEnabled: boolean): Promise<number[]> {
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
      const percentUsed = weekly[Math.min(reads.length, weekly.length - 1)]!;
      reads.push((nowMs - START) / MINUTE);
      return {
        billingMode: "subscription",
        session: { percentUsed: 1, resetsAt: RESET },
        weekly: [{ label: "all models", percentUsed, resetsAt: RESET }],
      };
    },
    log: () => {},
  }, { headroomEnabled });
  return reads;
}

test("W1-T13975 criterion 2: governor-off telemetry extends a distant deadline and shortens a near one", async () => {
  assert.deepEqual(await daemonReads([10, 20], false), [0, 5]);
  assert.deepEqual(await daemonReads([80, 90, 95], false), [0, 5, 8]);
});

test("W1-T13975 criterion 3: cold, near, exhausted and unreadable readings have safe deadlines", async t => {
  const reader = capacityReader(t);
  await reader.read(0, 80);
  await reader.read(MINUTE - 1, 89);
  assert.equal(reader.opens(), 1, "a cold reading uses the configured fallback");
  await reader.read(MINUTE, 89);
  const atReserve = MINUTE + Math.ceil(MINUTE / 9);
  assert.equal((await reader.read(atReserve, 90)).windows[1]?.usedPercent, 90, "a near reading expires before the fallback");
  assert.equal((await reader.read(atReserve + MINUTE, 91)).windows[1]?.usedPercent, 91, "the reserve itself does not extend expiry");
  const unreadable = atReserve + MINUTE + 1;
  assert.equal((await reader.read(unreadable, undefined, true)).readable, false, "force refresh probes even immediately");
  assert.equal((await reader.read(unreadable + MINUTE - 1, 30)).readable, false);
  assert.equal((await reader.read(unreadable + MINUTE, 30)).readable, true);
  assert.deepEqual(await daemonReads([10, 20], true), Array.from({ length: 11 }, (_, i) => i));
});

test("W1-T13975 criterion 4: ledger rows record the bound and basis only when either changes", async t => {
  const reader = capacityReader(t);
  await reader.read(0, 40);
  await reader.read(1, 50);
  await reader.read(MINUTE, 50);
  reader.config.workerProviders.reservePercent = 45;
  await reader.read(MINUTE + 1, 80);
  await reader.read(MINUTE + 2, 80);
  assert.deepEqual(reader.rows().map(row => [row.outcome, row.basis, row.max_age_ms]), [
    ["refreshed", "capacityCacheMs", MINUTE],
    ["refreshed", "rate", 4 * MINUTE],
    ["reused", "distance", MINUTE / 2],
  ]);
});

test("the rate starts over when the reset window or the account changes", async t => {
  const reader = capacityReader(t);
  await reader.read(0, 20);
  const nextReset = new Date(Date.parse(RESET) + MINUTE).toISOString();
  await reader.read(MINUTE, 30, false, nextReset);
  await reader.read(2 * MINUTE, 40, false, nextReset, "another-account");
  await reader.read(3 * MINUTE, 50, false, nextReset, "another-account");
  assert.equal(reader.opens(), 4);
});

test("W1-T20755 criterion 1: a failed capacity reuse append reports once for the same bound", async t => {
  const reader = capacityReader(t);
  await reader.read(0, 40);
  unlinkSync(reader.ledgerPath);
  mkdirSync(reader.ledgerPath);
  const errors = t.mock.method(console, "error", () => {});
  reader.config.workerProviders.capacityCacheMs = MINUTE / 2;
  for (const elapsed of [1, 2, 3]) {
    assert.equal((await reader.read(elapsed, 50)).detail, "Claude refusal history unreadable");
  }
  assert.equal(errors.mock.callCount(), 1);
  assert.match(String(errors.mock.calls[0]?.arguments[0]), /Could not record Claude capacity reuse/);
  reader.config.workerProviders.capacityCacheMs = MINUTE / 4;
  await reader.read(4, 50);
  await reader.read(5, 50);
  assert.equal(errors.mock.callCount(), 2, "a changed bound gets one new attempt");
  rmdirSync(reader.ledgerPath);
  assert.equal((await reader.read(6, 50)).windows[1]?.usedPercent, 40);
  assert.equal(existsSync(reader.ledgerPath), false, "recovery alone does not retry the same bound");
  reader.config.workerProviders.capacityCacheMs = MINUTE / 8;
  await reader.read(7, 50);
  await reader.read(8, 50);
  assert.deepEqual(reader.rows().map(row => [row.outcome, row.basis, row.max_age_ms]), [
    ["reused", "capacityCacheMs", MINUTE / 8],
  ]);
  assert.equal(errors.mock.callCount(), 2);
  assert.equal(reader.opens(), 1, "ledger failures do not discard the capacity reading");
});

test("W1-T20755 criterion 2: successful capacity reuse logging remains once per changed bound", async t => {
  const reader = capacityReader(t);
  await reader.read(0, 30);
  await reader.read(1, 50);
  await reader.read(MINUTE, 60);
  await reader.read(MINUTE + 1, 80);
  reader.config.workerProviders.reservePercent = 20;
  await reader.read(MINUTE + 2, 80);
  await reader.read(MINUTE + 3, 80);
  assert.deepEqual(reader.rows().map(row => [row.outcome, row.basis, row.max_age_ms]), [
    ["refreshed", "capacityCacheMs", MINUTE],
    ["refreshed", "distance", MINUTE],
    ["reused", "distance", MINUTE * 20 / 30],
  ]);
});
