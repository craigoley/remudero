/**
 * W1-T17589: an hour over serve's CPU budget asks the generation, and through it the read-model child, to profile every
 * thread in process and ledger one serve.thread_profile row each. PROFILE CG (2026-12-20) needed SIGUSR1 and an
 * operator's OK to see that the read-model child's heavy view lane, not serve's main thread, spent most of the CPU.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { GENERATION_MESSAGES, onThreadProfileRequest, type GenerationMessage } from "#src/lib/serve-generation.js";
import {
  createThreadProfileResponder, profileOwnThreads, SERVE_THREAD_PROFILE_STEP, summarizeCpuProfile, threadProfileRow,
  type CpuProfile, type InspectorSessionLike, type ThreadProfileOutcome,
} from "#src/lib/serve-thread-profile.js";

const frame = (functionName: string, url = "", lineNumber = 0) => ({ functionName, url, lineNumber });

test("W1-T17589 criterion 1: a summary splits busy from idle and ranks self and inclusive frames by time", () => {
  const profile: CpuProfile = {
    nodes: [
      { id: 1, callFrame: frame("(root)"), children: [2, 3, 5] },
      { id: 2, callFrame: frame("(idle)") },
      { id: 3, callFrame: frame("tick", "file:///app/dist/child-entries/worker.mjs", 9), children: [4] },
      { id: 4, callFrame: frame("ingest", "file:///app/src/lib/board-projection.ts", 1251) },
      { id: 5, callFrame: frame("(garbage collector)") },
    ],
    samples: [2, 4, 4, 3, 5, 2],
    timeDeltas: [0, 1000, 1000, 1000, 1000, 1000],
  };
  const summary = summarizeCpuProfile("rmd-rm-heavy-vw", profile, 5);
  assert.equal(summary.sampledMs, 5);
  assert.equal(summary.idleMs, 1, "the last sample carries no following delta");
  assert.equal(summary.busyMs, 4);
  assert.deepEqual(summary.self.map((f) => `${f.function}@${f.module}:${f.line}=${f.ms}`),
    ["ingest@src/lib/board-projection.ts:1252=2", "tick@dist/child-entries/worker.mjs:10=1", "(garbage collector)@:1=1"]);
  assert.equal(summary.inclusive[0]!.function, "tick", "tick holds its own sample and ingest's two");
  assert.equal(summary.inclusive[0]!.ms, 3);
  assert.ok(summary.self.every((f) => f.function !== "(idle)" && f.function !== "(root)"), "pseudo frames are not code");
});

test("W1-T17589 criterion 1: a real in-process profile names the main thread and a busy worker thread by its name", async () => {
  const worker = new Worker("const spin = () => { let x = 0; for (let i = 0; i < 2e5; i++) x += Math.sqrt(i); return x; }; setInterval(spin, 1);",
    { eval: true, name: "rmd-fixture-lane" });
  try {
    await new Promise((resolve) => worker.once("online", resolve));
    const outcome = await profileOwnThreads({ ms: 400, mainName: "MainThread" });
    assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.reason);
    const names = outcome.threads.map((t) => t.thread);
    assert.ok(names.includes("MainThread"), names.join(","));
    const lane = outcome.threads.find((t) => t.thread === "rmd-fixture-lane");
    assert.ok(lane, `the worker is named as serve named it: ${names.join(",")}`);
    // CI (flake-screen, 2026-12-21) saw spin's time booked to node:internal/timers listOnTimeout: an optimized timer loop
    // inlines its monomorphic callback, so the frame name is V8's choice. The thread's own busy time is not.
    assert.ok(lane.busyMs > 0 && lane.self.length > 0, JSON.stringify(lane.self.slice(0, 3)));
  } finally {
    await worker.terminate();
  }
});

/** A session double: `fail` names the method whose reply is an error. */
function fakeSession(fail: string | undefined, calls: string[]): InspectorSessionLike {
  const listeners = new Map<string, (m: { params: Record<string, unknown> }) => void>();
  return {
    connect: () => calls.push("connect"),
    disconnect: () => calls.push("disconnect"),
    on: (event, listener) => void listeners.set(event, listener),
    post: (method, params, callback) => {
      calls.push(method);
      if (method === fail) return callback(new Error(`${method} refused`));
      if (method === "NodeWorker.enable") {
        listeners.get("NodeWorker.attachedToWorker")?.({ params: { sessionId: "s1", workerInfo: { title: "[worker 1] rmd-gone" } } });
      }
      if (method === "NodeWorker.sendMessageToWorker") {
        // The worker exited: every message to it is answered with an error.
        const { id } = JSON.parse(String(params.message)) as { id: number };
        queueMicrotask(() => listeners.get("NodeWorker.receivedMessageFromWorker")?.({ params: { sessionId: "s1",
          message: JSON.stringify({ id, error: { message: "worker gone" } }) } }));
      }
      if (method === "Profiler.stop") return callback(null, { profile: { nodes: [{ id: 1, callFrame: frame("(root)") }], samples: [], timeDeltas: [] } });
      callback(null, {});
    },
  };
}

