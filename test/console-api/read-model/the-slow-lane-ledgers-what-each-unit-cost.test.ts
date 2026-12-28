import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { clockFromDateFn } from "#src/lib/clock.js";
import { runSlowLaneWorker, SLOW_LANE_UNITS_ROW_MS, threadSlowLane, type SlowLaneMessage } from "#src/lib/read-model-slow-lane.js";
import { makeTempDir } from "#src/lib/tmp.js";

type UnitReport = Omit<Extract<SlowLaneMessage, { type: "unit" }>, "type">;

const START = 1_000_000;
const creditEdge = { unit: "credit-edge", ok: true, ms: 7, heapBeforeBytes: 100, heapUsedBytes: 150 };

async function until(done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 1_000 && !done(); attempt++) await sleep(5);
  assert.ok(done(), "timed out waiting for the worker");
}

function fakeLane(t: TestContext) {
  const dir = makeTempDir("slow-lane-cost");
  const modulePath = join(dir, "lane.mjs");
  writeFileSync(modulePath, `
    import { parentPort } from "node:worker_threads";
    parentPort.on("message", ({ type, modes }) => {
      if (type !== "views") return;
      if (modes.exit) process.exit(3);
      if (!modes.batch) return;
      const { id, reports } = JSON.parse(modes.batch);
      for (const report of reports) parentPort.postMessage({ type: "unit", ...report });
      parentPort.postMessage({ type: "log", step: "fixture.batch_processed", extra: { id } });
    });
  `);
  let now = START;
  let id = 0;
  const logs: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const lane = threadSlowLane({
    config: {}, workerUrl: pathToFileURL(modulePath),
    clock: clockFromDateFn(() => new Date(now)),
    log: (step, extra) => logs.push({ step, extra }),
  });
  t.after(() => {
    lane.close();
    rmSync(dir, { recursive: true, force: true });
  });
  lane.lease(true);
  return {
    rows: () => logs.filter(({ step }) => step === "read_model.slow_unit_costs").map(({ extra }) => extra),
    async report(at: number, ...reports: UnitReport[]) {
      now = at;
      const batchId = ++id;
      lane.views({ batch: JSON.stringify({ id: batchId, reports }) });
      await until(() => logs.some(({ step, extra }) => step === "fixture.batch_processed" && extra.id === batchId));
    },
    async exit(at: number) {
      now = at;
      lane.views({ exit: "true" });
      await until(() => logs.some(({ step }) => step === "read_model.slow_lane_exited"));
    },
  };
}

test("W1-T10292: the slow lane's unit messages are tallied into a windowed cost row", async (t) => {
  const lane = fakeLane(t);
  const end = START + SLOW_LANE_UNITS_ROW_MS;
  await lane.report(end - 1, creditEdge,
    { ...creditEdge, unit: "inbox:other", instance: "other", ms: 11 },
    { ...creditEdge, unit: "inbox:other", instance: "other", ok: false, ms: 4 },
  );
  assert.deepEqual(lane.rows(), []);
  await lane.report(end, { ...creditEdge, ok: false, ms: 15 });
  assert.deepEqual(lane.rows(), [
    { window: [START, end], unit: "credit-edge", runs: 2, failed: 1, ms: 22, maxMs: 15, maxHeapGrowthBytes: 50 },
    { window: [START, end], unit: "inbox:other", instance: "other", runs: 2, failed: 1, ms: 15, maxMs: 11, maxHeapGrowthBytes: 50 },
  ]);
  await lane.report(end + SLOW_LANE_UNITS_ROW_MS, creditEdge);
  assert.deepEqual(lane.rows().slice(2), [
    { window: [end, end + SLOW_LANE_UNITS_ROW_MS], unit: "credit-edge", runs: 1, failed: 0, ms: 7, maxMs: 7, maxHeapGrowthBytes: 50 },
  ]);
});

test("W1-T10292: the cost row names the heap growth each unit caused", async (t) => {
  const lane = fakeLane(t);
  const end = START + SLOW_LANE_UNITS_ROW_MS;
  await lane.report(end - 1,
    { ...creditEdge, heapBeforeBytes: 100, heapUsedBytes: 500 },
    { ...creditEdge, heapBeforeBytes: 1_000, heapUsedBytes: 1_300 },
    { ...creditEdge, unit: "inbox", heapBeforeBytes: 1_300, heapUsedBytes: 700 },
  );
  await lane.report(end, { ...creditEdge, heapBeforeBytes: 700, heapUsedBytes: 600 });
  assert.deepEqual(lane.rows().map(({ unit, maxHeapGrowthBytes }) => ({ unit, maxHeapGrowthBytes })), [
    { unit: "credit-edge", maxHeapGrowthBytes: 400 },
    { unit: "inbox", maxHeapGrowthBytes: 0 },
  ]);
});

test("W1-T10292: a slow lane thread that dies flushes its unit tally", async (t) => {
  const lane = fakeLane(t);
  await lane.report(START + 5_000, creditEdge);
  assert.deepEqual(lane.rows(), []);
  await lane.exit(START + 9_000);
  assert.deepEqual(lane.rows(), [
    { window: [START, START + 9_000], unit: "credit-edge", runs: 1, failed: 0, ms: 7, maxMs: 7, maxHeapGrowthBytes: 50 },
  ]);
});

test("the slow lane worker reports its own heap samples and the inbox unit's instance", async (t) => {
  const dir = makeTempDir("slow-lane-cost-producer");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let receive: Parameters<Parameters<typeof runSlowLaneWorker>[0]["on"]>[1] | undefined;
  const reports: UnitReport[] = [];
  const worker = runSlowLaneWorker({
    on: (_event, handler) => { receive = handler; },
    postMessage(value) {
      const message = value as SlowLaneMessage;
      if (message.type === "unit") reports.push(message);
    },
  }, {
    instanceInboxes: [{
      instance: "other", root: dir, planPath: join(dir, "plan.md"), ledgerPath: join(dir, "ledger.ndjson"),
      inboxRoot: dir, repository: "org/repo",
    }],
  }, { schedule: () => () => {} });
  t.after(() => worker.stop());
  receive?.({ type: "lease", held: true, instances: ["other"] });
  await until(() => reports.length === 1);
  const { unit, instance, ok, heapBeforeBytes, heapUsedBytes } = reports[0]!;
  assert.deepEqual({ unit, instance, ok }, { unit: "inbox:other", instance: "other", ok: true });
  for (const bytes of [heapBeforeBytes, heapUsedBytes]) assert.ok(Number.isSafeInteger(bytes) && bytes > 0);
});
