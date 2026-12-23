import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import "#src/lib/live-analytics-snapshot-cache.js";
import { OPS_CATALOG_REFRESHED_STEP, OPS_DISPATCH_SOURCE_REFRESH_MS } from "#src/cli/commands/daemon.js";
import { runDaemon, type DaemonDeps, type OpsTaskDispatchRead } from "#src/lib/daemon.js";
import { checkSharedPause, checkSharedPauseFresh, consumeRestartInPlace, disposeSharedPauseRefresh, pauseDetail, prepareSharedPause,
  realSharedPauseGitDeps, requestPause, requestRestartInPlace, requestStop, sharedPauseReadCache, sharedPauseRef, stopDetail,
  type SharedPauseGitDeps } from "#src/lib/fleet-control.js";
import type { PlanTaskMover } from "#src/lib/plan-task-move-janitor.js";
import { drainDetachedSweepActions } from "#src/lib/sweep.js";
import { appendLedger } from "#src/lib/ledger.js";
import { mergePlanBlobs, type Plan } from "#src/lib/plan.js";
import { readLedgerLines } from "#src/lib/status.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";
import { setProcessEnv } from "#test/helpers/process-env.js";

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
  setProcessEnv(t, { HOME: home, PATH: `${shim.dir}:${process.env.PATH ?? ""}` });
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

// This fake clock comes before every test that starts git (W1-T18117). A git call left running by an earlier
// test was cancelled through the fake clearTimeout, so its real 5-minute limit kept the finished file alive.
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

