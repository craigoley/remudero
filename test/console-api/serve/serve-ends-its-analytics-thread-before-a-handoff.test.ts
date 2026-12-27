/**
 * W1-T19398: serve's shed before a fork ends the analytics thread too. MEASURED 2026-12-27 on core: the shed freed the
 * 3 MiB snapshot on the main thread, while the analytics thread kept a median of 601 MiB (118 readings, 510 to 1,439)
 * beside the new server's start. The falsifier is an analytics thread that is still alive once the shed has answered.
 */
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createAnalyticsSnapshotCache, endAnalyticsWorkers, type AnalyticsSnapshotCache, type AnalyticsTimer } from "#src/lib/analytics-route.js";
import { buildServeServer, serveGeneration, type ServeDeps } from "#src/lib/serve.js";
import { withTempDir } from "#src/lib/tmp.js";
import { workerThreads } from "#src/lib/worker-heaps.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";

const CHECKPOINT = ".analytics-console-v1.checkpoint.json";
const threads = workerThreads(); // subscribed before the first thread starts
const live = (): number => threads.live().filter((thread) => thread.kind.startsWith("analytics-route:")).length;
const noTimers = (): AnalyticsTimer => ({ unref: () => {}, cancel: () => {} });
const temporaries = (dir: string): string[] => readdirSync(dir).filter((name) => name.includes(".tmp-"));
const verbRow = (i: number): string => `${JSON.stringify({ ts: new Date(Date.parse("2026-12-27T08:00:00.000Z") + i * 1000).toISOString(), step: "cli.invoked", verb: `verb-${i}`, run_id: `run-${i}` })}\n`;

async function withCache(run: (world: { stateDir: string; cache: AnalyticsSnapshotCache; steps: string[] }) => Promise<void>, rows = 1): Promise<void> {
  await withTempDir("analytics-thread-end", async (stateDir) => {
    writeFileSync(join(stateDir, "ledger.ndjson"), Array.from({ length: rows }, (_, i) => verbRow(i)).join(""));
    const steps: string[] = [];
    const cache = createAnalyticsSnapshotCache({ stateDir, offThread: true, schedule: noTimers, log: (step) => void steps.push(step) });
    try { await run({ stateDir, cache, steps }); } finally { cache.stop(); await endAnalyticsWorkers(); }
  });
}

test("W1-T19398: an ended analytics thread resumes from the saved file", () =>
  withCache(async ({ stateDir, cache, steps }) => {
    await cache.refresh();
    assert.equal(live(), 1, "positive control: the refresh ran on its thread");
    await endAnalyticsWorkers();
    assert.equal(live(), 0);
    assert.ok(cache.current().invocationsByVerb["verb-0"], "the last figures are still served");
    appendFileSync(join(stateDir, "ledger.ndjson"), verbRow(1));
    await cache.refresh();
    assert.equal(live(), 1);
    assert.deepEqual(Object.keys(cache.current().invocationsByVerb).sort(), ["verb-0", "verb-1"]);
    assert.ok(!steps.includes("serve.analytics_refresh.failed"));
  }));

test("W1-T19398: with no analytics thread, a shed and a stop start none", () =>
  withCache(async ({ cache }) => {
    await cache.refresh();
    await endAnalyticsWorkers();
    cache.shed();
    cache.stop();
    assert.equal(live(), 0);
  }));

test("W1-T19398: a thread ended during a save leaves the saved file whole and no half-written one", { timeout: 120_000 }, (t) =>
  withCache(async ({ stateDir, cache }) => {
    const file = join(stateDir, CHECKPOINT);
    await cache.refresh();
    const saved = readFileSync(file, "utf8");
    assert.ok(saved.length > 100_000, "positive control: a save is not one small write");
    // What a thread that ended between the write and the rename leaves behind.
    writeFileSync(`${file}.tmp-${process.pid}`, saved.slice(0, 1_000));
    await endAnalyticsWorkers();
    assert.deepEqual(temporaries(stateDir), []);
    assert.equal(readFileSync(file, "utf8"), saved);
    // And with real saves: each new thread's first refresh saves at once, and the end follows the first sign of one.
    let caught = 0;
    for (let round = 1; round <= 4; round++) {
      appendFileSync(join(stateDir, "ledger.ndjson"), verbRow(10_000 + round));
      let settled = false;
      const refresh = cache.refresh().then(() => void (settled = true));
      while (!settled && temporaries(stateDir).length === 0) await new Promise((resolve) => setImmediate(resolve));
      cache.pause();
      const midSave = !settled;
      await endAnalyticsWorkers();
      await refresh;
      assert.deepEqual(temporaries(stateDir), [], `round ${round}`);
      assert.doesNotThrow(() => JSON.parse(readFileSync(file, "utf8")), `round ${round}`);
      if (midSave) caught++;
      cache.shed();
      cache.resume();
    }
    t.diagnostic(`${caught} of 4 ends fell into a save`);
    await cache.refresh();
    assert.ok(cache.current().invocationsByVerb["verb-10004"], "and the next refresh counts every row");
    assert.equal(Object.keys(cache.current().invocationsByVerb).length, 4_004);
  }, 4_000));

test("W1-T19398: a fork's shed ends the analytics thread, a called-off handoff refreshes again", { timeout: 60_000 }, () =>
  withTempDir("analytics-thread-serve", async (root) => {
    mkdirSync(join(root, "state"));
    const ledgerPath = join(root, "state", "ledger.ndjson"), planPath = join(root, "tasks.yaml");
    writeFileSync(ledgerPath, verbRow(0));
    writeFileSync(planPath, "[]\n");
    let completed = 0;
    const deps: ServeDeps = {
      ledgerPath, fleetControlRoot: root, questionsRoot: root,
      board: { plan: { tasks: [], byId: new Map() }, ledgerPath, github: fakeGitHub() },
      panelGraph: { root, planPath, ledgerPath, github: { prView: () => null }, statusGithub: fakeGitHub(), ratify: { approve() {}, reframe() {} } },
      issues: { close() {} }, tokens: { read: "r", write: "w" },
      consoleSha: "aaaaaaaa", resolveCurrentSha: () => "aaaaaaaa", gatewayCheckout: async () => ({ state: "clean" }) as never,
      githubAppRefresh: { start: () => ({ armed: false, stop() {} }) as never },
      assistantRepository: "craigoley/remudero",
      log: (step) => { if (step === "serve.analytics_refresh.completed") completed++; },
    };
    const until = async (what: string, ok: () => boolean): Promise<void> => {
      for (let i = 0; i < 400; i++) { if (ok()) return; await new Promise((resolve) => setTimeout(resolve, 50)); }
      assert.fail(`timed out waiting for ${what}`);
    };
    const server = buildServeServer(deps);
    const hooks = serveGeneration(server)!;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await until("the first refresh", () => completed === 1);
      assert.equal(live(), 1, "positive control: its thread is alive");
      hooks.shed();
      const shed = await hooks.shedWorkers();
      assert.equal(live(), 0, "ended by the time the shed answers");
      assert.ok(shed.workers >= 1 && (shed.heapBytes ?? 0) > 0, `and counted in the answer: ${JSON.stringify(shed)}`);
      hooks.restoreWorkers("handoff_abandoned");
      hooks.restore("handoff_abandoned");
      await until("the figures to come back", () => completed === 2);
      assert.equal(live(), 1);
      assert.ok(existsSync(join(root, "state", CHECKPOINT)));
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await endAnalyticsWorkers();
    }
  }));
