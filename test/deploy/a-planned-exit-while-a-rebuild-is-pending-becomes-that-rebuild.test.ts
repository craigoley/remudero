import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as daemonRuntime from "#src/lib/daemon.js";
import * as deployer from "#src/lib/deployer.js";
import type { DeployDeps, FreshnessRebuildState, RestartBackend } from "#src/lib/deployer.js";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { HEALTH_STEP_RETENTION_WINDOW_MS, rotateLedger } from "#src/lib/ledger.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

type Row = { step: string } & Record<string, unknown>;
const { freshnessRebuildHandoff, runDaemon } = daemonRuntime;
const { deployTickCadenceMs, freshnessRebuildState, realDeployDeps, runDeployCycle } = deployer;
const pending = { reason: "automatic mount-plan recycle: /workspace changed", since_ms: 100 };

function scratch(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}freshness-rebuild-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  return root;
}

function deploy(input: { state: FreshnessRebuildState; now: number; rows: Row[]; backend?: RestartBackend;
  real?: DeployDeps; stop?: boolean; drift?: boolean; dryRun?: boolean; busy?: boolean }) {
  const { state, now, rows, real } = input;
  return runDeployCycle({
    rebuildState: state, now: () => now, log: (step, extra) => { rows.push({ step, ...extra }); },
    fetch: () => {}, installHead: () => "b".repeat(40), originMain: () => "b".repeat(40),
    runningHead: () => "b".repeat(40), markerPresent: () => false, autoMode: () => true,
    lastFailedHead: () => undefined, stopPresent: () => input.stop ?? false, daemonAlive: () => true,
    imageBakedCommitsBehind: () => 0,
    mountPlanDrift: () => input.drift === false ? [] : [{ target: "/workspace", expected: "new", actual: "old" }],
    dirtyFiles: () => [], incomingFiles: () => [], pullFf: () => {}, resetHard: () => {},
    probeIdle: () => ({ workers: input.busy ? 1 : 0, inflightLocks: 0, worktreeLocks: 0 }),
    kickstart: () => assert.fail("container rebuilds use their backend"),
    restartBackends: real?.restartBackends ?? (() => [input.backend ?? {
      name: "recycle-container", probe: () => true, describe: () => "recycle",
      restart: (_image, beforeStart) => { beforeStart?.(); },
    }]),
    fitDeferral: real?.fitDeferral, setFitDeferral: real?.setFitDeferral,
    waitBootHealth: () => ({ bootObserved: true, crashCount: 0 }), clearMarker: () => {},
    alert: message => assert.fail(message),
    kickstartConsole: () => assert.fail("no console restart"), consolePid: () => undefined,
    waitConsoleUp: () => false, alertConsoleOnly: () => assert.fail("no console alert"),
  }, { imageDriftOnly: true, dryRun: input.dryRun });
}

async function daemon(input: { root?: string; state?: FreshnessRebuildState; time: { now: number }; rows: Row[];
  onSleep?: () => void; stop?: boolean; crash?: boolean; begins?: string[] }) {
  return runDaemon({ tasks: [], byId: new Map() }, {
    ...hostIndependentDaemonDeps(),
    ...(input.root ? { plainBackfill: { stateDir: join(input.root, "state"), readProposals: () => [] } } : {}),
    rebuildState: input.state, now: () => new Date(input.time.now), loadedCodeSha: "a".repeat(40),
    refreshMerged: () => () => false, runOne: async () => assert.fail("empty plan"),
    checkStop: () => input.stop ? "operator STOP" : undefined,
    checkFreshness: () => {
      if (input.crash) throw new Error("freshness reader crashed");
      return { stale: true, oldSha: "a".repeat(40), newSha: "b".repeat(40) };
    },
    readLedgerLines: () => [],
    handoff: { enabled: () => true, headroom: () => ({ ok: true, detail: "room" }),
      begin: async sha => { input.begins?.push(sha); return undefined; } },
    sleep: async ms => { input.onSleep?.(); input.time.now += ms; },
    log: (step, extra) => { input.rows.push({ step, ...extra }); },
  }, { pollIntervalMs: 17, freshnessMinLifetimeMs: 0 });
}

