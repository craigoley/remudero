import assert from "node:assert/strict";
import fs from "node:fs";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, mock, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { systemClock, type Clock } from "#src/lib/clock.js";
import { INBOX_STALE_AFTER_MS } from "#src/lib/inbox-freshness.js";
import { daemonInstanceRegistryPath } from "#src/lib/deployer.js";
import { createLedgerProjector, openProjectorReadModel, readModelDigest } from "#src/lib/ledger-projector.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import {
  ORACLE_AGREE_INTERVAL_MS,
  ORACLE_DRIFT_INTERVAL_MS,
  ORACLE_INGEST_SETTLE_MS,
  ORACLE_SEED_ROWS_PER_MS,
  READ_MODEL_CONSISTENCY_STEP,
  READ_MODEL_SELF_HEALED_STEP,
} from "#src/lib/read-model-consistency.js";
import { acquireLease, flushReadModelTransactions, releaseLease, writeSourceSnapshot, SOURCE_SNAPSHOT_DDL } from "#src/lib/read-model-db.js";
import { coldAnalyticsSnapshot } from "#src/lib/analytics-route.js";
import { analyticsSourceBodies } from "#src/lib/analytics-view.js";
import { AGENT_QUALIFICATION_GENERATION, agentViewKey, type AgentProposalsBody, type AgentViewData } from "#src/lib/agent-view.js";
import { buildReadModelViewRoutes, shownReadiness, viewKey, viewMode, type ViewBody } from "#src/lib/views.js";
import { snapshotCursor } from "#src/lib/read-page.js";
import { shadowReadiness, viewShadowPath, type ViewShadowState } from "#src/lib/view-shadow.js";
import { readShadowCounters } from "#src/lib/view-shadow-store.js";
import { createService } from "#src/lib/service.js";
import {
  READ_MODEL_CHECK_SHARE,
  READ_MODEL_LEASE_RENEW_MS,
  READ_MODEL_SWITCH_RECHECK_MS,
  classifyReadModelWait,
  createReadModelTicker,
  createReadModelWorker,
  ledgerSource,
  loadCommittedViewBodies,
  readModelBodyKey,
  readModelSwitchesPath,
  readReadModelSwitches,
  runReadModelWorker,
  readModelStatusView,
  type ReadModelBodyEntry,
  type ReadModelView,
  type ReadModelWorkerMessage,
} from "#src/lib/read-model-worker.js";
import { buildServeServer, readModelInstances, resolveConsoleSha, stopServeReadModel, type ServeDeps } from "#src/lib/serve.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { INBOX_VIEW_NAME, INBOX_VIEW_SECTIONS, INBOX_VIEW_VERSION, INBOX_QUALIFICATION_POPULATION_META, inboxShadowPopulation, refreshInboxClassification } from "#src/lib/inbox-view.js";
import type { PanelGraphDeps } from "#src/lib/panel-graph.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { assertWallClockBound } from "#test/helpers/wall-clock-bound.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

const T0 = Date.parse("2026-09-30T12:00:00.000Z");
const LIVE = "ledger.ndjson";

test("W1-T17133 criterion 1: a worker that never reported ready classifies as worker-startup", () => {
  for (const bodyArrived of [false, true]) {
    assert.equal(classifyReadModelWait({ workerReady: false, bodyArrived, firstEtag: 'W/"first"', refetchEtag: 'W/"next"' }), "worker-startup");
  }
});

test("W1-T17133 criterion 2: a ready worker with no body classifies as body-delivery", () => {
  assert.equal(classifyReadModelWait({ workerReady: true, bodyArrived: false, firstEtag: null, refetchEtag: null }), "body-delivery");
  assert.equal(classifyReadModelWait({ workerReady: true, bodyArrived: false, firstEtag: 'W/"first"', refetchEtag: 'W/"next"' }), "body-delivery");
});

test("W1-T17133 criterion 3: a delivered body with no refetch ETag classifies as etag-publication", () => {
  for (const refetchEtag of [null, undefined, "", 'W/"first"']) {
    assert.equal(classifyReadModelWait({ workerReady: true, bodyArrived: true, firstEtag: 'W/"first"', refetchEtag }), "etag-publication");
  }
  assert.equal(classifyReadModelWait({ workerReady: true, bodyArrived: true, firstEtag: null, refetchEtag: null }), "etag-publication");
});

test("a read-model wait completes only with a ready worker, delivered body and new refetch ETag", () => {
  for (const firstEtag of [null, undefined, 'W/"first"']) {
    assert.equal(classifyReadModelWait({ workerReady: true, bodyArrived: true, firstEtag, refetchEtag: 'W/"next"' }), "ok");
  }
});

test("the live Inbox consumer holds mismatched population messages and recovers only on matching evidence", async t => {
  const stateDir = makeTempDir("inbox-population-messages"), repository = "craigoley/remudero", snapshotKey = "b".repeat(64);
  const population = inboxPopulation(snapshotKey, 1, "population-sibling"), generation = population.population.generation;
  let worker: ReturnType<typeof createReadModelWorker> | undefined;
  onReadModelClose(t, () => { worker?.stop(); rmSync(stateDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });
  mkdirSync(join(stateDir, "read-model")); writeFileSync(join(stateDir, LIVE), "");
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ views: { inbox: "auto" } }));
  const file = join(stateDir, "population-worker.mjs"), scope = { instance: "core", repository };
  const body = population.find(entry => entry.key === "section=needsYou")!;
  const siblings = population.filter(entry => entry !== body);
  const db = openProjectorReadModel(stateDir, "core");
  db.exec("CREATE TABLE IF NOT EXISTS view_body(view TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL, generation INTEGER NOT NULL, etag TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(view,key)) WITHOUT ROWID");
  for (const entry of population) {
    db.prepare("INSERT INTO view_body(view,key,version,generation,etag,body) VALUES(?,?,?,?,?,?)")
      .run(entry.view, entry.key, entry.version, entry.generation, entry.etag, JSON.stringify(entry.body));
    db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)").run(`view_qualification:${JSON.stringify([entry.view, entry.key])}`,
      JSON.stringify({ etag: entry.etag, qualificationGeneration: entry.qualificationGeneration }));
  }
  db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)").run(INBOX_QUALIFICATION_POPULATION_META, JSON.stringify(population.population));
  db.close();
  const status = { view: "read-model", key: "", version: 1, generation: 1, etag: 'W/"population-status"',
    body: { view: "read-model", version: 1, generatedAt: new Date().toISOString(), asOf: null, stale: false, sources: [], data: { shadow: [{ view: "inbox", ready: true, reason: "controlled qualified consumer input", samples: 3000, lastRealMs: null, qualificationGeneration: generation }] } } };
  writeFileSync(file, `import { parentPort } from "node:worker_threads";
const scope=${JSON.stringify(scope)},generation=${JSON.stringify(generation)},snapshotKey=${JSON.stringify(snapshotKey)};
parentPort.postMessage({type:"body",entry:${JSON.stringify(body)}});
for (const entry of ${JSON.stringify(siblings)}) parentPort.postMessage({type:"body",entry});
parentPort.postMessage({type:"body",entry:${JSON.stringify(status)}});
parentPort.postMessage({type:"qualification",view:"inbox",generation,snapshotKey,scope});
let phase=0;const timer=setInterval(()=>{},1000);
parentPort.on("message",message=>{if(message.type==="stop"){clearInterval(timer);parentPort.close();return;}
if(message.type==="shadow"){phase++;parentPort.postMessage({type:"qualification",view:"inbox",generation,snapshotKey,scope:phase===1?{...scope,repository:"craigoley/remudero-site"}:scope});}});
`);
  const logs: string[] = [];
  worker = createReadModelWorker({ stateDir, instances: [{ name: "core", ledgerDir: stateDir, repo: repository }], workerUrl: pathToFileURL(file), every: () => () => {}, log: step => { logs.push(step); } });
  const until = async (done: () => boolean) => { const deadline = Date.now() + 15000; while (!done() && Date.now() < deadline) await sleep(10); assert.ok(done(), "the controlled worker message arrived"); };
  worker.start(); await until(() => viewMode(worker, "inbox") === "serve");
  assert.equal(viewMode(worker, "inbox"), "serve", "positive control: the consumer accepted the matching scope, body, snapshot and readiness row");
  worker.shadow({ view: "inbox", key: body.key, requests: 0 });
  await until(() => logs.includes("read_model.qualification_unknown"));
  assert.equal(viewMode(worker, "inbox"), "shadow", "a still-present READY row cannot override mismatched source evidence");
  assert.equal(worker.shadowIdentity?.("inbox", body.key)?.key, undefined);
  worker.shadow({ view: "inbox", key: body.key, requests: 0 });
  await until(() => viewMode(worker, "inbox") === "serve");
  assert.ok(worker.shadowIdentity?.("inbox", body.key)?.key);
});

