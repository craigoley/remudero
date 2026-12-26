/**
 * W1-T19036: every admitted handoff has the old serve stop its view workers before the new one is forked, also when free
 * memory already fits the need. OBSERVED 2026-12-25 22:47Z: a handoff that fitted by 0.2 GiB kept both sets of workers
 * resident, and free memory fell to 0.43 GiB; the falsifier is that fork without the shed.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { GENERATION_MESSAGES, type GenerationMessage } from "#src/lib/serve-generation.js";
import { createServeSupervisor, HANDOFF_NEED_MARGIN, type PreparedSlot, type ServeSupervisorOptions } from "#src/lib/serve-supervisor.js";

const GB = 1e9;
const NEVER_MS = 60_000;
type Row = Record<string, unknown> | undefined;

/** Two fake generations. `free` answers each free-memory reading from the events so far, newest last. */
function rig(opts: { free: (events: readonly string[]) => number; neverReady?: boolean; psiFull?: number }) {
  const events: string[] = [];
  const rows: Array<{ step: string; extra: Row }> = [];
  const shas: string[] = [];
  const spawn: ServeSupervisorOptions["spawn"] = (command) => {
    const slot = JSON.parse(command.args[0]!) as PreparedSlot;
    const n = shas.push(slot.sha);
    const messages: Array<(m: GenerationMessage) => void> = [];
    const exits: Array<(c: number | null, s: string | null) => void> = [];
    const reply = (type: string, extra: object = {}): void => queueMicrotask(() => messages.forEach((l) => l({ type, ...extra })));
    events.push(`fork ${n}`);
    return {
      pid: n,
      send: (m) => {
        events.push(`${m.type} ${n}`);
        if (m.type === GENERATION_MESSAGES.promote) reply(GENERATION_MESSAGES.promoted);
        if (m.type === GENERATION_MESSAGES.shed_workers) reply(GENERATION_MESSAGES.shed_workers_done, { workers: 1, heapBytes: 5 });
        if (m.type === GENERATION_MESSAGES.restore_workers) reply(GENERATION_MESSAGES.restore_workers_done);
        if (m.type === GENERATION_MESSAGES.drain) queueMicrotask(() => exits.forEach((l) => l(0, null)));
      },
      onMessage: (l) => void messages.push(l),
      onExit: (l) => void exits.push(l),
      kill: () => exits.forEach((l) => l(null, "SIGKILL")),
    };
  };
  let now = 0;
  let prepared = 1;
  let healthChecks = 0;
  const supervisor = createServeSupervisor({
    coldSlot: { dir: "/cold", sha: "sha-1" },
    prepare: async () => ({ dir: `/slot-${++prepared}`, sha: `sha-${prepared}` }),
    spawn,
    get: async (socket, path) => {
      const n = Number(socket.split("/").pop());
      if (path.startsWith("/v1/ready") && opts.neverReady && n > 1) return { status: 503, body: "warming up" };
      if (path === "/v1/version") return { status: 200, body: JSON.stringify({ sha: shas[n - 1] }) };
      return { status: 200, body: JSON.stringify({ ready: true, criteria: [{ name: "read_model_warm", ok: true }] }) };
    },
    command: (slot) => ({ exec: "gen", execArgv: [], args: [JSON.stringify(slot)], cwd: slot.dir }),
    log: (step, extra) => void rows.push({ step, extra }),
    exit: () => {},
    clock: { now: () => (now += 100), iso: () => new Date(now).toISOString() } as never,
    sleep: (ms) => (ms >= NEVER_MS ? new Promise<void>(() => {}) : Promise.resolve()),
    // Held, never run: on a real timer it restarts this fake serve after the test, and an unready one then loops on the
    // sleep above without a pause, which hangs every file in the same process (core #24218, 2026-12-26).
    every: () => {
      healthChecks++;
      return () => undefined;
    },
    pollMs: 1,
    readyBoundMs: 5_000,
    drainBackstopMs: NEVER_MS,
    deferMs: NEVER_MS,
    shedBackstopMs: NEVER_MS,
    freeMemory: () => {
      events.push("read");
      return opts.free(events);
    },
    rss: () => 2 * GB,
    peakRss: () => 2 * GB,
    socketPathFor: (n) => `/sock/${n}`,
    hostPressure: async () => ({ memAvailableBytes: 64 * GB, swapInPagesPerSec: 0, psiSomeAvg10: 0, psiFullAvg10: opts.psiFull ?? 0, unread: [], atMs: now }),
    upgradeThresholds: () => ({ hostReserveBytes: 2 * GB, swapInPagesPerSecMax: 256, psiSomeAvg10Max: 10, psiFullAvg10Max: 2, staleMs: 600_000 }),
  });
  return { supervisor, healthChecks: () => healthChecks, rows: (step: string) => rows.filter((r) => r.step === step).map((r) => r.extra), acts: () => events.filter((e) => e !== "read" && !e.startsWith("rmd.swap_probe")) };
}

