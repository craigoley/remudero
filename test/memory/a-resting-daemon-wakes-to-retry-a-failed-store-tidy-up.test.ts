import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { PARK_MIN_WAIT_MS, runDaemon } from "#src/lib/daemon.js";
import { maintenanceRetryDueAt, maintenanceStores, readMaintenanceState, runRepositoryMaintenance, type MaintenanceContext, type MaintenanceState } from "#src/lib/object-reaper.js";
import { loadPlan } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const MIN = 60_000;
const NOW = hostIndependentDaemonDeps().now().getTime();
const policy = { intervalMs: 1440 * MIN, probeIntervalMs: MIN, timeoutMs: 5 * MIN, backoffMs: MIN, maxBackoffMs: 60 * MIN, maxFailures: 3, maxActiveLanes: 1 };

/** A daemon's root with its own checkout and one managed repository. */
function root(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}retry-wake-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const repo of ["remudero", "repos/site"]) mkdirSync(join(dir, repo, ".git"), { recursive: true });
  mkdirSync(join(dir, "repos", "not-a-repository"));
  mkdirSync(join(dir, "state"));
  const stores = maintenanceStores(dir);
  assert.deepEqual(stores.map(({ repo }) => repo), [join(dir, "repos", "site"), join(dir, "remudero")]);
  const save = (store: number, state: Partial<MaintenanceState>) => writeFileSync(stores[store]!.statePath,
    JSON.stringify({ nextEligibleAt: 0, nextSurveyAt: 0, failures: 0, escalated: false, ...state }));
  return { dir, stores, save, due: () => maintenanceRetryDueAt(dir, policy) };
}

/** The real loop of an idle product daemon with nothing else to do. */
async function idle(dir: string, dueAtMs: () => number | undefined) {
  const file = join(dir, "tasks.yaml");
  writeFileSync(file, "- id: SITE-T1\n  title: One task\n  repo: remudero-site\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n");
  let slept = 0;
  const wakes: Array<number | undefined> = [], staysUp: unknown[] = [];
  const summary = await runDaemon(loadPlan(file), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => true,
    runOne: async (id) => { throw new Error(`unexpected dispatch of ${id}`); },
    isCreditIndeterminate: () => false,
    readLedgerLines: () => [],
    confirmedOpenPrCount: () => 0,
    idleStarvedSupervised: true,
    targetRepo: "remudero-site",
    maintenanceRetryDueAtMs: dueAtMs,
    recordIdleBoundary: (_since, wakeAtMs) => { wakes.push(wakeAtMs); },
    checkStop: () => slept >= 4 ? "test stop" : undefined,
    sleep: async () => { slept++; },
    log: (step, fields) => { if (step === "daemon.idle_starved.stays_up") staysUp.push(fields?.reason); },
  });
  return { reason: summary.stopReason, wakes, staysUp };
}

test("a daemon that rests with a failed store tidy-up wakes when its retry is due", async (t) => {
  const at = root(t);
  const retry = NOW + 110 * MIN;
  at.save(0, { lastOutcome: "complete", nextEligibleAt: NOW + 20 * MIN, lastFailure: NOW - 9000 * MIN });
  at.save(1, { lastOutcome: "fail", failures: 7, lastFailure: NOW - 7 * MIN, nextEligibleAt: NOW + 50 * MIN, nextSurveyAt: retry, escalated: true });
  assert.deepEqual(await idle(at.dir, at.due), { reason: "idle_starved", wakes: [retry], staysUp: [] });
  assert.ok(retry - NOW > PARK_MIN_WAIT_MS);
});

test("a woken daemon stays up until the store tidy-up it woke for has been tried", async (t) => {
  const at = root(t);
  let context: MaintenanceContext = { activeLanes: 1, disk: "healthy" };
  const maintain = (ms: number, ok: boolean) => runRepositoryMaintenance(at.stores[1]!.repo, at.stores[1]!.statePath, policy, () => {}, {
    clock: fixedClock(ms), random: () => 0, context: () => context,
    survey: async (_repo, activeLanes, disk) => ({ readable: true, looseCount: 1, looseBytes: 1, gcLog: null, activeLanes, disk }),
    listProcesses: () => [],
    run: async () => ok ? { ok: true, stdout: "" } : { ok: false, timedOut: true, error: "stopped" },
  });
  at.save(1, { lastOutcome: "fail", failures: 1, lastFailure: NOW - 60 * MIN });
  // The daemon's own first pass still counts as a lane, so the first survey only defers.
  context = { activeLanes: 2, disk: "healthy" };
  await maintain(NOW - MIN, true);
  assert.equal(readMaintenanceState(at.stores[1]!.statePath).lastOutcome, "defer");
  assert.deepEqual(await idle(at.dir, at.due), { reason: "stopped", wakes: [], staysUp: ["work_due_soon"] });
  context = { activeLanes: 0, disk: "healthy" };
  await maintain(NOW, true);
  assert.deepEqual(await idle(at.dir, at.due), { reason: "idle_starved", wakes: [undefined], staysUp: [] });
});

test("a store tidy-up that keeps failing wakes a resting daemon less and less often", (t) => {
  const at = root(t);
  const waits = [1, 2, 7, 8, 12].map((failures) => {
    at.save(1, { lastOutcome: "fail", failures, lastFailure: NOW, nextEligibleAt: NOW + MIN, nextSurveyAt: NOW + 2 * MIN });
    return (at.due()! - NOW) / MIN;
  });
  assert.deepEqual(waits, [2, 2, 64, 128, 2048]);
});

test("a store tidy-up that waits for something outside the daemon does not keep it up", async (t) => {
  const at = root(t);
  for (const lastReason of ["disk verdict low", "objects/maintenance.lock is held by a live owner: x", undefined]) {
    at.save(1, { lastOutcome: "defer", lastReason, failures: 2, lastFailure: NOW - 60 * MIN });
    assert.equal(at.due(), undefined, String(lastReason));
  }
  writeFileSync(at.stores[1]!.statePath, "not json");
  assert.deepEqual(await idle(at.dir, at.due), { reason: "idle_starved", wakes: [undefined], staysUp: [] });
});
