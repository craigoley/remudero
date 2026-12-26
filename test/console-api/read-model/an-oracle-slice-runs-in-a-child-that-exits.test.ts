import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { forkWorkerEntry } from "#src/lib/child-entry-argv.js";
import { fixedClock } from "#src/lib/clock.js";
import { createLedgerProjector, openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { readIngestMark } from "#src/lib/read-model-consistency.js";
import { acquireLease } from "#src/lib/read-model-db.js";
import {
  childOracle,
  oracleChildExecArgv,
  READ_MODEL_ORACLE_CHILD_STEP,
  READ_MODEL_ORACLE_HEAP_MB,
  residentPeakBytes,
  runReadModelOracleChild,
  type OracleSliceRequest,
  type OracleSliceResult,
} from "#src/lib/read-model-worker.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

type TestCtx = { after: (fn: () => void) => void };
type Row = { step: string; extra: Record<string, unknown> };

function scratch(t: TestCtx, kind: string): string {
  const dir = readModelFixtureDir(t, kind).dir;
  return dir;
}

function request(extra: Partial<OracleSliceRequest> = {}): OracleSliceRequest {
  return {
    instance: "core", stateDir: "/nonexistent", ledgerDir: "/nonexistent", dbPath: "/nonexistent.sqlite", lease: { name: "projector", holder: "h", ttlMs: 20_000 },
    window: { t0: 0, t1: 1 }, mark: { atMs: 0, files: [] }, ...extra,
  };
}

/** A module the child oracle starts in place of the real one (a process, so it speaks through `process.send`). */
function childModule(t: TestCtx, body: string): URL {
  const path = join(scratch(t, "rmo-child-module"), "oracle.mjs");
  writeFileSync(path, body);
  return pathToFileURL(path);
}

async function until(done: () => boolean, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) await sleep(20);
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

test("C5: an oracle slice runs in a child process that answers, exits, and names what it cost", async (t) => {
  const stateDir = scratch(t, "rmo-child-state");
  const ledgerDir = scratch(t, "rmo-child-ledger");
  const at = Date.parse("2026-09-30T12:00:00.000Z");
  const line = (i: number): string => JSON.stringify({ ts: new Date(at + i * 1_000).toISOString(), step: "worker.activity", task_id: `T${i}`, run_id: `c5-${i}` });
  writeFileSync(join(ledgerDir, "ledger.ndjson"), `${[0, 1, 2].map(line).join("\n")}\n`);
  const clock = fixedClock(at + 3_600_000);
  const db = openProjectorReadModel(stateDir, "core", clock);
  onReadModelClose(t, () => db.close());
  const got = acquireLease(db, { holder: "c5", clock });
  assert.ok(got.ok);
  createLedgerProjector({ ledgerDir, db, lease: got.lease, clock }).tick();
  // A parent larger than the child: a peak carried over the fork (getrusage's maxRSS on Linux) would read above it.
  // The child's own peak is about 300 MiB, and 533 to 549 MiB under coverage, so the ballast is well above both.
  const ballast = Buffer.alloc(1024 * 1024 * 1024, 1);
  const rows: Row[] = [];
  const pids: number[] = [];
  // The real fork, watched: the child the oracle starts must be gone once its slice is answered.
  const oracle = childOracle({ log: (step, extra) => rows.push({ step, extra }),
    fork: (...args) => { const launched = forkWorkerEntry(...args); pids.push(launched.child.pid!); return launched; } });
  onReadModelClose(t, () => oracle.close());
  const results: OracleSliceResult[] = [];
  oracle.run(request({ stateDir, ledgerDir, dbPath: db.path, lease: { name: got.lease.name, holder: "c5", ttlMs: got.lease.ttlMs },
    window: { t0: at - 1, t1: at + 10_000 }, mark: readIngestMark(db, at) }), (result) => results.push(result));
  // A loaded runner starts a tsx child slowly: wait for the exit row itself, far past an idle host's ten seconds.
  await until(() => rows.some((r) => r.step === READ_MODEL_ORACLE_CHILD_STEP), 180_000);
  assert.deepEqual(results, [{ ok: true, rows: 3, elapsedMs: results[0]?.ok ? results[0].elapsedMs : -1 }], "the slice compared the fixture's three rows");
  const row = rows.find((r) => r.step === READ_MODEL_ORACLE_CHILD_STEP)?.extra;
  assert.equal(row?.outcome, "ok");
  assert.equal(row?.code, 0, "the child exited by itself once it answered");
  assert.equal(row?.instance, "core");
  assert.equal(row?.entry, "tsx", "a parent preloading TypeScript keeps its children on source, as its threads");
  const peak = Number(row?.child_max_rss_bytes);
  if (existsSync("/proc/self/status")) {
    t.diagnostic("checking the real child peak from procfs");
    assert.ok(peak > 10 * 1024 * 1024, `the child's peak resident size is named: ${peak}`);
    assert.ok(peak < ballast.length, `the peak (${peak}) is the child's own since its exec, not its parent's ballast carried over by the fork`);
  } else {
    assert.equal(row?.child_max_rss_bytes, null);
  }
  assert.ok(Number(row?.spawn_sync_ms) >= 0 && Number(row?.ready_ms) >= 0 && Number(row?.wall_ms) >= Number(row?.ready_ms), JSON.stringify(row));
  assert.equal(pids.length, 1);
  assert.equal(isAlive(pids[0]!), false, "no process outlives its slice");
  assert.equal(ballast[0], 1);
});

test("W1-T17849 pins the cause of the intermittent failure", async (t) => {
  // The failing order: the child starts late, answers, then exits. Only the exit row is the end of the slice, so a waiter
  // that stops at the answer (or at a short deadline) reads the row before it exists.
  const rows: Row[] = [];
  const oracle = childOracle({
    workerUrl: childModule(t, `process.send({ type: "ready" });\nprocess.on("message", (m) => setTimeout(() => process.send({ type: "done", id: m.id, result: { ok: true, rows: 0, elapsedMs: 0 }, maxRssBytes: 1 }, () => setTimeout(() => process.exit(0), 700)), 700));\n`),
    log: (step, extra) => rows.push({ step, extra }) });
  onReadModelClose(t, () => oracle.close());
  const results: OracleSliceResult[] = [];
  oracle.run(request(), (result) => results.push(result));
  await until(() => results.length === 1, 60_000);
  assert.equal(rows.some((r) => r.step === READ_MODEL_ORACLE_CHILD_STEP), false, "the answer comes before the exit row");
  await until(() => rows.some((r) => r.step === READ_MODEL_ORACLE_CHILD_STEP), 60_000);
  assert.deepEqual(results, [{ ok: true, rows: 0, elapsedMs: 0 }]);
  const row = rows.find((r) => r.step === READ_MODEL_ORACLE_CHILD_STEP)?.extra;
  assert.equal(row?.outcome, "ok");
  assert.equal(row?.code, 0);
});

test("C5: an oracle child that dies mid-slice fails it as died, and the next slice starts a fresh child", async (t) => {
  const rows: Row[] = [];
  const oracle = childOracle({ workerUrl: childModule(t, `process.send({ type: "ready" });\nprocess.on("message", () => process.exit(3));\n`),
    log: (step, extra) => rows.push({ step, extra }) });
  onReadModelClose(t, () => oracle.close());
  const results: OracleSliceResult[] = [];
  for (let n = 1; n <= 2; n++) {
    oracle.run(request(), (result) => results.push(result));
    await until(() => rows.filter((r) => r.step === READ_MODEL_ORACLE_CHILD_STEP).length === n);
  }
  assert.equal(results.length, 2, "each slice got exactly one result");
  for (const result of results) {
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.died, true, "a dead child's slice is retried smaller, never skipped");
    assert.match(!result.ok ? result.error : "", /the oracle child exited with code 3/);
  }
  const exits = rows.filter((r) => r.step === READ_MODEL_ORACLE_CHILD_STEP).map((r) => r.extra);
  assert.deepEqual(exits.map((e) => [e.outcome, e.code, e.entry, e.child_max_rss_bytes]), [["died", 3, "override", null], ["died", 3, "override", null]]);
});