test("W1-T9244: default worker and HTTP serve complete cached proposals without side effects", async (t) => {
  const stateDir = scratch(t, "agent-record-worker");
  const now = Date.now(), asOf = new Date(now - 60_000).toISOString(), repository = "owner/repo";
  writeFileSync(join(stateDir, LIVE), "");
  const db = openProjectorReadModel(stateDir, "core");
  db.exec(SOURCE_SNAPSHOT_DDL);
  const lease = acquireLease(db, { holder: "proposal-source-fixture" });
  assert.ok(lease.ok);
  const cold = coldAnalyticsSnapshot();
  const snapshot = { ...cold, asOf, consoleV1: { ...cold.consoleV1, metrics: [{ key: "runs.completed" as const, class: "observed" as const, value: 10 }, { key: "tokens.total" as const, class: "provider_reported" as const, value: 1_000_000 }] } };
  writeSourceSnapshot(db, lease.lease, { instance: "core", ok: true, asOf, bodies: analyticsSourceBodies(snapshot, repository) });
  releaseLease(db, lease.lease);
  db.close();
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ views: { agent: "serve" } }));
  const messages: ReadModelWorkerMessage[] = [];
  const worker = createReadModelWorker({ stateDir, instances: [{ name: "core", ledgerDir: stateDir, repo: repository }], tickMs: 20, observe: (msg) => void messages.push(msg) });
  onReadModelClose(t, () => worker.stop());
  worker.start();
  const key = agentViewKey("core", "proposals"), deadline = Date.now() + 30_000;
  while (!worker.body("agent", key) && Date.now() < deadline) await sleep(20);
  const entry = worker.body("agent", key)!;
  assert.ok(entry, `${classifyReadModelWait({ workerReady: messages.some(msg => msg.type === "state"), bodyArrived: !!entry, firstEtag: null, refetchEtag: null })}: actual default worker commits the proposals part`);
  assert.equal(entry.qualificationGeneration, AGENT_QUALIFICATION_GENERATION);
  const body = (entry.body.data as AgentViewData).body as AgentProposalsBody;
  assert.equal(body.proposals?.length, 1, "positive new candidate with empty durable history");
  assert.equal(body.records?.[0]?.detail.state, "reported");
  assert.equal(body.coverage?.complete, 1);
  assert.deepEqual(body.records?.[0]?.durable, { state: "unregistered" });
  assert.equal(worker.stop(), true);
  const restarted = createReadModelWorker({ stateDir, instances: [{ name: "core", ledgerDir: stateDir, repo: repository }] });
  assert.deepEqual(restarted.body("agent", key)?.body.data, entry.body.data, "restart restores the exact generated observation");
  assert.equal(restarted.body("agent", key)?.qualificationGeneration, AGENT_QUALIFICATION_GENERATION, "warm boot restores producer provenance without relabeling");
  const source = { body: (view: string, key?: string) => restarted.body(view, key), judge: restarted.judge, switches: restarted.switches };
  const server = createService({ tokens: { read: "r", write: "w" }, routes: buildReadModelViewRoutes({ legacy: [], readModelViews: ["agent"], requiredParams: { agent: ["instance", "part"] }, readModel: source }) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onReadModelClose(t, () => { server.closeAllConnections(); server.close(); });
  const before = readFileSync(join(stateDir, LIVE), "utf8"), store = openProjectorReadModel(stateDir, "core");
  const digest = readModelDigest(store);
  const originalRead = fs.readFileSync;
  const reads = mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    assert.ok(!String(args[0]).startsWith(stateDir), "HTTP reads no source file or ledger");
    return originalRead.apply(fs, args as never);
  });
  const writes = mock.method(fs, "writeFileSync", () => assert.fail("HTTP writes no file"));
  const appends = mock.method(fs, "appendFileSync", () => assert.fail("HTTP appends no ledger decision"));
  syncBuiltinESMExports();
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/views/agent?instance=core&part=proposals`;
    const response = await fetch(url, { headers: { authorization: "Bearer r" } });
    assert.equal(response.status, 200);
    const served = await response.json() as ViewBody<AgentViewData>;
    assert.deepEqual(served.data.body, body);
    assert.equal(served.data.repository, repository);
    const same = await fetch(url, { headers: { authorization: "Bearer r", "if-none-match": response.headers.get("etag")! } });
    assert.equal(same.status, 304);
    assert.equal((await fetch(url)).status, 401, "cached records do not bypass authentication");
  } finally {
    reads.mock.restore(); writes.mock.restore(); appends.mock.restore(); syncBuiltinESMExports();
  }
  assert.equal(readFileSync(join(stateDir, LIVE), "utf8"), before);
  assert.deepEqual(readModelDigest(store), digest, "GET preserves persisted facts and fold state");
  assert.equal(Number(store.prepare("SELECT count(*) AS n FROM fact WHERE step LIKE 'panel.%'").get()?.n), 0);
  store.close();
  assert.ok(!messages.some((msg) => msg.type === "log" && /provider|proposal_registered|proposal_decision/.test(msg.step)));
});

test("default agent worker and warm boot refuse old generation readiness and compare current matched producers", async (t) => {
  const stateDir = makeTempDir("agent-generation-worker");
  let worker: ReturnType<typeof createReadModelWorker> | undefined;
  onReadModelClose(t, () => { worker?.stop(); rmSync(stateDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });
  const now = Date.now(), day = 24 * 60 * 60_000, asOf = new Date(now - 60_000).toISOString(), repository = "owner/repo";
  writeFileSync(join(stateDir, LIVE), "");
  const db = openProjectorReadModel(stateDir, "core");
  db.exec(SOURCE_SNAPSHOT_DDL);
  const lease = acquireLease(db, { holder: "generation-source-fixture" });
  assert.ok(lease.ok);
  const cold = coldAnalyticsSnapshot();
  const snapshot = { ...cold, asOf, consoleV1: { ...cold.consoleV1, metrics: [{ key: "runs.completed" as const, class: "observed" as const, value: 10 }, { key: "tokens.total" as const, class: "provider_reported" as const, value: 1_000_000 }] } };
  writeSourceSnapshot(db, lease.lease, { instance: "core", ok: true, asOf, bodies: analyticsSourceBodies(snapshot, repository) });
  releaseLease(db, lease.lease);
  db.close();
  const old: ViewShadowState = { requests: 7, firstRequestMs: now - 2 * day, samples: 3000, diffs: { legacy_horizon: 0, timing: 0, dedupe: 0, real: 0 }, streakSamples: 3000, streakSinceMs: now - 2 * day, lastRealMs: null, streakKeys: ["oldShape"] };
  assert.equal(shadowReadiness("agent", old, now).ready, true);
  const path = viewShadowPath(stateDir);
  writeFileSync(path, JSON.stringify({ agent: old }));
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ views: { agent: "auto" } }));
  // The genuine old, unbound status producer persists its ready body; this is not a mocked route reading.
  const prior = createReadModelTicker({ stateDir, instances: [{ name: "core", ledgerDir: stateDir, repo: repository }], views: [readModelStatusView], post: () => {} });
  try { prior.tick(); } finally { prior.release(); }
  const messages: ReadModelWorkerMessage[] = [];
  worker = createReadModelWorker({ stateDir, instances: [{ name: "core", ledgerDir: stateDir, repo: repository }], tickMs: 20, observe: (msg) => void messages.push(msg) });
  assert.equal((worker.body("read-model")!.body.data as { shadow: Array<{ ready: boolean }> }).shadow[0]!.ready, true, "positive warm old-body control");
  assert.equal(viewMode(worker, "agent"), "shadow", "before start, routes refuse the old ready body");
  assert.deepEqual([shownReadiness(worker, "agent")?.ready, shownReadiness(worker, "agent")?.samples], [false, 0]);
  worker.start();
  const key = agentViewKey("core", "proposals"), deadline = Date.now() + 30_000;
  while ((!worker.body("agent", key) || shownReadiness(worker, "agent")?.qualificationGeneration !== AGENT_QUALIFICATION_GENERATION) && Date.now() < deadline) await sleep(20);
  const entry = worker.body("agent", key);
  assert.ok(entry, "the actual default factory built proposals");
  assert.equal(entry.qualificationGeneration, AGENT_QUALIFICATION_GENERATION);
  assert.equal(((entry.body.data as AgentViewData).body as AgentProposalsBody).coverage?.complete, 1, "fully supported source positive control");
  worker.shadow({ view: "agent", key, requests: 0 });
  const nativeBody = () => worker!.body("read-model")!.body;
  const nativeRow = () => (nativeBody().data as { shadow?: Array<{ view: string; samples: number; skipped?: number; qualificationGeneration?: string }> }).shadow?.find((s) => s.view === "agent");
  while ((nativeRow()?.samples !== 1 || nativeRow()?.qualificationGeneration !== AGENT_QUALIFICATION_GENERATION) && Date.now() < deadline) await sleep(20);
  const measured = Object.values(readShadowCounters(path, true)?.states ?? {}).find((s) => s.qualificationGeneration === AGENT_QUALIFICATION_GENERATION);
  assert.ok(measured, "one native comparator received the default worker's pair");
  assert.deepEqual([measured.samples, measured.streakSamples, measured.diffs.real, measured.streakKeys], [1, 1, 0, [key]], "equal current producer pair begins its own streak, not 3001 samples");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).agent, old, "old qualified history survives actual worker comparison");
  assert.equal(nativeRow()?.samples, 1, "status publishes the actual current-generation receipt");
  t.diagnostic(JSON.stringify({ nativeAgentReadinessFixture: "fresh", clockMs: Date.now(), body: nativeBody() }));
  worker.shadow({ view: "agent", key, requests: 0, legacy: { data: entry.body.data, asOfMs: Date.now(), qualificationGeneration: "old-record-contract" } });
  while (nativeRow()?.skipped !== 1 && Date.now() < deadline) await sleep(20);
  assert.deepEqual([nativeRow()?.samples, nativeRow()?.skipped], [1, 1], "actual worker refusal preserves counters and publishes named diagnostic fields");
  t.diagnostic(JSON.stringify({ nativeAgentReadinessFixture: "mismatch", clockMs: Date.now(), body: nativeBody() }));
  assert.equal(viewMode(worker, "agent"), "shadow");
  assert.ok(!messages.some((msg) => msg.type === "log" && msg.step === "view.auto_promoted"), "old readiness never grants promotion");
  assert.equal(worker.stop(), true);
  worker = undefined;
  const restarted = createReadModelWorker({ stateDir, instances: [{ name: "core", ledgerDir: stateDir, repo: repository }] });
  assert.equal(restarted.body("agent", key)?.qualificationGeneration, AGENT_QUALIFICATION_GENERATION);
  assert.equal(viewMode(restarted, "agent"), "shadow", "same-generation one-sample warm boot is still not ready");
  const stored = openProjectorReadModel(stateDir, "core");
  try {
    stored.prepare("UPDATE meta SET v = ? WHERE k = ?").run(JSON.stringify({ etag: "wrong-etag", qualificationGeneration: AGENT_QUALIFICATION_GENERATION }), `view_qualification:${JSON.stringify(["agent", key])}`);
  } finally { stored.close(); }
  const mismatched = createReadModelWorker({ stateDir, instances: [{ name: "core", ledgerDir: stateDir, repo: repository }] });
  assert.equal(mismatched.body("agent", key)?.qualificationGeneration, undefined, "provenance for another exact body cannot relabel a warm body");
  assert.match(mismatched.body("agent", key)?.qualificationReason!, /another body ETag/);
  const ownReady = { ready: true, reason: "same-generation qualified control", samples: 3000, lastRealMs: null, qualificationGeneration: AGENT_QUALIFICATION_GENERATION };
  const statusEntry = restarted.body("read-model")!;
  const qualifiedSource = {
    body: (view: string, bodyKey?: string) => view === "read-model" ? { ...statusEntry, body: { ...statusEntry.body, data: { shadow: [{ view: "agent", ...ownReady }] } } } : mismatched.body(view, bodyKey),
    judge: mismatched.judge, switches: mismatched.switches, qualificationGeneration: mismatched.qualificationGeneration,
  };
  assert.equal(shownReadiness(qualifiedSource, "agent")?.ready, true, "current ready status is a positive route control, not a runtime receipt");
  const server = createService({ tokens: { read: "r", write: "w" }, routes: buildReadModelViewRoutes({ legacy: [], readModelViews: ["agent"], readModel: qualifiedSource }) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onReadModelClose(t, () => { server.closeAllConnections(); server.close(); });
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/views/agent?${key}`, { headers: { authorization: "Bearer r" } });
  assert.equal(response.status, 404, "even current ready status cannot serve an unqualified exact body in auto mode");
  assert.match((await response.json() as { reason: string }).reason, /no matched body for current generation/);
  const unrelated = openProjectorReadModel(stateDir, "core");
  try { unrelated.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(`view_qualification:${JSON.stringify(["read-model", ""])}`, "{"); }
  finally { unrelated.close(); }
  const named: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const partial = createReadModelWorker({ stateDir, instances: [{ name: "core", ledgerDir: stateDir, repo: repository }], log: (step, extra) => void named.push({ step, extra }) });
  assert.equal(partial.bodies.size, mismatched.bodies.size, "one unrelated metadata parse failure cannot erase valid warm rows");
  assert.deepEqual(partial.body("agent", key)?.body, entry.body, "valid sibling data remains cached");
  assert.equal(partial.body("read-model")?.qualificationReason, "stored qualification metadata is not valid JSON");
  assert.ok(named.some((event) => event.step === "read_model.qualification_unknown" && event.extra?.view === "read-model"));
  const controls = openProjectorReadModel(stateDir, "core");
  try {
    for (const [metadata, reason] of [[null, "metadata is malformed"], [[], "metadata is malformed"], [{ etag: statusEntry.etag, qualificationGeneration: 3 }, "generation is malformed"], [{ etag: statusEntry.etag, qualificationGeneration: "" }, "generation is malformed"], [{ etag: statusEntry.etag, qualificationGeneration: "x".repeat(161) }, "generation is malformed"]] as const) {
      controls.prepare("UPDATE meta SET v = ? WHERE k = ?").run(JSON.stringify(metadata), `view_qualification:${JSON.stringify(["read-model", ""])}`);
      const loaded = loadCommittedViewBodies(stateDir, "core");
      assert.equal(loaded.bodies.length, partial.bodies.size);
      assert.ok(loaded.bodies.find((body) => body.view === "read-model")?.qualificationReason?.includes(reason));
    }
    controls.prepare("UPDATE meta SET v = ? WHERE k = ?").run(JSON.stringify({ etag: statusEntry.etag, qualificationGeneration: null }), `view_qualification:${JSON.stringify(["read-model", ""])}`);
    assert.equal(loadCommittedViewBodies(stateDir, "core").bodies.find((body) => body.view === "read-model")?.qualificationReason, undefined, "explicit unqualified metadata is not malformed");
  } finally { controls.close(); }
});

type TestCtx = { after: (fn: () => void) => void };

function scratch(t: TestCtx, kind: string): string {
  const dir = readModelFixtureDir(t, kind).dir;
  return dir;
}

function steppedClock(start = T0): { clock: Clock; advance: (ms: number) => void } {
  let ms = start;
  return {
    clock: { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString() },
    advance: (by) => void (ms += by),
  };
}

/** `n` rows from `startMs`, one millisecond apart; every other row is a fact step. */
function rows(n: number, startMs: number, tag = "r"): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const step = i % 2 === 0 ? "run.start" : "worker.activity";
    out.push(JSON.stringify({ ts: new Date(startMs + i).toISOString(), step, task_id: `T${i % 500}`, run_id: `${tag}-${i}`, note: "x".repeat(120) }));
  }
  return out;
}

function text(lines: string[]): string {
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function archiveName(ms: number): string {
  return `ledger.${new Date(ms).toISOString().replace(/[:.]/g, "-")}.ndjson.gz`;
}

/** A ledger dir of `archives` gzip rotations of `perArchive` rows each, plus a live file. */
function corpus(dir: string, archives: number, perArchive: number, live: number): { total: number; newestTs: string } {
  mkdirSync(dir, { recursive: true });
  let at = T0 - 86_400_000;
  for (let a = 0; a < archives; a++) {
    writeFileSync(join(dir, archiveName(at + perArchive)), gzipSync(text(rows(perArchive, at, `a${a}`))));
    at += perArchive;
  }
  const liveRows = rows(live, at, "live");
  writeFileSync(join(dir, LIVE), text(liveRows));
  return { total: archives * perArchive + live, newestTs: new Date(at + live - 1).toISOString() };
}

function collect(): { messages: ReadModelWorkerMessage[]; post: (m: ReadModelWorkerMessage) => void; logs: (step: string) => Array<Record<string, unknown>> } {
  const messages: ReadModelWorkerMessage[] = [];
  return {
    messages,
    post: (m) => void messages.push(m),
    logs: (step) => messages.flatMap((m) => (m.type === "log" && m.step === step ? [m.extra] : [])),
  };
}

function lastState(messages: ReadModelWorkerMessage[]) {
  const states = messages.filter((m) => m.type === "state");
  const last = states[states.length - 1];
  assert.ok(last && last.type === "state", "the ticker posted a state");
  return last;
}

function tableCount(stateDir: string, instance: string, table: string): number {
  const db = openProjectorReadModel(stateDir, instance);
  try {
    return Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
  } finally {
    db.close();
  }
}

const PROBE_MS = 5;

/** Samples the main loop every {@link PROBE_MS}: each sample is how late its timer fired. Unlike
 *  monitorEventLoopDelay, a stall that begins in the same turn as the probe is still counted. */
function loopProbe(): { stop: () => { samples: number; p99Ms: number; maxMs: number } } {
  const lags: number[] = [];
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    lags.push(Math.max(0, now - last - PROBE_MS));
    last = now;
  }, PROBE_MS);
  return {
    stop: () => {
      clearInterval(timer);
      lags.push(Math.max(0, performance.now() - last - PROBE_MS));
      const sorted = [...lags].sort((a, b) => a - b);
      return { samples: lags.length, p99Ms: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))] ?? 0, maxMs: sorted[sorted.length - 1] ?? 0 };
    },
  };
}

