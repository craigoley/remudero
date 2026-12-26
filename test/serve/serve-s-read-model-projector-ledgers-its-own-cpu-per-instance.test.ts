import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createLedgerProjector, openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { acquireLease } from "#src/lib/read-model-db.js";
import { createReadModelTicker, readModelSwitchesPath, type ReadModelTickerOptions, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import { closeReadModelFixture, readModelFixtureDir } from "#test/helpers/read-model-fixture.js";

function fixture(t: TestContext, extra: Partial<ReadModelTickerOptions> = {}) {
  let now = Date.now();
  const clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  const stateDir = readModelFixtureDir(t, "projector-cost-state");
  const ledgerDir = readModelFixtureDir(t, "projector-cost-ledger");
  const siblingDir = readModelFixtureDir(t, "projector-cost-sibling");
  const input = `${JSON.stringify({ ts: clock.iso(), step: "run.start", run_id: "projector-cost" })}\n`;
  const ledger = join(ledgerDir, "ledger.ndjson");
  writeFileSync(ledger, input);
  writeFileSync(join(siblingDir, "ledger.ndjson"), input);
  const messages: ReadModelWorkerMessage[] = [];
  const ticker = createReadModelTicker({
    stateDir, instances: [{ name: "core", ledgerDir }, { name: "sibling", ledgerDir: siblingDir }],
    clock, oracle: "off", views: [], projectorCostIntervalMs: 100,
    post: message => messages.push(message), ...extra,
  });
  closeReadModelFixture(t, () => ticker.release());
  const costs = () => messages.flatMap(message => message.type === "log" && message.step === "read_model.projector_cost" ? [message.extra] : []);
  mkdirSync(join(stateDir, "read-model"), { recursive: true });
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ projector: "on", views: Object.fromEntries((extra.views ?? []).map(view => [view.name, "serve"])) }));
  ticker.start();
  return { ticker, costs, messages, stateDir, ledgerDir, ledger, clock, input, advance: (ms: number) => { now += ms; } };
}

test("W1-T16795 criterion 1: real instance ticks roll up their CPU and ingest counts once per interval", t => {
  const f = fixture(t);
  writeFileSync(join(f.ledgerDir, "ledger.2026-09-30T12-00-00-000Z.ndjson"), f.input.replace("projector-cost", "archived-cost"));
  const cpuUsage = process.threadCpuUsage.bind(process);
  const tickCpu: number[] = [];
  t.mock.method(process, "threadCpuUsage", (previous?: NodeJS.CpuUsage) => {
    const used = cpuUsage(previous);
    if (previous) tickCpu.push((used.user + used.system) / 1_000);
    return used;
  });
  f.ticker.tick();
  assert.deepEqual(f.costs(), []);
  f.advance(100);
  f.ticker.tick();
  assert.equal(f.costs().length, 2);
  for (const [index, instance] of ["core", "sibling"].entries()) {
    const row = f.costs()[index]!;
    assert.equal(row.instance, instance);
    assert.equal(row.ticks, 2);
    assert.equal(row.rows_ingested, instance === "core" ? 2 : 1);
    assert.equal(row.files_read, instance === "core" ? 2 : 1);
    assert.equal(row.cpu_ms, tickCpu[index]! + tickCpu[index + 2]!);
    assert.ok(Number(row.wall_ms) > 0);
  }
  f.ticker.tick();
  assert.equal(f.costs().length, 2);
  f.advance(100);
  f.ticker.tick();
  assert.equal(f.costs().length, 4);
  assert.equal(f.costs()[2]!.ticks, 2);
  assert.equal(f.costs()[2]!.rows_ingested, 0);
  assert.equal(f.costs()[2]!.files_read, 0);
});

test("the production default rolls up projector costs after one minute", t => {
  const f = fixture(t, { projectorCostIntervalMs: undefined });
  f.ticker.tick();
  f.advance(59_999);
  f.ticker.tick();
  assert.deepEqual(f.costs(), []);
  f.advance(1);
  f.ticker.tick();
  assert.equal(f.costs().length, 2);
  assert.equal(f.costs()[0]!.ticks, 3);
});

test("W1-T16795 criterion 2: no ticks emit nothing and CPU between ticks is excluded", t => {
  const f = fixture(t);
  f.advance(1_000);
  assert.deepEqual(f.costs(), []);
  const cpuUsage = process.threadCpuUsage.bind(process);
  const deltas: number[] = [];
  t.mock.method(process, "threadCpuUsage", (previous?: NodeJS.CpuUsage) => {
    const used = cpuUsage(previous);
    if (previous) deltas.push((used.user + used.system) / 1_000);
    return used;
  });
  f.ticker.tick();
  assert.equal(f.costs().length, 2);
  f.ticker.tick();
  const before = cpuUsage();
  while (cpuUsage(before).user + cpuUsage(before).system < 30_000) Math.sqrt(Math.random());
  f.advance(100);
  f.ticker.tick();
  assert.equal(deltas.length, 6);
  assert.deepEqual(f.costs().map(row => row.cpu_ms), [deltas[0], deltas[1], deltas[2]! + deltas[4]!, deltas[3]! + deltas[5]!]);
  const beforeOff = f.costs().length;
  writeFileSync(readModelSwitchesPath(f.stateDir), JSON.stringify({ projector: "off", views: {} }));
  f.advance(10_000);
  f.ticker.tick();
  assert.equal(f.costs().length, beforeOff);
});

test("W1-T16795 criterion 3: cost recording preserves projected rows and published view data", t => {
  const f = fixture(t, { views: [{ name: "cost-proof", version: 1,
    materialize: ctx => [{ key: "", data: ctx.instances[0]!.db!.prepare("SELECT ts_ms, CAST(h AS TEXT) AS h FROM seen ORDER BY ts_ms, h").all(), sources: [] }],
  }] });
  const referenceDir = readModelFixtureDir(t, "projector-cost-reference");
  const db = openProjectorReadModel(referenceDir, "core", f.clock);
  closeReadModelFixture(t, () => db.close());
  const got = acquireLease(db, { holder: "reference", clock: f.clock });
  assert.ok(got.ok);
  const reference = createLedgerProjector({ db, lease: got.lease, ledgerDir: f.ledgerDir, clock: f.clock });
  for (let tick = 0; tick < 2; tick++) {
    reference.tick();
    f.ticker.tick();
    const expected = db.prepare("SELECT ts_ms, CAST(h AS TEXT) AS h FROM seen ORDER BY ts_ms, h").all();
    const bodies = f.messages.flatMap(message => message.type === "body" && message.entry.view === "cost-proof" ? [message.entry.body.data] : []);
    assert.ok(bodies.length > 0);
    assert.deepEqual(bodies.at(-1), expected);
    f.advance(100);
    if (tick === 0) appendFileSync(f.ledger, `${JSON.stringify({ ts: f.clock.iso(), step: "run.end", run_id: "projector-cost" })}\n`);
  }
  assert.equal(f.costs()[0]!.rows_ingested, 2);
  assert.equal(readFileSync(f.ledger, "utf8").split("\n").filter(Boolean).length, 2);
});