test("W1-T17589 criterion 2: invariant:a-failed-profile-is-a-row: a session that refuses yields ok:false with its reason, and the session is closed", async () => {
  const calls: string[] = [];
  const outcome = await profileOwnThreads({ ms: 1, session: () => fakeSession("Profiler.start", calls), sleep: async () => {} });
  assert.deepEqual({ ok: outcome.ok, reason: outcome.ok ? "" : outcome.reason }, { ok: false, reason: "Profiler.start refused" });
  assert.equal(calls.at(-1), "disconnect");
  const row = threadProfileRow("generation", outcome, 60_000);
  assert.equal(row.ok, false);
  assert.equal(row.reason, "Profiler.start refused");
  const thrown = await profileOwnThreads({ ms: 1, session: () => { throw new Error("no inspector"); }, sleep: async () => {} });
  assert.equal(thrown.ok ? "" : thrown.reason, "no inspector", "a session that cannot be built is a reason, not a throw");
});

test("W1-T17589 criterion 2: invariant:a-failed-profile-is-a-row: a worker that exited is left out and the main thread is still summarised", async () => {
  const calls: string[] = [];
  const outcome = await profileOwnThreads({ ms: 1, mainName: "MainThread", session: () => fakeSession(undefined, calls), sleep: async () => {} });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.threads.map((t) => t.thread), ["MainThread"]);
  assert.ok(calls.includes("NodeWorker.sendMessageToWorker"), "positive control: the worker was asked");
});

/** A session double whose worker answers its start, then exits mid-profile: its stop is never answered, only detached. */
function detachingSession(calls: string[]): InspectorSessionLike {
  const listeners = new Map<string, (m: { params: Record<string, unknown> }) => void>();
  return {
    connect: () => calls.push("connect"),
    disconnect: () => calls.push("disconnect"),
    on: (event, listener) => void listeners.set(event, listener),
    post: (method, params, callback) => {
      calls.push(method);
      if (method === "NodeWorker.enable") {
        listeners.get("NodeWorker.attachedToWorker")?.({ params: { sessionId: "s1", workerInfo: { title: "[worker 1] rmd-gone" } } });
        listeners.get("NodeWorker.attachedToWorker")?.({ params: { sessionId: "s2", workerInfo: { title: "[worker 2] rmd-stays" } } });
      }
      if (method === "NodeWorker.sendMessageToWorker") {
        const { id, method: inner } = JSON.parse(String(params.message)) as { id: number; method: string };
        const sessionId = String(params.sessionId);
        queueMicrotask(() => {
          const receive = listeners.get("NodeWorker.receivedMessageFromWorker")!;
          receive({ params: { sessionId, message: "not json" } });
          if (inner === "Profiler.stop" && sessionId === "s1") {
            listeners.get("NodeWorker.detachedFromWorker")?.({ params: { sessionId } });
            return;
          }
          const result = inner === "Profiler.stop" ? { profile: { nodes: [{ id: 1, callFrame: frame("(root)") }], samples: [], timeDeltas: [] } } : {};
          receive({ params: { sessionId, message: JSON.stringify({ id, result }) } });
        });
      }
      if (method === "Profiler.stop") return callback(null, { profile: { nodes: [{ id: 1, callFrame: frame("(root)") }], samples: [], timeDeltas: [] } });
      callback(null, {});
    },
  };
}

test("W1-T17589 criterion 2: invariant:a-failed-profile-is-a-row: a worker that exits mid-profile, its stop never answered, still yields the row with the remaining threads", async () => {
  const calls: string[] = [];
  const outcome = await Promise.race([
    profileOwnThreads({ ms: 1, mainName: "MainThread", session: () => detachingSession(calls), sleep: async () => {} }),
    new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 2_000).unref()),
  ]);
  assert.notEqual(outcome, "hung", "the profile ends although the exited worker never answers its stop");
  const ended = outcome as ThreadProfileOutcome;
  assert.equal(ended.ok, true);
  assert.deepEqual(ended.threads.map((t) => t.thread), ["MainThread", "rmd-stays"], "a reply that is not JSON throws nothing into serve");
  assert.equal(calls.at(-1), "disconnect");
});

