import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { makeTempDir } from "#src/lib/tmp.js";
import { acquireLease, flushReadModelTransactions } from "#src/lib/read-model-db.js";
import { openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { createReadModelTicker, readModelSwitchesPath, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import { INBOX_VIEW_NAME, INBOX_VIEW_SECTIONS } from "#src/lib/inbox-view.js";
import { viewKey } from "#src/lib/views.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function fixture(t: TestContext, repo?: string) {
  const stateDir = makeTempDir("read-model-materialize-w1-t19112");
  const closers: Array<() => unknown> = [];
  t.after(async () => { for (const close of closers.reverse()) await close(); await flushReadModelTransactions(); rmSync(stateDir, { recursive: true, force: true }); });
  let now = Date.now();
  const clock = { now: () => now, iso: () => new Date(now).toISOString(), date: () => new Date(now) };
  const messages: ReadModelWorkerMessage[] = [];
  writeFileSync(join(stateDir, "ledger.ndjson"), ""); mkdirSync(join(stateDir, "read-model"));
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ views: { inbox: "serve" } }));
  const common = { stateDir, instances: [{ name: "core", ledgerDir: stateDir, ...(repo ? { repo } : {}) }], holder: "fixture-owner", clock, views: [], oracle: "off" as const, tickMs: 1, post: (m: ReadModelWorkerMessage) => { messages.push(m); } };
  const projector = createReadModelTicker(common), views = createReadModelTicker({ ...common, viewsOnly: true });
  closers.push(() => { views.release(); projector.release(); });
  projector.start(); projector.tick();
  const observed = messages.filter(m => m.type === "state").at(-1)!;
  if (observed.type !== "state") throw new Error("no state");
  views.start(); views.observe(observed.instances); views.tick();
  const db = openProjectorReadModel(stateDir, "core", clock); closers.push(() => db.close());
  const snapshotKey = "a".repeat(64);
  // A complete one-page-per-section inbox population, as the slow lane produces it for a repository-scoped instance.
  const population = (value: string) => INBOX_VIEW_SECTIONS.map(section => ({ key: viewKey(new URLSearchParams({ section })),
    sources: [{ name: "inbox-store:core", asOf: clock.iso(), state: "fresh" as const }],
    data: { snapshotKey, section, items: [{ id: value }], counts: {}, page: { index: 0, of: 1, total: 1 } } }));
  const accept = (value: string) => views.accept(repo
    ? { view: INBOX_VIEW_NAME, version: 1, bodies: population(value) }
    : { view: "inbox", version: 1, bodies: [{ key: "fixture", data: { value }, sources: [] }] });
  const body = () => String(db.prepare(repo ? "SELECT body FROM view_body WHERE view='inbox' AND key='section=needsYou'" : "SELECT body FROM view_body WHERE view='inbox' AND key='fixture'").get()?.body);
  const failures = () => messages.filter(m => m.type === "log" && m.step === "read_model.materialize_failed").map(m => m.type === "log" ? m.extra : {});
  return { db, accept, body, failures, advance: (ms: number) => { now += ms; }, clock, views, observed };
}

async function holdPastOneDeadline(t: TestContext, path: string): Promise<void> {
  // A writer that holds the file past one busy deadline (5 s) but releases during the retry's wait.
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(join(REPO_ROOT, "test/fixtures/read-model-contention-worker.mjs"), { workerData: { path: path, gate: gate.buffer, exclusive: false } });
  const done = new Promise<void>((resolve, reject) => { worker.once("error", reject); worker.once("exit", () => resolve()); });
  t.after(() => { Atomics.store(gate, 0, 1); Atomics.notify(gate, 0); return done; });
  await new Promise<void>((resolve, reject) => { worker.once("message", m => m.held ? resolve() : reject(new Error("no lock"))); worker.once("error", reject); });
  // The main thread blocks inside accept(); a second worker releases the holder 7 s in.
  const timer = new Worker("const{workerData:w}=require('node:worker_threads');setTimeout(()=>{const g=new Int32Array(w.gate);Atomics.store(g,0,1);Atomics.notify(g,0)},7000)", { eval: true, workerData: { gate: gate.buffer } });
  t.after(() => timer.terminate());
}

test("W1-T19112: read_model.materialize_failed no longer recurs", async t => {
  const f = fixture(t);
  f.accept("positive");
  assert.match(f.body(), /positive/);
  await holdPastOneDeadline(t, f.db.path);
  f.accept("after-contention");
  assert.equal(f.failures().length, 0, "contention that outlasts one busy deadline is retried, not logged as a failure");
  assert.match(f.body(), /after-contention/);
});

test("W1-T19112: read_model.materialize_failed no longer recurs for an inbox population batch", async t => {
  const f = fixture(t, "owner/repo");
  f.accept("positive");
  await holdPastOneDeadline(t, f.db.path);
  f.accept("after-contention");
  assert.equal(f.failures().length, 0, "the single inbox population transaction is retried after one busy deadline");
  assert.match(f.body(), /after-contention/);
});

test("W1-T19112: the symptom is still recorded when its failure occurs", t => {
  const f = fixture(t);
  f.accept("positive");
  f.advance(21_000);
  assert.equal(acquireLease(f.db, { holder: "foreign-owner", clock: f.clock }).ok, true);
  f.views.observe(f.observed.instances);
  f.views.tick(); f.accept("forbidden");
  assert.match(String(f.failures().at(-1)?.error), /lease_lost/);
  assert.match(f.body(), /positive/);
});
