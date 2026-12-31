import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { forkWorkerEntry } from "#src/lib/child-entry-argv.js";
import { clockFromMillisFn, fixedClock } from "#src/lib/clock.js";
import { createLedgerProjector, openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { readIngestMark } from "#src/lib/read-model-consistency.js";
import { acquireLease } from "#src/lib/read-model-db.js";
import { childOracle, READ_MODEL_ORACLE_CHILD_STEP, type OracleSliceRequest, type OracleSliceResult } from "#src/lib/read-model-worker.js";
import { HELPER_SOURCE, startSpawnHelper, type SpawnHelper } from "#src/lib/spawn-helper.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
const worker = pathToFileURL(join(REPO_ROOT, "src/lib/read-model-worker.ts"));
const request = (): OracleSliceRequest => ({ instance: "core", stateDir: "/nonexistent", ledgerDir: "/nonexistent",
  dbPath: "/nonexistent.sqlite", lease: { name: "projector", holder: "helper-test", ttlMs: 20_000 },
  window: { t0: 0, t1: 1 }, mark: { atMs: 0, files: [] } });

async function until(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 9000 && !ready(); i++) await sleep(20);
  assert.ok(ready(), "the slice must settle, including its exit row");
}

function smallChild(t: TestContext): URL {
  const path = join(readModelFixtureDir(t, "oracle-helper-entry").dir, "oracle.mjs");
  writeFileSync(path, `process.send({ type: "ready" });
process.on("message", (m) => process.send({ type: "done", id: m.id, result: { ok: true, rows: 0, elapsedMs: 0 }, maxRssBytes: 1234 }, () => process.exit(0)));
process.on("disconnect", () => process.exit(0));\n`);
  return pathToFileURL(path);
}

async function slice(t: TestContext, req: OracleSliceRequest, helper?: SpawnHelper, workerUrl?: URL): Promise<{ result: OracleSliceResult; row: Row; runSyncMs: number }> {
  const rows: Row[] = [];
  const results: OracleSliceResult[] = [];
  const oracle = childOracle({ spawnHelper: helper, workerUrl, log: (step, extra) => { if (step === READ_MODEL_ORACLE_CHILD_STEP) rows.push(extra); } });
  onReadModelClose(t, () => oracle.close());
  const began = performance.now();
  oracle.run(req, (result) => results.push(result));
  const runSyncMs = performance.now() - began;
  await until(() => rows.length > 0);
  assert.equal(results.length, 1);
  assert.equal(rows[0]!.code, 0);
  return { result: results[0]!, row: rows[0]!, runSyncMs };
}

test("W1-T10291: a slice forked through the spawn helper is answered like a direct fork", async (t) => {
  const helper = startSpawnHelper();
  onReadModelClose(t, () => helper.stop());
  const stateDir = readModelFixtureDir(t, "oracle-helper-state").dir;
  const at = Date.now() - 3600_000;
  const ledger = writeLedger([0, 1, 2].map(i => ({ ts: new Date(at + i * 1000).toISOString(), step: "worker.activity", task_id: `T${i}` })), { scope: t });
  const clock = fixedClock(at + 3600_000);
  const db = openProjectorReadModel(stateDir, "core", clock);
  onReadModelClose(t, () => db.close());
  const got = acquireLease(db, { holder: "helper-test", clock });
  assert.ok(got.ok);
  createLedgerProjector({ ledgerDir: ledger.dir, db, lease: got.lease, clock }).tick();
  const req = { ...request(), stateDir, ledgerDir: ledger.dir, dbPath: db.path,
    lease: { name: got.lease.name, holder: "helper-test", ttlMs: got.lease.ttlMs },
    window: { t0: at - 1, t1: at + 10_000 }, mark: readIngestMark(db, at) };
  const direct = await slice(t, req);
  const routed = await slice(t, req, helper);
  assert.equal(direct.result.ok, true);
  assert.equal(routed.result.ok, true);
  assert.equal(direct.result.ok && direct.result.rows, 3);
  assert.equal(routed.result.ok && routed.result.rows, 3);
  assert.equal(direct.row.via, "direct");
  assert.equal(routed.row.via, "helper");
  assert.equal(routed.row.reason, undefined);
  assert.equal(routed.row.entry, direct.row.entry);
  assert.deepEqual(routed.row.node_args, direct.row.node_args);
  assert.ok(Number(routed.row.child_max_rss_bytes) > 0, "the real oracle reports its own VmHWM through the relay");
  const again = await slice(t, req, helper);
  assert.equal(again.row.via, "helper", "the next slice reuses the same live helper");
  assert.equal(helper.unhealthy(), undefined);
});

