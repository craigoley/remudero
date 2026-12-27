/**
 * W1-T19390: from the shed before a fork until the handoff ends, the server being replaced starts no analytics refresh.
 * OBSERVED 2026-12-27 11:14Z: the shed emptied the snapshot, the refresh timer fired six seconds later beside the new
 * server's start, and the lowest free memory of the overlap was 1.3 GB, against 2.3 to 3.0 GB in the six handoffs before.
 * The falsifier is a refresh that starts, or goes on, between a `pause` and its `resume`.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createAnalyticsSnapshotCache, deriveAnalyticsSnapshot, type AnalyticsSnapshotReader } from "#src/lib/analytics-route.js";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { buildServeServer, serveGeneration, type ServeDeps } from "#src/lib/serve.js";
import { withTempDir } from "#src/lib/tmp.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";

const MINUTE = 60_000;
const INTERVAL = 15 * MINUTE;
const T0 = Date.parse("2026-12-27T11:00:00.000Z");
const LEDGER_ROW = { ts: "2026-12-27T10:00:00.000Z", step: "cli.invoked", verb: "status" };
const LEDGER = `${JSON.stringify(LEDGER_ROW)}\n`;
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

/** One started cache on a hand-moved clock. `hold(true)` keeps each later scan running until it is aborted. */
async function rig(stateDir: string) {
  let now = T0, held = false;
  const timers = new Set<{ at: number; run: () => void }>();
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const clock = clockFromMillisFn(() => now);
  const readSnapshot: AnalyticsSnapshotReader = async (_dir, scanClock, signal) => {
    if (held) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true }));
    return deriveAnalyticsSnapshot([LEDGER_ROW], scanClock.iso());
  };
  const cache = createAnalyticsSnapshotCache({
    stateDir, clock, readSnapshot, refreshIntervalMs: INTERVAL, refreshTimeoutMs: 2 * MINUTE,
    log: (step, extra) => void rows.push({ step, extra }),
    schedule: (run, ms) => {
      const timer = { at: now + ms, run };
      timers.add(timer);
      return { unref: () => {}, cancel: () => void timers.delete(timer) };
    },
  });
  const advance = async (ms: number): Promise<void> => {
    now += ms;
    for (const timer of [...timers]) if (timer.at <= now && timers.delete(timer)) timer.run();
    await settle();
  };
  const count = (step: string): number => rows.filter((row) => row.step === `serve.analytics_refresh.${step}`).length;
  cache.start();
  await settle();
  assert.equal(count("completed"), 1, "positive control: the start refreshed once");
  return { cache, advance, count, hold: (on: boolean) => (held = on), timers: () => timers.size, warm: () => cache.current().asOf !== null };
}

function withCache(run: (world: Awaited<ReturnType<typeof rig>>) => Promise<void>): Promise<void> {
  return withTempDir("analytics-replaced", async (stateDir) => {
    writeFileSync(join(stateDir, "ledger.ndjson"), LEDGER);
    const world = await rig(stateDir);
    try { await run(world); } finally { world.cache.stop(); }
  });
}

test("W1-T19390: a deferred handoff starts no analytics refresh at any try", () =>
  withCache(async (w) => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      w.cache.shed();
      w.cache.pause();
      const before = w.count("started");
      await w.advance(2 * INTERVAL);
      assert.equal(w.count("started"), before, `attempt ${attempt}: the refresh that came due did not start`);
      assert.equal(w.timers(), 0, "and no timer is left that could start one");
      w.cache.resume();
      await w.advance(0);
      assert.equal(w.count("started"), before + 1, `attempt ${attempt}: between two tries the overdue refresh runs`);
      assert.ok(w.warm(), "and brings the figures back");
    }
    w.cache.shed();
    w.cache.pause();
    w.cache.pause();
    const before = w.count("started");
    await w.advance(4 * INTERVAL);
    assert.equal(w.count("started"), before, "the try that goes through: none until the old server exits");
    w.cache.stop();
    w.cache.resume();
    await w.advance(INTERVAL);
    assert.equal(w.count("started"), before, "a stopped server never starts one");
  }));

test("W1-T19390: a handoff that is called off refreshes the emptied analytics again at once", () =>
  withCache(async (w) => {
    for (const restoreFirst of [true, false]) {
      w.cache.shed();
      w.cache.pause();
      await w.advance(MINUTE);
      assert.equal(w.warm(), false, "positive control: the shed emptied the figures");
      if (restoreFirst) void w.cache.restore("handoff_abandoned");
      await settle();
      assert.equal(w.warm(), false, "a restore during the pause waits for its end");
      w.cache.resume();
      if (!restoreFirst) void w.cache.restore("handoff_abandoned");
      await w.advance(0);
      assert.ok(w.warm(), "the figures are back without waiting for the 15-minute timer");
    }
  }));

