import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Clock } from "#src/lib/clock.js";
import { createReadModelTicker, readModelSwitchesPath, UNPUBLISHED_VIEW_INCIDENT, type ReadModelInstanceState, type ReadModelView, type ReadModelViewFactory, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

// W1-T15777: OBSERVED 2026-12-02 on the Azure host, the repositories unit spent 41 core-hours in 7 days in view_builds
// windows with calls 0 and builds 0, and nothing read those rows. A unit that works more windows without a ready build call
// than twice its longest healthy run now raises one incident.event for the SRE gardener.

const T0 = Date.parse("2026-12-02T12:00:00Z");
const WINDOW_MS = 10 * 60_000;

/** One stepped view whose prepare is ready only while `ready()` says so; each call spends 50 ms of wall. */
function rig(t: TestContext, ready: () => boolean) {
  const stateDir = readModelFixtureDir(t, "view-unpublished").dir;
  let at = T0;
  const clock: Clock = { now: () => at, date: () => new Date(at), iso: () => new Date(at).toISOString() };
  const view: ReadModelView = {
    name: "stepped", version: 1,
    prepare: () => { at += 50; return ready(); },
    materialize: () => [{ key: "", data: at, sources: [] }],
  };
  switchViewsOn(stateDir, [view.name]);
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ projector: "off", views: { [view.name]: "serve" } }));
  const posted: ReadModelWorkerMessage[] = [];
  const ticker = createReadModelTicker({ stateDir, instances: [], views: [view], clock, oracle: "off", passBudgetMs: 100, post: (message) => void posted.push(message) });
  onReadModelClose(t, () => ticker.release());
  ticker.start();
  const rows = (step: string) => posted.flatMap((message) => message.type === "log" && message.step === step ? [message.extra] : []);
  /** One view_builds window: a build call in it, then the window closes. */
  const windowPasses = (): void => {
    ticker.buildNow("stepped");
    at += WINDOW_MS;
    ticker.lane({ heavy: false, dueAt: Infinity });
    ticker.tick();
  };
  return { rows, windowPasses };
}

test("W1-T15777 criterion 1: a unit that works past twice its longest healthy run raises one incident", (t) => {
  // A healthy history: one working window, then a ready call. Its healthy run is 1, so the bound is 2 windows.
  const script = [false, true, false, false, false, false, false, true, false, false, false];
  let i = 0;
  const { rows, windowPasses } = rig(t, () => script[Math.min(i, script.length - 1)]!);
  const incidentsAfter: number[] = [];
  for (; i < script.length; i++) {
    windowPasses();
    incidentsAfter.push(rows("incident.event").length);
  }
  assert.deepEqual(incidentsAfter, [0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 2],
    "the third working window of a run raises (3 > 2 x 1), later windows of that run do not, and a new run raises again");
  const [first] = rows("incident.event");
  assert.equal(first?.task_id, "INCIDENT", "the SRE gardener reads task INCIDENT rows");
  assert.equal(first?.kind, UNPUBLISHED_VIEW_INCIDENT);
  assert.match(String(first?.name), /^read_model\.view_unpublished:stepped@all:/);
  assert.match(String(first?.fingerprint), /^[0-9a-f]{64}$/);
  assert.equal(rows("incident.event")[1]?.fingerprint, first?.fingerprint, "one fingerprint per unit, so the gardener triages one finding");
  assert.match(String(first?.message), /worked 3 view_builds windows without a ready build call; its longest healthy run is 1/);
});

/** A stored-cost rig: a projector holding core's db and one fast views lane, restartable under a new holder. */
function restartable(t: TestContext) {
  const stateDir = readModelFixtureDir(t, "view-unpublished-restart").dir;
  const ledgerDir = join(stateDir, "core");
  mkdirSync(ledgerDir);
  writeFileSync(join(ledgerDir, "ledger.ndjson"), "");
  const instances = [{ name: "core", ledgerDir }];
  switchViewsOn(stateDir, ["stepped"], "shadow");
  let at = T0, generation = 0;
  const clock: Clock = { now: () => at, date: () => new Date(at), iso: () => new Date(at).toISOString() };
  function start(ready: () => boolean) {
    const holder = `view-unpublished-generation-${++generation}`;
    const states: ReadModelWorkerMessage[] = [];
    const projector = createReadModelTicker({ stateDir, instances, views: [], oracle: "off", holder, clock, post: (m) => void states.push(m) });
    projector.start();
    const factory: ReadModelViewFactory = { name: "stepped", perInstance: true, create: () => ({ name: "stepped", perInstance: true, version: 1,
      prepare: () => { at += 50; return ready(); },
      materialize: ({ instances: scoped }) => scoped.map(({ state }) => ({ key: `instance=${state.instance}`, data: at, sources: [] })) }) };
    const posts: ReadModelWorkerMessage[] = [];
    const ticker = createReadModelTicker({ stateDir, instances, views: [factory], viewsOnly: true, lane: "fast", oracle: "off", holder, clock,
      passBudgetMs: 60_000, post: (m) => void posts.push(m) });
    ticker.start();
    const observe = (): void => {
      projector.tick();
      const state = states.findLast((m) => m.type === "state");
      assert.ok(state && state.type === "state");
      ticker.observe(state.instances as ReadModelInstanceState[]);
    };
    const stop = (): void => { ticker.release(); projector.release(); };
    onReadModelClose(t, stop);
    // The projector reports its lease every tick, so observe after the clock moves too: the window closes with the lease held.
    const windowPasses = (): void => {
      observe();
      ticker.buildNow("stepped");
      at += WINDOW_MS + 1_000;
      observe();
      ticker.tick();
    };
    const incidents = () => posts.filter((m) => m.type === "log" && m.step === "incident.event").length;
    return { windowPasses, incidents, stop };
  }
  return { start };
}

test("W1-T15777 criterion 2: a unit that publishes within its bound raises nothing and learns its run", (t) => {
  // Runs of 1, 2 and 4 working windows, each within twice the one before, are learned; a run of 9 passes 2 x 4 and
  // raises; it is not learned, so the next run of 9 raises again (a learned 9 would have set the bound at 18).
  const runs = [1, 2, 4, 9, 9];
  const script = runs.flatMap((n) => [...Array(n).fill(false), true]);
  let i = 0;
  const { rows, windowPasses } = rig(t, () => script[i]!);
  const raisedAt: number[] = [];
  for (; i < script.length; i++) {
    const before = rows("incident.event").length;
    windowPasses();
    if (rows("incident.event").length > before) raisedAt.push(i);
  }
  assert.deepEqual(raisedAt, [1 + 1 + 2 + 1 + 4 + 1 + 8, 1 + 1 + 2 + 1 + 4 + 1 + 9 + 1 + 8],
    "only the ninth window of each run of 9 raises: runs of 1, 2 and 4 were learned, the raised run was not");

  // The learned run and the open count are stored with the unit's cost: a restart resumes the open run.
  const r = restartable(t);
  let ready = false;
  const first = r.start(() => ready);
  first.windowPasses();
  ready = true;
  first.windowPasses();
  ready = false;
  first.windowPasses();
  first.windowPasses();
  assert.equal(first.incidents(), 0, "a healthy run of 1, then an open run of 2: within 2 x 1");
  first.stop();
  const second = r.start(() => false);
  second.windowPasses();
  assert.equal(second.incidents(), 1, "the restarted unit resumed its open run at 2 and its healthy run of 1, so window 3 raises");
});
