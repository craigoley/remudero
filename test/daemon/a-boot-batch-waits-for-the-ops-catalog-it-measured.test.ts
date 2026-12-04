import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import "#src/lib/live-analytics-snapshot-cache.js";
import { OPS_CATALOG_REFRESHED_STEP, OPS_DISPATCH_SOURCE_REFRESH_MS } from "#src/cli/commands/daemon.js";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { consumeRestartInPlace, pauseDetail, requestPause, requestRestartInPlace, requestStop, stopDetail } from "#src/lib/fleet-control.js";
import { PLAN_MOVE_STAND_DOWN, type PlanTaskMover } from "#src/lib/plan-task-move-janitor.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { mergePlanBlobs, type Plan } from "#src/lib/plan.js";
import { readLedgerLines } from "#src/lib/status.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";

const OPS_TASK = "OPS-T1", PUBLIC_TASK = "PUBLIC-T1";
const REPOSITORY = "fixture-private/ops";
const WAIT_STEP = "dispatch.ops_pending_wait";
const planText = (id: string, priority: number) =>
  `- id: ${id}\n  title: fixture task\n  type: implement\n  repo: remudero\n  verify: auto\n  priority: ${priority}\n`;

function deferredAnswer() {
  let resolve!: () => void;
  const promise = new Promise<void>(answer => { resolve = answer; });
  return { promise, resolve };
}

function commitPlan(repo: GitRepo, text: string): void {
  mkdirSync(join(repo.dir, "plan"));
  writeFileSync(join(repo.dir, "plan", "tasks.yaml"), text);
  repo.git("add", "plan/tasks.yaml");
  repo.git("commit", "-qm", "fixture plan");
}

function coldCatalog(t: TestContext) {
  const { dir: home } = ownedFixtureDir(t, "ops-cold-batch");
  const root = join(home, "Remudero"), state = join(root, "state");
  const ledger = join(state, "ledger.ndjson");
  mkdirSync(join(root, "repos", "ops", ".git"), { recursive: true });
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root, claudeBin: "/bin/false" }));
  mkdirSync(state);
  const enableDispatch = (enabled: boolean) => writeFileSync(join(state, "plan-destination.json"),
    JSON.stringify({ repository: REPOSITORY, kinds: [], dispatch_ops_tasks: enabled }));
  enableDispatch(true);
  const primary = gitRepo({ scope: t }), origin = gitRepo({ scope: t, bare: true }), ops = gitRepo({ scope: t });
  const opsText = planText(OPS_TASK, 0);
  commitPlan(primary, planText(PUBLIC_TASK, 10));
  primary.addRemote("origin", origin.dir);
  primary.git("push", "-q", "origin", "main");
  commitPlan(ops, opsText);
  const commit = ops.git("rev-parse", "HEAD"), tree = ops.git("rev-parse", "HEAD^{tree}");
  const plan = ops.git("rev-parse", "HEAD:plan"), blob = ops.git("rev-parse", "HEAD:plan/tasks.yaml");
  const prefix = `repos/${REPOSITORY}`;
  const routes = new Map<string, unknown>([
    [prefix, { id: 42, full_name: REPOSITORY, default_branch: "main" }],
    [`${prefix}/git/ref/heads/main`, { object: { type: "commit", sha: commit } }],
    [`${prefix}/git/commits/${commit}`, { sha: commit, tree: { sha: tree } }],
    [`${prefix}/git/trees/${tree}`, { sha: tree, truncated: false, tree: [{ path: "plan", sha: plan, type: "tree", mode: "040000" }] }],
    [`${prefix}/git/trees/${plan}`, { sha: plan, truncated: false, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] }],
    [`${prefix}/git/blobs/${blob}`, { sha: blob, encoding: "base64", size: Buffer.byteLength(opsText), content: Buffer.from(opsText).toString("base64") }],
  ]);
  const shim = ghShim([{ when: "", exit: 97 }], { kind: "ops-cold-batch", parent: home });
  t.mock.property(process, "env", { ...process.env, HOME: home, PATH: `${shim.dir}:${process.env.PATH ?? ""}` });
  const answer = deferredAnswer();
  let now = Date.now();
  const start = async (verify: (plan: Plan, wired: DaemonDeps) => Promise<void>) => {
    let entered = false;
    const code = await daemonCommand(["--allow-self-target", "--max", "0"], {
      config: { root, claudeBin: "/bin/false" }, repoRoot: primary.dir, now: () => now,
      opsCatalogApi: async path => {
        await answer.promise;
        assert.ok(routes.has(path), `undeclared catalog GET: ${path}`);
        return routes.get(path);
      },
      githubFactory: () => ({}) as never, startGithubAppRefresh: () => ({ armed: false }),
      applyMemoryPolicy: () => ({ heap_growing_percent: 10 }),
      daemonBoot: async () => ({ env_clean: true, billing_mode: "subscription", node_path: process.execPath, node_version: process.version }),
      checkStop: () => undefined, checkPause: () => undefined, readRunChildMode: () => "off",
      bootClaimReserver: { mintAnchor: () => "fixture", attempt: () => "unreachable", holder: () => undefined, drop: () => false, list: () => [] },
      buildSweepHook: () => async () => {}, buildSweepLightHook: () => async () => {},
      runDaemon: async (plan, wired) => {
        entered = true;
        await verify(plan, wired);
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
      },
    });
    assert.equal(code, 0);
    assert.ok(entered);
  };
  return { answer: answer.resolve, now: () => new Date(now), advance: (ms: number) => { now += ms; }, ledger, start, enableDispatch };
}

