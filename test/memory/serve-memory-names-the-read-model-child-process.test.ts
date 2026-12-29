/**
 * W1-T18664: serve's largest process was in no memory reading. The read model runs as a child process, so its threads
 * are on no channel serve tracks and its resident size is outside serve's own. On 2026-12-24 that child held 4.1 GB
 * when the kernel killed it, and no `serve.memory` row had ever named it.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { loadPlan } from "#src/lib/plan.js";
import { createReadModelWorker, READ_MODEL_PROCESS_SWITCH } from "#src/lib/read-model-worker.js";
import { SERVE_MEMORY_STEP } from "#src/lib/serve-memory.js";
import { buildServeServer, CONSOLE_SHA_UNKNOWN, type ServeDeps } from "#src/lib/serve.js";
import { MAIN_THREAD_HEAP, readChildProcessMemory, readWorkerHeaps, threadHeapsAsker, workerThreads, type ChildProcessMemory, type WorkerHeapReading } from "#src/lib/worker-heaps.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

const MB = 1024 * 1024;
type TestCtx = { after: (fn: () => void) => void };
type Row = Record<string, unknown> & { step: string };

function asChildProcess(t: TestCtx, value: "on" | undefined): void {
  const saved = process.env[READ_MODEL_PROCESS_SWITCH];
  t.after(() => { if (saved === undefined) delete process.env[READ_MODEL_PROCESS_SWITCH]; else process.env[READ_MODEL_PROCESS_SWITCH] = saved; });
  if (value === undefined) delete process.env[READ_MODEL_PROCESS_SWITCH];
  else process.env[READ_MODEL_PROCESS_SWITCH] = value;
}

async function until<T>(read: () => Promise<T | undefined> | T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await sleep(50);
  }
  return assert.fail(what);
}

/** A measured child: resident sizes, its own main heap and at least one thread's. */
function assertMeasured(child: ChildProcessMemory): void {
  assert.equal(child.name, "read-model");
  assert.notEqual(child.pid, process.pid);
  assert.ok(child.rss_bytes! > 20 * MB, `resident size read: ${child.rss_bytes}`);
  assert.ok(child.peak_rss_bytes! >= child.rss_bytes!, "the peak is at least the current size");
  assert.equal(typeof child.swap_bytes, "number");
  const threads = child.heaps!.filter((heap) => heap.name !== MAIN_THREAD_HEAP);
  assert.ok(child.heaps!.some((heap) => heap.name === MAIN_THREAD_HEAP && heap.used_bytes! > MB), "its main heap");
  assert.ok(threads.some((heap) => heap.bytes > 0), `its threads: ${threads.map((heap) => heap.name).join(", ")}`);
}

const USAGE = { rss: 900 * MB, heapTotal: 300 * MB, heapUsed: 200 * MB, external: 50 * MB, arrayBuffers: MB };