test("C5: a closed child oracle kills its child and drops the slice without calling back", async (t) => {
  const pids: number[] = [];
  const oracle = childOracle({ workerUrl: childModule(t, `process.on("message", () => {});\n`), log: () => {},
    fork: (...args) => { const launched = forkWorkerEntry(...args); pids.push(launched.child.pid!); return launched; } });
  let called = 0;
  oracle.run(request(), () => called++);
  await sleep(300);
  oracle.close();
  await until(() => !isAlive(pids[0]!), 10_000);
  assert.equal(isAlive(pids[0]!), false, "close kills the child in flight");
  assert.equal(called, 0, "a killed child's exit is not a result for a slice nobody waits on");
  oracle.close();
});

test("C5: a child that cannot start fails its slice, whether the fork throws or the spawn errors", async () => {
  const rows: Row[] = [];
  const results: OracleSliceResult[] = [];
  childOracle({ log: (step, extra) => rows.push({ step, extra }), fork: () => { throw new Error("EAGAIN fork"); } })
    .run(request(), (result) => results.push(result));
  assert.deepEqual(results, [{ ok: false, error: "the oracle child could not start: EAGAIN fork", leaseLost: false }]);
  const child = Object.assign(new EventEmitter(), { pid: undefined, send: () => true, kill: () => true }) as unknown as ChildProcess;
  childOracle({ log: (step, extra) => rows.push({ step, extra }), fork: () => ({ child, kind: "tsx", spawnSyncMs: 1.234 }) })
    .run(request(), (result) => results.push(result));
  child.emit("error", new Error("spawn ENOMEM"));
  assert.equal(results.length, 2);
  assert.match(!results[1]!.ok ? results[1]!.error : "", /the oracle child exited with code null: spawn ENOMEM/);
  assert.deepEqual(rows.map((r) => r.step), ["read_model.oracle_failed", "read_model.oracle_failed", READ_MODEL_ORACLE_CHILD_STEP]);
  assert.equal(rows[2]!.extra.spawn_sync_ms, 1.2);
});