test("W1-T10291: a dead spawn helper falls back to a direct fork and names the reason", async (t) => {
  const helper = startSpawnHelper();
  onReadModelClose(t, () => helper.stop());
  await helper.run({ file: process.execPath, args: ["-e", ""] });
  process.kill(helper.pid!, "SIGKILL");
  await until(() => helper.unhealthy() !== undefined);
  const answer = await slice(t, request(), helper, smallChild(t));
  assert.deepEqual(answer.result, { ok: true, rows: 0, elapsedMs: 0 });
  assert.equal(answer.row.via, "direct");
  assert.equal(answer.row.reason, "helper_exited: SIGKILL");
});

test("W1-T10291: a large parent forks through the helper for less synchronous time", async (t) => {
  const helper = startSpawnHelper();
  onReadModelClose(t, () => helper.stop());
  await helper.run({ file: process.execPath, args: ["-e", ""] });
  const entry = smallChild(t);
  const ballast = Buffer.alloc(1024 * 1024 * 1024, 1);
  assert.ok(process.memoryUsage().rss > ballast.length);
  const direct: number[] = [], routed: number[] = [], directCall: number[] = [], routedCall: number[] = [];
  for (let i = 0; i < 5; i++) {
    const a = await slice(t, request(), undefined, entry);
    const b = await slice(t, request(), helper, entry);
    assert.deepEqual(b.result, a.result);
    assert.equal(b.row.via, "helper");
    assert.equal(b.row.child_max_rss_bytes, 1234, "the helper never replaces the child's RSS with its own");
    direct.push(Number(a.row.spawn_sync_ms));
    routed.push(Number(b.row.spawn_sync_ms));
    directCall.push(a.runSyncMs);
    routedCall.push(b.runSyncMs);
  }
  const median = (values: number[]): number => values.sort((a, b) => a - b)[2]!;
  t.diagnostic(`calling-thread p50: helper=${median(routed)} ms; direct=${median(direct)} ms; ballast=${ballast.length} bytes`);
  assert.ok(median(routed) < median(direct), `helper ${median(routed)} ms; direct ${median(direct)} ms`);
  t.diagnostic(`whole run() call p50: helper=${median(routedCall).toFixed(3)} ms; direct=${median(directCall).toFixed(3)} ms`);
  assert.ok(median(routedCall) < median(directCall) / 2, "the measured call includes any helper boot; moving the parent fork before the row's timer cannot pass");
  assert.equal(ballast[ballast.length - 1], 1);
});

test("oracle helper relays advanced messages and an invalid fork falls back with its failure", async (t) => {
  const helper = startSpawnHelper();
  onReadModelClose(t, () => helper.stop());
  const path = join(readModelFixtureDir(t, "oracle-helper-advanced").dir, "echo.mjs");
  writeFileSync(path, 'process.on("message", m => process.send(m, () => process.exit(0)));\n');
  const launched = forkWorkerEntry(worker, [], { execArgv: [], serialization: "advanced" }, { override: pathToFileURL(path), helper });
  const answer = once(launched.child, "message");
  const exit = once(launched.child, "exit");
  const message = { bytes: Buffer.from("oracle"), mark: new Map([["id", 1n]]) };
  launched.child.send(message);
  assert.deepEqual((await answer)[0], message);
  await exit;
  assert.equal(launched.via, "helper");
  const invalid = helper.fork!(process.argv[1]!, [], { cwd: join(readModelFixtureDir(t, "oracle-helper-missing-cwd").dir, "absent") });
  const error = await new Promise<Error>(resolve => invalid.child.once("error", resolve));
  assert.match(error.message, /ENOENT/);
  assert.equal(invalid.via, "direct");
  assert.match(invalid.reason!, /helper_fork_failed:/);
});

test("losing the helper during a slice settles it, and close cancels a relayed child", async (t) => {
  const helper = startSpawnHelper();
  onReadModelClose(t, () => helper.stop());
  const path = join(readModelFixtureDir(t, "oracle-helper-cancel").dir, "wait.mjs");
  writeFileSync(path, 'process.send({ type: "ready" }); process.on("message", () => {}); process.on("disconnect", () => process.exit(0));\n');
  const launch = () => forkWorkerEntry(worker, [], { execArgv: [], serialization: "advanced" }, { override: pathToFileURL(path), helper });
  const cancelled = launch();
  await once(cancelled.child, "message");
  const closed = once(cancelled.child, "exit");
  cancelled.child.kill();
  assert.deepEqual(await closed, [null, "SIGTERM"]);
  const active = launch();
  await once(active.child, "message");
  const error = new Promise<Error>(resolve => active.child.once("error", resolve));
  const ended = new Promise(resolve => active.child.once("exit", resolve));
  process.kill(helper.pid!, "SIGKILL");
  assert.match((await error).message, /helper_exited: SIGKILL/);
  await ended;
});

