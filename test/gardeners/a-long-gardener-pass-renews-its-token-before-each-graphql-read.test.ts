// W1-T18942: a fix-lane pass read GitHub for 82 minutes, and then its synchronous GraphQL read was refused because the
// App token had expired: a synchronous call cannot await a renewal. The reads after the long phase are now awaited.
// FIXTURES ONLY: made-up tokens, an injected clock, timers that never fire, and the shared PATH-shim gh. No network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn, fixedClock } from "#src/lib/clock.js";
import { fixLaneGardenSpec } from "#src/lib/fix-lane-gardener.js";
import { flowGardenSpec } from "#src/lib/flow-remedy-gardener.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { startInstallationTokenRefresh, type RefreshOptions, type RefreshResult } from "#src/lib/github-app.js";
import { withManagedGardenTokenRefresh } from "#src/lib/managed-garden-token.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { GARDENER_ORIGIN_ENV, gardenerOriginEnv } from "#src/lib/worker-containment.js";
import { ghShim } from "#test/helpers/gh-shim.js";

const HOUR = 3_600_000;
const STARTED = Date.UTC(2026, 11, 24, 20);
const SOURCES = { owner: "acme", repo: "t18942-widgets", mintTaskId: () => "W1-T9001", planState: () => ({ tasks: [] }) };
const ENV_NAMES = [GARDENER_ORIGIN_ENV, "GH_APP_ID", "GH_APP_INSTALLATION_ID", "GH_APP_PRIVATE_KEY_PATH", "GH_TOKEN", "GITHUB_TOKEN", "PATH", "RMD_GH_CACHE_HOME", "RMD_GH_SHARED_READ_GAP_MS"];
const at = (hoursBefore: number) => fixedClock(STARTED - hoursBefore * HOUR).iso();

const repository = (node: unknown) => JSON.stringify({ data: { repository: { p10: node } } });
const OUTCOME = repository({ state: "MERGED", mergedAt: at(1), closedAt: at(1), mergedBy: { login: "someone" } });
const NO_PULLS = JSON.stringify({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } });
const INTERVENTIONS = repository({ author: { login: "remudero-fleet" }, state: "OPEN", commits: { nodes: [] }, timelineItems: { nodes: [] } });

/** A managed garden pass whose token was minted at STARTED, with a loop too busy to fire its renewal timer. */
function harness(t: TestContext, name: "fix-lane" | "flow-remedy") {
  const saved = new Map(ENV_NAMES.map((key) => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const shim = ghShim([{ when: "timelineItems", stdout: INTERVENTIONS }, { when: "mergedAt closedAt", stdout: OUTCOME }, { when: "pullRequests(first:100", stdout: NO_PULLS }], { kind: "t18942-gh" });
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  Object.assign(process.env, { [GARDENER_ORIGIN_ENV]: gardenerOriginEnv(name, "a5142db1-3dab-4f50-8f8f-a25cfb8e8db1")!, GH_APP_ID: "424242", GH_APP_INSTALLATION_ID: "777",
    GH_APP_PRIVATE_KEY_PATH: "/nonexistent/t18942-app-key.pem", PATH: `${shim.dir}:/usr/bin:/bin`, RMD_GH_CACHE_HOME: `${shim.dir}/cache`, RMD_GH_SHARED_READ_GAP_MS: "0" });
  delete process.env.GH_TOKEN;
  delete process.env.GITHUB_TOKEN;
  let now = STARTED, mints = 0, renewable = true;
  const clock = clockFromMillisFn(() => now);
  const refresh = async (o: RefreshOptions): Promise<RefreshResult> => {
    if (!renewable) return { ok: false, reason: "exchange rejected: 502" };
    o.env!.GH_TOKEN = `ghs_W1T18942FAKE${mints++}${randomBytes(10).toString("hex")}`;
    return { ok: true, expiresAtMs: now + HOUR };
  };
  const start: typeof startInstallationTokenRefresh = (opts) => startInstallationTokenRefresh({ ...opts, refresh, now: () => clock.now(), setTimer: () => ({ unref: () => {} }), clearTimer: () => {} });
  const deps: GardenerDeps = { repoRoot: ".", stateDir: shim.dir, clock: fixedClock(STARTED), log: () => {}, openWorkspace: () => assert.fail("an inventory opens no workspace") };
  return { shim, deps, mints: () => mints, late: () => { now = STARTED + 82 * 60_000; }, breakRenewal: () => { renewable = false; },
    pass: <T>(run: () => Promise<T>) => withManagedGardenTokenRefresh(name, () => {}, run, { start }) };
}

const REFUSED: LedgerRecord[] = [3, 2].map((hours, i) => ({ step: "fix.dispatch", pr_number: 10, round_id: `r${i}`, ts: at(hours), head_sha: String(i).repeat(40), ci_failures: [{ check: "lint", signature: "same" }] }));
const WAITING: LedgerRecord[] = [3, 2].map((hours) => ({ step: "sweep.disposed", pr_number: 10, ts: at(hours), blocker: "own-red", blocker_owner: "fix-lane", reason: "required checks red" }));

test("W1-T18942 criterion 1: a fix-lane pass that outlived its token renews it for the reads after its long phase", async (t) => {
  const h = harness(t, "fix-lane");
  // The long phase: the ledger and GitHub evidence were read, and the token expired meanwhile.
  const spec = fixLaneGardenSpec(h.deps, { ...SOURCES, ledgerRecords: () => { h.late(); return REFUSED; } });
  const inventory = await h.pass(() => spec.inventoryAsync!()) as unknown as { interventions: { read: { ok: boolean; reason?: string } } };
  assert.deepEqual(inventory.interventions.read, { ok: true, interventions: [] });
  assert.equal(h.mints(), 2, "the pass's first token, and one renewal");
  const asked = h.shim.calls();
  for (const read of ["mergedAt closedAt", "timelineItems", "pullRequests(first:100"]) assert.equal(asked.filter((call) => call.includes(read)).length, 1, `the control: ${read} reached GitHub`);
  assert.throws(() => spec.inventory(), /GitHub reads require asynchronous inventory/, "no synchronous read is left to be refused");
});

test("W1-T18942 criterion 2: a flow-remedy pass that outlived its token renews it for its pull request outcomes", async (t) => {
  const h = harness(t, "flow-remedy");
  const spec = flowGardenSpec(h.deps, { ...SOURCES, ledgerRecords: () => { h.late(); return WAITING; } });
  await h.pass(() => spec.inventoryAsync!());
  assert.equal(h.mints(), 2);
  assert.equal(h.shim.calls().filter((call) => call.includes("mergedAt closedAt")).length, 1, "the control: the outcomes were asked for");
  assert.throws(() => spec.inventory(), /require asynchronous inventory/, "no synchronous read is left to be refused");
});

test("W1-T18942 criterion 3: a pass whose renewal fails still sends nothing with the expired token", async (t) => {
  const h = harness(t, "fix-lane");
  const spec = fixLaneGardenSpec(h.deps, { ...SOURCES, ledgerRecords: () => { h.late(); h.breakRenewal(); return REFUSED; } });
  await assert.rejects(h.pass(() => spec.inventoryAsync!()), /token_expired/);
  assert.deepEqual(h.shim.calls(), []);
});