test("W1-T13983 criterion 1: a fit-deferral producer reaches the daemon and the real recycle backend before any relaunch", async t => {
  const root = scratch(t);
  const time = { now: Date.now() };
  const rows: Row[] = [];
  const stateDir = join(root, "state");
  writeFileSync(join(stateDir, "ledger.ndjson"), [time.now - 600, time.now - 300]
    .map(at => JSON.stringify({ step: "deploy.skip", ts: new Date(at).toISOString() })).join("\n"));
  mkdirSync(join(root, "deploy"));
  writeFileSync(join(root, "deploy", "recycle-container.sh"),
    '#!/bin/bash\nprintf rebuilt > "$(dirname "$0")/../state/rebuilt"\n');
  const real = realDeployDeps({ installPath: root, stateRoot: root, ledgerPath: join(stateDir, "ledger.ndjson"),
    daemonLabel: "daemon", serveLabel: "serve", servePort: 4317,
    uid: 501, sleep: () => {}, log: (step, extra) => { rows.push({ step, ...extra }); },
    execFile: (cmd, args, options) => {
      if (cmd === "launchctl") throw Object.assign(new Error("no launchctl on this host"), { code: "ENOENT" });
      if (cmd === "bash") return execFileSync(cmd, args, { encoding: "utf8", env: options?.env });
      return "";
    } });
  const oldEnd = process.env.RMD_DEPLOY_STEP_ENDS_AT;
  t.after(() => { if (oldEnd === undefined) delete process.env.RMD_DEPLOY_STEP_ENDS_AT; else process.env.RMD_DEPLOY_STEP_ENDS_AT = oldEnd; });
  process.env.RMD_DEPLOY_STEP_ENDS_AT = String(Math.floor(Date.now() / 1000) - 1);
  const state = real.rebuildState!;
  assert.match(deploy({ state, now: time.now, rows, real }).reason, /^restart-deferred-fit:/);
  assert.ok(existsSync(join(stateDir, "DEPLOY_FIT_DEFERRAL")), "deferRecycleForFit wrote the actual marker");
  const recorded = state.pending()!;
  assert.match(recorded.reason, /mount-plan/);
  const begins: string[] = [];
  let rebuilt = false;
  const summary = await daemon({ root, time, rows, begins, onSleep: () => {
    if (rebuilt || !state.handoff()) return;
    assert.equal(rows.some(row => row.step === "daemon.freshness_exit"), false, "entrypoint cannot relaunch before the tick");
    assert.deepEqual(state.handoff(), { ...recorded, requested_at_ms: time.now, deadline_ms: time.now + 300 });
    assert.match(deploy({ state, now: time.now, rows, real }).reason, /^restart-deferred-fit:/);
    assert.equal(rows.some(row => row.step === "deploy.freshness_rebuild_handoff"), false, "a fit refusal never takes the handoff");
    assert.ok(state.handoff());
    delete process.env.RMD_DEPLOY_STEP_ENDS_AT;
    assert.equal(deploy({ state, now: time.now, rows, real }).deployed, true);
    assert.equal(readFileSync(join(stateDir, "rebuilt"), "utf8"), "rebuilt", "the real bash invocation ran");
    assert.equal(state.handoff(), undefined);
    rebuilt = true;
  } });
  assert.equal(rebuilt, true);
  assert.deepEqual(begins, [], "no standby boots ahead of the container rebuild");
  assert.equal(summary.stopReason, "stale", "a simulated script that leaves this process alive still gets the bounded fallback");
  const handoff = rows.find(row => row.step === "daemon.freshness_rebuild_handoff")!;
  assert.equal(handoff.reason, recorded.reason);
  assert.equal(handoff.since_ms, recorded.since_ms);
});

