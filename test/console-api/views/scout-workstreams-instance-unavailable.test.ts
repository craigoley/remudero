import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { createReadModelTicker, ledgerSource, type ReadModelInstanceState } from "#src/lib/read-model-worker.js";
import { readLedgerLines } from "#src/lib/status.js";
import { createWorkstreamsView, WORKSTREAMS_VIEW_NAME, type WorkstreamsData } from "#src/lib/workstreams-view.js";
import { readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";

function fleet(t: TestContext) {
  const { dir, onClose } = readModelFixtureDir(t, "workstreams-instance-unavailable");
  const instanceAt = (name: string) => {
    const home = join(dir, name);
    return { name, ledgerDir: join(home, "state"), repo: `acme/${name}`, planPath: join(home, "plan", "tasks.yaml") };
  };
  const core = instanceAt("core");
  const game = instanceAt("game");
  const instances = [core, game];
  let now = Date.now();
  const clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  const ledgerPath = join(core.ledgerDir, "ledger.ndjson");
  const log = (step: string, extra: Record<string, unknown> = {}) =>
    appendLedger(ledgerPath, { ts: clock.iso(), run_id: "serve", task_id: "SERVE", step, ...extra });
  const install = (instance: typeof core, dependsOn: string[] = []) => {
    mkdirSync(instance.ledgerDir, { recursive: true });
    mkdirSync(dirname(instance.planPath), { recursive: true });
    writeFileSync(instance.planPath, `- id: ${instance.name.toUpperCase()}-T1\n  title: a task\n  repo: ${instance.repo}\n  type: implement\n  depends_on: ${JSON.stringify(dependsOn)}\n  status: queued\n`);
    appendLedger(join(instance.ledgerDir, "ledger.ndjson"), { ts: clock.iso(), run_id: "daemon", task_id: "DAEMON", step: "daemon.tick" });
  };
  install(core);
  switchViewsOn(core.ledgerDir, [WORKSTREAMS_VIEW_NAME]);
  const view = createWorkstreamsView<ReadModelInstanceState>({ instances, ledgerSource, clock, log, debounceMs: 0 });
  const bodies: WorkstreamsData[] = [];
  let states: ReadModelInstanceState[] = [];
  const ticker = createReadModelTicker({
    stateDir: core.ledgerDir, instances, views: [view], clock, holder: "scout-workstreams", oracle: "off",
    post: (message) => {
      if (message.type === "body" && message.entry.view === WORKSTREAMS_VIEW_NAME) bodies.push(message.entry.body.data as WorkstreamsData);
      if (message.type === "state") states = message.instances;
    },
  });
  onClose(() => ticker.release());
  ticker.start();
  return {
    installGame: (dependsOn?: string[]) => install(game, dependsOn),
    pass: () => {
      now += 60_000;
      log("daemon.tick");
      ticker.tick();
      const body = bodies.pop();
      assert.ok(body, "the core ledger grew and Workstreams published a new body");
      return body;
    },
    gameState: () => states.find(({ instance }) => instance === game.name),
    failures: () => readLedgerLines(ledgerPath).filter(({ step }) => step === "workstreams.instance_unavailable"),
  };
}

test("W1-T19513: workstreams.instance_unavailable no longer recurs", (t) => {
  const f = fleet(t);
  for (let pass = 0; pass < 3; pass++) {
    const { instances } = f.pass();
    assert.equal(f.gameState()?.notInstalled, true, "the real projector confirmed the missing installation");
    assert.deepEqual(f.failures(), []);
    assert.ok("items" in instances[0]!.activity, "core still has activity");
    assert.equal(instances[1]?.activity.reason, "ledger-unavailable");
  }
  f.installGame();
  const { instances } = f.pass();
  assert.equal(f.gameState()?.notInstalled, undefined);
  assert.ok(instances[1] && "items" in instances[1].activity, "the installed project joins the projection");
  assert.deepEqual(f.failures(), []);
});

test("W1-T19513: the symptom is still recorded when its failure occurs", (t) => {
  const f = fleet(t);
  f.installGame(["MISSING-T1"]);
  const { instances } = f.pass();
  assert.equal(f.gameState()?.notInstalled, undefined);
  assert.equal(instances[1]?.activity.reason, "projection-unavailable");
  assert.deepEqual(f.failures().map(({ instance, error }) => ({ instance, error })), [
    { instance: "game", error: "task GAME-T1: depends_on unknown task 'MISSING-T1'" },
  ]);
});
