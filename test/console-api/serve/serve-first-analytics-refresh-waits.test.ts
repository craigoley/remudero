/**
 * W1-T19433: a fresh serve's first analytics refresh starts after its first page builds, not beside them.
 * OBSERVED 2026-12-27 16:36Z: a new container ran both at once and its server reached 4.5 GB; 1.3 GB went the second the
 * refresh ended. The falsifiers are a refresh that starts while a build runs, and one that never starts because a build
 * failed or never ended.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ANALYTICS_FIRST_REFRESH_WAIT_MS, createAnalyticsSnapshotCache, deriveAnalyticsSnapshot, startAnalyticsAfter } from "#src/lib/analytics-route.js";
import { buildServeServer, type ServeDeps } from "#src/lib/serve.js";
import { withTempDir } from "#src/lib/tmp.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";

const LEDGER = `${JSON.stringify({ ts: "2026-12-27T10:00:00.000Z", step: "cli.invoked", verb: "status" })}\n`;
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

/** Two caches that only count their starts, and the one timer the wait sets, run by hand. */
function rig(firstBuilds: Promise<void> | undefined) {
  const starts = [0, 0];
  const timers = new Set<{ ms: number; run: () => void }>();
  startAnalyticsAfter(firstBuilds, starts.map((_, i) => ({ start: () => void starts[i]!++ })), (run, ms) => {
    const timer = { ms, run };
    timers.add(timer);
    return { unref: () => {}, cancel: () => void timers.delete(timer) };
  });
  return { starts, timers };
}

test("W1-T19433: the first refresh waits for the first page builds to end", async () => {
  let end!: () => void;
  const { starts, timers } = rig(new Promise<void>((resolve) => (end = resolve)));
  await settle();
  assert.deepEqual(starts, [0, 0], "no refresh starts while a page is being built");
  end();
  await settle();
  assert.deepEqual(starts, [1, 1], "every project's refresh starts once they are done");
  assert.equal(timers.size, 0, "and the wait's own timer is gone");
});

test("W1-T19433: the first refresh still starts when a page build fails", async () => {
  const { starts, timers } = rig(Promise.reject(new Error("a build failed")));
  await settle();
  assert.deepEqual(starts, [1, 1]);
  assert.equal(timers.size, 0);
});

test("W1-T19433: the first refresh still starts when a page build never ends", async () => {
  const { starts, timers } = rig(new Promise<void>(() => {}));
  await settle();
  assert.deepEqual(starts, [0, 0]);
  assert.deepEqual([...timers].map((timer) => timer.ms), [ANALYTICS_FIRST_REFRESH_WAIT_MS]);
  for (const timer of timers) timer.run();
  assert.deepEqual(starts, [1, 1]);
});

test("W1-T19433: the real timer starts a refresh that waited too long", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let starts = 0;
  startAnalyticsAfter(new Promise<void>(() => {}), [{ start: () => void starts++ }]);
  t.mock.timers.tick(ANALYTICS_FIRST_REFRESH_WAIT_MS - 1);
  assert.equal(starts, 0);
  t.mock.timers.tick(1);
  assert.equal(starts, 1);
});

test("W1-T19433: a server with no first page builds refreshes at once", () => {
  const { starts, timers } = rig(undefined);
  assert.deepEqual([starts, timers.size], [[1, 1], 0]);
});

test("W1-T19433: a server stopped during its first page builds starts no refresh", () =>
  withTempDir("analytics-first-stopped", async (stateDir) => {
    writeFileSync(join(stateDir, "ledger.ndjson"), LEDGER);
    const steps: string[] = [];
    const cache = createAnalyticsSnapshotCache({ stateDir, log: (step) => void steps.push(step),
      readSnapshot: async (_dir, clock) => deriveAnalyticsSnapshot([], clock.iso()) });
    let end!: () => void;
    startAnalyticsAfter(new Promise<void>((resolve) => (end = resolve)), [cache]);
    cache.stop();
    end();
    await settle();
    assert.deepEqual(steps, []);
  }));

test("W1-T19433: a fresh serve builds its first pages before any analytics refresh", { timeout: 60_000 }, () =>
  withTempDir("analytics-first-serve", async (base) => {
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
      assistantRepository: "craigoley/remudero", consoleSnapshots: { dir: join(root, "snapshots") },
      log: (step) => { if (/^serve\.(boot_prewarm|analytics_refresh\.(started|completed)$)/.test(step)) rows.push(step.slice("serve.".length)); },
    };
    const server = buildServeServer(deps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const refreshed = (): number => rows.filter((row) => row === "analytics_refresh.completed").length;
      for (let i = 0; i < 600 && refreshed() < 2; i++) await new Promise((r) => setTimeout(r, 50));
      assert.equal(refreshed(), 2, "both projects refreshed");
      const builds = rows.filter((row) => row.startsWith("boot_prewarm"));
      assert.ok(builds.length > 0, "positive control: this serve builds its status pages at its start");
      assert.ok(rows.lastIndexOf(builds.at(-1)!) < rows.indexOf("analytics_refresh.started"), rows.join(", "));
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }));
