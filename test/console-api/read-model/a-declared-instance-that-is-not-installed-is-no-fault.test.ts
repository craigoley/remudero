import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Clock } from "#src/lib/clock.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import { READ_MODEL_MAX_BACKOFF_MS, createReadModelTicker, type ReadModelInstanceState, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import { runSlowLaneWorker, type SlowLaneMessage } from "#src/lib/read-model-slow-lane.js";
import { closeReadModelFixture, readModelFixtureDir, type ReadModelFixtureScope } from "#test/helpers/read-model-fixture.js";

const T0 = Date.parse("2026-12-24T20:00:00.000Z");
/** Past the longest back-off, so every step of the clock is a new try. */
const STEP_MS = READ_MODEL_MAX_BACKOFF_MS + 1;
const FAULTS = ["read_model.tick_failed", "read_model.stalled", "read_model.stall_escalated"];

function row(tag: string): string {
  return `${JSON.stringify({ ts: new Date(T0).toISOString(), step: "run.start", run_id: tag })}\n`;
}

/** A read model of core and one more instance, `game`, whose mount is where serve would have it. */
function fleet(t: ReadModelFixtureScope, coreInstalled = true) {
  const stateDir = readModelFixtureDir(t, "not-installed-state");
  const coreLedger = join(readModelFixtureDir(t, "not-installed-core"), "core", "state");
  const gameLedger = join(readModelFixtureDir(t, "not-installed-mounts"), "game", "state");
  const install = (dir: string, tag: string): void => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ledger.ndjson"), row(tag));
  };
  if (coreInstalled) install(coreLedger, "core-row");
  let ms = T0;
  const clock: Clock = { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString() };
  const logs: Array<{ step: string; instance: unknown }> = [];
  const pages: string[] = [];
  let states: ReadModelInstanceState[] = [];
  const issues: IssueGateway = { create: (title) => (pages.push(title), "https://github.com/acme/ops/issues/1") };
  const ticker = createReadModelTicker({
    stateDir, instances: [{ name: "core", ledgerDir: coreLedger }, { name: "game", ledgerDir: gameLedger }],
    clock, holder: "not-installed", oracle: "off", views: [],
    escalation: { issues, ledgerPath: join(stateDir, "ledger.ndjson"), runId: "read-model" },
    post: (m: ReadModelWorkerMessage) => {
      if (m.type === "log") logs.push({ step: m.step, instance: m.extra.instance });
      if (m.type === "state") states = structuredClone(m.instances);
    },
  });
  closeReadModelFixture(t, () => ticker.release());
  ticker.start();
  return {
    gameLedger, pages, install,
    tries: (n: number): void => {
      for (let i = 0; i < n; i++) {
        ticker.tick();
        ms += STEP_MS;
      }
    },
    steps: (instance: string, among: readonly string[]): string[] => logs.filter((l) => l.instance === instance && among.includes(l.step)).map((l) => l.step),
    state: (instance: string) => states.find((s) => s.instance === instance)!,
  };
}

test("W1-T18787 criterion 1: an instance that is declared but not installed is reported as not installed, once and with no page", (t) => {
  const f = fleet(t);
  f.tries(10);
  assert.deepEqual(f.steps("game", [...FAULTS, "read_model.not_installed"]), ["read_model.not_installed"], "one row for the whole wait, and no fault");
  assert.deepEqual(f.pages, []);
  assert.match(f.state("game").reason ?? "", /^not installed: /);
  assert.equal(f.state("game").failures, 0);
  assert.ok(f.state("core").generation > 0, "core is read as before");
  assert.equal(f.state("core").reason, undefined);
});

test("W1-T18787 criterion 2: an instance is read by itself once it is installed", (t) => {
  const f = fleet(t);
  f.tries(3);
  f.install(f.gameLedger, "game-row");
  f.tries(1);
  assert.equal(f.state("game").reason, undefined);
  assert.ok(f.state("game").newestTs, "its first row is projected");
  assert.deepEqual(f.steps("game", FAULTS), []);
});

test("W1-T18787 criterion 3: invariant: an instance that was read before and loses its folder is a failure and pages once", (t) => {
  const f = fleet(t);
  f.install(f.gameLedger, "game-row");
  f.tries(2);
  rmSync(dirname(f.gameLedger), { recursive: true });
  f.tries(5);
  const seen = f.steps("game", [...FAULTS, "read_model.not_installed"]);
  assert.ok(seen.includes("read_model.tick_failed"));
  assert.ok(!seen.includes("read_model.not_installed"));
  assert.equal(f.pages.length, 1);
  assert.match(f.state("game").reason ?? "", /^tick failed: ENOENT/);
});