test("W1-T14707 criterion 1: the first batch admits an ops task when the pending cold catalog settles", async t => {
  const fixture = coldCatalog(t);
  await fixture.start(async (plan, wired) => {
    const batch = oneBatch(plan, { readOpsTaskDispatch: wired.readOpsTaskDispatch,
      pendingOpsCatalogAnswer: wired.pendingOpsCatalogAnswer, now: fixture.now });
    await setImmediate();
    const beforeAnswer = [...batch.projected];
    fixture.advance(17);
    fixture.answer();
    const summary = await batch.run;
    assert.deepEqual(beforeAnswer, [], "no batch projection before the first answer");
    assert.deepEqual(batch.projected[0], [PUBLIC_TASK, OPS_TASK]);
    assert.deepEqual(summary.attempted, [OPS_TASK]);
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
  const save = (kind: string, duration_ms: number) =>
    appendLedger(fixture.ledger, { task_id: "DAEMON", run_id: "prior-daemon", step: OPS_CATALOG_REFRESHED_STEP, kind, duration_ms });
  for (const ms of [5, 10, 15, 20, 25, 30, 35, 40, 75, 10_000]) save("full", ms);
  save("revalidate", 20_000);
  await fixture.start(async (plan, wired) => {
    try {
      const batch = oneBatch(plan, { readOpsTaskDispatch: wired.readOpsTaskDispatch,
        pendingOpsCatalogAnswer: wired.pendingOpsCatalogAnswer, now: () => new Date() });
      const beforeDeadline = [...batch.projected];
      const summary = await batch.run;
      const wait = batch.rows.find(row => row.step === WAIT_STEP);
      assert.deepEqual(beforeDeadline, []);
      assert.deepEqual(batch.projected[0], [PUBLIC_TASK]);
      assert.deepEqual(summary.attempted, [PUBLIC_TASK]);
      assert.ok(typeof wait?.waited_ms === "number" && wait.waited_ms > 0);
      assert.deepEqual(wait, { step: WAIT_STEP, phase: "cycle_top", waited_ms: wait.waited_ms, bound_ms: 75, outcome: "timed_out" });
      assert.equal(batch.rows.find(row => row.step === "dispatch.ops_catalog_held")?.outcome, "source_pending");
    } finally {
      fixture.answer();
      await setImmediate();
    }
  });
});

const PENDING: OpsTaskDispatchRead = { outcome: "unavailable", reason: "source_pending" };
const healthy = (): OpsTaskDispatchRead => ({ outcome: "selected", publicCommit: "a".repeat(40),
  source: { outcome: "ok", plan: mergePlanBlobs([{ label: "ops", text: "[]\n" }]), opsCommit: "b".repeat(40), identityDigest: "c".repeat(64) } });

test("W1-T14707 criterion 1: the janitor a pending cycle top starts is handed that cycle's hold, not the settled recapture's clear", async () => {
  const plan = mergePlanBlobs([{ label: "public", text: planText(PUBLIC_TASK, 10) }]);
  const source = deferredAnswer();
  let answered = false;
  const holds: Array<string | undefined> = [];
  const mover: PlanTaskMover = { memory: {}, ports: {
    readSwitch: () => ({ move: { outcome: "on", repository: REPOSITORY, checkoutDir: "" }, dispatch: { outcome: "on", repository: REPOSITORY, checkoutDir: "" } }),
    readOpsCatalog: () => "ok",
    readHeads: async ops => ({ ops, publicRepository: "fixture/public", publicCommit: "d".repeat(40), opsCommit: "e".repeat(40), key: "pin" }),
    move: async (_pin, apply) => ({ status: 0, out: apply ? { step: "copy", applied: false, outcome: "fixture" } : { step: "copy" } }),
    readPull: async () => ({ state: "OPEN" }),
    onMain: async () => true,
  } };
  const batch = oneBatch(plan, {
    now: () => new Date(),
    readOpsTaskDispatch: () => answered ? healthy() : PENDING,
    pendingOpsCatalogAnswer: () => ({ settled: source.promise, boundMs: 10_000 }),
    planTaskMover: mover,
  });
  const standDowns = () => batch.rows.filter(row => row.step === "plan.move.stand_down");
  for (let i = 0; i < 500 && standDowns().length === 0; i++) await delay(2);
  const duringWait = [...standDowns()];
  answered = true;
  source.resolve();
  const summary = await batch.run;
  await drainDetachedSweepActions({ boundMs: 60_000 });
  for (const row of batch.rows) if (row.step === "plan.move.stand_down") holds.push(String(row.detail ?? row.reason));
  assert.deepEqual(summary.attempted, [PUBLIC_TASK]);
  assert.equal(batch.rows.find(row => row.step === WAIT_STEP)?.outcome, "settled");
  assert.deepEqual(duringWait.map(row => [row.reason, row.detail]), [["ops_dispatch_held", "source_pending"]],
    "the janitor starts from the first capture, before the wait, with the hold it recorded");
  assert.equal(holds[0], "source_pending");
});

test("W1-T14707 criterion 2: the boot's union read seeds the bound with full refreshes rotation archived, each counted once", async t => {
  const fixture = coldCatalog(t);
  const state = join(fixture.ledger, "..");
  const at = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();
  const row = (agoMs: number, kind: string, duration_ms: number) => JSON.stringify({ ts: at(agoMs), run_id: "prior-daemon",
    task_id: "DAEMON", step: OPS_CATALOG_REFRESHED_STEP, kind, duration_ms });
  // Archived: nine full reads of 20-100 ms and one of 400 ms (newest); a revalidate never counts.
  const archived = [20, 30, 40, 50, 60, 70, 80, 90, 100].map((ms, i) => row(600_000 - i * 1_000, "full", ms));
  const newest = row(300_000, "full", 400);
  archived.push(newest, row(290_000, "revalidate", 50_000));
  const stamp = at(120_000).replace(/[:.]/g, "-");
  writeFileSync(join(state, `ledger.${stamp}.ndjson.gz`), gzipSync(archived.join("\n") + "\n"));
  // Rotation carried the newest full read forward into the live file: the same row in both.
  writeFileSync(fixture.ledger, newest + "\n");
  await fixture.start(async (plan, wired) => {
    try {
      assert.deepEqual(wired.readOpsTaskDispatch?.(plan), { outcome: "unavailable", reason: "source_pending" });
      assert.equal(wired.pendingOpsCatalogAnswer?.()?.boundMs, 400, "before the union read only the live row is known");
      const history = wired.readRestartHistory?.() ?? [];
      assert.ok(history.some(line => line.includes(OPS_CATALOG_REFRESHED_STEP)), "the union read carries the refresh rows");
      // p90 of the ten distinct full reads is 100; counting the carried row twice would make it 400.
      assert.equal(wired.pendingOpsCatalogAnswer?.()?.boundMs, 100);
    } finally {
      fixture.answer();
      await setImmediate();
    }
  });
});

test("W1-T14707 criterion 3: a shared PAUSE set late in the wait is read fresh before the batch is chosen", async t => {
  const plan = mergePlanBlobs([{ label: "public", text: planText(PUBLIC_TASK, 10) }]);
  const source = deferredAnswer();
  let shared = false, verdict: string | undefined, freshReads = 0, done = false;
  const batch = oneBatch(plan, {
    now: () => new Date(),
    readOpsTaskDispatch: () => PENDING,
    pendingOpsCatalogAnswer: () => ({ settled: source.promise, boundMs: 10_000 }),
    checkStop: () => done ? "fixture finished" : undefined,
    // The shared reader serves its last completed read; only a fresh read sees the hold set during the wait.
    checkPause: () => verdict,
    checkPauseFresh: async () => { freshReads++; verdict = shared ? "shared hold: fixture" : undefined; return verdict; },
    sleep: async () => { if (verdict) done = true; },
  });
  await setImmediate();
  shared = true;
  source.resolve();
  const summary = await batch.run;
  t.diagnostic(`fresh reads: ${freshReads}`);
  assert.equal(freshReads, 1);
  assert.equal(batch.rows.find(row => row.step === WAIT_STEP)?.outcome, "paused");
  assert.deepEqual(batch.projected, [], "the fresh PAUSE wins before any batch projection");
  assert.deepEqual(summary.attempted, []);
});

test("W1-T14707 criterion 3: the fresh shared PAUSE read awaits a read begun after the call, not one already in flight", async t => {
  const { dir: root } = ownedFixtureDir(t, "ops-wait-shared-pause");
  const anchor = "rmd-pause hold 42@other-host 2026-10-09T00:00:00Z\nsession: session-42\nreason: maintenance\nexpires: indefinite\n";
  let held = false, lsReads = 0;
  const gates: Array<() => void> = [];
  const deps: SharedPauseGitDeps = {
    run: () => ({ status: 1, stdout: "" }),
    mintAnchor: () => "unused",
    runAsync: async args => {
      if (args[0] === "cat-file") return { status: 0, stdout: anchor };
      lsReads++;
      // The answer is the remote as the read began; the read settles only when the test lets it.
      const answer = held ? { status: 0, stdout: "held-sha\trefs/rmd-pause/hold\n" } : { status: 0, stdout: "" };
      await new Promise<void>(resolve => gates.push(resolve));
      return answer;
    },
  };
  t.after(() => disposeSharedPauseRefresh(deps));
  const release = async () => { for (let i = 0; i < 50 && gates.length === 0; i++) await setImmediate(); gates.shift()?.(); };
  assert.match(checkSharedPause(root, deps) ?? "", /cannot reach origin/, "a first read in flight holds");
  // The PAUSE lands while that read is in flight; it answers absent.
  held = true;
  const fresh = checkSharedPauseFresh(root, deps);
  await release();
  await release();
  assert.match(await fresh ?? "", /maintenance/, "the fresh read sees the hold the in-flight read could not");
  assert.equal(lsReads, 2);
  // With no read made yet, the fresh read is the first one.
  const first: SharedPauseGitDeps = { ...deps, runAsync: async args => args[0] === "cat-file"
    ? { status: 0, stdout: anchor } : { status: 0, stdout: "held-sha\trefs/rmd-pause/hold\n" } };
  t.after(() => disposeSharedPauseRefresh(first));
  assert.match(await checkSharedPauseFresh(root, first) ?? "", /maintenance/);
  // A local PAUSE answers at once, without a shared read.
  requestPause(root, "local fixture");
  assert.match(await checkSharedPauseFresh(root, deps) ?? "", /local fixture/);
  assert.equal(lsReads, 2);
});

test("W1-T14707 criterion 3: a post-wait PAUSE read bypasses the production host verdict cache", async t => {
  const { dir: root } = ownedFixtureDir(t, "ops-wait-cached-pause");
  const bin = join(root, "bin"), calls = join(root, "calls.log"), answerPath = join(root, "answer"), anchorPath = join(root, "anchor");
  mkdirSync(bin);
  writeFileSync(answerPath, "");
  writeFileSync(anchorPath, "rmd-pause hold 42@other-host 2026-10-09T00:00:00Z\nsession: session-42\nreason: maintenance\nexpires: indefinite\n");
  writeFileSync(join(bin, "git"), `#!/bin/sh\nshift 2\necho "$*" >> "${calls}"\ncase "$1" in ls-remote) cat "${answerPath}";; cat-file) cat "${anchorPath}";; esac\n`);
  chmodSync(join(bin, "git"), 0o755);
  setProcessEnv(t, { PATH: `${bin}:${process.env.PATH ?? ""}` });
  const deps = realSharedPauseGitDeps(root, sharedPauseReadCache(root, { dir: join(root, "cache"), originUrl: "https://fixture.invalid/core.git" }));
  t.after(() => disposeSharedPauseRefresh(deps));

  await prepareSharedPause(root, deps);
  const cache = sharedPauseReadCache(root, { dir: join(root, "cache"), originUrl: "https://fixture.invalid/core.git" })!;
  assert.deepEqual(cache.read(), { status: 0, stdout: "" }, "the production host cache holds a clear pre-wait verdict");
  writeFileSync(answerPath, `held-sha\t${sharedPauseRef()}\n`);
  assert.equal(checkSharedPause(root, deps), undefined, "the ordinary read still serves the fresh host verdict");

  assert.match(await checkSharedPauseFresh(root, deps) ?? "", /maintenance/,
    "the fresh boundary reaches the changed remote despite the one-second cached clear verdict");
  assert.deepEqual(cache.read(), { status: 0, stdout: `held-sha\t${sharedPauseRef()}\n` },
    "the fresh remote observation replaces the stale shared host verdict");
  const lsReads = readFileSync(calls, "utf8").split("\n").filter(line => line.startsWith(`ls-remote origin ${sharedPauseRef()}`));
  assert.equal(lsReads.length, 2, "the post-wait check performs a second remote read");
});

test("W1-T18117: the finished boot-batch tests leave no timer running", async () => {
  const timers = (): number => process.getActiveResourcesInfo().filter(kind => kind === "Timeout").length;
  // Git calls the tests above left running end first, each cancelling its own limit; a leaked limit runs for 5 minutes.
  const giveUpAt = Date.now() + 10_000;
  while (timers() > 0 && Date.now() < giveUpAt) await setImmediate();
  assert.equal(timers(), 0);
});