test("a rejected helper fork retries the oracle slice directly with its reason", async (t) => {
  const helper = startSpawnHelper({ source: HELPER_SOURCE.replace('const cp = require("node:child_process");',
    'const cp = require("node:child_process"); cp.fork = () => { throw new Error("fork EAGAIN"); };') });
  onReadModelClose(t, () => helper.stop());
  const answer = await slice(t, request(), helper, smallChild(t));
  assert.deepEqual(answer.result, { ok: true, rows: 0, elapsedMs: 0 });
  assert.equal(answer.row.via, "direct");
  assert.equal(answer.row.reason, "helper_fork_failed: fork EAGAIN");
});

test("oracle relay and fresh direct socket setup are measured on the same child", async (t) => {
  const helper = startSpawnHelper();
  onReadModelClose(t, () => helper.stop());
  const path = join(readModelFixtureDir(t, "oracle-helper-channels").dir, "channels.mjs");
  writeFileSync(path, `import net from "node:net";
process.on("message", m => {
  if (m.port) {
    const socket = net.createConnection(m.port, "127.0.0.1");
    socket.on("data", chunk => socket.end(chunk));
  } else process.send(m);
});
process.on("disconnect", () => process.exit(0));\n`);
  const launched = forkWorkerEntry(worker, [], { execArgv: [], serialization: "advanced" }, { override: pathToFileURL(path), helper });
  onReadModelClose(t, () => { launched.child.kill(); });
  const server = createServer();
  onReadModelClose(t, () => server.close());
  await once(launched.child, "spawn");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const relay: number[] = [], handoff: number[] = [];
  for (let i = 0; i < 30; i++) {
    let started = performance.now();
    const reply = once(launched.child, "message");
    launched.child.send({ type: "check", payload: "oracle" });
    assert.deepEqual((await reply)[0], { type: "check", payload: "oracle" });
    const relayedMs = performance.now() - started;
    started = performance.now();
    const connected = once(server, "connection");
    launched.child.send({ port });
    const [socket] = await connected;
    const answer = once(socket, "data");
    socket.write("oracle");
    assert.equal(String((await answer)[0]), "oracle");
    const handedMs = performance.now() - started;
    socket.destroy();
    if (i >= 5) { relay.push(relayedMs); handoff.push(handedMs); }
  }
  const median = (xs: number[]): number => xs.sort((a, b) => a - b)[12]!;
  t.diagnostic(`25 exchanges, excluding child startup: relay p50=${median(relay).toFixed(3)} ms; fresh direct socket setup + exchange p50=${median(handoff).toFixed(3)} ms`);
  const exited = once(launched.child, "exit");
  launched.child.kill();
  await exited;
});

test("an unresponsive helper and a refused submission both name their direct fallback", async (t) => {
  const helper = startSpawnHelper();
  onReadModelClose(t, () => helper.stop());
  await helper.run({ file: process.execPath, args: ["-e", ""] });
  process.kill(helper.pid!, "SIGSTOP");
  const entry = smallChild(t);
  const timedOut = await slice(t, request(), helper, entry);
  assert.equal(timedOut.row.via, "direct");
  assert.equal(timedOut.row.reason, "helper_fork_ack_timeout");
  process.kill(helper.pid!, "SIGCONT");
  const refused = await slice(t, request(), { ...helper, fork: () => { throw new Error("submission refused"); } }, entry);
  assert.equal(refused.row.via, "direct");
  assert.equal(refused.row.reason, "helper_fork_failed: submission refused");
});

test("a held calling loop lets the helper acknowledge its fork before timing out", async (t) => {
  let now = 0;
  const helper = startSpawnHelper({ clock: clockFromMillisFn(() => now) });
  onReadModelClose(t, () => helper.stop());
  await helper.run({ file: process.execPath, args: ["-e", ""] });
  const entry = smallChild(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const launched = forkWorkerEntry(worker, [], { execArgv: [], serialization: "advanced" }, { override: entry, helper });
  onReadModelClose(t, () => { launched.child.kill(); });
  const ready = once(launched.child, "message");
  const exited = once(launched.child, "exit");
  now = 6_000;
  t.mock.timers.tick(6_000);
  assert.equal(launched.via, "helper", "a late deadline leaves the queued acknowledgment time to arrive");
  assert.equal(launched.reason, undefined);
  assert.deepEqual((await ready)[0], { type: "ready" });
  // The acknowledgment cancels the re-armed deadline even if the oracle is still running.
  now = 12_000;
  t.mock.timers.tick(6_000);
  assert.equal(launched.via, "helper");
  assert.equal(launched.reason, undefined);
  const answer = once(launched.child, "message");
  launched.child.send({ type: "check", id: 1 });
  assert.equal((await answer)[0].result.ok, true);
  assert.deepEqual(await exited, [0, null]);
});