/** A real serve whose memory timer runs until a row passes `found`; the rows end with that one. */
async function serveRows(t: Parameters<typeof readModelFixtureDir>[0], name: string, consoleSha: string, found: (row: Row) => boolean): Promise<{ rows: Row[] }> {
  const root = readModelFixtureDir(t, name).dir;
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(join(root, "plan"), { recursive: true });
  const ledgerPath = join(root, "state", "ledger.ndjson"), planPath = join(root, "plan", "tasks.yaml");
  writeFileSync(ledgerPath, "");
  writeFileSync(planPath, "- id: CORE-T1\n  title: one\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n");
  const github = fakeGitHub(), rows: Row[] = [], ticks: Array<() => void> = [];
  const deps: ServeDeps = {
    board: { plan: loadPlan(planPath), ledgerPath, github },
    panelGraph: { root, planPath, ledgerPath, github: { prView: () => null }, statusGithub: github, ratify: { approve() {}, reframe() {} } },
    ledgerPath, issues: { close() {} }, fleetControlRoot: root, questionsRoot: root, tokens: { read: "read", write: "write" },
    consoleSha, resolveCurrentSha: () => consoleSha, gatewayCheckout: async () => ({ state: "clean" }) as never,
    githubAppRefresh: { start: () => ({ armed: false, stop() {} }) as never },
    readModel: { tickMs: 100 },
    log: (step, extra) => void rows.push({ step, ...extra }),
    serveMemory: { usage: () => USAGE, headroom: () => undefined, workers: () => [],
      setInterval: ((run: () => void) => { ticks.push(run); return { unref() {} }; }) as unknown as typeof setInterval, clearInterval: (() => {}) as typeof clearInterval },
  };
  const server = buildServeServer(deps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  assert.ok((server.address() as AddressInfo).port > 0);
  let row: Row;
  try {
    row = await until(async () => {
      ticks.forEach((tick) => tick());
      await sleep(300);
      return rows.findLast(found);
    }, "the serve.memory row");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return { rows: rows.slice(0, rows.indexOf(row) + 1) };
}

test("W1-T18664 criterion 1: the serve.memory row names the read-model child process, its resident size, its peak and each thread's heap", async (t) => {
  asChildProcess(t, "on");
  // The row that names the child and sizes one of its threads.
  const { rows } = await serveRows(t, "child-memory-serve", "test-sha", (r) => r.step === SERVE_MEMORY_STEP &&
    ((r.child_processes as ChildProcessMemory[] | undefined)?.[0]?.heaps ?? []).some((heap) => heap.name !== MAIN_THREAD_HEAP && heap.bytes > 0));
  const row = rows.at(-1)!;
  assertMeasured((row.child_processes as ChildProcessMemory[])[0]!);
  assert.ok(Number.isSafeInteger(row.swap_bytes), "serve's own swap reading must be a safe integer");
  assert.equal(row.unattributed_bytes, USAGE.rss - USAGE.heapTotal - USAGE.external + (row.swap_bytes as number), "a child's memory is never taken from serve's own remainder");
});

test("W1-T18664 criterion 2: a child that answers no heap request keeps its resident size, and a child whose status is unreadable keeps its heaps, each naming what is missing", async () => {
  const status = "Name:\tnode\nVmHWM:\t 4096 kB\nVmRSS:\t 2048 kB\nVmSwap:\t 1024 kB\n";
  const silent = threadHeapsAsker(() => {});
  assert.deepEqual(await readChildProcessMemory({ name: "read-model", pid: 41, ask: silent.ask }, { timeoutMs: 20, readStatus: () => status }), {
    name: "read-model", pid: 41, rss_bytes: 2 * MB, peak_rss_bytes: 4 * MB, swap_bytes: MB, error: "no thread heaps within 20ms",
  });
  const heap: WorkerHeapReading = { name: "worker-heap:x", kind: "worker-heap", entries: 1, bytes: 7 };
  const gone = await readChildProcessMemory({ name: "read-model", pid: 41, ask: async () => [heap] }, { readStatus: () => { throw new Error("ENOENT"); } });
  assert.deepEqual(gone, { name: "read-model", pid: 41, heaps: [heap], error: "status unread: ENOENT" });
  const partial = await readChildProcessMemory({ name: "read-model", pid: 41, ask: async () => { throw new Error("channel closed"); } }, { readStatus: () => "VmRSS:\t 2048 kB\n" });
  assert.deepEqual(partial, { name: "read-model", pid: 41, rss_bytes: 2 * MB, error: "thread heaps unread: channel closed; VmHWM absent; VmSwap absent" });
});

test("W1-T18664 criterion 3: read-model threads inside serve are not named twice", async (t) => {
  asChildProcess(t, undefined);
  const threads = workerThreads();
  const stateDir = readModelFixtureDir(t, "child-memory-state").dir;
  const ledgerDir = writeLedger([{ ts: new Date().toISOString(), step: "run.start", task_id: "W1-T1", run_id: "boot" }], { scope: t }).dir;
  const handle = createReadModelWorker({ stateDir, instances: [{ name: "core", ledgerDir }], tickMs: 100, every: () => () => undefined });
  onReadModelClose(t, () => handle.stop());
  handle.start();
  await until(() => handle.state().instances.size > 0 || undefined, "the thread is up");
  assert.equal(await handle.processMemory!(), undefined, "a thread is one of serve's own worker heaps, not a child process");
  const heaps = await until(async () => {
    const read = await readWorkerHeaps(threads.live());
    return read.length > 1 ? read : undefined;
  }, "serve reads the thread and the threads it spawned");
  assert.ok(heaps.every((heap) => heap.name !== MAIN_THREAD_HEAP), `a thread's answer leaves out its own heap, which serve reads: ${heaps.map((heap) => heap.name).join(", ")}`);
});

test("W1-T19768: the serve.memory row says how old the process is and which commit it runs", async (t) => {
  asChildProcess(t, undefined);
  for (const [sha, named] of [["0123abc", "0123abc"], [CONSOLE_SHA_UNKNOWN, undefined]] as const) {
    const { rows } = await serveRows(t, `process-age-${named ?? "none"}`, sha, (r) => r.step === SERVE_MEMORY_STEP);
    const row = rows.at(-1)!;
    assert.equal(row.boot_head_sha, named);
    assert.ok(Number.isInteger(row.uptime_s) && Math.abs((row.uptime_s as number) - process.uptime()) < 60, `the process's own age: ${row.uptime_s}`);
  }
});