test("W1-T19036 criterion 1: a handoff that fits its need sheds the old workers before it forks", async () => {
  const h = rig({ free: () => 4 * GB });
  await h.supervisor.start();
  await h.supervisor.requestHandoff();
  assert.equal(h.rows("serve.handoff_admitted")[0]?.freeBytes, 4 * GB, "positive control: free memory was over the need from the start");
  assert.equal(h.rows("serve.handoff_deferred").length, 0);
  assert.deepEqual(h.acts(), ["fork 1", "rmd.promote 1", "rmd.shed_workers 1", "fork 2", "rmd.promote 2", "rmd.drain 1"]);
  assert.equal(typeof h.rows("serve.handoff_done")[0]?.workersShedMs, "number", "the row says for how long the old serve ran without them");
});

test("W1-T19036 criterion 2: the overlap counts from the memory that the shed gave back", async () => {
  // The cgroup still counts the shed workers at the reading before the fork, and has let them go at the next one.
  const at = (events: readonly string[]): number => {
    if (events.includes("rmd.drain 1")) return 6 * GB;
    if (events.includes("rmd.promote 2")) return 2.5 * GB;
    if (!events.includes("fork 2")) return 4 * GB;
    return events.slice(events.indexOf("fork 2")).filter((e) => e === "read").length === 1 ? 5 * GB : 2.5 * GB;
  };
  const h = rig({ free: at });
  await h.supervisor.start();
  await h.supervisor.requestHandoff();
  assert.equal(h.rows("serve.handoff_done")[0]?.overlapPeakBytes, 2.5 * GB, "5 down to 2.5; neither 4 down to 2.5, nor the 6 after the old serve left");
  await h.supervisor.requestHandoff();
  assert.equal(h.rows("serve.handoff_admitted")[1]?.candidateNeedBytes, 2.5 * GB * HANDOFF_NEED_MARGIN, "the next handoff asks for that overlap");
});

test("W1-T19036 criterion 3: a handoff that ends without a swap gives the old serve its workers back", async () => {
  const h = rig({ free: () => 4 * GB, neverReady: true });
  await h.supervisor.start();
  await h.supervisor.requestHandoff();
  assert.equal(h.rows("serve.handoff_aborted")[0]?.criterion, "ready_bound", "positive control: the new serve never became ready");
  assert.deepEqual(h.acts(), ["fork 1", "rmd.promote 1", "rmd.shed_workers 1", "fork 2", "rmd.restore_workers 1"]);
});

test("W1-T19036 guard: a handoff that the host's pressure refuses sheds nothing", async () => {
  const h = rig({ free: () => 4 * GB, psiFull: 3 });
  await h.supervisor.start();
  await h.supervisor.requestHandoff();
  assert.equal(h.rows("serve.handoff_deferred")[0]?.hold, "psi", "positive control: refused for pressure");
  assert.deepEqual(h.acts(), ["fork 1", "rmd.promote 1"]);
});

test("W1-T19083: the made-up serve's health check is held by the test, so nothing restarts it after the test ends", async () => {
  const h = rig({ free: () => 4 * GB, neverReady: true });
  await h.supervisor.start();
  await h.supervisor.requestHandoff();
  assert.equal(h.rows("serve.handoff_aborted").length, 1, "positive control: a serve restarted from here would never be ready");
  assert.equal(h.healthChecks(), 1, "the supervisor started its one health check through the test, not on a real timer");
});
