import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import type { HeapInfo } from "node:v8";
import { Worker } from "node:worker_threads";
import {
  askNestedThreadHeaps, readWorkerHeaps, trackWorkerThreads, type WorkerHeapPart, type WorkerThread,
} from "#src/lib/worker-heaps.js";

const PROBE = `
const { parentPort } = require("node:worker_threads");
const { deflateSync } = require("node:zlib");
parentPort.on("message", () => {
  const bytes = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 64; i++) deflateSync(bytes);
  parentPort.postMessage("worked");
});
parentPort.postMessage("ready");
`;

function startProbe(): Worker {
  return new Worker(PROBE, { eval: true, execArgv: [] });
}

function fakeThread(cpuUsage: Worker["cpuUsage"], getHeapStatistics: Worker["getHeapStatistics"] = async () => (
  { total_heap_size: 100, used_heap_size: 50, external_memory: 10 } as HeapInfo
)): WorkerThread {
  return Object.assign(new EventEmitter(), { threadId: 1, getHeapStatistics, cpuUsage }) as unknown as WorkerThread;
}

function pendingCpu() {
  let resolve!: (cpu: NodeJS.CpuUsage) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<NodeJS.CpuUsage>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

async function samplePart(thread: WorkerThread, timeoutMs?: number): Promise<WorkerHeapPart> {
  const id = thread.threadId;
  const [reading] = await readWorkerHeaps([{ kind: "probe", thread }], timeoutMs);
  const part = reading?.parts?.[`thread-${id}`];
  assert.ok(part, "the sample names the worker part");
  return part;
}

function measured(part: WorkerHeapPart | undefined): { user: number; system: number } {
  assert.ok(part, "the sample names the worker part");
  assert.equal(part.cpu_unmeasured_reason, undefined);
  const { cpu_user_us: user, cpu_system_us: system } = part;
  assert.ok(typeof user === "number" && Number.isSafeInteger(user) && user >= 0, "user CPU is measured");
  assert.ok(typeof system === "number" && Number.isSafeInteger(system) && system >= 0, "system CPU is measured");
  return { user, system };
}

function unmeasured(part: WorkerHeapPart, reason: RegExp): void {
  assert.equal(Object.hasOwn(part, "cpu_user_us"), false);
  assert.equal(Object.hasOwn(part, "cpu_system_us"), false);
  assert.match(part.cpu_unmeasured_reason ?? "", reason);
}

test("serve worker CPU: native work increases only the live worker's cumulative counters", { timeout: 15_000 }, async (t) => {
  const book = trackWorkerThreads();
  t.after(() => book.stop());
  const working = startProbe();
  const idle = startProbe();
  t.after(async () => { await Promise.all([working.terminate(), idle.terminate()]); });
  await Promise.all([once(working, "message"), once(idle, "message")]);
  const live = book.live();
  const workingKey = `thread-${working.threadId}`;
  const idleKey = `thread-${idle.threadId}`;
  const [before] = await readWorkerHeaps(live);
  const beforeWork = measured(before.parts?.[workingKey]);
  const beforeIdle = measured(before.parts?.[idleKey]);
  const done = once(working, "message");
  working.postMessage("work");
  assert.deepEqual(await done, ["worked"]);
  const [after] = await readWorkerHeaps(live);
  const afterWork = measured(after.parts?.[workingKey]);
  const afterIdle = measured(after.parts?.[idleKey]);
  const workDelta = afterWork.user - beforeWork.user;
  assert.ok(workDelta > 20_000, "native compression adds user CPU on the working thread");
  assert.ok(afterWork.system >= beforeWork.system, "system CPU is cumulative");
  assert.ok(afterIdle.user - beforeIdle.user < workDelta, "the idle thread does not inherit the working thread's CPU");
  await working.terminate();
  assert.deepEqual(book.live().map(({ thread }) => thread), [idle]);
  unmeasured(await samplePart(working), /worker exited/);
});

test("serve worker CPU: unreadable counters remain unknown and do not suppress heap samples", { timeout: 15_000 }, async (t) => {
  const unsupported = startProbe();
  t.after(async () => { await unsupported.terminate(); });
  await once(unsupported, "message");
  Object.defineProperty(unsupported, "cpuUsage", { value: undefined });
  const unsupportedPart = await samplePart(unsupported);
  unmeasured(unsupportedPart, /no worker\.cpuUsage/);
  assert.ok(unsupportedPart.bytes > 0);

  const reads = [
    { thread: fakeThread(async () => { throw new Error("native read rejected"); }), reason: /native read rejected/ },
    { thread: fakeThread(() => { throw new Error("native read threw"); }), reason: /native read threw/ },
    { thread: fakeThread(async () => ({ user: NaN, system: 10 })), reason: /invalid CPU counters/ },
    { thread: fakeThread(async () => ({ user: 10, system: -1 })), reason: /invalid CPU counters/ },
  ];
  for (const { thread, reason } of reads) {
    const part = await samplePart(thread);
    unmeasured(part, reason);
    assert.equal(part.bytes, 110);
    assert.equal(part.used_bytes, 60);
  }

  const thread = fakeThread(async () => ({ user: 10, system: 0 }), async () => { throw new Error("heap read rejected"); });
  const part = await samplePart(thread);
  assert.equal(part.bytes, 0);
  assert.equal(part.used_bytes, undefined);
  assert.deepEqual(measured(part), { user: 10, system: 0 });
});

test("serve worker CPU: a timed-out native read is single-flight until it settles", async (t) => {
  const keepAlive = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(keepAlive));
  const native = pendingCpu();
  let calls = 0;
  const thread = fakeThread(() => ++calls === 1 ? native.promise : Promise.resolve({ user: 40, system: 5 }));
  const timedOut = await samplePart(thread, 10);
  const repeats = await Promise.all([samplePart(thread, 10), samplePart(thread, 10), samplePart(thread, 10)]);
  assert.equal(calls, 1, "one native call across overlapping resamples after the timeout");
  unmeasured(timedOut, /no CPU counters within 10ms/);
  for (const part of repeats) unmeasured(part, /CPU request still pending/);
  native.reject(new Error("late native rejection"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(measured(await samplePart(thread)), { user: 40, system: 5 });
  assert.equal(calls, 2, "a settled request releases its slot");
});

test("serve worker CPU: nested worker transport preserves CPU counters", { timeout: 15_000 }, async (t) => {
  const parent = new Worker(`
    const { once } = require("node:events");
    const { parentPort, Worker, workerData } = require("node:worker_threads");
    const { tsImport } = require("tsx/esm/api");
    void (async () => {
      const { answerThreadHeaps, trackWorkerThreads } = await tsImport("#src/lib/worker-heaps.js", workerData.testUrl);
      const book = trackWorkerThreads();
      const child = new Worker(workerData.probe, { eval: true, execArgv: [] });
      await once(child, "message");
      parentPort.on("message", (msg) => answerThreadHeaps(parentPort, msg, book));
      parentPort.postMessage(child.threadId);
    })();
  `, {
    eval: true,
    execArgv: [],
    workerData: { testUrl: import.meta.url, probe: PROBE },
  });
  t.after(async () => { await parent.terminate(); });
  parent.on("message", askNestedThreadHeaps(parent));
  const [childId] = await once(parent, "message");
  const readings = await readWorkerHeaps([{ kind: "probe-parent", thread: parent }]);
  assert.equal(readings.length, 2, "the parent's answer adds a reading for its child");
  const childKey = `thread-${childId}`;
  const child = readings.find((reading) => reading.parts?.[childKey])?.parts?.[childKey];
  assert.ok(measured(child).user > 0, "the child's own cumulative user CPU crosses the worker boundary");
});

test("serve worker CPU: exit during a native read discards counters", { timeout: 15_000 }, async (t) => {
  const worker = startProbe();
  t.after(async () => { await worker.terminate(); });
  await once(worker, "message");
  const native = pendingCpu();
  worker.cpuUsage = () => native.promise;
  const pending = samplePart(worker);
  await worker.terminate();
  native.resolve({ user: 20, system: 5 });
  unmeasured(await pending, /worker exited/);
});
