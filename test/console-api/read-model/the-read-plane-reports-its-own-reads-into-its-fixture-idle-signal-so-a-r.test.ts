import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import { startReadPlane } from "#src/lib/read-plane.js";

type Facts = { prs: number[] };
type Input = { facts: Facts; gate?: SharedArrayBuffer; workerError?: boolean };

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const workerUrl = new URL(`data:text/javascript,${encodeURIComponent(`
  import { parentPort } from "node:worker_threads";
  parentPort.on("message", ({ generation, input }) => {
    parentPort.postMessage({ kind: "log", step: "fixture.read_started", extra: { generation } });
    if (input.workerError) {
      parentPort.postMessage({ generation, error: "worker could not answer" });
      return;
    }
    if (input.gate) Atomics.wait(new Int32Array(input.gate), 0, 0);
    parentPort.postMessage({ generation, facts: input.facts });
  });
`)}`);

function fixture(inline: (input: Input) => Facts | Promise<Facts> = (input) => input.facts) {
  const started = deferred<void>();
  const plane = startReadPlane<Input, Facts>({
    workerUrl, workerInput: {}, inline,
    log: (step) => { if (step === "fixture.read_started") started.resolve(); },
  });
  const idle = plane.idle;
  assert.ok(idle);
  return { plane, idle, started: started.promise };
}

function gate() {
  const buffer = new SharedArrayBuffer(4);
  return {
    buffer,
    release() {
      const state = new Int32Array(buffer);
      Atomics.store(state, 0, 1);
      Atomics.notify(state, 0);
    },
  };
}

test("W1-T19940 criterion 1: a read awaiting its worker holds the plane not idle until it settles", { timeout: 5_000 }, async (t) => {
  const { plane, idle, started } = fixture();
  t.after(() => plane.stop());
  const held = gate();
  const first = plane.read({ facts: { prs: [1] }, gate: held.buffer });
  const second = plane.read({ facts: { prs: [2] } });
  assert.deepEqual(idle.snapshot(), {
    fixtureId: "read-plane", idle: false,
    outstanding: ["own-read 1 (reading)", "own-read 2 (reading)"],
  });
  await started;
  let idleResolved = false;
  const quiet = idle.waitIdle(5_000).then(() => { idleResolved = true; });
  await turn();
  assert.equal(idleResolved, false);
  held.release();
  assert.deepEqual((await first).facts, { prs: [1] });
  assert.deepEqual(idle.snapshot().outstanding, ["own-read 2 (reading)"]);
  assert.deepEqual((await second).facts, { prs: [2] });
  await quiet;
  assert.deepEqual(idle.snapshot(), { fixtureId: "read-plane", idle: true, outstanding: [] });
});

test("W1-T19940 criterion 2: an inline fallback read is named fallback answered until it settles", { timeout: 5_000 }, async (t) => {
  for (const outcome of ["resolve", "reject"]) {
    await t.test(outcome, async (t) => {
      const answer = deferred<Facts>();
      const began = deferred<void>();
      const { plane, idle } = fixture(() => { began.resolve(); return answer.promise; });
      t.after(async () => { answer.resolve({ prs: [] }); await plane.stop(); });
      const result = plane.read({ facts: { prs: [3] }, workerError: true });
      await began.promise;
      assert.deepEqual(idle.snapshot(), {
        fixtureId: "read-plane", idle: false, outstanding: ["own-read 1 (fallback answered)"],
      });
      let idleResolved = false;
      const quiet = idle.waitIdle(5_000).then(() => { idleResolved = true; });
      await turn();
      assert.equal(idleResolved, false);
      if (outcome === "resolve") {
        answer.resolve({ prs: [3] });
        const read = await result;
        assert.equal(read.generation, 1);
        assert.equal(read.source, "inline");
        assert.deepEqual(read.facts, { prs: [3] });
      } else {
        answer.reject(new Error("inline failed"));
        await assert.rejects(result, /inline failed/);
      }
      await quiet;
      assert.deepEqual(idle.snapshot().outstanding, []);
      assert.equal(idle.snapshot().idle, true);
    });
  }
});

test("W1-T19940 criterion 3: a read rejected by stop() leaves no own-read outstanding", { timeout: 5_000 }, async (t) => {
  for (const awaitingWorker of [false, true]) {
    await t.test(awaitingWorker ? "running and queued" : "queued before worker start", async (t) => {
      let inlineCalls = 0;
      const { plane, idle, started } = fixture((input) => { inlineCalls++; return input.facts; });
      t.after(() => plane.stop());
      const first = plane.read({ facts: { prs: [1] }, gate: gate().buffer });
      const second = plane.read({ facts: { prs: [2] } });
      const rejected = Promise.all([
        assert.rejects(first, /read plane stopped/), assert.rejects(second, /read plane stopped/),
      ]);
      if (awaitingWorker) await started;
      assert.deepEqual(idle.snapshot().outstanding, ["own-read 1 (reading)", "own-read 2 (reading)"]);
      await plane.stop();
      await rejected;
      await idle.waitIdle(5_000);
      assert.deepEqual(idle.snapshot(), { fixtureId: "read-plane", idle: true, outstanding: [] });
      await assert.rejects(plane.read({ facts: { prs: [3] } }), /read plane stopped/);
      assert.deepEqual(idle.snapshot().outstanding, []);
      assert.equal(inlineCalls, 0);
    });
  }
});

test("W1-T19940 criterion 4: a worker-answered read keeps its generation, source and facts", { timeout: 5_000 }, async (t) => {
  const { plane, idle, started } = fixture(() => { throw new Error("unexpected inline fallback"); });
  t.after(() => plane.stop());
  const held = gate();
  const input = { facts: { prs: [17, 23] }, gate: held.buffer };
  const pending = plane.read(input);
  input.facts.prs.push(99);
  await started;
  assert.deepEqual(idle.snapshot().outstanding, ["own-read 1 (reading)"]);
  held.release();
  const read = await pending;
  assert.equal(read.generation, 1);
  assert.equal(read.source, "worker");
  assert.deepEqual(read.facts, { prs: [17, 23] });
  assert.equal(Object.isFrozen(read), true);
  assert.equal(Object.isFrozen(read.facts.prs), true);
  assert.equal(idle.snapshot().idle, true);
});

test("W1-T19940 criterion 5: stop() returns while a read the worker never answers is pending", { timeout: 5_000 }, async (t) => {
  const { plane, idle, started } = fixture(() => { throw new Error("unexpected inline fallback"); });
  t.after(() => plane.stop());
  const pending = plane.read({ facts: { prs: [] }, gate: gate().buffer });
  const rejected = assert.rejects(pending, /read plane stopped/);
  await started;
  assert.deepEqual(idle.snapshot(), {
    fixtureId: "read-plane", idle: false, outstanding: ["own-read 1 (reading)"],
  });
  await plane.stop();
  await rejected;
  assert.equal(idle.snapshot().idle, true);
});

test("an input that cannot be cloned opens no own-read", async (t) => {
  const { plane, idle } = fixture();
  t.after(() => plane.stop());
  assert.throws(() => plane.read({ facts: { prs: [] }, uncloneable: () => {} } as Input), { name: "DataCloneError" });
  assert.deepEqual(idle.snapshot(), { fixtureId: "read-plane", idle: true, outstanding: [] });
});