function oneBatch(plan: Plan, deps: Partial<DaemonDeps>) {
  const rows: Array<{ step: string; [key: string]: unknown }> = [];
  const projected: string[][] = [];
  const run = runDaemon(plan, {
    ...hostIndependentDaemonDeps(), targetRepo: "remudero",
    refreshMerged: captured => {
      assert.ok(captured);
      projected.push([...captured.byId.keys()]);
      return () => false;
    },
    runOne: async id => ({ taskId: id, runId: id, merged: true, costUsd: 0, verdict: "merged" }),
    sleep: async () => {},
    ...deps,
    log: (step, fields) => { rows.push({ step, ...fields }); },
  }, { max: 1, pollIntervalMs: 5 });
  return { run, projected, rows };
}

test("W1-T14707 criterion 1: the first batch admits an ops task when the pending cold catalog settles", async t => {
  const fixture = coldCatalog(t);
  await fixture.start(async (plan, wired) => {
    let applied = false;
    const mover: PlanTaskMover = { memory: {}, ports: {
      readSwitch: () => ({ move: { outcome: "on", repository: REPOSITORY, checkoutDir: "/ops" },
        dispatch: { outcome: "on", repository: REPOSITORY, checkoutDir: "/ops" } }),
      readOpsCatalog: () => "ok", readHeads: async () => ({ ops: { repository: REPOSITORY, checkoutDir: "/ops" },
        publicRepository: "fixture/public", publicCommit: "a".repeat(40), opsCommit: "b".repeat(40), key: "heads" }),
      move: async (_pin, apply) => { if (apply) applied = true; return { status: 0, out: { step: "copy", applied } }; },
      readPull: async () => ({ state: "CLOSED" }), onMain: async () => true,
    } };
    const batch = oneBatch(plan, { readOpsTaskDispatch: wired.readOpsTaskDispatch,
      pendingOpsCatalogAnswer: wired.pendingOpsCatalogAnswer, now: fixture.now, planTaskMover: mover });
    await setImmediate();
    const beforeAnswer = [...batch.projected];
    fixture.advance(17);
    fixture.answer();
    const summary = await batch.run;
    assert.deepEqual(beforeAnswer, [], "no batch projection before the first answer");
    assert.deepEqual(batch.projected[0], [PUBLIC_TASK, OPS_TASK]);
    assert.deepEqual(summary.attempted, [OPS_TASK]);
    await setImmediate();
    assert.equal(applied, false, "the janitor received source_pending from the first capture before recapture cleared it");
    assert.ok(batch.rows.some(row => row.step === PLAN_MOVE_STAND_DOWN && row.reason === "ops_dispatch_held" && row.detail === "source_pending"));
    assert.deepEqual(batch.rows.find(row => row.step === WAIT_STEP), {
      step: WAIT_STEP, phase: "cycle_top", waited_ms: 17, bound_ms: OPS_DISPATCH_SOURCE_REFRESH_MS, outcome: "settled",
    });
    const refresh = readLedgerLines(fixture.ledger).find(row => row.step === OPS_CATALOG_REFRESHED_STEP); // ledger-read-intent: live
    assert.equal(refresh?.kind, "full");
    assert.equal(refresh.duration_ms, 17);
    fixture.enableDispatch(false);
    assert.equal(wired.readOpsTaskDispatch?.(plan).outcome, "off");
    fixture.enableDispatch(true);
    assert.deepEqual(wired.readOpsTaskDispatch?.(plan), { outcome: "unavailable", reason: "source_pending" });
    const pending = wired.pendingOpsCatalogAnswer?.();
    assert.equal(pending?.boundMs, 17, "the running daemon learns from its own full refresh");
    await pending.settled;
  });
});