test("serve's main loop lag stays below its same-run inline control while the worker rebuilds", async (t) => {
  const ledgerDir = scratch(t, "rmw-lag-ledger");
  const { total, newestTs } = corpus(ledgerDir, 6, 20_000, 5_000);

  // Positive control: the same rebuild run on the main thread holds the loop, so the probe can see a stall.
  const inlineState = scratch(t, "rmw-lag-inline");
  // Unbudgeted: the control is the whole rebuild in one tick, however loaded the machine is.
  const inline = createReadModelTicker({ stateDir: inlineState, instances: [{ name: "core", ledgerDir }], post: () => {}, tickBudgetMs: Number.POSITIVE_INFINITY });
  const control = loopProbe();
  inline.tick();
  const inlineLag = control.stop();
  inline.release();
  assert.ok(inlineLag.maxMs >= 50, `the control must stall the loop it measures; the inline rebuild held it only ${inlineLag.maxMs.toFixed(1)} ms`);
  assert.equal(tableCount(inlineState, "core", "seen"), total, "the control rebuilt every row");

  const stateDir = scratch(t, "rmw-lag-state");
  const handle = createReadModelWorker({ stateDir, instances: [{ name: "core", ledgerDir }], tickMs: 50 });
  onReadModelClose(t, () => handle.stop());
  const probe = loopProbe();
  const started = performance.now();
  handle.start();
  const deadline = started + 120_000;
  while (handle.state().instances.get("core")?.newestTs !== newestTs && performance.now() < deadline) await sleep(20);
  const elapsedMs = performance.now() - started;
  const lag = probe.stop();
  assert.equal(handle.state().instances.get("core")?.newestTs, newestTs, "the worker finished the rebuild");
  const facts = `over a ${elapsedMs.toFixed(0)} ms worker rebuild of ${total} rows (${lag.samples} samples); inline the same rebuild held the loop ${inlineLag.maxMs.toFixed(0)} ms`;
  t.diagnostic(`main-loop lag p99 ${lag.p99Ms.toFixed(1)} ms, max ${lag.maxMs.toFixed(1)} ms ${facts}`);
  assertWallClockBound(lag.maxMs, Math.max(250, inlineLag.maxMs / 2), `main-loop lag max ${lag.maxMs.toFixed(1)} ms ${facts}: one stall as long as the inline rebuild hides inside a p99`);
  assertWallClockBound(lag.p99Ms, Math.max(50, inlineLag.p99Ms / 2), `main-loop lag p99 ${lag.p99Ms.toFixed(1)} ms ${facts}`);
  assert.ok(lag.samples >= elapsedMs / (PROBE_MS * 4), `the probe must have sampled the loop throughout the rebuild; it took ${lag.samples} samples in ${elapsedMs.toFixed(0)} ms`);
  assert.equal(handle.stop(), true, "the worker confirmed its stop");
  assert.equal(tableCount(stateDir, "core", "seen"), total, "the worker rebuilt every row");
});

test("the worker writes nothing while the projector switch reads off", (t) => {
  const ledgerDir = scratch(t, "rmw-off-ledger");
  const stateDir = scratch(t, "rmw-off-state");
  corpus(ledgerDir, 1, 10, 4);
  const { clock, advance } = steppedClock();
  const sink = collect();
  const ticker = createReadModelTicker({ stateDir, instances: [{ name: "core", ledgerDir }], clock, post: sink.post });
  onReadModelClose(t, () => ticker.release());
  ticker.tick();
  const before = { seen: tableCount(stateDir, "core", "seen"), bodies: tableCount(stateDir, "core", "view_body"), generation: lastState(sink.messages).instances[0]?.generation };
  assert.equal(before.seen, 14);

  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ projector: "off" }));
  appendFileSync(join(ledgerDir, LIVE), text(rows(5, T0, "after")));
  advance(READ_MODEL_SWITCH_RECHECK_MS);
  ticker.tick();
  const off = lastState(sink.messages);
  assert.equal(off.switches.projector, "off");
  assert.equal(off.instances[0]?.reason, "projector switched off");
  assert.equal(off.instances[0]?.generation, before.generation, "no transaction ran");
  assert.equal(tableCount(stateDir, "core", "seen"), before.seen, "no row was applied while off");
  assert.equal(tableCount(stateDir, "core", "view_body"), before.bodies, "no body was persisted while off");
  const lastBody = sink.messages.filter((m) => m.type === "body").pop();
  assert.ok(lastBody?.type === "body" && lastBody.entry.body.stale, "the views keep serving, marked stale");

  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ projector: "on" }));
  advance(READ_MODEL_SWITCH_RECHECK_MS);
  ticker.tick();
  assert.equal(tableCount(stateDir, "core", "seen"), before.seen + 5, "switching back on applies the held rows");
});

test("a restarted worker serves its last committed bodies before its first tick", (t) => {
  const ledgerDir = scratch(t, "rmw-warm-ledger");
  const stateDir = scratch(t, "rmw-warm-state");
  corpus(ledgerDir, 1, 6, 2);
  const sink = collect();
  const ticker = createReadModelTicker({ stateDir, instances: [{ name: "core", ledgerDir }], post: sink.post });
  for (let pass = 0; pass < 8 && !sink.messages.some((m) => m.type === "body" && m.entry.view === "read-model"); pass++) ticker.tick();
  assert.equal(ticker.release(), 1);
  const posted = sink.messages.filter((m) => m.type === "body" && m.entry.view === "read-model").pop();
  assert.ok(posted?.type === "body");

  const logs: string[] = [];
  const restarted = createReadModelWorker({ stateDir, instances: [{ name: "core", ledgerDir }], log: (step) => void logs.push(step) });
  const warm = restarted.bodies.get(readModelBodyKey("read-model"));
  // Its build start is not persisted: a stored body's build is over, and its start belongs to that run's latency.
  const stored = { ...posted.entry };
  delete stored.buildStartedMs;
  assert.deepEqual(warm, stored, "the committed body is served as the worker posted it");
  assert.equal(restarted.state().at, undefined, "no tick has run");
  assert.deepEqual(logs, ["read_model.warm_boot", "read_model.switch_absent", "read_model.process_mode"], "no switch file: every view dark, the reason and the process mode ledgered");
  assert.equal(restarted.stop(), false, "a never-started worker has nothing to confirm");

  const cold = loadCommittedViewBodies(scratch(t, "rmw-cold"), "core");
  assert.deepEqual(cold.bodies, []);
  assert.match(cold.reason ?? "", /no committed view bodies/);
});

test("the worker releases its leases when serve stops", async (t) => {
  const ledgerDir = scratch(t, "rmw-release-ledger");
  const stateDir = scratch(t, "rmw-release-state");
  corpus(ledgerDir, 1, 4, 1);
  const logs: Array<[string, Record<string, unknown> | undefined]> = [];
  const handle = createReadModelWorker({ stateDir, instances: [{ name: "core", ledgerDir }], tickMs: 20, log: (step, extra) => void logs.push([step, extra]) });
  handle.start();
  handle.start();
  const deadline = Date.now() + 30_000;
  while (handle.state().instances.get("core")?.lease !== "held" && Date.now() < deadline) await sleep(20);
  assert.equal(handle.state().instances.get("core")?.lease, "held");
  const db = openProjectorReadModel(stateDir, "core");
  onReadModelClose(t, () => db.close());
  assert.equal(acquireLease(db, { holder: "successor" }).ok, false, "while the worker runs, a successor is refused");
  assert.equal(handle.stop(), true);
  assert.equal(acquireLease(db, { holder: "successor" }).ok, true, "after the stop, a successor takes the lease at once");
  assert.ok(logs.some(([step, extra]) => step === "read_model.stop" && extra?.confirmed === true));
  await sleep(50);
  assert.ok(logs.some(([step, extra]) => step === "read_model.stopped" && extra?.released === 1), JSON.stringify(logs));
  handle.start();
  assert.equal(handle.stop(), false, "a stopped handle does not respawn");
});

test("a projector error is logged and the instance backs off while the others keep ticking", (t) => {
  const good = scratch(t, "rmw-err-good");
  const stateDir = scratch(t, "rmw-err-state");
  const missing = join(scratch(t, "rmw-err-base"), "not-yet");
  corpus(good, 0, 0, 3);
  const { clock, advance } = steppedClock();
  const sink = collect();
  const ticker = createReadModelTicker({ stateDir, instances: [{ name: "core", ledgerDir: good }, { name: "site", ledgerDir: missing }], clock, tickMs: 100, post: sink.post, oracle: "off" });
  onReadModelClose(t, () => ticker.release());
  ticker.tick();
  let state = lastState(sink.messages);
  assert.equal(state.instances[0]?.reason, undefined);
  assert.equal(state.instances[0]?.generation, 1, "core ticked");
  assert.equal(state.instances[1]?.failures, 1);
  assert.match(state.instances[1]?.reason ?? "", /tick failed/);
  assert.deepEqual(sink.logs("read_model.tick_failed").map((l) => [l.instance, l.failures, l.backoffMs]), [["site", 1, 200]]);

  ticker.tick();
  assert.equal(sink.logs("read_model.tick_failed").length, 1, "inside its back-off the failing instance is not retried");
  advance(200);
  ticker.tick();
  assert.deepEqual(sink.logs("read_model.tick_failed").map((l) => l.backoffMs), [200, 400], "the back-off doubles");

  corpus(missing, 0, 0, 2);
  advance(400);
  ticker.tick();
  state = lastState(sink.messages);
  assert.equal(state.instances[1]?.failures, 0, "a good tick resets the back-off");
  assert.equal(state.instances[1]?.reason, undefined);
  assert.equal(state.instances[1]?.newestTs, new Date(T0 - 86_400_000 + 1).toISOString());
});

test("a lease held by another serve keeps this worker from writing and a stolen lease is retaken", (t) => {
  const ledgerDir = scratch(t, "rmw-lease-ledger");
  const stateDir = scratch(t, "rmw-lease-state");
  corpus(ledgerDir, 0, 0, 2);
  const { clock, advance } = steppedClock();
  const other = openProjectorReadModel(stateDir, "core", clock);
  onReadModelClose(t, () => other.close());
  assert.ok(acquireLease(other, { holder: "other-serve", clock }).ok);
  const sink = collect();
  // The oracle stays out of it: every tick here is a projector write the fence decides.
  const ticker = createReadModelTicker({ stateDir, instances: [{ name: "core", ledgerDir }], clock, holder: "me", post: sink.post, oracle: "off" });
  onReadModelClose(t, () => ticker.release());
  ticker.tick();
  let state = lastState(sink.messages).instances[0];
  assert.equal(state?.lease, "elsewhere");
  assert.match(state?.reason ?? "", /lease held by pid/);
  assert.equal(state?.generation, 0, "nothing was projected");

  advance(21_000);
  ticker.tick();
  state = lastState(sink.messages).instances[0];
  assert.equal(state?.lease, "held", "an expired lease passes to this worker");
  assert.equal(state?.heldBy, undefined);

  other.prepare("UPDATE lease SET holder = 'thief'").run();
  appendFileSync(join(ledgerDir, LIVE), text(rows(2, T0, "late")));
  advance(READ_MODEL_LEASE_RENEW_MS - 1);
  ticker.tick();
  state = lastState(sink.messages).instances[0];
  assert.equal(state?.lease, "none", "the fence refused the write and the lease is dropped");
  assert.match(String(sink.logs("read_model.tick_failed")[0]?.error), /lease_lost/);

  advance(READ_MODEL_LEASE_RENEW_MS);
  other.prepare("UPDATE lease SET expires_ms = 0").run();
  ticker.tick();
  assert.equal(lastState(sink.messages).instances[0]?.lease, "held");
  other.exec("DROP TABLE lease");
  assert.equal(ticker.release(), 0, "a release that fails is counted out");
  assert.match(String(sink.logs("read_model.release_failed")[0]?.error), /no such table/);
});

/** What `rmd read-model rebuild` does (#8081): build a side file, take the live lease, checkpoint, rename over. */
function rebuildAndSwap(stateDir: string, ledgerDir: string, clock: Clock, step: "fence" | "swap" | "both" = "both"): void {
  const livePath = join(stateDir, "read-model", "core.v1.sqlite");
  if (step !== "swap") {
    const live = openProjectorReadModel(stateDir, "core", clock);
    live.prepare("UPDATE lease SET holder = 'rebuild-cli', expires_ms = ?").run(clock.now() + 20_000);
    live.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    live.close();
  }
  if (step === "fence") return;
  const sideRoot = join(stateDir, "read-model", `rebuild-core-${clock.now()}`);
  const side = openProjectorReadModel(sideRoot, "core", clock);
  const got = acquireLease(side, { holder: "rebuild-cli", clock });
  assert.ok(got.ok);
  createLedgerProjector({ ledgerDir, db: side, lease: got.lease, clock }).tick();
  releaseLease(side, got.lease);
  side.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const sidePath = side.path;
  side.close();
  renameSync(sidePath, livePath);
}

function digestOf(stateDir: string): string {
  const db = openProjectorReadModel(stateDir, "core");
  try {
    return readModelDigest(db);
  } finally {
    db.close();
  }
}