test("C5: the oracle child carries its own heap ceiling, not its parent's", () => {
  assert.deepEqual(oracleChildExecArgv(["--expose-gc", "--max-old-space-size=8192", "--import", "tsx", "--max_old_space_size=4096"]),
    ["--expose-gc", "--import", "tsx", `--max-old-space-size=${READ_MODEL_ORACLE_HEAP_MB}`]);
});

test("C5: the oracle child body says it is ready, answers one slice with its peak resident size, then exits", (t) => {
  // A store under a regular file cannot be opened by any user. "/nonexistent.sqlite" could: run as root, the attach
  // created it, and its .transactions sidecar, at the filesystem root before failing on the missing schema.
  const notADirectory = join(scratch(t, "rmo-child-body"), "not-a-directory");
  writeFileSync(notADirectory, "");
  const dbPath = join(notADirectory, "read-model.sqlite");
  const sent: Array<Record<string, unknown>> = [];
  let onMessage: ((msg: { type?: string; id?: number; request?: OracleSliceRequest }) => void) | undefined;
  let onDisconnect: (() => void) | undefined;
  let exits = 0;
  runReadModelOracleChild({ on: (_event, run) => (onMessage = run), once: (_event, run) => (onDisconnect = run),
    send: (message, done) => { sent.push(message as Record<string, unknown>); done(); } }, "", () => exits++);
  assert.deepEqual([...sent], [{ type: "ready" }]);
  assert.equal(exits, 0, "ready is not an answer");
  onMessage!({ type: "check", id: 7, request: request({ dbPath }) });
  assert.equal(sent[1]?.type, "done");
  assert.equal(sent[1]?.id, 7);
  assert.equal(String((sent[1]?.result as { error?: string }).error), `the oracle could not attach to ${dbPath}: unable to open database file`,
    "the same failure for every user, root included");
  if (existsSync("/proc/self/status")) assert.ok(Number(sent[1]?.maxRssBytes) > 0);
  else assert.equal(sent[1]?.maxRssBytes, undefined);
  assert.equal(exits, 1);
  onDisconnect!();
  assert.equal(exits, 2, "a parent that goes away ends the child too");
});

