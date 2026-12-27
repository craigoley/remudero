import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { fixedClock } from "#src/lib/clock.js";
import { loadPlan } from "#src/lib/plan.js";
import { repositoryMaintenanceRunning, runRepositoryMaintenance, type MaintenanceChild, type MaintenanceSurvey } from "#src/lib/object-reaper.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const policy = { intervalMs: 86400000, probeIntervalMs: 60000, timeoutMs: 300000,
  backoffMs: 60000, maxBackoffMs: 3600000, maxFailures: 3, maxActiveLanes: 1 };
const context = () => ({ activeLanes: 0, disk: "healthy" as const });
const survey: MaintenanceSurvey = { readable: true, looseCount: 6000, looseBytes: 12000,
  gcLog: null, ...context() };

function store(t: TestContext) {
  return gitRepo({ scope: t, kind: "idle-maintenance" });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function idle(repo: string, sleep: (poll: number) => Promise<void>) {
  const file = join(repo, "tasks.yaml");
  writeFileSync(file, "- id: SITE-T1\n  title: One task\n  repo: remudero-site\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n");
  let slept = 0;
  const staysUp: unknown[] = [];
  const deps: DaemonDeps = {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => true,
    runOne: async (id) => { throw new Error(`unexpected dispatch of ${id}`); },
    isCreditIndeterminate: () => false,
    readLedgerLines: () => [],
    confirmedOpenPrCount: () => 0,
    idleStarvedSupervised: true,
    targetRepo: "remudero-site",
    startedProcessStillRunning: () => undefined,
    repositoryMaintenanceRunning: () => repositoryMaintenanceRunning(),
    checkStop: () => slept >= 6 ? "test stop" : undefined,
    sleep: async () => { await sleep(++slept); },
    log: (step, fields) => { if (step === "daemon.idle_starved.stays_up") staysUp.push(fields?.reason); },
  };
  const summary = await runDaemon(loadPlan(file), deps);
  return { reason: summary.stopReason, slept, staysUp };
}

test("idle maintenance criterion 1: a maintenance git run keeps the daemon up until it ends", async (t) => {
  const repo = store(t).dir;
  const entered = deferred<void>();
  const finished = deferred<MaintenanceChild>();
  const pending = runRepositoryMaintenance(repo, join(repo, "maintenance.json"), policy, () => {}, {
    clock: fixedClock(100), context, survey: async () => survey,
    run: async (_repo, _args, timeoutMs) => {
      assert.equal(timeoutMs, policy.timeoutMs);
      entered.resolve();
      return finished.promise;
    },
  });
  t.after(async () => { finished.resolve({ ok: true, stdout: "" }); await pending; });
  await entered.promise;
  const result = await idle(repo, async (poll) => {
    assert.equal(repositoryMaintenanceRunning(), true);
    if (poll === 2) { finished.resolve({ ok: true, stdout: "" }); await pending; }
  });
  assert.deepEqual(result, { reason: "idle_starved", slept: 2, staysUp: ["running:repository-maintenance"] });
  assert.equal(repositoryMaintenanceRunning(), false);
});

test("idle maintenance criterion 2: only the git command counts as running, and a failed one stops counting", async (t) => {
  for (const throws of [false, true]) {
    const repo = store(t).dir;
    const surveyed = deferred<void>();
    const allowSurvey = deferred<void>();
    const entered = deferred<void>();
    const finish = deferred<void>();
    let surveys = 0;
    const rows: string[] = [];
    const pending = runRepositoryMaintenance(repo, join(repo, "maintenance.json"), policy, (step) => rows.push(step), {
      clock: fixedClock(100), context,
      survey: async () => {
        if (++surveys === 1) { surveyed.resolve(); await allowSurvey.promise; }
        else assert.equal(repositoryMaintenanceRunning(), false, "the post-survey does not count");
        return survey;
      },
      run: async () => {
        assert.equal(repositoryMaintenanceRunning(), true, "the command counts from port entry");
        entered.resolve();
        await finish.promise;
        assert.equal(repositoryMaintenanceRunning(), true, "the command counts until port exit");
        if (throws) throw new Error("maintenance spawn failed");
        return { ok: false, error: "timeout", timedOut: true };
      },
    });
    t.after(async () => { allowSurvey.resolve(); finish.resolve(); await pending; });
    await surveyed.promise;
    assert.equal(repositoryMaintenanceRunning(), false);
    allowSurvey.resolve();
    await entered.promise;
    assert.equal(repositoryMaintenanceRunning(), true);
    finish.resolve();
    await pending;
    assert.equal(repositoryMaintenanceRunning(), false);
    assert.ok(rows.includes("repository_maintenance.fail"));
  }
});

test("idle maintenance criterion 3: maintenance with nothing due does not keep the daemon up", async (t) => {
  const repo = store(t).dir;
  const surveyed = deferred<void>();
  const finish = deferred<void>();
  let commands = 0;
  const pending = runRepositoryMaintenance(repo, join(repo, "maintenance.json"), policy, () => {}, {
    clock: fixedClock(100), context: () => ({ ...context(), disk: "low" }),
    survey: async () => { surveyed.resolve(); await finish.promise; return survey; },
    run: async () => { commands++; return { ok: true, stdout: "" }; },
  });
  t.after(async () => { finish.resolve(); await pending; });
  await surveyed.promise;
  assert.equal(repositoryMaintenanceRunning(), false);
  const result = await idle(repo, async () => {});
  assert.deepEqual(result, { reason: "idle_starved", slept: 0, staysUp: [] });
  finish.resolve();
  await pending;
  assert.equal(commands, 0);
  assert.equal(repositoryMaintenanceRunning(), false);
});