test("W1-T17589 criterion 2: invariant:a-failed-profile-is-a-row: a real worker that exits while sampling, as the heavy lane does when idle, leaves the row to the remaining threads", async () => {
  const worker = new Worker("setInterval(() => { let x = 0; for (let i = 0; i < 1e5; i++) x += i; }, 1); setTimeout(() => process.exit(0), 200);",
    { eval: true, name: "rmd-exits-mid-profile" });
  await new Promise((resolve) => worker.once("online", resolve));
  const exited = new Promise((resolve) => worker.once("exit", resolve));
  const rows: Array<Record<string, unknown>> = [];
  const respond = createThreadProfileResponder("read-model", (_step, extra) => void rows.push(extra), profileOwnThreads, 600);
  assert.equal(respond("over_budget"), true);
  await exited;
  const deadline = Date.now() + 5_000;
  while (rows.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(rows.length, 1, "the profile ends and writes its row although the exited worker never answers its stop");
  assert.equal(rows[0]!.ok, true);
  const names = (rows[0]!.threads as Array<{ thread: string }>).map((t) => t.thread);
  assert.ok(names.includes("MainThread") && !names.includes("rmd-exits-mid-profile"), names.join(","));
  assert.equal(respond("over_budget"), true, "the responder takes the next ask");
  await new Promise((resolve) => setTimeout(resolve, 700));
});

test("W1-T17589 criterion 2: invariant:a-failed-profile-is-a-row: a profile or row write that throws is reported on stderr, never thrown into serve", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const write = process.stderr.write;
  const written: string[] = [];
  process.stderr.write = ((chunk: string) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try {
    const throwingLog = createThreadProfileResponder("generation", () => { throw new Error("ledger full"); },
      async () => ({ ok: true, threads: [] }), 1_000);
    assert.equal(throwingLog("over_budget"), true);
    const throwingProfile = createThreadProfileResponder("read-model", () => {}, () => { throw new Error("inspector gone"); }, 1_000);
    assert.equal(throwingProfile("over_budget"), true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, []);
    assert.match(written.join(""), /serve\.thread_profile: the generation profile row was not written: ledger full/);
    assert.match(written.join(""), /serve\.thread_profile: the read-model profile row was not written: inspector gone/);
    assert.equal(throwingLog("over_budget"), true, "a failed run frees the responder for the next ask");
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.stderr.write = write;
    process.off("unhandledRejection", onUnhandled);
  }
});

test("W1-T17589 criterion 1: a responder runs one profile at a time and logs one serve.thread_profile row per run", async () => {
  const rows: Array<{ step: string; extra: Record<string, unknown> }> = [];
  let finish: (outcome: ThreadProfileOutcome) => void = () => {};
  let runs = 0;
  const respond = createThreadProfileResponder("read-model", (step, extra) => void rows.push({ step, extra }),
    () => { runs++; return new Promise((resolve) => { finish = resolve; }); }, 1_000);
  assert.equal(respond("over_budget"), true);
  assert.equal(respond("over_budget"), false, "an ask while one samples is answered by that one's row");
  finish({ ok: true, threads: [{ thread: "a", sampledMs: 10, idleMs: 9, busyMs: 1, self: [], inclusive: [] },
    { thread: "b", sampledMs: 10, idleMs: 1, busyMs: 9, self: [], inclusive: [] }] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runs, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.step, SERVE_THREAD_PROFILE_STEP);
  assert.deepEqual({ process: rows[0]!.extra.process, reason: rows[0]!.extra.reason, ms: rows[0]!.extra.ms },
    { process: "read-model", reason: "over_budget", ms: 1_000 });
  assert.deepEqual((rows[0]!.extra.threads as Array<{ thread: string }>).map((t) => t.thread), ["b", "a"], "busiest first");
  assert.equal(respond("over_budget"), true, "the next ask runs once the last one ended");
});

test("W1-T17589 criterion 1: the generation answers the supervisor's thread profile ask, and only that ask", () => {
  const listeners: Array<(m: GenerationMessage) => void> = [];
  const asked: string[] = [];
  onThreadProfileRequest({ send: () => {}, onMessage: (l) => void listeners.push(l) }, (reason) => asked.push(reason));
  for (const l of listeners) l({ type: GENERATION_MESSAGES.shed });
  for (const l of listeners) l({ type: GENERATION_MESSAGES.threadProfile, reason: "over_budget" });
  for (const l of listeners) l({ type: GENERATION_MESSAGES.threadProfile });
  assert.deepEqual(asked, ["over_budget", "over_budget"]);
});