test("W1-T18787 criterion 4: invariant: core without its folder, and a mount without its state folder, are failures", (t) => {
  const partial = fleet(t);
  mkdirSync(dirname(partial.gameLedger), { recursive: true });
  partial.tries(5);
  assert.deepEqual(partial.steps("game", ["read_model.not_installed"]), []);
  assert.equal(partial.pages.length, 1);

  const noCore = fleet(t, false);
  noCore.tries(5);
  assert.deepEqual(noCore.steps("core", ["read_model.not_installed"]), []);
  assert.match(noCore.state("core").reason ?? "", /^tick failed: ENOENT/);
  assert.equal(noCore.pages.filter((title) => title.includes("READ-MODEL-CORE")).length, 1);
});

/** The slow lane with one product's Inbox. `pass` runs one pass and waits until the unit has reported its end. */
function inboxLane(t: ReadModelFixtureScope) {
  const root = join(readModelFixtureDir(t, "no-ledger-yet"), "game");
  const stateDir = join(root, "state");
  const checkout = join(root, "repos", "game");
  const planPath = join(checkout, "plan", "tasks.yaml");
  mkdirSync(dirname(planPath), { recursive: true });
  writeFileSync(planPath, "[]\n");
  const posted: SlowLaneMessage[] = [];
  let scheduled: (() => void) | undefined;
  let message: ((value: { type?: string; held?: unknown; instances?: unknown }) => void) | undefined;
  const worker = runSlowLaneWorker({ on: (_event, fn) => { message = fn; }, postMessage: (value) => posted.push(value as SlowLaneMessage) },
    { instanceInboxes: [{ instance: "game", repository: "acme/game", root: checkout, planPath, ledgerPath: join(stateDir, "ledger.ndjson"), inboxRoot: root }] },
    { schedule: (fn) => { scheduled = fn; return () => {}; } });
  closeReadModelFixture(t, () => worker.stop());
  const ends = (): number => posted.filter((m) => m.type === "unit").length;
  let started = false;
  return {
    stateDir,
    pass: async (): Promise<boolean> => {
      const before = ends();
      if (started) scheduled?.();
      else message?.({ type: "lease", held: true, instances: ["game"] });
      started = true;
      for (let i = 0; i < 1_000 && ends() === before; i++) await sleep(10);
      await sleep(0); // the pass books its next run after the unit's report
      const last = posted.findLast((m) => m.type === "unit");
      assert.ok(last?.type === "unit" && ends() === before + 1, "the pass ran to its end");
      return last.ok;
    },
    steps: (): string[] => posted.flatMap((m) => (m.type === "log" && /no_ledger_yet|slow_unit_failed/.test(m.step) ? [m.step] : [])),
  };
}

test("W1-T18787 criterion 5: the Inbox of an instance with no ledger yet waits, once and with no failure, and is read after the first row", async (t) => {
  const f = inboxLane(t);
  assert.deepEqual([await f.pass(), await f.pass()], [true, true], "not installed: no folder at all");
  mkdirSync(f.stateDir);
  assert.deepEqual([await f.pass(), await f.pass()], [true, true], "installed, and its daemon has not booted yet");
  assert.deepEqual(f.steps(), ["read_model.no_ledger_yet"]);
  assert.equal(existsSync(join(f.stateDir, "inbox-classification.json")), false);

  writeFileSync(join(f.stateDir, "ledger.ndjson"), row("game-row"));
  assert.equal(await f.pass(), true);
  assert.equal(existsSync(join(f.stateDir, "inbox-classification.json")), true, "the pass after the first row classifies");
  assert.deepEqual(f.steps(), ["read_model.no_ledger_yet"]);
});

test("W1-T18787 criterion 6: invariant: the Inbox of an instance whose ledger existed and is gone is a failure", async (t) => {
  const running = inboxLane(t);
  mkdirSync(running.stateDir);
  writeFileSync(join(running.stateDir, "ledger.ndjson"), row("game-row"));
  assert.equal(await running.pass(), true);
  rmSync(running.stateDir, { recursive: true });
  assert.equal(await running.pass(), false, "the lane has read this ledger before");

  const restarted = inboxLane(t);
  mkdirSync(restarted.stateDir);
  writeFileSync(join(restarted.stateDir, "ledger.2026-12-24T10-00-00-000Z.ndjson"), row("game-row"));
  assert.equal(await restarted.pass(), false, "an archive proves that there was a ledger");
  assert.deepEqual([...running.steps(), ...restarted.steps()], ["read_model.slow_unit_failed", "read_model.slow_unit_failed"]);
});