test("after a CLI rebuild swaps the file the worker resumes against the new file with no lost or duplicate rows", async (t) => {
  const ledgerDir = scratch(t, "rmw-swap-ledger");
  const stateDir = scratch(t, "rmw-swap-state");
  corpus(ledgerDir, 1, 10, 4);
  const { clock, advance } = steppedClock();
  const sink = collect();
  const ticker = createReadModelTicker({ stateDir, instances: [{ name: "core", ledgerDir }], clock, holder: "worker", tickMs: 100, post: sink.post, oracle: "off" });
  onReadModelClose(t, () => ticker.release());
  ticker.tick();
  assert.equal(tableCount(stateDir, "core", "seen"), 14);

  // The worker is fenced off before the rename: its write rolls back, it closes, and it reopens the new file.
  rebuildAndSwap(stateDir, ledgerDir, clock, "fence");
  appendFileSync(join(ledgerDir, LIVE), text(rows(3, T0, "fenced")));
  ticker.tick();
  assert.match(String(sink.logs("read_model.tick_failed")[0]?.error), /lease_lost/);
  rebuildAndSwap(stateDir, ledgerDir, clock, "swap");
  appendFileSync(join(ledgerDir, LIVE), text(rows(2, T0 + 10, "after-swap")));
  advance(200);
  ticker.tick();
  assert.equal(lastState(sink.messages).instances[0]?.lease, "held", "the worker took the new file's lease");
  assert.equal(tableCount(stateDir, "core", "seen"), 19);

  // An idle worker never writes, so the fence cannot tell it: the replaced inode does.
  rebuildAndSwap(stateDir, ledgerDir, clock);
  appendFileSync(join(ledgerDir, LIVE), text(rows(4, T0 + 20, "idle-swap")));
  ticker.tick();
  assert.equal(sink.logs("read_model.reopened").length, 1, "the rename was noticed by its inode");
  assert.equal(lastState(sink.messages).instances[0]?.reason, undefined);

  // The final count opens and closes a writable connection. Watch its real publisher acknowledgement
  // so the test can detect a missing drain even if the filesystem delete happens to win the race.
  let publicationRetired = false;
  const postMessage = Worker.prototype.postMessage;
  const publication = t.mock.method(Worker.prototype, "postMessage", function (
    this: Worker, ...args: Parameters<Worker["postMessage"]>
  ) {
    const [{ id }] = args;
    const acknowledge = (message: { id: string; closed: boolean; failed: boolean }) => {
      if (message.id !== id || !message.closed) return;
      publicationRetired = !message.failed;
      this.off("message", acknowledge);
    };
    this.on("message", acknowledge);
    postMessage.apply(this, args);
  });
  try {
    assert.equal(tableCount(stateDir, "core", "seen"), 23, "no row lost and none doubled");
  } finally {
    publication.mock.restore();
  }

  // The design's full rollback deletes state/read-model/: the worker rebuilds from the ledger.
  // The delete waits for the transaction publisher thread to drain first. Otherwise that thread can
  // re-create `core.v1.sqlite.transactions/` under the recursive delete, and its final rmdir fails ENOTEMPTY.
  await flushReadModelTransactions();
  assert.equal(publicationRetired, true, "the publisher retired the final connection before deletion");
  rmSync(join(stateDir, "read-model"), { recursive: true, force: true });
  ticker.tick();
  assert.equal(sink.logs("read_model.reopened").length, 2, "a deleted file reads as replaced");
  assert.equal(tableCount(stateDir, "core", "seen"), 23, "and is rebuilt whole");

  const clean = scratch(t, "rmw-swap-clean");
  const fresh = createReadModelTicker({ stateDir: clean, instances: [{ name: "core", ledgerDir }], clock, post: () => {} });
  fresh.tick();
  fresh.release();
  ticker.release();
  assert.equal(digestOf(stateDir), digestOf(clean), "the resumed store digests equal to a clean rebuild");
});

test("a stop requested mid-rebuild rolls back the open transaction without a failure", (t) => {
  const ledgerDir = scratch(t, "rmw-stop-ledger");
  const stateDir = scratch(t, "rmw-stop-state");
  corpus(ledgerDir, 2, 5, 0);
  let calls = 0;
  const sink = collect();
  const ticker = createReadModelTicker({ stateDir, instances: [{ name: "core", ledgerDir }, { name: "site", ledgerDir }], post: sink.post, stopRequested: () => ++calls > 2 });
  ticker.tick();
  assert.equal(sink.logs("read_model.tick_failed").length, 0);
  assert.equal(sink.messages.some((m) => m.type === "state"), false, "a stopping tick posts nothing further");
  assert.equal(ticker.release(), 1);
  assert.equal(tableCount(stateDir, "core", "seen"), 5, "the first archive committed and the second rolled back");
});

test("the switch file keeps its last good reading and a view switched off is not materialized", (t) => {
  const stateDir = scratch(t, "rmw-switch-state");
  const ledgerDir = scratch(t, "rmw-switch-ledger");
  corpus(ledgerDir, 0, 0, 1);
  const path = readModelSwitchesPath(stateDir);
  assert.deepEqual(readReadModelSwitches(path), { ok: true, switches: { projector: "on", views: {} }, mtimeMs: 0, absent: `no switch file at ${path}` });
  mkdirSync(path, { recursive: true });
  assert.match(String((readReadModelSwitches(path) as { reason: string }).reason), /unreadable/);
  rmSync(path, { recursive: true });
  writeFileSync(path, "{ not json");
  assert.match(String((readReadModelSwitches(path) as { reason: string }).reason), /not JSON/);
  writeFileSync(path, JSON.stringify({ views: { "read-model": "sideways" } }));
  assert.match(String((readReadModelSwitches(path) as { reason: string }).reason), /mode "sideways"/);
  writeFileSync(path, JSON.stringify({ projector: "maybe" }));
  assert.match(String((readReadModelSwitches(path) as { reason: string }).reason), /projector has mode/);
  writeFileSync(path, "null");
  assert.equal(readReadModelSwitches(path).ok, true);

  const { clock, advance } = steppedClock();
  const sink = collect();
  const throws: ReadModelView = { name: "broken", version: 1, materialize: () => { throw new Error("boom"); } };
  const counted: ReadModelView = { name: "counted", version: 1, materialize: () => [{ key: "", data: { n: 1 }, sources: [] }] };
  const ticker = createReadModelTicker({ stateDir, instances: [{ name: "core", ledgerDir }], clock, views: [throws, counted], post: sink.post });
  onReadModelClose(t, () => ticker.release());
  // W1-T5896: a view with no switch is not built, so the broken one is switched on to show its failure is logged.
  writeFileSync(path, JSON.stringify({ views: { counted: "off", broken: "shadow" } }));
  ticker.tick();
  assert.deepEqual(sink.messages.filter((m) => m.type === "body"), [], "a view switched off is not materialized");
  assert.deepEqual(sink.logs("read_model.materialize_failed"), [{ view: "broken", error: "boom" }]);

  writeFileSync(path, "{ half written");
  advance(READ_MODEL_SWITCH_RECHECK_MS);
  ticker.tick();
  assert.equal(sink.logs("read_model.switch_unreadable").length, 1);
  assert.deepEqual(lastState(sink.messages).switches.views, { counted: "off", broken: "shadow" }, "an unreadable file keeps the last good switches");
  assert.equal(sink.messages.filter((m) => m.type === "body").length, 0);

  writeFileSync(path, JSON.stringify({ views: { counted: "serve" } }));
  advance(READ_MODEL_SWITCH_RECHECK_MS);
  ticker.tick();
  ticker.tick();
  assert.equal(sink.messages.filter((m) => m.type === "body").length, 1, "one body, and an unchanged body is not re-posted");
});

test("the switch reader does not follow a symlink to a different file", (t) => {
  const root = scratch(t, "rmw-switch-symlink");
  const path = join(root, "switches.json");
  const target = join(root, "outside.json");
  writeFileSync(target, JSON.stringify({ projector: "off" }));
  symlinkSync(target, path);
  const result = readReadModelSwitches(path);
  assert.equal(result.ok, false);
  assert.match(String((result as { reason: string }).reason), /unreadable/);
});

