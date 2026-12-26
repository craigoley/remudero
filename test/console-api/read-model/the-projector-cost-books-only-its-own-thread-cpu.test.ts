import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { createReadModelTicker, readModelSwitchesPath, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import { closeReadModelFixture, readModelFixtureDir } from "#test/helpers/read-model-fixture.js";

const SPIN = `
const { parentPort, workerData } = require("node:worker_threads");
const flag = new Int32Array(workerData);
parentPort.postMessage("spinning");
while (Atomics.load(flag, 0) === 0) Math.sqrt(Math.random());
`;

test("W1-T17628 criterion 1: a sibling thread burning CPU during a tick is not booked to the projector", async t => {
  let now = Date.now();
  const clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  const stateDir = readModelFixtureDir(t, "projector-thread-cpu-state");
  const ledgerDir = readModelFixtureDir(t, "projector-thread-cpu-ledger");
  const rows: string[] = [];
  for (let i = 0; i < 40_000; i++) rows.push(JSON.stringify({ ts: new Date(now - 60_000 + i).toISOString(), step: "run.start", run_id: `thread-cpu-${i}` }));
  writeFileSync(join(ledgerDir, "ledger.ndjson"), `${rows.join("\n")}\n`);
  const messages: ReadModelWorkerMessage[] = [];
  const ticker = createReadModelTicker({
    stateDir, instances: [{ name: "core", ledgerDir }], clock, oracle: "off", views: [], projectorCostIntervalMs: 1,
    post: message => messages.push(message),
  });
  closeReadModelFixture(t, () => ticker.release());
  mkdirSync(join(stateDir, "read-model"), { recursive: true });
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ projector: "on", views: {} }));
  ticker.start();

  const flag = new SharedArrayBuffer(4);
  const spinner = new Worker(SPIN, { eval: true, workerData: flag });
  t.after(() => { Atomics.store(new Int32Array(flag), 0, 1); return spinner.terminate(); });
  await new Promise<void>(resolve => spinner.once("message", () => resolve()));

  const ms = ({ user, system }: NodeJS.CpuUsage): number => (user + system) / 1_000;
  const processBefore = process.cpuUsage();
  const threadBefore = process.threadCpuUsage();
  now += 10;
  ticker.tick();
  const threadMs = ms(process.threadCpuUsage(threadBefore));
  const processMs = ms(process.cpuUsage(processBefore));
  Atomics.store(new Int32Array(flag), 0, 1);

  const cost = messages.flatMap(message => message.type === "log" && message.step === "read_model.projector_cost" ? [message.extra] : []).at(-1);
  assert.ok(cost, "the tick ledgered its cost");
  assert.ok(Number(cost.rows_ingested) > 0, "the tick did real projector work");
  assert.ok(processMs - threadMs > 50, `control: the sibling burned CPU during the tick (process ${processMs.toFixed(1)} ms, this thread ${threadMs.toFixed(1)} ms)`);
  assert.ok(Number(cost.cpu_ms) <= threadMs + 1, `the tick books no more than this thread spent around it: booked ${cost.cpu_ms} ms, thread ${threadMs.toFixed(1)} ms, process ${processMs.toFixed(1)} ms`);
});