test("W1-T14707 criterion 2: the p90 of full refresh rows bounds the wait and a timeout holds ops", async t => {
  const fixture = coldCatalog(t);
  const archiveStamp = new Date().toISOString().replace(/:/g, "-").replace(/\.(\d{3})Z$/, "-$1Z");
  const archiveAt = Date.now();
  const archivedRows = Array.from({ length: 5 }, (_, index) => JSON.stringify({ task_id: "DAEMON", run_id: "prior-daemon",
      step: OPS_CATALOG_REFRESHED_STEP, kind: "full", duration_ms: 100 + index * 10,
      ts: new Date(archiveAt + index).toISOString() }));
  writeFileSync(join(dirname(fixture.ledger), `ledger.${archiveStamp}.ndjson`), `${archivedRows.join("\n")}\n`);
  appendFileSync(fixture.ledger, `${archivedRows.at(-1)}\n`); // rotation overlap: the union must count this once.
  const save = (kind: string, duration_ms: number) =>
    appendLedger(fixture.ledger, { task_id: "DAEMON", run_id: "prior-daemon", step: OPS_CATALOG_REFRESHED_STEP, kind, duration_ms });
  for (const ms of [5, 10, 15, 20, 25, 30, 35, 40, 45]) save("full", ms);
  save("revalidate", 20_000);
  assert.equal(readLedgerUnionRecordsSync(dirname(fixture.ledger), { step: OPS_CATALOG_REFRESHED_STEP, refuseIncomplete: true }).rows.length, 15);
  await fixture.start(async (plan, wired) => {
    try {
      assert.equal(wired.pendingOpsCatalogAnswer?.()?.boundMs, 130, "rotated full refresh rows contribute to the startup sample");
      const batch = oneBatch(plan, { readOpsTaskDispatch: wired.readOpsTaskDispatch,
        pendingOpsCatalogAnswer: wired.pendingOpsCatalogAnswer, now: () => new Date() });
      const beforeDeadline = [...batch.projected];
      const summary = await batch.run;
      const wait = batch.rows.find(row => row.step === WAIT_STEP);
      assert.deepEqual(beforeDeadline, []);
      assert.deepEqual(batch.projected[0], [PUBLIC_TASK]);
      assert.deepEqual(summary.attempted, [PUBLIC_TASK]);
      assert.ok(typeof wait?.waited_ms === "number" && wait.waited_ms > 0);
      assert.deepEqual(wait, { step: WAIT_STEP, phase: "cycle_top", waited_ms: wait.waited_ms, bound_ms: 130, outcome: "timed_out" });
      assert.equal(batch.rows.find(row => row.step === "dispatch.ops_catalog_held")?.outcome, "source_pending");
    } finally {
      fixture.answer();
      await setImmediate();
    }
  });
});

test("W1-T14707 criterion 3: stop, pause and restart interrupt the wait before the source answers", async t => {
  const plan = mergePlanBlobs([{ label: "public", text: planText(PUBLIC_TASK, 10) }]);
  for (const control of ["stopped", "paused", "restart_requested"] as const) {
    await t.test(control, async t => {
      const { dir: root } = ownedFixtureDir(t, "ops-wait-control");
      const source = deferredAnswer();
      let done = false;
      t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
      const batch = oneBatch(plan, {
        now: () => new Date(),
        readOpsTaskDispatch: () => ({ outcome: "unavailable", reason: "source_pending" }),
        pendingOpsCatalogAnswer: () => ({ settled: source.promise, boundMs: 10_000 }),
        checkStop: () => done ? "fixture finished" : stopDetail(root),
        checkPause: () => pauseDetail(root),
        consumeRestartRequest: () => consumeRestartInPlace(root),
        sleep: async () => {
          if (pauseDetail(root)) done = true;
        },
      });
      await setImmediate();
      if (control === "stopped") requestStop(root, "during ops wait");
      if (control === "paused") requestPause(root, "during ops wait");
      if (control === "restart_requested") requestRestartInPlace(root, "fixture");
      t.mock.timers.tick(5);
      await setImmediate();
      const wait = batch.rows.find(row => row.step === WAIT_STEP);
      // Let a broken implementation finish after recording the pre-settlement observation.
      source.resolve();
      const summary = await batch.run;
      assert.deepEqual(batch.projected, [], "the control wins before any batch projection");
      assert.equal(wait?.outcome, control);
      assert.equal(summary.stopReason, control === "restart_requested" ? "stale" : "stopped");
    });
  }
});

test("W1-T14707 criterion 3 covers a fleet PAUSE published while a cached clear verdict is in use", async () => {
  const plan = mergePlanBlobs([{ label: "public", text: planText(PUBLIC_TASK, 10) }]);
  const source = deferredAnswer();
  let paused = false;
  const batch = oneBatch(plan, {
    readOpsTaskDispatch: () => ({ outcome: "unavailable", reason: "source_pending" }),
    pendingOpsCatalogAnswer: () => ({ settled: source.promise, boundMs: 10_000 }),
    refreshPause: async () => { paused = true; return "shared fleet pause"; },
    checkStop: () => paused ? "fleet paused" : undefined,
  });
  await setImmediate();
  source.resolve();
  const summary = await batch.run;
  assert.deepEqual(batch.projected, [], "the fresh shared PAUSE verdict wins before recapture and selection");
  assert.equal(summary.stopReason, "stopped");
  assert.equal(batch.rows.find(row => row.step === WAIT_STEP)?.outcome, "settled");
});