test("the switch reader rejects a file changed during its descriptor read", (t) => {
  const root = scratch(t, "rmw-switch-changed");
  const path = join(root, "switches.json");
  writeFileSync(path, JSON.stringify({ projector: "off" }));
  const realReadFileSync = fs.readFileSync.bind(fs);
  const readSpy = t.mock.method(fs, "readFileSync", (target: unknown, ...rest: unknown[]) => {
    const body = realReadFileSync(target as string, ...(rest as []));
    if (typeof target === "number") appendFileSync(path, "\n");
    return body;
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(readReadModelSwitches(path), { ok: false, reason: "switch file changed while being read" });
  } finally {
    readSpy.mock.restore();
    syncBuiltinESMExports();
  }
});

test("the ledger source reads stale when its projector is behind or has not ticked", () => {
  const base = { instance: "core", generation: 3, lease: "held" as const, failures: 0, newestTs: "2026-09-30T11:59:00.000Z" };
  assert.deepEqual(ledgerSource({ ...base, tickedAt: T0 }, T0 + 1_000), { name: "ledger:core", asOf: base.newestTs, state: "fresh", kind: "ledger", instance: "core", budgetMs: 10_000, lagMs: 1_000 });
  assert.equal(ledgerSource({ ...base, tickedAt: T0 }, T0 + 12_000).reason, "projector 12 s behind");
  assert.equal(ledgerSource({ ...base, tickedAt: T0, reason: "tick failed: x" }, T0 + 12_000).reason, "projector 12 s behind: tick failed: x");
  assert.equal(ledgerSource({ ...base, tickedAt: T0, reason: "unread archives: a" }, T0).state, "stale");
  assert.equal(ledgerSource(base, T0).reason, "projector has not ticked yet");
  assert.equal(ledgerSource({ ...base, reason: "lease held by pid 1 on h" }, T0).reason, "lease held by pid 1 on h");
});

test("the worker branch ticks until a stop message and then signals its release", async (t) => {
  const ledgerDir = scratch(t, "rmw-branch-ledger");
  const stateDir = scratch(t, "rmw-branch-state");
  corpus(ledgerDir, 0, 0, 2);
  const signal = new SharedArrayBuffer(8);
  const posted: ReadModelWorkerMessage[] = [];
  let onMessage: ((msg: { type?: string }) => void) | undefined;
  let closed = 0;
  let failOnce = true;
  const port = {
    on: (_event: "message", run: (msg: { type?: string }) => void) => void (onMessage = run),
    postMessage: (m: unknown) => {
      const message = m as ReadModelWorkerMessage;
      if (message.type === "state" && failOnce) {
        failOnce = false;
        throw new Error("port closed");
      }
      posted.push(message);
    },
    close: () => void closed++,
  };
  runReadModelWorker(port, { kind: "remudero-read-model", stateDir, instances: [{ name: "core", ledgerDir }], tickMs: 5, signal, escalationRepository: "craigoley/remudero" });
  const deadline = Date.now() + 10_000;
  while (!posted.some((m) => m.type === "state") && Date.now() < deadline) await sleep(5);
  assert.ok(posted.some((m) => m.type === "log" && m.step === "read_model.tick_failed" && m.extra.error === "port closed"), "a failing tick is logged and the loop goes on");
  onMessage?.({ type: "noise" });
  onMessage?.({ type: "stop" });
  onMessage?.({ type: "stop" });
  const flags = new Int32Array(signal);
  assert.deepEqual([flags[0], flags[1], closed], [1, 1, 1]);
  assert.ok(posted.some((m) => m.type === "log" && m.step === "read_model.stopped" && m.extra.released === 1));

  const second = new SharedArrayBuffer(8);
  const quiet = { on: () => undefined, postMessage: () => undefined, close: () => void closed++ };
  runReadModelWorker(quiet, { kind: "remudero-read-model", stateDir, instances: [{ name: "core", ledgerDir }], tickMs: 5, signal: second });
  Atomics.store(new Int32Array(second), 0, 1);
  const until = Date.now() + 10_000;
  while (Atomics.load(new Int32Array(second), 1) !== 1 && Date.now() < until) await sleep(5);
  assert.equal(Atomics.load(new Int32Array(second), 1), 1, "a stop flag alone ends the loop");
});

test("a worker that dies is respawned with a doubling back-off and a silent one times out its stop", async (t) => {
  const stateDir = scratch(t, "rmw-respawn-state");
  const logs: Array<[string, Record<string, unknown> | undefined]> = [];
  const dying = createReadModelWorker({
    stateDir, instances: [{ name: "core", ledgerDir: stateDir }], tickMs: 10,
    workerUrl: new URL("data:text/javascript,throw new Error('worker boom')"),
    log: (step, extra) => void logs.push([step, extra]),
  });
  dying.start();
  const deadline = Date.now() + 20_000;
  while (logs.filter(([step]) => step === "read_model.worker_exited").length < 2 && Date.now() < deadline) await sleep(10);
  dying.stop();
  const exits = logs.filter(([step]) => step === "read_model.worker_exited").map(([, extra]) => [extra?.deaths, extra?.respawnInMs]);
  assert.deepEqual(exits.slice(0, 2), [[1, 20], [2, 40]]);
  assert.ok(logs.some(([step, extra]) => step === "read_model.worker_failed" && /worker boom/.test(String(extra?.error))));

  const silent = createReadModelWorker({ stateDir, instances: [{ name: "core", ledgerDir: stateDir }], stopWaitMs: 50, workerUrl: new URL("data:text/javascript,setInterval(() => {}, 1000)") });
  silent.start();
  await sleep(100);
  assert.equal(silent.stop(), false, "an unconfirmed stop is reported, bounded");
});

test("rmd serve starts the read-model worker for every registry instance and stops it on shutdown", async (t) => {
  const root = scratch(t, "rmw-serve");
  const stateDir = join(root, "state");
  const stateBase = join(root, "instances");
  mkdirSync(stateDir, { recursive: true });
  const coreCorpus = corpus(stateDir, 0, 0, 3);
  const siteCorpus = corpus(join(stateBase, "site", "state"), 0, 0, 2);
  mkdirSync(join(root, ".remudero"), { recursive: true });
  const row = (name: string, repo: string) => [`  ${name}:`, `    repo: ${repo}`, "    project: remudero", `    github_repo: craigoley/${repo}`, `    state_dir: /host/${name}-state`].join("\n");
  writeFileSync(daemonInstanceRegistryPath(root), ["instances:", row("core", "remudero"), row("site", "remudero-site"), ""].join("\n"));
  const ledgerPath = join(stateDir, LIVE);
  const planPath = join(root, "plan.yaml");
  writeFileSync(planPath, "[]\n");
  const github = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
  const deps: ServeDeps = {
    board: { plan: { tasks: [], byId: new Map() }, ledgerPath, github },
    panelGraph: { root, planPath, ledgerPath, github: { prView: () => null }, statusGithub: github, ratify: { approve: () => {}, reframe: () => {} } },
    ledgerPath,
    issues: { close: () => {} },
    fleetControlRoot: root,
    questionsRoot: root,
    tokens: { read: "read-token", write: "write-token" },
    consoleSha: "aaaaaaaa",
    resolveCurrentSha: () => "aaaaaaaa",
    gatewayCheckout: async () => ({ state: "clean" }) as never,
    githubAppRefresh: { start: () => ({ armed: false, stop() {} }) as never },
    instances: { stateBase },
    readModel: { tickMs: 20 },
  };
  assert.deepEqual(readModelInstances(deps), [
    { name: "core", ledgerDir: stateDir, boardRoot: root, feedbackRoot: root, planPath },
    { name: "site", ledgerDir: join(stateBase, "site", "state"), boardRoot: join(stateBase, "site"), repo: "craigoley/remudero-site",
      inbox: { instance: "site", repository: "craigoley/remudero-site", root: join(stateBase, "site", "repos", "remudero-site"),
        planPath: join(stateBase, "site", "repos", "remudero-site", "plan", "tasks.yaml"),
        ledgerPath: join(stateBase, "site", "state", "ledger.ndjson"), inboxRoot: join(stateBase, "site") } },
  ]);
  const server = buildServeServer(deps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onReadModelClose(t, () => {
    server.closeAllConnections();
    server.close();
  });
  assert.ok((server.address() as AddressInfo).port > 0);
  const siteDb = join(stateDir, "read-model", "site.v1.sqlite");
  const deadline = Date.now() + 30_000;
  while (!existsSync(siteDb) && Date.now() < deadline) await sleep(20);
  await sleep(200);
  assert.equal(stopServeReadModel(server), true, "the SIGTERM path releases the worker's leases");
  // Serve appends rows of its own to each instance's ledger while it runs, so count only the rows the corpus wrote.
  const seenUpTo = (instance: string, newestTs: string): number => {
    const db = openProjectorReadModel(stateDir, instance);
    onReadModelClose(t, () => db.close());
    return Number(db.prepare("SELECT count(*) AS n FROM seen WHERE ts_ms <= ?").get(Date.parse(newestTs))?.n);
  };
  assert.equal(seenUpTo("site", siteCorpus.newestTs), 2, "the site instance was projected into its own DB under core's state");
  assert.equal(seenUpTo("core", coreCorpus.newestTs), 3);
  assert.equal(stopServeReadModel(buildServeServer({ ...deps, readModel: undefined })), false, "no worker runs unless serve asks for one");
});

test("a serve that exits for a due restart stops the read-model worker and releases its lease first", async (t) => {
  const root = scratch(t, "rmw-restart");
  const stateDir = join(root, "state");
  corpus(stateDir, 0, 0, 3);
  const ledgerPath = join(stateDir, LIVE);
  const github = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
  let recheck: () => void = () => {};
  const exits: number[] = [];
  const server = buildServeServer({
    board: { plan: { tasks: [], byId: new Map() }, ledgerPath, github },
    panelGraph: { root, planPath: join(root, "plan.yaml"), ledgerPath, github: { prView: () => null }, statusGithub: github, ratify: { approve: () => {}, reframe: () => {} } },
    ledgerPath,
    issues: { close: () => {} },
    fleetControlRoot: root,
    questionsRoot: root,
    tokens: { read: "read-token", write: "write-token" },
    consoleSha: resolveConsoleSha(),
    githubAppRefresh: { start: () => ({ armed: false, stop() {} }) as never },
    gatewayCheckout: async () => ({ state: { head: "a".repeat(40), behindBy: 2, dirty: false, checkedAt: new Date(T0).toISOString() }, restartDue: true }),
    // The drain's backstop path: a hung client (an SSE stream) outlives the bound, so the drain ends
    // with the server still open and its "close" handler has not stopped the worker.
    staleExitSeams: {
      scheduleRecheck: (run) => ((recheck = run), () => {}),
      drain: () => Promise.resolve(),
      exit: (code) => void exits.push(code, leases()),
    },
    readModel: { tickMs: 20 },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onReadModelClose(t, () => {
    server.closeAllConnections();
    if (server.listening) server.close();
  });
  const db = openProjectorReadModel(stateDir, "core");
  onReadModelClose(t, () => db.close());
  const leases = (): number => Number(db.prepare("SELECT count(*) AS n FROM lease").get()?.n);
  const coreDb = join(stateDir, "read-model", "core.v1.sqlite");
  const deadline = Date.now() + 30_000;
  while (!(existsSync(coreDb) && tableCount(stateDir, "core", "seen") >= 3) && Date.now() < deadline) await sleep(20);
  assert.equal(leases(), 1, "the control: the running worker holds the lease");
  recheck();
  const until = Date.now() + 10_000;
  while (exits.length === 0 && Date.now() < until) await sleep(10);
  assert.deepEqual(exits, [0, 0], "the due restart exited, and no lease was held at that instant");
});

/** The oracle's metric rows, which the ticker appends to core's ledger in `stateDir`. */
function oracleRows(stateDir: string): Array<Record<string, unknown>> {
  const path = join(stateDir, LIVE);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((r) => r.step === READ_MODEL_CONSISTENCY_STEP || r.step === READ_MODEL_SELF_HEALED_STEP);
}

function checkWindows(stateDir: string): Array<[number, number]> {
  return oracleRows(stateDir).filter((r) => r.step === READ_MODEL_CONSISTENCY_STEP && Array.isArray(r.window))
    .map((r) => (r.window as string[]).map((iso) => Date.parse(iso)) as [number, number]);
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SLICE_BUDGET_MS = 10 / ORACLE_SEED_ROWS_PER_MS;

/** Eight days of rows every three hours up to an hour before T0: an archive, then the live file. */
function spreadRows(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const at = (k: number) => T0 - 8 * DAY + k * 3 * HOUR;
  const line = (k: number) => JSON.stringify({ ts: new Date(at(k)).toISOString(), step: k % 2 ? "run.start" : "worker.activity", task_id: `T${k}`, run_id: `s-${k}` });
  const all = Array.from({ length: 8 * 8 - 2 }, (_, k) => line(k));
  writeFileSync(join(dir, archiveName(at(31))), gzipSync(text(all.slice(0, 32))));
  writeFileSync(join(dir, LIVE), text(all.slice(32)));
}

function checkFixture(t: TestCtx, extra: { escalation?: { issues: IssueGateway; ledgerPath: string; runId: string }; clock?: Clock } = {}) {
  const ledgerDir = scratch(t, "rmw-check-ledger");
  const stateDir = scratch(t, "rmw-check-state");
  spreadRows(ledgerDir);
  const c = collect();
  const stepped = steppedClock();
  const clock = extra.clock ?? stepped.clock;
  // Marks settle at once here, and a slice holds about ten rows (the seed rate over 0.2 ms): the
  // settle period and the slice sizing have tests of their own.
  const make = () => createReadModelTicker({
    stateDir, instances: [{ name: "core", ledgerDir }], post: c.post, clock, holder: "serve-a", ingestSettleMs: 0, oracleSliceBudgetMs: SLICE_BUDGET_MS,
    ...(extra.escalation ? { escalation: extra.escalation } : {}),
  });
  let ticker = make();
  onReadModelClose(t, () => ticker.release());
  return {
    ledgerDir, stateDir, c, clock, advance: stepped.advance,
    get ticker() { return ticker; },
    restart: () => {
      ticker.release();
      ticker = make();
    },
  };
}

/** Ticks until `n` more checks have run (bounded), appending a fresh row before every tick. Each
 *  tick reports whether it projected (the row landed) and whether it checked (a metric row). */
function tickUntilChecks(f: ReturnType<typeof checkFixture>, n: number, maxTicks = 60): Array<{ projected: boolean; checked: boolean; at: number }> {
  const out: Array<{ projected: boolean; checked: boolean; at: number }> = [];
  const target = checkWindows(f.stateDir).length + n;
  for (let i = 0; i < maxTicks && checkWindows(f.stateDir).length < target; i++) {
    const at = f.clock.now();
    appendFileSync(join(f.ledgerDir, LIVE), `${JSON.stringify({ ts: new Date(at).toISOString(), step: "worker.activity", run_id: `tick-${at}-${i}` })}\n`);
    const seen = existsSync(join(f.stateDir, "read-model")) ? tableCount(f.stateDir, "core", "seen") : 0;
    const checks = checkWindows(f.stateDir).length;
    f.ticker.tick();
    out.push({ projected: tableCount(f.stateDir, "core", "seen") > seen, checked: checkWindows(f.stateDir).length > checks, at });
    f.advance(250);
  }
  assert.equal(checkWindows(f.stateDir).length, target, `${n} check(s) ran within ${maxTicks} ticks`);
  return out;
}

test("one cycle of row-count slice checks tiles the seven-day window exactly while the projector keeps projecting", (t) => {
  const f = checkFixture(t);
  // Ticks until a slice reaches the window's floor: the cycle's last.
  const ticks: ReturnType<typeof tickUntilChecks> = [];
  while (ticks.length < 200) {
    ticks.push(...tickUntilChecks(f, 1));
    const windows = checkWindows(f.stateDir);
    if (windows.at(-1)![0] === windows[0]![1] - 7 * DAY) break;
  }
  const checkTicks = ticks.filter((x) => x.checked);
  assert.ok(checkTicks.length >= 5 && checkTicks.every((x) => x.projected), "a slice never stops the projector: every tick that checked also projected its new row");
  const windows = checkWindows(f.stateDir);
  const end = windows[0]![1];
  assert.equal(end, ticks.find((x) => x.checked)!.at - 10 * 60_000, "the cycle ends at the closed-window edge of its first check");
  assert.ok(windows.length >= 5, `a week of about 8 rows a day took ${windows.length} slices of about ten rows`);
  for (let i = 1; i < windows.length; i++) assert.equal(windows[i]![1], windows[i - 1]![0] - 1, `slice ${i} ends just below slice ${i - 1}: no gap and no overlap`);
  assert.ok(windows.every(([t0, t1]) => t1 - t0 < 7 * DAY), "no slice is the whole window");
  assert.ok(oracleRows(f.stateDir).every((r) => r.outcome === "agree"));
  const checked = oracleRows(f.stateDir).reduce((sum, r) => sum + Number(r.compared), 0);
  const inWindow = openProjectorReadModel(f.stateDir, "core", f.clock);
  onReadModelClose(t, () => inWindow.close());
  assert.equal(checked, Number(inWindow.prepare("SELECT count(*) AS n FROM seen WHERE ts_ms BETWEEN ? AND ?").get(end - 7 * DAY, end)?.n), "every row of the window was compared exactly once");
  const cycle = windows.length;
  for (let i = 0; i < 10; i++) f.ticker.tick();
  assert.equal(checkWindows(f.stateDir).length, cycle, "a new cycle waits for the schedule hook after an agreeing cycle");
  f.advance(ORACLE_AGREE_INTERVAL_MS);
  tickUntilChecks(f, 1);
  assert.ok(checkWindows(f.stateDir)[cycle]![1] > end, "the next cycle ends later");
});

test("the slice cursor survives a worker restart and the next slice resumes the cycle", (t) => {
  const f = checkFixture(t);
  tickUntilChecks(f, 3);
  const third = checkWindows(f.stateDir)[2]!;
  f.restart();
  tickUntilChecks(f, 1);
  assert.equal(checkWindows(f.stateDir)[3]![1], third[0] - 1, "the restarted worker checks the slice just below the third");
});

test("the worker compares only rows ingested before a mark older than the settle period", (t) => {
  const ledgerDir = scratch(t, "rmw-settle-ledger");
  const stateDir = scratch(t, "rmw-settle-state");
  spreadRows(ledgerDir);
  const c = collect();
  const { clock, advance } = steppedClock();
  const titles: string[] = [];
  const issues: IssueGateway = { create: (title) => (titles.push(title), `https://github.com/craigoley/remudero/issues/${9000 + titles.length}`) };
  const ticker = createReadModelTicker({ stateDir, instances: [{ name: "core", ledgerDir }], post: c.post, clock, holder: "settle", escalation: { issues, ledgerPath: join(scratch(t, "rmw-settle-esc"), LIVE), runId: "rm" } });
  onReadModelClose(t, () => ticker.release());
  for (let i = 0; i < 5 && c.logs("read_model.consistency_deferred").length === 0; i++) ticker.tick();
  assert.equal(checkWindows(stateDir).length, 0, "no mark has settled yet: nothing is compared");
  assert.match(String(c.logs("read_model.consistency_deferred")[0]?.reason), /no ingest mark is 600000 ms old yet/);
  // Rows arrive late, after the mark, with event times deep inside the window: a late-cut rotation and a live append.
  const lateRow = (k: number) => JSON.stringify({ ts: new Date(T0 - 2 * DAY - k * HOUR).toISOString(), step: "run.start", task_id: `LATE-${k}`, run_id: `late-${k}` });
  advance(ORACLE_INGEST_SETTLE_MS);
  writeFileSync(join(ledgerDir, archiveName(T0 - DAY)), gzipSync(text([lateRow(1), lateRow(2)])));
  appendFileSync(join(ledgerDir, LIVE), text([lateRow(3)]));
  const rows = c.logs("read_model.consistency_deferred").length;
  for (let i = 0; i < 40 && checkWindows(stateDir).length === 0; i++) {
    ticker.tick();
    advance(250);
  }
  assert.equal(c.logs("read_model.consistency_deferred").length, rows, "the next check found a settled mark");
  const [metric] = oracleRows(stateDir);
  assert.equal(metric?.outcome, "agree", "the rows that arrived after the mark are not drift");
  assert.ok(Number(metric?.ingest_mark_age_ms) >= ORACLE_INGEST_SETTLE_MS, `the mark was ${metric?.ingest_mark_age_ms} ms old`);
  assert.equal(metric?.unsettled, 3, "the three late rows wait for a later mark");
  assert.deepEqual(titles, [], "nothing escalated");
  assert.equal(oracleRows(stateDir).filter((r) => r.step === READ_MODEL_SELF_HEALED_STEP).length, 0, "and nothing was healed");
});

test("the next slice waits in proportion to what the last one cost", (t) => {
  // Every read of this clock moves it 20 ms, so a check that reads it costs measurable time.
  let ms = T0;
  const clock: Clock = { now: () => (ms += 20), date: () => new Date(ms), iso: () => new Date(ms).toISOString() };
  const f = checkFixture(t, { clock });
  const ticks = tickUntilChecks(f, 2);
  const [first, second] = ticks.filter((x) => x.checked);
  const cost = Number(oracleRows(f.stateDir)[0]?.elapsed_ms);
  assert.ok(cost > 0, "the control: the first check cost clock time");
  assert.ok(second!.at - first!.at >= cost / READ_MODEL_CHECK_SHARE, `the second slice waited ${second!.at - first!.at} ms after one that cost ${cost} ms`);
});

test("the worker runs a due slice only as the lease holder", (t) => {
  const f = checkFixture(t);
  f.ticker.tick();
  f.ticker.tick();
  const other = openProjectorReadModel(f.stateDir, "core", f.clock);
  onReadModelClose(t, () => other.close());
  other.prepare("UPDATE lease SET holder = 'serve-b', expires_ms = ?").run(T0 + HOUR);
  f.advance(READ_MODEL_LEASE_RENEW_MS);
  f.ticker.tick();
  assert.equal(lastState(f.c.messages).instances[0]?.lease, "elsewhere");
  assert.equal(checkWindows(f.stateDir).length, 0, "a tick without the lease runs no check");
});

test("the consistency check never runs while a rebuild holds another generation", (t) => {
  const f = checkFixture(t);
  f.ticker.tick();
  f.ticker.tick();
  // A CLI rebuild in flight: a new generation beside the live file, holding that file's lease.
  const side = openProjectorReadModel(f.stateDir, "core", f.clock, String(T0));
  onReadModelClose(t, () => side.close());
  const got = acquireLease(side, { holder: "rebuild-4242-1", clock: f.clock });
  assert.ok(got.ok);
  f.ticker.tick();
  assert.equal(oracleRows(f.stateDir).length, 0, "due, but a rebuild is in flight");
  assert.match(String(f.c.logs("read_model.consistency_deferred")[0]?.reason), /rebuild-4242-1/);
  f.ticker.tick();
  f.ticker.tick();
  assert.equal(f.c.logs("read_model.consistency_deferred").length, 1, "a deferral waits out its back-off instead of asking every tick");
  releaseLease(side, got.lease);
  // A generation file that will not open counts as one being created only while it is fresh.
  const debris = join(f.stateDir, "read-model", "core.v1.g7.sqlite");
  writeFileSync(debris, "not a database");
  utimesSync(debris, (T0 + ORACLE_DRIFT_INTERVAL_MS) / 1000, (T0 + ORACLE_DRIFT_INTERVAL_MS) / 1000);
  f.advance(ORACLE_DRIFT_INTERVAL_MS);
  f.ticker.tick();
  f.ticker.tick();
  assert.match(String(f.c.logs("read_model.consistency_deferred")[1]?.reason), /core\.v1\.g7\.sqlite \(unreadable/);
  f.advance(ORACLE_DRIFT_INTERVAL_MS);
  tickUntilChecks(f, 1, 3);
  assert.equal(oracleRows(f.stateDir)[0]?.outcome, "agree", "the check runs once the rebuild lets go and the debris is stale");
});

test("a rebuild that fences the worker during its check makes it reopen the file", (t) => {
  const f = checkFixture(t);
  f.ticker.tick();
  f.ticker.tick();
  // The rebuild's fence lands after the projection tick that found a slice due, before the check writes.
  const rebuild = openProjectorReadModel(f.stateDir, "core", f.clock);
  onReadModelClose(t, () => rebuild.close());
  rebuild.prepare("UPDATE lease SET holder = 'rebuild-1', expires_ms = ?").run(T0 + 60_000);
  f.ticker.tick();
  assert.match(String(f.c.logs("read_model.tick_failed")[0]?.error), /lease/);
  assert.equal(f.c.logs("read_model.consistency_failed").length, 0, "a lost lease is the projector's reopen, not an oracle failure");
  assert.equal(lastState(f.c.messages).instances[0]?.lease, "none");
});

test("a drift the worker's windowed check detects is healed, and the next older slice heals its own gap without escalating", (t) => {
  const titles: string[] = [];
  const issues: IssueGateway = { create: (title) => (titles.push(title), `https://github.com/craigoley/remudero/issues/${9000 + titles.length}`) };
  const f = checkFixture(t, { escalation: { issues, ledgerPath: join(scratch(t, "rmw-check-esc"), LIVE), runId: "read-model" } });
  f.ticker.tick();
  const tamper = openProjectorReadModel(f.stateDir, "core");
  onReadModelClose(t, () => tamper.close());
  const corruptBefore = (ms: number) => tamper.prepare("UPDATE fact SET body = body || ' ' WHERE seq = (SELECT max(seq) FROM fact WHERE ts_ms < ?)").run(ms);
  corruptBefore(T0);
  f.ticker.tick();
  f.ticker.tick();
  assert.deepEqual(oracleRows(f.stateDir).map((r) => r.outcome ?? r.step), ["healed", READ_MODEL_SELF_HEALED_STEP], "the newest slice found the drift and healed it");
  assert.equal(tamper.prepare("SELECT count(*) AS n FROM fact WHERE body LIKE '% '").get()?.n, 0, "the corrupted fact was rebuilt from the ledger");
  assert.equal(titles.length, 0, "a first drift heals without asking anyone");
  // Just below the newest slice checked so far: inside the next one. A rolling slice reaching an OLDER part of history is
  // a first discovery, not a recurrence: escalating it filed #10884's 33 comments for one historical gap walked backward.
  // A re-drift of a healed window, or of rows written after the heal, still escalates (read-model-consistency.test.ts).
  corruptBefore(checkWindows(f.stateDir).at(-1)![0]);
  tickUntilChecks(f, 1);
  const checks = oracleRows(f.stateDir).filter((r) => r.step === READ_MODEL_CONSISTENCY_STEP);
  assert.equal(checks.at(-1)?.outcome, "healed", "the next older slice heals its own gap");
  assert.equal(titles.length, 0, "and asks no one");
});

test("a blind slice is logged and waits out its back-off without failing the projector", (t) => {
  const ledgerDir = scratch(t, "rmw-blind-ledger");
  const stateDir = scratch(t, "rmw-blind-state");
  mkdirSync(ledgerDir, { recursive: true });
  writeFileSync(join(ledgerDir, LIVE), text(rows(4, T0 - 30 * DAY)));
  const c = collect();
  const { clock, advance } = steppedClock();
  const ticker = createReadModelTicker({ stateDir, instances: [{ name: "core", ledgerDir }], post: c.post, clock, ingestSettleMs: 0 });
  onReadModelClose(t, () => ticker.release());
  ticker.tick();
  ticker.tick();
  assert.match(String(c.logs("read_model.consistency_failed")[0]?.error), /oracle_blind/);
  assert.equal(lastState(c.messages).instances[0]?.failures, 0, "an idle instance's blind oracle never backs its projector off");
  ticker.tick();
  ticker.tick();
  assert.equal(c.logs("read_model.consistency_failed").length, 1, "not retried every tick");
  advance(ORACLE_DRIFT_INTERVAL_MS);
  ticker.tick();
  ticker.tick();
  const failed = c.logs("read_model.consistency_failed");
  assert.equal(failed.length, 2, "retried after the back-off");
  assert.notDeepEqual(failed[1]?.window, failed[0]?.window, "the cursor moved past the blind slice");
});

test("a slice that cannot start is a tick failure of its instance and nothing is checked", (t) => {
  const f = checkFixture(t);
  f.ticker.tick();
  f.ticker.tick();
  // The lease is due for renewal as the slice starts, and its table is gone: the start throws.
  f.advance(READ_MODEL_LEASE_RENEW_MS);
  const other = openProjectorReadModel(f.stateDir, "core", f.clock);
  onReadModelClose(t, () => other.close());
  other.exec("DROP TABLE lease");
  f.ticker.tick();
  assert.match(String(f.c.logs("read_model.tick_failed")[0]?.error), /no such table: lease/);
  assert.equal(checkWindows(f.stateDir).length, 0, "no slice ran");
  assert.equal(lastState(f.c.messages).instances[0]?.checking, undefined, "and none is left marked as running");
});

/** Complete deterministic page data, qualified by the production population validator. */
function inboxPopulation(snapshotKey: string, needsYouPages: number, tag: string, filters: Record<string, string> = {}) {
  const generatedAt = new Date().toISOString();
  const entries = INBOX_VIEW_SECTIONS.flatMap(section => {
    const of = section === "needsYou" ? needsYouPages : 1;
    return Array.from({ length: of }, (_, index) => {
      const cursor = (offset: number) => snapshotCursor({ snapshotKey, section, offset });
      const key = viewKey(new URLSearchParams({ ...filters, section, ...(index > 0 ? { cursor: cursor(index) } : {}) }));
      return { view: INBOX_VIEW_NAME, key, version: 1, generation: 1, etag: `W/"${tag}-${section}-${index}"`,
        body: { view: INBOX_VIEW_NAME, version: 1, generatedAt, asOf: generatedAt, stale: false,
          sources: [{ name: "inbox-store:core", asOf: generatedAt, state: "fresh" as const }],
          data: { snapshotKey, section, items: [{ id: `${tag}-${section}-${index}` }], counts: {},
            page: { index, of, total: of, ...(index + 1 < of ? { next: cursor(index + 1) } : {}) } } } };
    });
  });
  return qualifyInboxEntries(entries);
}

function qualifyInboxEntries<T extends ReadModelBodyEntry>(entries: T[]) {
  const population = inboxShadowPopulation(entries.map(entry => ({ key: entry.key, data: entry.body.data, sources: entry.body.sources })),
    { instance: "core", repository: "craigoley/remudero" }, Date.now());
  return Object.assign(entries.map(entry => ({ ...entry, qualificationGeneration: population.generation })), { population });
}

/** A worker module that replays `script[spawn][step]`: the first step on boot, each next one per `shadow` request; `"exit"` ends that thread. */
function scriptedInboxWorker(t: TestContext, script: unknown[][][], populations: Array<ReadModelBodyEntry[] & { population: ReturnType<typeof inboxPopulation>["population"] }>) {
  const stateDir = makeTempDir("inbox-convergence"), scope = { instance: "core", repository: "craigoley/remudero" };
  const logs: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  let worker: ReturnType<typeof createReadModelWorker> | undefined;
  onReadModelClose(t, () => { worker?.stop(); rmSync(stateDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });
  mkdirSync(join(stateDir, "read-model")); writeFileSync(join(stateDir, LIVE), "");
  const scriptPath = join(stateDir, "script.json"), counter = join(stateDir, "spawns"), file = join(stateDir, "scripted-inbox-worker.mjs");
  writeFileSync(scriptPath, JSON.stringify(script));
  writeFileSync(file, `import { parentPort } from "node:worker_threads";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const script = JSON.parse(readFileSync(${JSON.stringify(scriptPath)}, "utf8"));
const spawn = existsSync(${JSON.stringify(counter)}) ? Number(readFileSync(${JSON.stringify(counter)}, "utf8")) + 1 : 1;
writeFileSync(${JSON.stringify(counter)}, String(spawn));
const steps = script[spawn - 1] ?? [[]];
let step = 0;
const run = () => { for (const message of steps[step] ?? []) { if (message === "exit") process.exit(1); parentPort.postMessage(message); } parentPort.postMessage({ type: "log", step: "fixture.step", extra: { spawn, step } }); };
run();
const timer = setInterval(() => {}, 1000);
parentPort.on("message", message => { if (message.type === "stop") { clearInterval(timer); parentPort.close(); return; } if (message.type === "shadow") { step++; run(); } });
`);
  worker = createReadModelWorker({ stateDir, instances: [{ name: "core", ledgerDir: stateDir, repo: scope.repository }], workerUrl: pathToFileURL(file), tickMs: 5, stopWaitMs: 50,
    every: () => () => {}, log: (step, extra) => { logs.push({ step, extra }); } });
  const commitStep = (messages: unknown[], override?: ReturnType<typeof inboxPopulation>) => {
    const population = override ?? populations.find(entries => messages.some(message => {
      const candidate = message as { type?: string; generation?: string };
      return candidate.type === "qualification" && candidate.generation === entries.population.generation;
    }));
    if (!population) return;
    const db = openProjectorReadModel(stateDir, scope.instance);
    try {
      db.exec("CREATE TABLE IF NOT EXISTS view_body(view TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL, generation INTEGER NOT NULL, etag TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(view,key)) WITHOUT ROWID");
      db.exec("BEGIN IMMEDIATE");
      db.prepare("DELETE FROM view_body WHERE view = ?").run(INBOX_VIEW_NAME);
      for (const entry of population) {
        db.prepare("INSERT INTO view_body(view,key,version,generation,etag,body) VALUES(?,?,?,?,?,?)")
          .run(entry.view, entry.key, entry.version, entry.generation, entry.etag, JSON.stringify(entry.body));
        db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)").run(`view_qualification:${JSON.stringify([entry.view, entry.key])}`,
          JSON.stringify({ etag: entry.etag, qualificationGeneration: entry.qualificationGeneration }));
      }
      db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)").run(INBOX_QUALIFICATION_POPULATION_META, JSON.stringify(population.population));
      db.exec("COMMIT");
    } finally { db.close(); }
  };
  commitStep(script[0]![0]!);
  let currentSpawn = 1, currentStep = 0;
  const reached = async (spawn: number, step: number) => {
    const deadline = Date.now() + 15000, seen = () => logs.some(log => log.step === "fixture.step" && log.extra?.spawn === spawn && log.extra?.step === step);
    while (!seen() && Date.now() < deadline) await sleep(10);
    assert.ok(seen(), `the scripted worker reached spawn ${spawn} step ${step}`);
    currentSpawn = spawn; currentStep = step;
  };
  const inboxKeys = () => [...worker!.bodies.values()].filter(entry => entry.view === INBOX_VIEW_NAME).map(entry => entry.key).sort();
  return { worker, scope, logs, reached, inboxKeys, advance: (population?: ReturnType<typeof inboxPopulation>) => {
    const next = script[currentSpawn - 1]?.[currentStep + 1] ?? [];
    commitStep(next.includes("exit") ? script[currentSpawn]?.[0] ?? [] : next, population);
    worker!.shadow({ view: INBOX_VIEW_NAME, key: "section=needsYou", requests: 0 });
  } };
}

const INBOX_S1 = "a".repeat(64), INBOX_S2 = "b".repeat(64);
const qualified = (generation: string, snapshotKey: string, scope: { instance: string; repository: string }) => ({ type: "qualification", view: INBOX_VIEW_NAME, generation, snapshotKey, scope });

test("cached inbox pages converge after a committed population replaces the producer", async t => {
  const first = inboxPopulation(INBOX_S1, 3, "first"), replacement = inboxPopulation(INBOX_S2, 1, "replacement");
  const INBOX_G1 = first.population.generation, INBOX_G2 = replacement.population.generation;
  const status = { view: "read-model", key: "", version: 1, generation: 1, etag: 'W/"status"', body: { view: "read-model", version: 1, generatedAt: new Date().toISOString(), asOf: null, stale: false, sources: [], data: {} } };
  const scope = { instance: "core", repository: "craigoley/remudero" }, pending = { type: "qualification", view: INBOX_VIEW_NAME, generation: "inbox-current-pages-v1:pending", scope };
  // The first producer publishes its whole population and dies; the replacement committed its shrink, so it has no drop to send.
  const f = scriptedInboxWorker(t, [
    [[pending, ...first.map(entry => ({ type: "body", entry })), { type: "body", entry: status }, qualified(INBOX_G1, INBOX_S1, scope)], ["exit"]],
    [[pending, ...replacement.map(entry => ({ type: "body", entry })), qualified(INBOX_G2, INBOX_S2, scope)]],
  ], [first, replacement]);
  f.worker.start();
  await f.reached(1, 0);
  assert.equal(f.worker.qualificationGeneration?.(INBOX_VIEW_NAME), INBOX_G1);
  assert.deepEqual(f.inboxKeys(), first.map(entry => entry.key).sort(), "positive control: the first producer's continuation pages are cached");
  f.advance();
  await f.reached(2, 0);
  assert.ok(f.logs.some(log => log.step === "read_model.worker_exited"), "the producer really was replaced by a respawned thread");
  assert.equal(f.worker.qualificationGeneration?.(INBOX_VIEW_NAME), INBOX_G2);
  assert.deepEqual(f.inboxKeys(), replacement.map(entry => entry.key).sort(), "the replaced producer's retired continuation pages are forgotten");
  assert.equal(f.worker.bodies.size, replacement.length + 1, "exactly the current population and the unrelated status body remain");
  for (const entry of replacement) assert.equal(f.worker.body(INBOX_VIEW_NAME, entry.key)?.etag, entry.etag, `current page ${entry.key} is kept as published`);
  assert.equal(f.worker.body("read-model")?.etag, status.etag, "a body of another view is never retired by an Inbox population");
  await t.test("source-only refresh retires pages with unchanged etags and aged cached sources", t => restartedInboxPublisher(t, true));
});

test("inbox population recovery preserves current pages and refuses incomplete retirement", async t => {
  const first = inboxPopulation(INBOX_S1, 3, "first"), replacement = inboxPopulation(INBOX_S2, 1, "replacement");
  const INBOX_G1 = first.population.generation, INBOX_G2 = replacement.population.generation;
  const scope = { instance: "core", repository: "craigoley/remudero" }, pending = { type: "qualification", view: INBOX_VIEW_NAME, generation: "inbox-current-pages-v1:pending", scope };
  const missing = replacement.find(entry => entry.key === "section=kept")!, partial = replacement.filter(entry => entry !== missing);
  const malformed = { ...missing, etag: 'W/"malformed"', body: { ...missing.body, data: { ...missing.body.data, page: { index: 1, of: 1, total: 0 } } } };
  const f = scriptedInboxWorker(t, [[
    [pending, ...first.map(entry => ({ type: "body", entry })), qualified(INBOX_G1, INBOX_S1, scope)],
    [pending],
    [...partial.map(entry => ({ type: "body", entry })), qualified(INBOX_G2, INBOX_S2, scope)],
    [{ type: "body", entry: malformed }, qualified(INBOX_G2, INBOX_S2, scope)],
    [{ type: "body", entry: missing }, qualified(INBOX_G2, INBOX_S2, { ...scope, repository: "craigoley/remudero-site" })],
    [qualified("inbox-current-pages-v1:not-a-population", INBOX_S2, scope), qualified(INBOX_G2, "not-a-snapshot", scope)],
    [qualified(INBOX_G2, INBOX_S2, scope)],
  ]], [first, replacement]);
  const union = [...new Set([...first, ...replacement].map(entry => entry.key))].sort();
  f.worker.start();
  await f.reached(1, 0);
  assert.equal(f.worker.qualificationGeneration?.(INBOX_VIEW_NAME), INBOX_G1, "positive control: a complete population qualifies");
  for (const [step, evidence] of [[1, "pending"], [2, "partial"], [3, "malformed"], [4, "foreign-scope"], [5, "malformed identity"]] as const) {
    f.advance();
    await f.reached(1, step);
    const cached = f.inboxKeys();
    for (const entry of first.filter(entry => entry.key.includes("cursor="))) assert.ok(cached.includes(entry.key), `${evidence} evidence keeps cached page ${entry.key}`);
    assert.equal(f.worker.qualificationGeneration?.(INBOX_VIEW_NAME), "inbox-current-pages-v1:pending", `${evidence} evidence withholds qualification`);
    assert.equal(f.worker.shadowIdentity?.(INBOX_VIEW_NAME, "section=needsYou")?.key, undefined, `${evidence} evidence names no sample identity`);
  }
  assert.ok(f.logs.some(log => log.step === "read_model.qualification_unknown" && /complete page batch/.test(String(log.extra?.reason))), "an incomplete batch says why it withheld qualification");
  assert.deepEqual(f.inboxKeys(), union, "no incomplete, foreign or malformed message retired a page");
  f.advance();
  await f.reached(1, 6);
  assert.equal(f.worker.qualificationGeneration?.(INBOX_VIEW_NAME), INBOX_G2, "the completed matching batch qualifies");
  assert.deepEqual(f.inboxKeys(), replacement.map(entry => entry.key).sort(), "only the completed current population remains");
  for (const entry of replacement) assert.equal(f.worker.body(INBOX_VIEW_NAME, entry.key)?.etag, entry.etag, `current page ${entry.key} is preserved`);

  const withParams = (entry: typeof replacement[number], edit: (params: URLSearchParams) => void) => {
    const params = new URLSearchParams(entry.key);
    edit(params);
    return { ...entry, key: viewKey(params) };
  };
  const scoped = replacement.map(entry => withParams(entry, params => {
    params.set("repo", scope.repository); params.set("repository", scope.repository); params.set("instance", scope.instance);
  }));
  const scopedFirst = first.map(entry => withParams(entry, params => {
    params.set("repo", scope.repository); params.set("repository", scope.repository); params.set("instance", scope.instance);
  }));
  const wholeFirst = qualifyInboxEntries([...first, ...scopedFirst]);
  const wholeReplacement = qualifyInboxEntries([...replacement, ...scoped]);
  assert.equal(wholeFirst.length, 22, "positive control: both original filter groups include continuation pages");
  assert.equal(wholeReplacement.length, 18, "the committed replacement contains every section of both filter groups");
  const invalidBatches = [
    { label: "null items", entries: wholeReplacement.map(entry => ({ ...entry, body: { ...entry.body, data: { ...entry.body.data, items: null } } })) },
    { label: "negative page total", entries: wholeReplacement.map(entry => ({ ...entry, body: { ...entry.body, data: { ...entry.body.data, page: { ...entry.body.data.page, total: -1 } } } })) },
    { label: "whole filter group omitted", entries: replacement },
    { label: "null counts", entries: wholeReplacement.map(entry => ({ ...entry, body: { ...entry.body, data: { ...entry.body.data, counts: null } } })) },
    { label: "total disagrees with items", entries: wholeReplacement.map(entry => ({ ...entry, body: { ...entry.body, data: { ...entry.body.data, page: { ...entry.body.data.page, total: 2 } } } })) },
    { label: "unexpected continuation", entries: wholeReplacement.map(entry => ({ ...entry, body: { ...entry.body, data: { ...entry.body.data, page: { ...entry.body.data.page, next: "unexpected" } } } })) },
    { label: "missing source", entries: wholeReplacement.map(entry => ({ ...entry, body: { ...entry.body, sources: [] } })) },
    { label: "stale source", entries: wholeReplacement.map(entry => ({ ...entry, body: { ...entry.body, sources: entry.body.sources.map(source => ({ ...source, state: "stale" as const })) } })) },
    { label: "mismatched source census", entries: wholeReplacement.map((entry, index) => ({ ...entry, body: { ...entry.body, sources: entry.body.sources.map(source => ({ ...source, asOf: index === 0 ? new Date(Date.parse(source.asOf!) - 1).toISOString() : source.asOf })) } })) },
    { label: "mismatched attention census", entries: wholeReplacement.map((entry, index) => ({ ...entry, body: { ...entry.body, data: { ...entry.body.data, counts: { needsYou: index } } } })) },
    { label: "oversized page", entries: wholeReplacement.map(entry => ({ ...entry, body: { ...entry.body, data: { ...entry.body.data, items: [{ id: "x".repeat(61 * 1024) }] } } })) },
    ...["repo", "repository", "instance"].flatMap(filter => {
      const foreign = filter === "instance" ? "other" : "other/repository";
      return [
        { label: `foreign ${filter} filters`, entries: replacement.map(entry => withParams(entry, params => params.set(filter, foreign))) },
        { label: `duplicate ${filter} hides foreign scope`, entries: scoped.map(entry => withParams(entry, params => params.append(filter, foreign))) },
      ];
    }),
    { label: "mixed valid and foreign filter groups", entries: [...replacement, ...replacement.map(entry => withParams(entry, params => params.set("repo", "other/repository")))] },
    { label: "section route disagrees with body", entries: replacement.map((entry, index) => withParams(entry, params => params.set("section", INBOX_VIEW_SECTIONS[(index + 1) % INBOX_VIEW_SECTIONS.length]!))) },
    { label: "missing section route", entries: replacement.map(entry => withParams(entry, params => params.delete("section"))) },
    { label: "duplicate section route", entries: replacement.map(entry => withParams(entry, params => params.append("section", entry.body.data.section))) },
    { label: "malformed cursor", entries: replacement.map(entry => withParams(entry, params => params.set("cursor", "not-a-cursor"))) },
    { label: "foreign snapshot cursor", entries: replacement.map(entry => withParams(entry, params => params.set("cursor", snapshotCursor({ snapshotKey: INBOX_S1, section: entry.body.data.section, offset: 1 })))) },
    { label: "continuation cursor on first page", entries: replacement.map(entry => withParams(entry, params => params.set("cursor", snapshotCursor({ snapshotKey: INBOX_S2, section: entry.body.data.section, offset: 1 })))) },
  ];
  for (const { label, entries: invalid } of invalidBatches) await t.test(label, async sub => {
    const entries = invalid.map(entry => ({ ...entry, qualificationGeneration: wholeReplacement.population.generation }));
    // Sources are now qualified from SQLite; corrupt those too while keeping the committed payload whole.
    const committed = Object.assign(wholeReplacement.map(entry => ({ ...entry, body: { ...entry.body,
      sources: entries.find(candidate => candidate.key === entry.key)?.body.sources ?? entry.body.sources } })), { population: wholeReplacement.population });
    const control = scriptedInboxWorker(sub, [[
      [pending, ...wholeFirst.map(entry => ({ type: "body", entry })), qualified(wholeFirst.population.generation, INBOX_S1, scope)],
      [pending, ...entries.map(entry => ({ type: "body", entry })), qualified(wholeReplacement.population.generation, INBOX_S2, scope)],
      [...entries.map(entry => ({ type: "drop", view: INBOX_VIEW_NAME, key: entry.key })),
        ...wholeReplacement.map(entry => ({ type: "body", entry })), qualified(wholeReplacement.population.generation, INBOX_S2, scope)],
    ]], [wholeFirst, committed]);
    control.worker.start();
    await control.reached(1, 0);
    assert.deepEqual(control.inboxKeys(), wholeFirst.map(entry => entry.key).sort(), "positive control: initial pages in both filter groups are cached");
    assert.equal(control.worker.qualificationGeneration?.(INBOX_VIEW_NAME), wholeFirst.population.generation);
    control.advance();
    await control.reached(1, 1);
    const expected = [...new Set([...wholeFirst, ...entries].map(entry => entry.key))].sort();
    assert.deepEqual(control.inboxKeys(), expected, `${label} with a matching envelope preserves every cached page`);
    assert.equal(control.worker.bodies.size, expected.length, "the exact cache count includes all retained pages");
    assert.equal(control.worker.qualificationGeneration?.(INBOX_VIEW_NAME), "inbox-current-pages-v1:pending", "invalid pages cannot qualify a matching envelope");
    for (const entry of entries) assert.equal(control.worker.shadowIdentity?.(INBOX_VIEW_NAME, entry.key)?.key, undefined, "invalid evidence provides no qualified sample identity");
    control.advance(wholeReplacement);
    await control.reached(1, 2);
    assert.equal(control.worker.qualificationGeneration?.(INBOX_VIEW_NAME), wholeReplacement.population.generation, "a complete in-scope replacement still qualifies");
    assert.deepEqual(control.inboxKeys(), wholeReplacement.map(entry => entry.key).sort(), "all current qualified filter groups survive convergence");
    assert.equal(control.worker.bodies.size, wholeReplacement.length);
    for (const entry of wholeReplacement) assert.equal(control.worker.body(INBOX_VIEW_NAME, entry.key)?.etag, entry.etag);
  });

  const badCommits = [
    { label: "another committed etag", entries: replacement.map(entry => ({ ...entry, etag: 'W/"another"' })) },
    { label: "another committed body generation", entries: replacement.map(entry => ({ ...entry, qualificationGeneration: INBOX_G1 })) },
    { label: "another committed payload", entries: replacement.map(entry => ({ ...entry, body: { ...entry.body, data: { ...entry.body.data, items: [{ id: "another" }] } } })) },
    { label: "stale committed timestamps", entries: replacement.map(entry => ({ ...entry, body: { ...entry.body,
      sources: entry.body.sources.map(source => ({ ...source, asOf: new Date(Date.parse(source.asOf!) - INBOX_STALE_AFTER_MS - 1).toISOString() })) } })) },
    { label: "missing committed sources", entries: replacement.map(entry => ({ ...entry, body: { ...entry.body, sources: [] } })) },
  ];
  for (const { label, entries } of badCommits) await t.test(label, async sub => {
    const committed = Object.assign(entries, { population: replacement.population });
    const control = scriptedInboxWorker(sub, [[
      [pending, ...first.map(entry => ({ type: "body", entry })), qualified(INBOX_G1, INBOX_S1, scope)],
      [pending, ...replacement.map(entry => ({ type: "body", entry })), qualified(INBOX_G2, INBOX_S2, scope)],
      [qualified(INBOX_G2, INBOX_S2, scope)],
    ]], [first, committed]);
    control.worker.start(); await control.reached(1, 0);
    assert.equal(control.worker.qualificationGeneration?.(INBOX_VIEW_NAME), INBOX_G1);
    control.advance(); await control.reached(1, 1);
    assert.deepEqual(control.inboxKeys(), union, `${label} cannot retire cached pages even with fresh body messages`);
    assert.equal(control.worker.bodies.size, union.length);
    assert.equal(control.worker.qualificationGeneration?.(INBOX_VIEW_NAME), "inbox-current-pages-v1:pending");
    control.advance(replacement); await control.reached(1, 2);
    assert.equal(control.worker.qualificationGeneration?.(INBOX_VIEW_NAME), INBOX_G2);
    assert.deepEqual(control.inboxKeys(), replacement.map(entry => entry.key).sort());
    assert.equal(control.worker.bodies.size, replacement.length);
  });
});

/** A real classified Inbox: `count` proposals page `needsYou`, and two of them fit one page. */
async function classifiedInbox(root: string, count: number) {
  mkdirSync(join(root, "plan"), { recursive: true });
  const planPath = join(root, "plan", "tasks.yaml"), ledgerPath = join(root, "state", LIVE), registry = join(root, "state", "inbox-proposals.json");
  writeFileSync(planPath, "[]\n");
  const proposals = Array.from({ length: count }, (_, i) => ({ id: `ruling:converge-${i}`, summary: `${i} ${"operator context ".repeat(70)}`, evidenceAnchors: [] }));
  const deps: PanelGraphDeps = { root, inboxRoot: root, planPath, ledgerPath, inboxFromSlowLane: true,
    github: { prView: () => null }, statusGithub: fakeGitHub(), ratify: { approve: () => undefined, reframe: () => undefined },
    inboxMainSha: () => "a".repeat(40), inboxGrepAnchor: () => true };
  writeFileSync(registry, JSON.stringify({ proposals }));
  const first = await refreshInboxClassification(deps, {}, systemClock);
  writeFileSync(registry, JSON.stringify({ proposals: proposals.slice(0, 2) }));
  const replacement = await refreshInboxClassification(deps, {}, systemClock);
  return { first: first.bodies, replacement: replacement.bodies };
}

test("a restarted publisher converges cached pages with the committed inbox population", t => restartedInboxPublisher(t));

async function restartedInboxPublisher(t: TestContext, sourceOnly = false) {
  const root = makeTempDir("inbox-restarted-publisher"), stateDir = join(root, "state"), repository = "craigoley/remudero";
  let worker: ReturnType<typeof createReadModelWorker> | undefined;
  onReadModelClose(t, () => { worker?.stop(); rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });
  mkdirSync(join(stateDir, "read-model"), { recursive: true }); writeFileSync(join(stateDir, LIVE), "");
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ views: { inbox: "auto" } }));
  const inbox = await classifiedInbox(root, 180);
  const initialTime = Date.now(), { clock, advance } = steppedClock(initialTime);
  assert.ok(inbox.first.length > inbox.replacement.length, "positive control: the real classification shrinks its page population");
  const fixture = join(stateDir, "inbox-populations.json"), counter = join(stateDir, "spawns");
  writeFileSync(fixture, JSON.stringify({ version: INBOX_VIEW_VERSION, first: inbox.first, replacement: inbox.replacement, sourceOnly, initialTime, refreshAfter: INBOX_STALE_AFTER_MS + 1 }));
  // The real ticker in a real worker thread, over the real SQLite store. The first thread commits the shrink and dies before
  // posting any of it (a commit-to-IPC interruption); the respawned one finds nothing left to retire in the store.
  // Keep the worker source available to V8 after teardown removes the fixture data.
  const workerSource = `import { parentPort, workerData } from "node:worker_threads";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
// This thread drives the real ticker itself, so the imported module's own worker entry stays dormant.
const { stateDir, instances } = workerData;
workerData.kind = "restarted-publisher-fixture";
const { createReadModelTicker, readModelStatusView } = await import(${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src", "lib", "read-model-worker.ts")).href)});
const fixture = JSON.parse(readFileSync(${JSON.stringify(fixture)}, "utf8"));
const spawn = existsSync(${JSON.stringify(counter)}) ? Number(readFileSync(${JSON.stringify(counter)}, "utf8")) + 1 : 1;
writeFileSync(${JSON.stringify(counter)}, String(spawn));
let pendings = 0, inboxPosts = 0, refreshed = false, now = fixture.initialTime;
const clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
const stamped = bodies => bodies.map(body => ({ ...body, sources: body.sources.map(source => ({ ...source, asOf: clock.iso() })) }));
const post = message => {
  if (message.type === "qualification" && message.generation.endsWith(":pending")) pendings++;
  else if (spawn === 1 && pendings === 2 && (message.type === "body" || message.type === "drop" || message.type === "qualification")) process.exit(1);
  if (message.type === "body" && message.entry.view === "inbox") inboxPosts++;
  if (fixture.sourceOnly && spawn === 2 && !refreshed && message.type === "qualification" && !message.generation.endsWith(":pending")) return;
  parentPort.postMessage(message);
};
const ticker = createReadModelTicker({ stateDir, instances, clock, holder: "restarted-publisher", oracle: "off", views: [readModelStatusView], post });
ticker.start(); ticker.tick();
ticker.accept({ view: "inbox", version: fixture.version, bodies: stamped(spawn === 1 ? fixture.first : fixture.replacement) });
parentPort.postMessage({ type: "log", step: "fixture.published", extra: { spawn } });
const timer = setInterval(() => {}, 1000);
parentPort.on("message", message => {
  if (message.type === "stop") { clearInterval(timer); ticker.release(); parentPort.close(); return; }
  if (message.type === "shadow" && spawn === 1) {
    writeFileSync(${JSON.stringify(join(stateDir, "interrupted"))}, "commit then exit\\n");
    ticker.accept({ view: "inbox", version: fixture.version, bodies: stamped(fixture.replacement) });
  } else if (message.type === "shadow" && spawn === 2 && fixture.sourceOnly) {
    now += fixture.refreshAfter; refreshed = true;
    ticker.tick();
    const before = inboxPosts;
    ticker.accept({ view: "inbox", version: fixture.version, bodies: stamped(fixture.replacement) });
    parentPort.postMessage({ type: "log", step: "fixture.refreshed", extra: { bodyPosts: inboxPosts - before } });
  }
});
`;
  const workerUrl = new URL("data:text/javascript;base64," + Buffer.from(workerSource).toString("base64"));
  const logs: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  worker = createReadModelWorker({ stateDir, instances: [{ name: "core", ledgerDir: stateDir, repo: repository }], clock, workerUrl, tickMs: 5, stopWaitMs: 200,
    every: () => () => {}, log: (step, extra) => { logs.push({ step, extra }); } });
  const until = async (what: string, done: () => boolean) => { const deadline = Date.now() + 30000; while (!done() && Date.now() < deadline) await sleep(20); assert.ok(done(), what); };
  const committed = () => loadCommittedViewBodies(stateDir, "core").bodies.filter(entry => entry.view === INBOX_VIEW_NAME).map(entry => entry.key).sort();
  const cached = () => [...worker!.bodies.values()].filter(entry => entry.view === INBOX_VIEW_NAME).map(entry => entry.key).sort();
  const firstKeys = inbox.first.map(body => body.key).sort(), currentKeys = inbox.replacement.map(body => body.key).sort();
  worker.start();
  await until("the first publisher posted its population", () => logs.some(log => log.step === "fixture.published" && log.extra?.spawn === 1));
  assert.deepEqual(cached(), firstKeys, "positive control: serve caches every page of the first committed population");
  worker.shadow({ view: INBOX_VIEW_NAME, key: "section=needsYou", requests: 0 });
  await until("the publisher was replaced and re-published", () => logs.some(log => log.step === "fixture.published" && log.extra?.spawn === 2));
  if (sourceOnly) {
    const before = currentKeys.map(key => worker!.body(INBOX_VIEW_NAME, key)!);
    const generation = loadCommittedViewBodies(stateDir, "core", clock.now()).inboxPopulation!.generation;
    assert.deepEqual(cached(), [...new Set([...firstKeys, ...currentKeys])].sort(), "unobserved completion retains obsolete pages until the refresh");
    advance(INBOX_STALE_AFTER_MS + 1);
    assert.ok(before.every(entry => clock.now() - Date.parse(entry.body.sources[0]!.asOf!) > INBOX_STALE_AFTER_MS), "every cached current source is beyond the freshness budget");
    worker.shadow({ view: INBOX_VIEW_NAME, key: "section=needsYou", requests: 0 });
    await until("the producer committed a source-only refresh", () => logs.some(log => log.step === "fixture.refreshed"));
    assert.equal(logs.find(log => log.step === "fixture.refreshed")!.extra?.bodyPosts, 0, "the actual publisher suppresses every unchanged Inbox body");
    const committed = loadCommittedViewBodies(stateDir, "core", clock.now());
    assert.equal(committed.inboxPopulation?.generation, generation, "source-only refresh preserves the existing population identity");
    for (const entry of before) {
      const stored = committed.bodies.find(body => body.view === INBOX_VIEW_NAME && body.key === entry.key)!;
      assert.equal(stored.etag, entry.etag, "refresh preserves the cached ETag");
      assert.equal(stored.body.sources[0]!.asOf, clock.iso(), "SQLite holds fresh committed provenance for the same body");
      assert.equal(worker.body(INBOX_VIEW_NAME, entry.key), entry, "the cached body was not republished");
    }
    assert.deepEqual(cached(), currentKeys, "source-only completion retires obsolete pages without losing a qualified page");
    assert.equal(worker.bodies.size, currentKeys.length + 1, "only the qualified pages and real status body remain before reload");
    t.diagnostic(JSON.stringify({ sourceOnlyRecovery: { before: firstKeys.length, after: cached().length, committed: currentKeys.length,
      refreshedBodyPosts: logs.find(log => log.step === "fixture.refreshed")!.extra?.bodyPosts } }));
  }
  await until("the replacement population qualified", () => worker!.qualificationGeneration?.(INBOX_VIEW_NAME) === loadCommittedViewBodies(stateDir, "core", clock.now()).inboxPopulation?.generation);
  assert.equal(readFileSync(join(stateDir, "interrupted"), "utf8"), "commit then exit\n", "the first publisher was interrupted after its commit");
  assert.ok(logs.some(log => log.step === "read_model.worker_exited"), "the first publisher's thread really exited");
  assert.deepEqual(committed(), currentKeys, "the committed store already holds only the replacement population");
  assert.deepEqual(cached(), currentKeys, "serve's cache converges on exactly the committed current population");
  const retired = firstKeys.filter(key => !currentKeys.includes(key));
  assert.ok(retired.length > 0, "positive control: the shrink retired real continuation pages");
  for (const key of retired) assert.equal(worker.body(INBOX_VIEW_NAME, key), undefined, `retired page ${key} is forgotten`);
  worker.reload();
  assert.deepEqual(cached(), currentKeys, "a reload resurrects no retired page");
  assert.equal(worker.bodies.size, loadCommittedViewBodies(stateDir, "core").bodies.length, "the cache holds exactly as many bodies as the committed store");
}