test("W1-T19390: a pause stops a running analytics refresh, and the resume runs it again", () =>
  withCache(async (w) => {
    w.hold(true);
    await w.advance(INTERVAL);
    assert.deepEqual([w.count("started"), w.count("completed")], [2, 1], "positive control: the second refresh is running");
    w.cache.shed();
    w.cache.pause();
    w.hold(false);
    await w.advance(INTERVAL);
    assert.deepEqual([w.count("started"), w.count("completed")], [2, 1], "it ended without a result, and none followed");
    assert.equal(w.warm(), false, "and it did not fill the emptied snapshot");
    assert.equal(w.count("failed") + w.count("timeout"), 0, "a stopped refresh is no failure");
    w.cache.resume();
    await w.advance(0);
    assert.deepEqual([w.count("started"), w.count("completed")], [3, 2]);
  }));

test("W1-T19390: a pause that emptied nothing keeps the refresh's own time", () =>
  withCache(async (w) => {
    await w.advance(5 * MINUTE);
    w.cache.pause();
    await w.advance(5 * MINUTE);
    w.cache.resume();
    w.cache.resume();
    await w.advance(4 * MINUTE);
    assert.equal(w.count("started"), 1, "14 minutes after the last one: not due yet");
    await w.advance(MINUTE);
    assert.equal(w.count("started"), 2, "15 minutes: due, once");
  }));

test("W1-T19390: a shed without a handoff still refreshes the analytics by its timer", async (t) => {
  await withTempDir("analytics-relief", async (stateDir) => {
    writeFileSync(join(stateDir, "ledger.ndjson"), LEDGER);
    const w = await rig(stateDir);
    t.after(() => w.cache.stop());
    w.cache.shed();
    assert.equal(w.warm(), false);
    await w.advance(INTERVAL);
    assert.ok(w.warm());
  });
});

test("W1-T19390: a fork's shed pauses the analytics of core and every other project", { timeout: 60_000 }, () =>
  withTempDir("analytics-replaced-serve", async (base) => {
    const root = join(base, "core"), stateBase = join(base, "instances"), siteState = join(stateBase, "site", "state");
    for (const dir of [join(root, "state"), siteState]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "ledger.ndjson"), LEDGER);
    }
    const registryPath = join(base, "instances.yaml"), planPath = join(root, "tasks.yaml"), ledgerPath = join(root, "state", "ledger.ndjson");
    writeFileSync(planPath, "[]\n");
    writeFileSync(registryPath, "instances:\n  core:\n    repo: remudero\n    github_repo: craigoley/remudero\n  site:\n    repo: remudero-site\n    github_repo: craigoley/remudero-site\n");
    const rows: string[] = [];
    const deps: ServeDeps = {
      ledgerPath, fleetControlRoot: root, questionsRoot: root, instances: { registryPath, stateBase, github: () => fakeGitHub() },
      board: { plan: { tasks: [], byId: new Map() }, ledgerPath, github: fakeGitHub() },
      panelGraph: { root, planPath, ledgerPath, github: { prView: () => null }, statusGithub: fakeGitHub(), ratify: { approve() {}, reframe() {} } },
      issues: { close() {} }, tokens: { read: "r", write: "w" },
      consoleSha: "aaaaaaaa", resolveCurrentSha: () => "aaaaaaaa", gatewayCheckout: async () => ({ state: "clean" }) as never,
      githubAppRefresh: { start: () => ({ armed: false, stop() {} }) as never },
      assistantRepository: "craigoley/remudero",
      log: (step, extra) => { if (step.startsWith("serve.analytics_refresh.")) rows.push(`${String(extra?.instance ?? "core")} ${step.slice("serve.analytics_refresh.".length)}`); },
    };
    const server = buildServeServer(deps);
    const hooks = serveGeneration(server)!;
    let paused: Promise<unknown> | undefined;
    // Asked in the turn that started both refreshes, so both are certain to be running.
    server.once("listening", () => { paused = hooks.shedWorkers(); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await paused;
      await new Promise((r) => setTimeout(r, 1_500));
      assert.deepEqual([...rows].sort(), ["core started", "site started"], "both were running, and neither went on");
      hooks.restoreWorkers("handoff_abandoned");
      for (let i = 0; i < 400 && rows.filter((row) => row.endsWith("completed")).length < 2; i++) await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual([...rows].sort(), ["core completed", "core started", "core started", "site completed", "site started", "site started"]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }));