test("W1-T13983 criterion 2: a missing tick lapses at its measured cadence and resumes the existing freshness exit", async t => {
  for (const cadence of [137, 823]) {
    const root = scratch(t);
    const time = { now: Date.now() };
    const start = time.now;
    const rows: Row[] = [];
    writeFileSync(join(root, "state", "ledger.ndjson"), [start - cadence, start].map(at =>
      JSON.stringify({ step: "deploy.pulled", ts: new Date(at).toISOString() })).join("\n"));
    const state = freshnessRebuildState(join(root, "state"));
    state.setPending(pending);
    const summary = await daemon({ root, time, rows });
    assert.equal(summary.stopReason, "stale");
    const offered = rows.find(row => row.step === "daemon.freshness_rebuild_handoff")!;
    assert.equal(time.now - Number(offered.requested_at_ms), cadence, "the observed spacing, not a literal deadline");
    const lapse = rows.find(row => row.step === "daemon_selfrestart_for_freshness")!.rebuild_handoff_lapsed as Row;
    assert.match(String(lapse.lapse), /observed interval/);
    assert.equal(lapse.deadline_ms, Number(offered.requested_at_ms) + cadence);
    deploy({ state, now: time.now, rows, drift: false });
    deploy({ state, now: time.now, rows, drift: false });
    assert.deepEqual(rows.filter(row => row.step === "deploy.freshness_rebuild_handoff").map(row => row.action), ["lapsed"]);
  }
});

test("W1-T13983 criterion 3: a create-drift tick produces the reason and since and consumes each fresh handoff once", async t => {
  const root = scratch(t);
  const state = freshnessRebuildState(join(root, "state"));
  const rows: Row[] = [];
  const time = { now: Date.now() };
  assert.equal(deploy({ state, now: time.now, rows, busy: true }).deployed, false);
  const recorded = state.pending()!;
  assert.match(recorded.reason, /mount-plan/);
  assert.equal(recorded.since_ms, time.now);
  writeFileSync(join(root, "state", "ledger.ndjson"), [time.now - 301, time.now].map(at =>
    JSON.stringify({ step: "deploy.skip", ts: new Date(at).toISOString() })).join("\n"));
  let ticks = 0;
  await daemon({ root, time, rows, onSleep: () => {
    if (ticks === 0 && !state.handoff()) return;
    if (ticks++ > 1) return;
    deploy({ state, now: time.now, rows });
  } });
  const offered = rows.filter(row => row.step === "daemon.freshness_rebuild_handoff");
  const taken = rows.filter(row => row.step === "deploy.freshness_rebuild_handoff");
  assert.equal(offered.length, 1);
  assert.equal(taken.length, 1);
  assert.equal(taken[0]!.action, "taken");
  for (const row of [...offered, ...taken]) {
    assert.equal(row.reason, recorded.reason);
    assert.equal(row.since_ms, recorded.since_ms);
  }
  assert.equal(state.handoff(), undefined);
});

test("W1-T13983 criterion 4: the handoff is opt-in to a pending rebuild; no pending, STOP, signals and crashes retain their paths", async t => {
  const root = scratch(t);
  const state = freshnessRebuildState(join(root, "state"));
  const rows: Row[] = [];
  const time = { now: Date.now() };
  const begins: string[] = [];
  const summary = await daemon({ root, time, rows, begins });
  assert.equal(summary.stopReason, "stale");
  assert.equal(begins.length, 1);
  assert.equal(rows.filter(row => row.step === "daemon.freshness_exit").length, 1);
  assert.equal(rows.some(row => row.step === "daemon.freshness_rebuild_handoff"), false);
  state.setPending(pending);
  const stoppedRows: Row[] = [];
  assert.equal((await daemon({ root, time, rows: stoppedRows, stop: true })).stopReason, "stopped");
  assert.equal(stoppedRows.some(row => row.step === "daemon.freshness_rebuild_handoff"), false);
  await assert.rejects(daemon({ root, time, rows: [], crash: true }), /freshness reader crashed/);
  assert.equal(state.handoff(), undefined);
  // A signal that already owns the drain cannot publish a rebuild handoff.
  assert.equal(await freshnessRebuildHandoff({ state, pending, clock: clockFromMillisFn(() => time.now),
    sleep: async () => assert.fail("signal exit cannot wait"), pollIntervalMs: 17, interrupted: () => true,
    log: () => assert.fail("signal exit cannot offer a handoff") }), undefined);
  // Discriminate this preservation proof from base with a handoff actually produced by the new path.
  writeFileSync(join(root, "state", "ledger.ndjson"), [time.now - 137, time.now].map(at =>
    JSON.stringify({ step: "deploy.skip", ts: new Date(at).toISOString() })).join("\n"));
  const pendingRows: Row[] = [];
  await daemon({ root, time, rows: pendingRows });
  assert.equal(pendingRows.filter(row => row.step === "daemon.freshness_rebuild_handoff").length, 1);
});