test("C5: forkWorkerEntry starts the bundle a module's threads start, and a bundle child dying before it speaks demotes the module", async (t) => {
  const root = scratch(t, "rmo-fork-entry");
  mkdirSync(join(root, "src", "lib"), { recursive: true });
  mkdirSync(join(root, "dist"));
  const source = join(root, "src", "lib", "lane.ts");
  writeFileSync(source, "process.exit(0);\n");
  const bundle = join(root, "dist", "lane.mjs");
  writeFileSync(bundle, "process.exit(1);\n");
  const opts = { storeRoot: false as const, hash: () => "h", check: () => ({ current: true, reason: "source-hash-match", bundle }) };
  const exited = (child: ChildProcess): Promise<number | null> => new Promise((resolve) => child.once("exit", resolve));
  const first = forkWorkerEntry(pathToFileURL(source), [], { execArgv: ["--import", "tsx"] }, opts);
  assert.equal(first.kind, "bundle");
  assert.equal(await exited(first.child), 1);
  const second = forkWorkerEntry(pathToFileURL(source), [], { execArgv: [] }, opts);
  assert.equal(second.kind, "tsx", "a bundle that died before speaking is not started again");
  assert.equal(await exited(second.child), 0);
  // A parent preloading TypeScript keeps a bundled module's child on its source, as startWorker keeps its threads.
  const preloaded = join(root, "src", "lib", "preloaded.ts");
  writeFileSync(preloaded, "process.exit(0);\n");
  const setup = join(root, "setup.ts");
  writeFileSync(setup, "export {};\n");
  const kept = forkWorkerEntry(pathToFileURL(preloaded), [], { execArgv: ["--import", setup] }, opts);
  assert.equal(kept.kind, "tsx");
  assert.equal(await exited(kept.child), 0);
  (globalThis as { __rmd_bundled?: unknown }).__rmd_bundled = true;
  try {
    assert.throws(() => forkWorkerEntry(pathToFileURL(source), [], { execArgv: [] }), /a bundled process cannot start src\/lib\/lane\.ts as a worker/);
  } finally {
    delete (globalThis as { __rmd_bundled?: unknown }).__rmd_bundled;
  }
});

test("C5: the child's peak is read from its own status, and an unreadable status is an unknown, not a failure", (t) => {
  const dir = scratch(t, "rmo-peak");
  writeFileSync(join(dir, "status"), "Name:\tnode\nVmHWM:\t  123456 kB\nVmRSS:\t 1000 kB\n");
  writeFileSync(join(dir, "bare"), "Name:\tnode\n");
  assert.equal(residentPeakBytes(join(dir, "status")), 123_456 * 1024);
  assert.equal(residentPeakBytes(join(dir, "bare")), undefined, "a status without VmHWM names no peak");
  assert.equal(residentPeakBytes(join(dir, "absent")), undefined, "no /proc names no peak");
  if (existsSync("/proc/self/status")) assert.ok(Number(residentPeakBytes()) > 0, "this host's own status names one");
  else assert.equal(residentPeakBytes(), undefined);
});
