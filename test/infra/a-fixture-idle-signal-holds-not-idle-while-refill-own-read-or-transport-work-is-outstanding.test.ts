/** W1-T19082 — a fixture idle signal holds not-idle while refill, own-read or transport work is outstanding. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";

import { createFixtureIdleSignal, type FixtureIdleSignal } from "#src/lib/fixture-idle-signal.js";
import { startReadPlane } from "#src/lib/read-plane.js";

/** Starts a wait and reports whether it has resolved by the next turn of the loop. */
function watch(signal: FixtureIdleSignal): { done: Promise<void>; resolved: () => Promise<boolean> } {
  let resolved = false;
  const done = signal.waitIdle(5_000).then(() => { resolved = true; });
  return { done, resolved: async () => { await turn(); return resolved; } };
}

const held = (signal: FixtureIdleSignal): { idle: boolean; outstanding: string[] } => {
  const { idle, outstanding } = signal.snapshot();
  return { idle, outstanding };
};

test("W1-T19082 criterion 1: a scheduled refill chain keeps the fixture not idle", async () => {
  const signal = createFixtureIdleSignal("fixture");
  assert.deepEqual(held(signal), { idle: true, outstanding: [] });
  await signal.waitIdle(5_000);
  signal.refill.schedule("chain-1");
  assert.deepEqual(held(signal), { idle: false, outstanding: ["refill chain-1 (scheduled)"] });
  const wait = watch(signal);
  assert.equal(await wait.resolved(), false);
  signal.refill.settle("chain-1");
  await wait.done;
});

test("W1-T19082 criterion 2: a running refill chain holds idle until it settles", async () => {
  const signal = createFixtureIdleSignal("fixture");
  for (const chain of ["chain-1", "chain-2"]) {
    signal.refill.schedule(chain);
    signal.refill.start(chain);
  }
  assert.deepEqual(held(signal).outstanding, ["refill chain-1 (running)", "refill chain-2 (running)"]);
  const wait = watch(signal);
  signal.refill.settle("chain-1");
  assert.equal(await wait.resolved(), false);
  assert.deepEqual(held(signal), { idle: false, outstanding: ["refill chain-2 (running)"] });
  signal.refill.settle("chain-2");
  assert.equal(await wait.resolved(), true);
  assert.deepEqual(held(signal), { idle: true, outstanding: [] });
});

test("W1-T19082 criterion 3: an own read outliving its fallback holds idle until it ends", async () => {
  const signal = createFixtureIdleSignal("fixture");
  signal.ownRead.begin("open-prs");
  const wait = watch(signal);
  signal.ownRead.fallbackAnswered("open-prs");
  assert.equal(await wait.resolved(), false);
  assert.deepEqual(held(signal), { idle: false, outstanding: ["own-read open-prs (fallback answered)"] });
  signal.ownRead.end("open-prs");
  assert.equal(await wait.resolved(), true);
  assert.equal(signal.snapshot().idle, true);
});

test("W1-T19082 criterion 4: queued and running transport work each hold idle", async () => {
  const signal = createFixtureIdleSignal("fixture");
  signal.transport.enqueue("job-1");
  assert.deepEqual(held(signal), { idle: false, outstanding: ["transport job-1 (queued)"] });
  const wait = watch(signal);
  assert.equal(await wait.resolved(), false);
  signal.transport.start("job-1");
  assert.deepEqual(held(signal), { idle: false, outstanding: ["transport job-1 (running)"] });
  assert.equal(await wait.resolved(), false);
  signal.transport.finish("job-1");
  assert.equal(await wait.resolved(), true);
});

test("W1-T19082 criterion 5: work in one fixture never holds another fixture idle", async () => {
  const busy = createFixtureIdleSignal("busy");
  const quiet = createFixtureIdleSignal("quiet");
  busy.refill.schedule("shared");
  busy.ownRead.begin("shared");
  busy.transport.enqueue("shared");
  assert.deepEqual(held(quiet), { idle: true, outstanding: [] });
  await quiet.waitIdle(5_000);
  assert.throws(() => quiet.refill.settle("shared"), /"quiet": no outstanding refill "shared"/);
  assert.equal(busy.snapshot().outstanding.length, 3);
  assert.deepEqual([busy.snapshot().fixtureId, quiet.snapshot().fixtureId], ["busy", "quiet"]);
});

test("W1-T19082 criterion 6: a timed-out waitIdle names what it is still waiting on", async () => {
  const signal = createFixtureIdleSignal("fixture");
  signal.refill.schedule("chain-1");
  signal.ownRead.begin("read-1");
  signal.transport.enqueue("job-1");
  await assert.rejects(signal.waitIdle(10), {
    message: 'fixture idle signal "fixture": not idle after 10 ms; still waiting on '
      + "refill chain-1 (scheduled), own-read read-1 (reading), transport job-1 (queued)",
  });
  // The timed-out wait leaves nothing behind: a later one still resolves once the work ends.
  const wait = watch(signal);
  signal.refill.settle("chain-1");
  signal.ownRead.end("read-1");
  signal.transport.finish("job-1");
  await wait.done;
});

test("W1-T19082 criterion 7: an unknown refill, read or job id throws an Error naming it", () => {
  const signal = createFixtureIdleSignal("fixture");
  const unknown: [string, (id: string) => void][] = [
    ["refill", signal.refill.start], ["refill", signal.refill.settle],
    ["own-read", signal.ownRead.fallbackAnswered], ["own-read", signal.ownRead.end],
    ["transport", signal.transport.start], ["transport", signal.transport.finish],
  ];
  for (const [kind, transition] of unknown) {
    assert.throws(() => transition("ghost"),
      { name: "Error", message: `fixture idle signal "fixture": no outstanding ${kind} "ghost"` });
  }
  signal.transport.enqueue("job-1");
  signal.transport.finish("job-1");
  assert.throws(() => signal.transport.finish("job-1"), /no outstanding transport "job-1"/);
});

test("a second schedule, begin or enqueue of an outstanding id is refused, so one end cannot read idle early", () => {
  const signal = createFixtureIdleSignal("fixture");
  for (const open of [signal.refill.schedule, signal.ownRead.begin, signal.transport.enqueue]) {
    open("twice");
    assert.throws(() => open("twice"), /"twice" is already outstanding/);
  }
});

test("work handed from one item to the next in the same turn does not resolve a wait", async () => {
  const signal = createFixtureIdleSignal("fixture");
  signal.transport.enqueue("job-1");
  const wait = watch(signal);
  signal.transport.finish("job-1");
  signal.refill.schedule("chain-1");
  assert.equal(await wait.resolved(), false);
  signal.refill.settle("chain-1");
  assert.equal(await wait.resolved(), true);
});

test("each read plane carries its own idle signal, named read-plane", async () => {
  const plane = () => startReadPlane<object, object>({
    workerUrl: new URL(import.meta.url), workerInput: {}, inline: (input) => input, log: () => {},
  });
  const [first, second] = [plane(), plane()];
  try {
    assert.deepEqual(first.idle?.snapshot(), { fixtureId: "read-plane", idle: true, outstanding: [] });
    first.idle?.refill.schedule("chain-1");
    assert.equal(second.idle?.snapshot().idle, true);
  } finally {
    await Promise.all([first.stop(), second.stop()]);
  }
});