test("cadence ignores intra-tick rows and torn appends; missing history never holds an exit", async t => {
  const now = Date.now();
  assert.equal(deployTickCadenceMs(["{", JSON.stringify({ step: "deploy.kickstart", ts: new Date(now).toISOString() })], now), undefined);
  const root = scratch(t);
  const state = freshnessRebuildState(join(root, "state"));
  writeFileSync(join(root, "state", "DEPLOY_FIT_DEFERRAL"), JSON.stringify({ since_ms: 123 }));
  assert.deepEqual(state.pending(), { reason: "restart-deferred-fit", since_ms: 123 });
  const rows: Row[] = [];
  assert.equal((await daemon({ root, time: { now }, rows })).stopReason, "stale");
  assert.match(String((rows.find(row => row.step === "daemon_selfrestart_for_freshness")!.rebuild_handoff_lapsed as Row).error), /ENOENT/);
  writeFileSync(join(root, "state", "DEPLOY_FIT_DEFERRAL"), "null");
  assert.throws(() => state.pending(), /invalid DEPLOY_FIT_DEFERRAL/);
  writeFileSync(join(root, "state", "FRESHNESS_REBUILD_HANDOFF"), JSON.stringify({ ...pending, requested_at_ms: now, deadline_ms: now }));
  assert.throws(() => state.handoff(), /invalid freshness rebuild handoff/);
});

test("cadence rejects malformed row shapes without discarding valid tick observations", async t => {
  const root = scratch(t);
  const now = Date.now();
  const cadence = 137;
  const observations = [now - cadence, now].map(at =>
    JSON.stringify({ step: "deploy.skip", ts: new Date(at).toISOString() }));
  const malformed = [null, false, 17, "deploy.skip", [], { step: "deploy.skip", ts: [] },
    { step: "deploy.skip", ts: [new Date(now - 1).toISOString()] },
    { step: "deploy.pulled", ts: { toString: "unreadable timestamp" } }].map(row => JSON.stringify(row));
  for (const line of malformed) {
    assert.equal(deployTickCadenceMs([line], now), undefined);
    assert.equal(deployTickCadenceMs([observations[0]!, line, observations[1]!], now), cadence);
  }
  writeFileSync(join(root, "state", "ledger.ndjson"), [...malformed, ...observations].join("\n"));
  const state = freshnessRebuildState(join(root, "state"));
  state.setPending(pending);
  const rows: Row[] = [];
  const time = { now };
  await daemon({ root, state, time, rows });
  assert.equal(rows.find(row => row.step === "daemon.freshness_rebuild_handoff")?.cadence_ms, cadence);
  assert.equal(rows.some(row => row.action === "state_error"), false);
});

test("rotation preserves recent deploy cadence and still expires old deploy observations", t => {
  const root = scratch(t);
  const now = Date.now();
  const cadence = 301;
  const path = join(root, "state", "ledger.ndjson");
  const state = freshnessRebuildState(join(root, "state"));
  for (const step of ["deploy.pulled", "deploy.skip", "deploy.abort_dirty_tree", "deploy.not_idle"]) {
    const rows = [now - HEALTH_STEP_RETENTION_WINDOW_MS - cadence, now - cadence, now].map(at =>
      JSON.stringify({ step, phase: "pre-pull", ts: new Date(at).toISOString() }));
    writeFileSync(path, [...rows, JSON.stringify({ step: "ci.polling", detail: "x".repeat(4096) })].join("\n") + "\n");
    assert.equal(state.cadenceMs(now), cadence);
    assert.equal(rotateLedger(path, { ceilingBytes: 1024, smoothingWindowMs: 0, now: () => new Date(now) }).rotated, true);
    assert.equal(state.cadenceMs(now), cadence, `${step} keeps the observed lapse bound through rotation`);
    const retained = readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Row);
    assert.deepEqual(retained.filter(row => row.step === step).map(row => row.ts),
      rows.slice(1).map(line => (JSON.parse(line) as Row).ts), `${step} keeps only its health window`);
  }
});

test("unreadable state and an interrupted wait retain the fallback and report the failed operation", async t => {
  const root = scratch(t);
  const state = freshnessRebuildState(join(root, "state"));
  const time = { now: Date.now() };
  const rows: Row[] = [];
  writeFileSync(join(root, "state", "DEPLOY_PENDING_REBUILD"), "{}");
  assert.equal((await daemon({ root, time, rows })).stopReason, "stale");
  assert.match(String(rows.find(row => row.step === "daemon.freshness_rebuild_handoff")!.reason), /invalid pending rebuild/);
  writeFileSync(join(root, "state", "DEPLOY_PENDING_REBUILD"), JSON.stringify(pending));
  writeFileSync(join(root, "state", "ledger.ndjson"), "");
  const noCadence: Row[] = [];
  await daemon({ root, time, rows: noCadence });
  assert.equal((noCadence.find(row => row.step === "daemon_selfrestart_for_freshness")!.rebuild_handoff_lapsed as Row).lapse,
    "deploy cadence unobserved");
  let interrupted = false;
  const input = { state: { ...state, cadenceMs: () => 137 }, pending, clock: clockFromMillisFn(() => time.now),
    sleep: async () => { interrupted = true; }, pollIntervalMs: 17, interrupted: () => interrupted,
    log: (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); } };
  assert.equal(await freshnessRebuildHandoff(input), undefined);
  assert.equal(state.handoff(), undefined, "a STOP or signal withdraws the marker without waiting for cadence");
  interrupted = false;
  const cancellationFailure = await freshnessRebuildHandoff({ ...input,
    state: { ...input.state, setHandoff: record => { if (record === undefined) throw new Error("read-only state"); state.setHandoff(record); } } });
  assert.match(String(cancellationFailure!.error), /read-only state/);
  state.setHandoff(undefined);
  const writeFailure = await freshnessRebuildHandoff({ ...input, interrupted: () => false,
    state: { ...input.state, setHandoff: () => { throw new Error("disk full"); } } });
  assert.match(String(writeFailure!.error), /disk full/);
  writeFileSync(join(root, "state", "FRESHNESS_REBUILD_HANDOFF"), "{}");
  assert.equal(deploy({ state, now: time.now, rows }).deployed, true, "auxiliary state errors cannot block the existing recycle");
  assert.ok(rows.some(row => row.step === "deploy.freshness_rebuild_handoff" && row.action === "state_error" &&
    String(row.reason).includes("invalid pending rebuild")));
});

test("a dry run or STOP never consumes a handoff", async t => {
  const root = scratch(t);
  const state = freshnessRebuildState(join(root, "state"));
  const now = Date.now();
  const offered = { ...pending, requested_at_ms: now, deadline_ms: now + 137 };
  state.setHandoff(offered);
  const rows: Row[] = [];
  assert.equal(deploy({ state, now, rows, dryRun: true }).deployed, false);
  assert.deepEqual(state.handoff(), offered);
  assert.equal(deploy({ state, now, rows, stop: true }).deployed, false);
  assert.deepEqual(state.handoff(), offered);
  assert.equal(rows.some(row => row.step === "deploy.freshness_rebuild_handoff"), false);
  state.setHandoff(undefined);
  assert.equal(await freshnessRebuildHandoff({ state, pending, clock: clockFromMillisFn(() => now),
    sleep: async () => assert.fail("resolved drift cannot hold the exit"), pollIntervalMs: 17, interrupted: () => false,
    log: () => assert.fail("resolved drift cannot offer a handoff") }), undefined);
});
