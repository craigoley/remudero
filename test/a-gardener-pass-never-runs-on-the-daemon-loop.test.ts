import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import type { components } from "../packages/api-client/src/schema.js";
import { clockFromMillisFn, fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import type { DaemonDeps, DaemonSummary } from "#src/lib/daemon.js";
import type { GardenerRuntimeEvent } from "#src/lib/gardener-runtime.js";
import {
  boundedGardenPassSpawn,
  childGardenPassSpawn,
  gardenChildNodeArgv,
  gardenPacingPath,
  GARDEN_HOURLY_FLAG,
  GARDEN_PLAN_FLAG,
  GARDEN_REPO_FLAG,
  GARDEN_PASS_STEP,
  gardenSchedule,
  isRegisteredGardenName,
  issueRevalidationGardenPass,
  REGISTERED_GARDEN_NAMES,
  startGardenOffLoop,
  type GardenPassSpawn,
  type RegisteredGardenName,
} from "#src/lib/garden-registry.js";
import { productionIssueRevalidationPorts } from "#src/lib/issue-revalidation-garden.js";
import { HOST_RESOURCE_MIN_INTERVAL_MS } from "#src/lib/host-resource-gardener.js";
import { OVERSEER_MIN_INTERVAL_MS } from "#src/lib/gardener-overseer.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import {
  buildRegisteredGarden, daemonCommand, gardenCommand as runGardenCommand, gardenTargetContext, issueRevalidationRunTaskPorts, managedFlowGardenDeps, parseGardenRunArgs,
  registeredGardenDueProbe, runRegisteredGardenPass, type GardenBuildContext,
} from "#src/run-task.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { declaredBody, SPEC, violations } from "#test/helpers/openapi-strict.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// MEASURED 2026-10-01: eleven daemon ticks spent 4,344 s reaching admission; ~1,620 s of the silent-loop gaps ended
// in a gardener's scorecard, because every garden starter ran its synchronous pass on the daemon's event loop.

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function invokeGardenerRoute(route: import("#src/lib/service.js").Route) {
  let status = 0, body = "";
  const res = { writeHead(code: number) { status = code; }, end(value: string) { body = value; } };
  await route.handler({} as never, res as never, { params: {} });
  return { status, body: JSON.parse(body) };
}

test("gardener runtime projects only known fields at persistence and the read boundary", async (t) => {
  const { createGardenerRuntimeWriter, readGardenerRuntime, parseGardenerRuntime, GARDENER_RUNTIME_FILE } =
    await import("#src/lib/gardener-runtime.js");
  const { buildGardenersRoute } = await import("#src/lib/gardeners-route.js");
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}gardener-projection-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const stamp = "2026-10-07T12:00:00.000Z", clock = clockFromMillisFn(() => Date.parse(stamp));
  const inventory = [{ name: "plan", enabled: true, cadenceMs: 60_000, scope: "repository" as const }];
  const writer = createGardenerRuntimeWriter({ stateDir, repository: "acme/app", daemonRunId: "boot", clock,
    gardens: inventory, log: () => {} });
  await writer.flush();
  const expected = await readGardenerRuntime(stateDir);
  const raw = { ...expected, internalNotes: "private-root",
    gardens: expected.gardens.map((garden) => ({ ...garden, internalNotes: "private-entry" })) };
  assert.deepEqual(parseGardenerRuntime(raw), expected);
  writeFileSync(join(stateDir, GARDENER_RUNTIME_FILE), JSON.stringify(raw));
  assert.deepEqual(await readGardenerRuntime(stateDir), expected);
  // A port is not permission to forward its untrusted fields, either.
  const result = await invokeGardenerRoute(buildGardenersRoute({ stateDir, clock, read: async () => raw }));
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ...expected, generatedAt: stamp, coverage: "registered-off-loop",
    counterWindow: "daemon-run", outcomeAssessment: "not_collected", spend: null,
    opportunityEvidence: { version: 1, repository: null, readAt: stamp, coverage: "saved-opportunity-registry",
      countSemantics: "reported_states_not_verified_outcomes", state: "unavailable", reason: "scope_unavailable" } });
  const extraInventory = inventory.map((garden) => ({ ...garden, internalNotes: "not-persisted" }));
  const projectedWriter = createGardenerRuntimeWriter({ stateDir, repository: "acme/app", daemonRunId: "boot", clock,
    gardens: extraInventory, log: () => {} });
  await projectedWriter.flush();
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, GARDENER_RUNTIME_FILE), "utf8")), expected);
});

test("gardener runtime refuses array enum coercion at the parse and route boundaries", async (t) => {
  const { createGardenerRuntimeWriter, readGardenerRuntime, parseGardenerRuntime } = await import("#src/lib/gardener-runtime.js");
  const { buildGardenersRoute } = await import("#src/lib/gardeners-route.js");
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}gardener-enum-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const clock = clockFromMillisFn(() => Date.parse("2026-10-07T12:00:00.000Z"));
  const writer = createGardenerRuntimeWriter({ stateDir, repository: "acme/app", daemonRunId: "boot", clock,
    gardens: [{ name: "plan", enabled: true, cadenceMs: 60_000, scope: "repository" }], log: () => {} });
  await writer.flush();
  const expected = await readGardenerRuntime(stateDir);
  for (const field of ["scope", "phase", "reason"] as const) {
    const raw = structuredClone(expected);
    Object.assign(raw.gardens[0]!, { [field]: [raw.gardens[0]![field]] });
    assert.throws(() => parseGardenerRuntime(raw), /malformed/);
    assert.deepEqual(await invokeGardenerRoute(buildGardenersRoute({ stateDir, clock, read: async () => raw })),
      { status: 503, body: { error: "gardeners_unavailable", reason: "unreadable" } });
  }
});

test("gardener lifecycle measures admission separately from execution and preserves interruption", async (t) => {
  const start = Date.parse("2026-10-07T12:00:00Z");
  let now = start;
  const observed: GardenerRuntimeEvent[] = [];
  const releases: Array<(exit: number | null) => void> = [];
  const spawn = boundedGardenPassSpawn((_name, _args, signal) => {
    signal.admitted?.(); // This controlled producer explicitly models a successful process start.
    return new Promise<number | null>((resolve) => releases.push(resolve));
  }, 1);
  const wiring = { spawnPass: spawn, log: () => {}, clock: clockFromMillisFn(() => now), observe: (row: GardenerRuntimeEvent) => observed.push(row) };
  const a = startGardenOffLoop("plan", 60_000, wiring), b = startGardenOffLoop("gate", 60_000, wiring);
  t.after(() => { a.stop(); b.stop(); });
  await wait(0); now += 100; releases[0]!(0); await wait(0);
  now += 200; releases[1]!(null); await wait(0);
  const plan = observed.find((r) => r.name === "plan" && r.phase === "completed");
  const gate = observed.find((r) => r.name === "gate" && r.phase === "cancelled");
  assert.ok(plan, "the producer records the completed process");
  assert.ok(gate, "an interrupted process has a separate outcome");
  assert.equal(plan.queueMs, 0); assert.equal(plan.executionMs, 100);
  assert.equal(plan.nextDueAt, new Date(start + 60_000).toISOString());
  assert.equal(gate.queueMs, 100); assert.equal(gate.executionMs, 200);
  assert.equal(gate.reason, "signal-or-cancelled");
  assert.ok(observed.some((r) => r.name === "gate" && r.phase === "running"));
});

test("gardener memory deferral is not a cancelled or completed process", async (t) => {
  const { createGardenerRuntimeWriter, readGardenerRuntime } = await import("#src/lib/gardener-runtime.js");
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-deferred-runtime-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  let now = Date.now();
  const clock = clockFromMillisFn(() => now);
  const logs: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const writer = createGardenerRuntimeWriter({ stateDir, repository: "acme/app", daemonRunId: "deferred-fixture", clock,
    gardens: [{ name: "plan", enabled: true, cadenceMs: 60_000, scope: "repository" }], log: () => {} });
  const earlier = clock.iso();
  const prior = { name: "plan", observedAt: earlier, passId: "previous", nextDueAt: null, queueMs: 0, executionMs: 57, exit: 0 };
  writer.record({ ...prior, phase: "queued", reason: null });
  writer.record({ ...prior, phase: "completed", reason: "process-completed" });
  await writer.flush();
  now += 1000;
  const run = startGardenOffLoop("plan", 60_000, { clock, log: (step, extra) => logs.push({ step, extra }),
    observe: event => writer.record(event),
    spawnPass: boundedGardenPassSpawn(async () => ({ kind: "deferred", reason: "memory-budget-shortfall" }) as never, 1) });
  t.after(() => run.stop());
  await wait(0); await writer.flush();
  const entry = (await readGardenerRuntime(stateDir)).gardens[0]!;
  assert.equal(entry.phase, "idle");
  assert.equal(entry.reason, "memory-budget-shortfall");
  assert.equal(entry.attempts, 2);
  assert.equal(entry.completions, 1);
  assert.equal(entry.failures, 0);
  assert.equal(entry.executionMs, null, "a deferred start cannot borrow the preceding child's execution time");
  assert.equal(entry.exit, null);
  assert.equal(entry.lastCompletedAt, earlier);
  assert.equal(entry.lastSuccessAt, earlier);
  assert.notEqual(entry.passId, "previous");
  assert.ok(entry.nextDueAt);
  const row = logs.find(row => row.step === GARDEN_PASS_STEP)!;
  assert.equal(row.extra?.passId, entry.passId);
  assert.equal(row.extra?.reason, "memory-budget-shortfall");
  assert.equal(row.extra?.executionMs, null);
});

test("gardener admission deferral conforms to the published generated service contract", async (t) => {
  const { createGardenerRuntimeWriter } = await import("#src/lib/gardener-runtime.js");
  const { buildGardenersRoute } = await import("#src/lib/gardeners-route.js");
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-deferral-contract-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const now = Date.now();
  const clock = clockFromMillisFn(() => now);
  const reason: components["schemas"]["GardenerRuntimeEntry"]["reason"] = "memory-budget-shortfall";
  const writer = createGardenerRuntimeWriter({ stateDir, repository: "acme/app", daemonRunId: "contract-fixture", clock,
    gardens: [{ name: "plan", enabled: true, cadenceMs: 60_000, scope: "repository" }], log: () => {} });
  const event = { name: "plan", observedAt: clock.iso(), passId: "held-before-spawn", nextDueAt: clock.iso(),
    queueMs: null, executionMs: null, exit: null };
  writer.record({ ...event, phase: "queued", reason: null });
  writer.record({ ...event, phase: "idle", reason });
  await writer.flush();
  const result = await invokeGardenerRoute(buildGardenersRoute({ stateDir, clock }));
  assert.equal(result.status, 200);
  assert.equal(result.body.gardens[0].reason, reason);
  assert.deepEqual(violations(result.body, declaredBody("/v1/gardeners", "get", 200)), [],
    "the actual gardener route must declare its no-process deferral receipt");
  assert.ok(violations({ ...result.body.gardens[0], reason: "not-a-runtime-reason" },
    SPEC.components.schemas.GardenerRuntimeEntry!).some(problem => problem.includes("not in enum")),
    "adding one known reason must not accept arbitrary reason strings");
});

test("gardener completion rows retain the runtime pass id and separate admission timings", async (t) => {
  const { createGardenerRuntimeWriter, readGardenerRuntime } = await import("#src/lib/gardener-runtime.js");
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-correlation-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  // Controlled process outcomes, not a claim of measured production work. The
  // real admission queue and persistence must retain the same generated UUID.
  let now = Date.parse("2026-10-07T12:00:00Z");
  const clock = clockFromMillisFn(() => now);
  const writer = createGardenerRuntimeWriter({ stateDir, repository: "acme/app", daemonRunId: "correlation-fixture",
    codeSha: "1".repeat(40), clock, log: () => {},
    gardens: ["plan", "gate", "export"].map((name) => ({ name, enabled: true, cadenceMs: 60_000, scope: "repository" })) });
  await writer.flush();
  const completionRows = rows();
  const log = (step: string, extra: Record<string, unknown> = {}) => {
    completionRows.log(step, extra);
    now += 17; // Logging latency must not be counted as child execution.
  };
  const observe = (event: GardenerRuntimeEvent) => writer.record(event);
  const releases: Array<(exit: number | null) => void> = [];
  const spawnPass = boundedGardenPassSpawn((_name, _args, signal) => {
    signal.admitted?.(); // Preserve the fixture's execution clock at its simulated process start.
    return new Promise<number | null>((resolve) => releases.push(resolve));
  }, 1);
  const plan = startGardenOffLoop("plan", 60_000, { spawnPass, clock, log, observe });
  const gate = startGardenOffLoop("gate", 60_000, { spawnPass, clock, log, observe });
  t.after(() => { plan.stop(); gate.stop(); });
  await wait(0); assert.equal(releases.length, 1);
  now += 100; releases[0]!(0); await wait(0);
  assert.equal(releases.length, 2);
  now += 200; releases[1]!(null); await wait(0);
  const failed = startGardenOffLoop("export", 60_000, { clock, log, observe,
    spawnPass: () => { throw new Error("controlled pre-admission failure"); } });
  t.after(() => failed.stop());
  await writer.flush();
  const saved = await readGardenerRuntime(stateDir);
  assert.deepEqual(completionRows.out.map((row) => row.extra.name), ["plan", "gate", "export"]);
  assert.ok(completionRows.out.every((row) => row.step === GARDEN_PASS_STEP), "one existing completion row per terminal pass");
  for (const row of completionRows.out) {
    const entry = saved.gardens.find((garden) => garden.name === row.extra.name)!;
    assert.match(String(row.extra.passId), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(row.extra.passId, entry.passId);
    assert.equal(row.extra.queueMs, entry.queueMs);
    assert.equal(row.extra.executionMs, entry.executionMs);
    assert.equal(row.extra.exit, entry.exit);
    if (entry.queueMs !== null && entry.executionMs !== null) assert.equal(row.extra.ms, entry.queueMs + entry.executionMs);
  }
  assert.equal(saved.gardens.find((garden) => garden.name === "plan")!.executionMs, 100);
  assert.equal(saved.gardens.find((garden) => garden.name === "gate")!.executionMs, 200);
  const rejected = saved.gardens.find((garden) => garden.name === "export")!;
  assert.equal(rejected.queueMs, null); assert.equal(rejected.executionMs, null);
  assert.equal(rejected.reason, "spawn-failed");
});

test("gardener persistence drains a terminal receipt arriving as an atomic write settles", async (t) => {
  const { createGardenerRuntimeWriter, readGardenerRuntime } = await import("#src/lib/gardener-runtime.js");
  const { writeAtomicAsync } = await import("#src/lib/fs-race-safe.js");
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-final-drain-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const clock = clockFromMillisFn(() => Date.parse("2026-10-07T12:00:00Z"));
  let lastWrite: Promise<void> | undefined, writes = 0;
  const writer = createGardenerRuntimeWriter({ stateDir, repository: "acme/app", daemonRunId: "final-drain-control", clock,
    gardens: [{ name: "plan", enabled: true, cadenceMs: 60_000, scope: "repository" }], log: () => {},
    write: (path, text) => { writes++; lastWrite = writeAtomicAsync(path, text); return lastWrite; } });
  await writer.flush();
  assert.equal((await readGardenerRuntime(stateDir)).gardens[0]!.phase, "scheduled", "real atomic persistence positive control");
  const queued: GardenerRuntimeEvent = { name: "plan", phase: "queued", observedAt: clock.iso(),
    passId: "controlled-final-drain-pass", nextDueAt: null, queueMs: null, executionMs: null, exit: null, reason: null };
  writer.record(queued); assert.ok(lastWrite);
  // The writer awaits this physical write before this later reaction is registered.
  const terminal = lastWrite.then(() => writer.record({ ...queued, phase: "completed", queueMs: 0,
    executionMs: 10, exit: 0, reason: "process-completed" }));
  await writer.flush(); await terminal; await wait(0);
  const saved = await readGardenerRuntime(stateDir);
  assert.equal(saved.gardens[0]!.phase, "completed", "no later pass or periodic retry is needed to persist completion");
  assert.equal(saved.gardens[0]!.passId, queued.passId);
  assert.equal(saved.gardens[0]!.completions, 1);
  assert.equal(writes, 3, "only the initial inventory, queued pass and terminal receipt are written");
});

test("gardener persistence reports a real write refusal without retrying and recovers on the next observation", async (t) => {
  const { createGardenerRuntimeWriter, readGardenerRuntime, GARDENER_RUNTIME_FILE } = await import("#src/lib/gardener-runtime.js");
  const { writeAtomicAsync } = await import("#src/lib/fs-race-safe.js");
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-write-recovery-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const clock = clockFromMillisFn(() => Date.parse("2026-10-07T12:00:00Z")), logged = rows();
  let writes = 0;
  const writer = createGardenerRuntimeWriter({ stateDir, repository: "acme/app", daemonRunId: "write-refusal-control", clock,
    gardens: [{ name: "plan", enabled: true, cadenceMs: 60_000, scope: "repository" }], log: logged.log,
    write: (path, text) => { writes++; return writeAtomicAsync(path, text); } });
  await writer.flush();
  const file = join(stateDir, GARDENER_RUNTIME_FILE);
  renameSync(file, `${file}.previous`); mkdirSync(file);
  const queued: GardenerRuntimeEvent = { name: "plan", phase: "queued", observedAt: clock.iso(),
    passId: "controlled-refusal-pass", nextDueAt: null, queueMs: null, executionMs: null, exit: null, reason: null };
  writer.record(queued);
  await assert.rejects(writer.flush()); await wait(0);
  assert.equal(writes, 2, "a failed physical write must not start an unbounded automatic retry");
  assert.equal(logged.out.filter((row) => row.step === "garden.telemetry_failed").length, 1);
  assert.equal(JSON.parse(readFileSync(`${file}.previous`, "utf8")).gardens[0].phase, "scheduled", "prior evidence is retained");
  rmdirSync(file);
  writer.record({ ...queued, phase: "completed", queueMs: 0, executionMs: 10, exit: 0, reason: "process-completed" });
  await writer.flush();
  const saved = await readGardenerRuntime(stateDir);
  assert.equal(saved.gardens[0]!.phase, "completed"); assert.equal(saved.gardens[0]!.completions, 1);
  assert.equal(writes, 3, "one new observation admits exactly one recovered write");
});

test("gardener lifecycle reports idle and spawn failures while an observer cannot break a pass", async (t) => {
  const observed: GardenerRuntimeEvent[] = [], logs: string[] = [];
  const idle = startGardenOffLoop("plan", 60_000, { log: () => {}, due: () => false,
    spawnPass: async () => { throw new Error("idle cannot spawn"); }, observe: (r) => observed.push(r) });
  const fail = startGardenOffLoop("gate", 60_000, { log: () => {}, spawnPass: () => { throw new Error("spawn refused"); },
    observe: (r) => observed.push(r) });
  const safe = startGardenOffLoop("config", 60_000, { log: (s) => logs.push(s), spawnPass: async () => 0,
    observe: () => { throw new Error("telemetry unavailable"); } });
  t.after(() => { idle.stop(); fail.stop(); safe.stop(); }); await wait(0);
  assert.equal(observed[0]?.phase, "idle"); assert.equal(observed[0]?.reason, "inputs-unchanged");
  assert.ok(observed.some((r) => r.phase === "failed" && r.reason === "spawn-failed" && r.executionMs === null));
  assert.ok(logs.includes("garden.pass")); assert.ok(logs.includes("garden.telemetry_failed"));
});

function rows() {
  const out: Array<{ step: string; extra: Record<string, unknown> }> = [];
  return { out, log: (step: string, extra: Record<string, unknown> = {}) => void out.push({ step, extra }) };
}

test("an admitted daemon records its gardener inventory while dry runs and telemetry failures preserve authority", async (t) => {
  const oldInboxMode = process.env.RMD_INBOX_GARDENER_MODE;
  delete process.env.RMD_INBOX_GARDENER_MODE;
  t.after(() => { if (oldInboxMode === undefined) delete process.env.RMD_INBOX_GARDENER_MODE; else process.env.RMD_INBOX_GARDENER_MODE = oldInboxMode; });
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-inventory-home-`));
  const root = join(home, "Remudero"), state = join(root, "state");
  // Review deliberately masks the checkout's credential-bearing Git config.
  // Give this fixture a public origin in its own disposable HOME, never weaken
  // that sandbox or write the shared checkout's config to make admission pass.
  writeFileSync(join(home, ".gitconfig"), '[remote "origin"]\n\turl = https://github.com/fixture/remudero.git\n');
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }));
  mkdirSync(state, { recursive: true });
  const planPath = join(home, "tasks.yaml"), inventoryPath = join(state, "gardener-runtime.json");
  writeFileSync(planPath, "[]\n");
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true }); });
  let calls = 0;
  const deps = { gardenPassesInProcess: true, githubFactory: () => fakeGitHub(), runDaemon: async (): Promise<DaemonSummary> => {
    calls++; return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
  } };
  const args = ["--allow-self-target", "--plan", planPath, "--max", "0"];
  assert.equal(await daemonCommand(args, deps), 0);
  assert.ok(existsSync(inventoryPath), "an admitted daemon persists its own inventory");
  const manifest = JSON.parse(readFileSync(inventoryPath, "utf8"));
  assert.equal(manifest.version, 1);
  assert.deepEqual(manifest.gardens.map((g: { name: string }) => g.name), REGISTERED_GARDEN_NAMES);
  assert.ok(manifest.gardens.every((g: { name: string; enabled: boolean }) => g.enabled === (g.name !== "inbox")));
  assert.equal(manifest.gardens.find((g: { name: string }) => g.name === "inbox")?.enabled, false, "unactivated Inbox garden is explicit in the real daemon inventory");
  assert.match(manifest.codeSha, /^[a-f0-9]{40}$/);
  const saved = JSON.stringify({ ...manifest, testSentinel: "preserve this recorded authority" });
  writeFileSync(inventoryPath, saved);
  assert.equal(await daemonCommand([...args, "--dry-run"], deps), 0);
  assert.equal(calls, 1, "a dry run never admits the daemon loop");
  assert.equal(readFileSync(inventoryPath, "utf8"), saved, "a dry run cannot replace the live receipt");
  rmSync(inventoryPath); mkdirSync(inventoryPath);
  assert.equal(await daemonCommand(args, deps), 0, "a telemetry write failure is not a failed daemon admission");
  assert.equal(calls, 2);
  const ledger = readFileSync(join(state, "ledger.ndjson"), "utf8");
  assert.match(ledger, /"step":"garden.telemetry_failed"/);
  assert.match(ledger, /"reason":"runtime-inventory-write-failed"/);
});

test("W1-T5114: a gardener pass never runs on the daemon event loop", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-offloop-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A pass that holds its own thread for a full second, as a heavy inventory read does.
  const busy = join(dir, "busy-pass.mjs");
  writeFileSync(busy, "const end = Date.now() + 1000; while (Date.now() < end) {}\n");
  const spawnPass = childGardenPassSpawn({ execPath: process.execPath, execArgv: [], entry: busy });
  const { out, log } = rows();
  const events: string[] = [];
  const timer = setTimeout(() => events.push("loop-timer"), 50);
  const garden = startGardenOffLoop("plan", 60 * 60 * 1000, {
    spawnPass: (name, args, signal) => spawnPass(name, args, signal).then((exit) => (events.push("pass-exit"), exit)),
    log,
  });
  t.after(() => { clearTimeout(timer); garden.stop(); });
  for (let waited = 0; !out.some((r) => r.step === GARDEN_PASS_STEP) && waited < 20_000; waited += 25) await wait(25);
  assert.deepEqual(events, ["loop-timer", "pass-exit"], "the loop's own timer fired while the pass was still running");
  const pass = out.find((r) => r.step === GARDEN_PASS_STEP)!;
  assert.equal(pass.extra.name, "plan");
  assert.equal(pass.extra.exit, 0);
  assert.ok(Number(pass.extra.ms) >= 900, `the pass row carries the pass's own duration (${pass.extra.ms} ms)`);
});

test("W1-T5114: a garden tick is skipped while its pass is still running", async (t) => {
  const calls: Array<readonly string[]> = [];
  let finish: (exit: number) => void = () => {};
  const spawnPass: GardenPassSpawn = (_name, args) => {
    calls.push(args);
    return new Promise((resolve) => { finish = resolve; });
  };
  const { out, log } = rows();
  const garden = startGardenOffLoop("test", 10, { spawnPass, log });
  t.after(() => garden.stop());
  await wait(60);
  assert.equal(calls.length, 1, "ticks while the first pass runs are skipped");
  assert.deepEqual(calls[0], [GARDEN_HOURLY_FLAG], "the first test-garden pass of a ledger bucket refreshes its hourly evidence");
  finish(0);
  for (let waited = 0; calls.length < 2 && waited < 2_000; waited += 10) await wait(10);
  assert.ok(calls.length >= 2, "the next tick after the pass settles runs again");
  assert.deepEqual(calls[1], [], "the same bucket is not refreshed twice once a pass succeeded");
  assert.equal(out.filter((r) => r.step === GARDEN_PASS_STEP).length, 1);
});

test("registered gardens share two child slots and a stopped queued pass never spawns", async () => {
  const started: string[] = [];
  const release: Array<(exit: number) => void> = [];
  const spawn = boundedGardenPassSpawn((name) => {
    started.push(name);
    return new Promise<number>((resolve) => release.push(resolve));
  }, 2);
  const signals = [{ stopped: false }, { stopped: false }, { stopped: false }, { stopped: false }];
  const passes = [
    spawn("plan", [], signals[0]!),
    spawn("gate", [], signals[1]!),
    spawn("test", [], signals[2]!),
    spawn("config", [], signals[3]!),
  ];
  await wait(0);
  assert.deepEqual(started, ["plan", "gate"], "only two expensive children start at once");
  signals[2]!.stopped = true;
  release[0]!(0);
  assert.equal(await passes[0], 0);
  await wait(0);
  assert.deepEqual(started, ["plan", "gate", "config"], "a stopped queued pass is skipped and the next live one starts");
  assert.equal(await passes[2], null);
  release[1]!(0);
  release[2]!(0);
  assert.deepEqual(await Promise.all([passes[1], passes[3]]), [0, 0]);
});

test("a failed garden child releases its shared slot", async () => {
  const started: string[] = [];
  const spawn = boundedGardenPassSpawn((name) => {
    started.push(name);
    if (name === "plan") throw new Error("spawn EAGAIN");
    return Promise.resolve(0);
  }, 1);
  const first = spawn("plan", [], { stopped: false });
  const second = spawn("gate", [], { stopped: false });
  await assert.rejects(first, /spawn EAGAIN/);
  assert.equal(await second, 0);
  assert.deepEqual(started, ["plan", "gate"]);
});

test("W1-T5114: each garden keeps its own pacing, and a failed spawn is logged rather than thrown", async (t) => {
  assert.equal(gardenSchedule("host-resource").minIntervalMs, HOST_RESOURCE_MIN_INTERVAL_MS);
  assert.equal(gardenSchedule("host-resource").intervalFor(60_000), Math.max(1_000, Math.min(60_000, HOST_RESOURCE_MIN_INTERVAL_MS)));
  assert.equal(gardenSchedule("overseer").intervalFor(60_000), Math.max(60_000, OVERSEER_MIN_INTERVAL_MS));
  assert.equal(gardenSchedule("plan").intervalFor(60_000), 60_000);
  assert.equal(isRegisteredGardenName("plan"), true);
  assert.equal(isRegisteredGardenName("knowledge"), true);

  let now = 1_000_000;
  const clock = clockFromMillisFn(() => now);
  let hostCalls = 0;
  const host = startGardenOffLoop("host-resource", 5, { spawnPass: async () => (hostCalls++, 0), log: () => {}, clock });
  t.after(() => host.stop());
  await wait(40);
  assert.equal(hostCalls, 1, "inside the host-resource minimum interval a tick is skipped");
  now += HOST_RESOURCE_MIN_INTERVAL_MS;
  await wait(1_200);
  assert.equal(hostCalls, 2, "after the minimum interval the next tick runs");

  const thrown = rows();
  const sync = startGardenOffLoop("export", 60 * 60 * 1000, { spawnPass: () => { throw new Error("spawn EAGAIN"); }, log: thrown.log });
  sync.stop();
  assert.deepEqual(thrown.out.map((r) => [r.step, r.extra.exit, r.extra.error]), [[GARDEN_PASS_STEP, null, "spawn EAGAIN"]]);

  const rejected = rows();
  const failing = startGardenOffLoop("export", 60 * 60 * 1000, { spawnPass: () => Promise.reject(new Error("child died")), log: rejected.log });
  failing.stop();
  await wait(10);
  assert.deepEqual(rejected.out.map((r) => [r.extra.exit, r.extra.error]), [[null, "child died"]]);

  const stopped = rows();
  let stoppedCalls = 0;
  const halted = startGardenOffLoop("export", 5, { spawnPass: async () => (stoppedCalls++, 0), log: stopped.log });
  halted.stop();
  await wait(30);
  assert.equal(stoppedCalls, 1, "a stopped garden never starts another pass");
});

test("W1-T5114: the daemon wiring and the garden CLI build each garden from the same registry", async (t) => {
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-registry-home-`));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "Remudero");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }));
  mkdirSync(join(root, "state"), { recursive: true });
  const planPath = join(home, "tasks.yaml");
  writeFileSync(planPath, "[]\n");

  // The CLI names exactly the registry.
  let usage = "";
  try {
    execFileSync(process.execPath, ["--import", "tsx", join(process.cwd(), "src", "run-task.ts"), "garden", "run", "not-a-garden"], {
      encoding: "utf8",
      env: { ...process.env, HOME: home, RMD_SELF_SYNC_DONE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    usage = String((e as { stderr?: string }).stderr ?? "");
    assert.equal((e as { status?: number }).status, 2);
  }
  assert.match(usage, new RegExp(`gardens: ${REGISTERED_GARDEN_NAMES.join(", ")}`));

  // The daemon wires one starter per registered garden (the machine-filing judge is one since W1-T5361).
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  let captured: DaemonDeps | undefined;
  try {
    await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
      gardenPassesInProcess: true,
      runDaemon: async (_plan, d): Promise<DaemonSummary> => {
        captured = d;
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
      },
    });
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
  }
  assert.equal(captured?.gardens?.length, REGISTERED_GARDEN_NAMES.length);

  // Every registered name builds through the one builder both paths use; nothing runs a pass here.
  const ctx: GardenBuildContext = {
    config: { claudeBin: "/bin/true", root } as GardenBuildContext["config"],
    repoRoot: process.cwd(),
    owner: "acme",
    repo: "remudero",
    log: () => {},
    raiseDuplicate: () => "",
  };
  for (const name of REGISTERED_GARDEN_NAMES) {
    const built = await buildRegisteredGarden(name, ctx);
    assert.equal(typeof built, "function", `${name} builds a pass`);
  }
  assert.equal(await runRegisteredGardenPass("gate", [], ctx, { stopped: true }), 0, "a pass stopped before its garden loads never runs");
});

test("knowledge garden is explicitly covered by production wiring", async (t) => {
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}knowledge-wiring-home-`));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "Remudero"), planPath = join(home, "tasks.yaml");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }));
  writeFileSync(planPath, "[]\n");
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  let captured: DaemonDeps | undefined;
  const names: string[] = [];
  try {
    await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
      githubFactory: () => fakeGitHub(),
      gardenPassSpawn: async (name) => { names.push(name); return 0; },
      runDaemon: async (_plan, d): Promise<DaemonSummary> => {
        captured = d;
        assert.equal(d.knowledgeGardener, undefined, "production cannot also start the legacy inline lane");
        const started = (d.gardens ?? []).map((start) => start(60_000));
        try { await wait(0); }
        finally { for (const garden of started) garden.stop(); }
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
      },
    });
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
  }
  assert.ok(captured);
  assert.equal(names.filter((name) => name === "knowledge").length, 1, "knowledge reaches the same shared child spawn exactly once");
});

test("W1-T5114: every registered garden's pass records its own failure and never throws", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-failure-`));
  const bare = join(root, "not-a-repo");
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(bare, { recursive: true });
  const oldPath = process.env.PATH;
  // No `gh` on PATH: every GitHub read inside a pass fails fast instead of reaching the network.
  process.env.PATH = "/usr/bin:/bin";
  t.after(() => { process.env.PATH = oldPath; rmSync(root, { recursive: true, force: true }); });
  const failures: string[] = [];
  const ctxFor = (repoRoot: string, throwing: boolean): GardenBuildContext => ({
    config: { claudeBin: "/bin/true", root } as GardenBuildContext["config"],
    repoRoot,
    owner: "acme",
    repo: "remudero",
    log: (step: string) => {
      if (/failed$/.test(step)) return void failures.push(step);
      if (throwing) throw new Error(`log refused ${step}`);
    },
    raiseDuplicate: () => "",
  });
  const runPass = async (name: (typeof REGISTERED_GARDEN_NAMES)[number], ctx: GardenBuildContext) => {
    const pass = await buildRegisteredGarden(name, ctx, { hourly: true });
    await pass();
  };
  // A repo with no scripts: the three ES-module gardens fail to load and record it under their own names.
  for (const name of ["gate", "test", "config"] as const) await runPass(name, ctxFor(bare, false));
  // The real repo with a log that refuses every non-failure row: each loaded pass fails inside and records it.
  for (const name of ["test", "config", "selector-shadow", "evidence-coverage"] as const) await runPass(name, ctxFor(process.cwd(), true));
  // A root that is not a git repo: the host-resource and overseer passes fail on their first read.
  for (const name of ["host-resource", "overseer"] as const) await runPass(name, ctxFor(bare, true));
  for (const step of [
    "gate.gardener_failed",
    "test.gardener_failed",
    "config.gardener_failed",
    "test.evidence_failed",
    "selector-shadow.gardener_failed",
    "evidence_coverage.gardener_failed",
    "host_resource.failed",
    "gardener_overseer.overseer_failed",
  ]) assert.ok(failures.includes(step), `${step} is recorded (saw ${failures.join(", ")})`);
});

test("W1-T5114: rmd garden run runs one pass of a registered garden and refuses an unknown one", async (t) => {
  const origin = gitRepo({ bare: true, scope: t });
  const source = gitRepo({ scope: t });
  mkdirSync(join(source.dir, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(source.dir, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(join(source.dir, "plan", "tasks.d", ".gitkeep"), "");
  source.git("add", "plan");
  source.git("commit", "-qm", "chore: seed complete plan");
  source.addRemote("origin", origin.dir);
  source.git("push", "-q", "origin", "main");
  const gardenCommand = (rest: string[]) => runGardenCommand(rest, { repoRoot: source.dir });
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-cli-home-`));
  const root = join(home, "Remudero");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }));
  mkdirSync(join(root, "state"), { recursive: true });
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  });
  assert.equal(await gardenCommand(["run", "not-a-garden"]), 2);
  assert.equal(await gardenCommand(["run", "evidence-coverage", "--bogus"]), 2);
  assert.equal(await gardenCommand(["run", "evidence-coverage"]), 0);
  const ledger = readFileSync(join(root, "state", "ledger.ndjson"), "utf8");
  assert.match(ledger, /"run_id":"GARDEN-evidence-coverage-\d+","task_id":"DAEMON"/);
});

// Moved from test/a-managed-repo-runs-the-issue-garden-in-shadow.test.ts (it no longer imports run-task.ts, held at the
// affected-suite reach ceiling): the per-target issue-revalidation garden's daemon and child wiring.
const managedGardenClock = fixedClock(Date.parse("2026-11-01T12:00:00.000Z"));

test("a managed repo runs the issue garden in shadow: the garden child's --repo builds over that target and its checkout", () => {
  const self = { owner: "craigoley", repo: "remudero" };
  assert.deepEqual(gardenTargetContext("issue-revalidation", "acme/consumer", self, "/cfg"),
    { owner: "acme", repo: "consumer", isSelf: false, targetRoot: join("/cfg", "repos", "consumer") });
  assert.deepEqual(gardenTargetContext("issue-revalidation", undefined, self, "/cfg"), {});
  assert.deepEqual(gardenTargetContext("issue-revalidation", "CraigOley/Remudero", self, "/cfg"), {}, "naming self is self");
  assert.deepEqual(gardenTargetContext("plan", "acme/consumer", self, "/cfg"), {}, "a self-only garden never reads a target");
});

test("a managed repo runs the issue and flow gardens in shadow: the daemon spawns both passes with the target argv", async (t) => {
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}managed-garden-home-`));
  const root = join(home, "Remudero");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }));
  const planPath = join(home, "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  const originalHomedir = os.homedir;
  t.mock.method(os, "homedir", () => home);
  syncBuiltinESMExports();
  t.after(() => { os.homedir = originalHomedir; syncBuiltinESMExports(); rmSync(home, { recursive: true, force: true }); });
  const spawned: Array<{ name: RegisteredGardenName; args: readonly string[] }> = [];
  const code = await daemonCommand(["--repo", "acme/consumer", "--plan", planPath, "--max", "0"], {
    gardenPassSpawn: async (name, args) => { spawned.push({ name, args }); return 0; },
    runDaemon: async (_plan, deps): Promise<DaemonSummary> => {
      const started = (deps.gardens ?? []).map((start) => start(60_000));
      await flush(); await flush();
      for (const garden of started) garden.stop();
      return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(spawned, ["ci-friction", "flow", "issue-revalidation"].map((name) => ({ name, args: [GARDEN_REPO_FLAG, "acme/consumer", GARDEN_PLAN_FLAG, planPath] })));
  const inventory = JSON.parse(readFileSync(join(root, "state", "gardener-runtime.json"), "utf8")) as { gardens: Array<{ name: string; enabled: boolean }> };
  assert.deepEqual(inventory.gardens.filter((g) => g.enabled).map((g) => g.name), ["ci-friction", "flow", "issue-revalidation"]);
});

// The reviewer's counterexample (#16084): `rmd daemon --repo acme/consumer --plan <file>` reads <file> and never clones,
// but its garden child got only `--repo`, so it read `<root>/repos/consumer/plan/tasks.yaml` (absent: ENOENT on the
// first issue). The daemon's real spawn argv, through the real child node argv and the child's own parse, must name
// the target and resolve the --plan file, whose task is then the issue's referent.
test("a managed repo runs the issue garden in shadow: the daemon's garden child argv carries its --plan and the child reads it", async (t) => {
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}managed-garden-plan-`));
  const root = join(home, "Remudero");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }));
  const planPath = join(home, "consumer-tasks.yaml");
  writeFileSync(planPath, "- id: W9-T1\n  title: one\n  repo: consumer\n  type: implement\n  status: queued\n  attempts: 0\n");
  const originalHomedir = os.homedir;
  t.mock.method(os, "homedir", () => home);
  syncBuiltinESMExports();
  t.after(() => { os.homedir = originalHomedir; syncBuiltinESMExports(); rmSync(home, { recursive: true, force: true }); });
  const spawned: Array<{ name: RegisteredGardenName; args: readonly string[] }> = [];
  const code = await daemonCommand(["--repo", "acme/consumer", "--plan", planPath, "--max", "0"], {
    gardenPassSpawn: async (name, args) => { spawned.push({ name, args }); return 0; },
    runDaemon: async (_plan, deps): Promise<DaemonSummary> => {
      const started = (deps.gardens ?? []).map((start) => start(60_000));
      await flush(); await flush();
      for (const garden of started) garden.stop();
      return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
    },
  });
  assert.equal(code, 0);
  assert.equal(spawned.length, 3);
  const { name, args } = spawned.find((pass) => pass.name === "issue-revalidation")!;
  const entry = "/opt/rmd/run-task.js";
  const argv = gardenChildNodeArgv(name, args, 512, { execArgv: [], entry }, false, () => {});
  const childRest = argv.slice(argv.indexOf(entry) + 2);
  assert.deepEqual(argv.slice(argv.indexOf(entry) + 1, argv.indexOf(entry) + 4), ["garden", "run", "issue-revalidation"]);
  const parsed = parseGardenRunArgs(childRest);
  assert.ok(!("error" in parsed), JSON.stringify(parsed));
  const target = gardenTargetContext(parsed.name, parsed.repoFlag, { owner: "craigoley", repo: "remudero" }, root, parsed.planFlag);
  assert.deepEqual(target, { owner: "acme", repo: "consumer", isSelf: false, targetRoot: join(root, "repos", "consumer"), planPath });
  assert.equal(existsSync(target.targetRoot!), false, "a --plan daemon never clones: the checkout's plan is not the target's");
  const ports = issueRevalidationRunTaskPorts({ owner: target.owner!, repo: target.repo!, repoRoot: REPO_ROOT, stateDir: join(root, "state"),
    log: () => {}, planRoot: target.targetRoot, planPath: target.planPath });
  const issue = { number: 1, url: "https://github.com/acme/consumer/issues/1", title: "t", body: "**Task:** W9-T1\n", labels: [] };
  assert.equal(ports.hasReferent(issue as never), true, "the --plan file's task is the issue's referent");
  assert.equal(ports.hasReferent({ ...issue, body: "**Task:** W9-T2\n" } as never), false);
  assert.deepEqual(parseGardenRunArgs(["run", "issue-revalidation", GARDEN_PLAN_FLAG, planPath]),
    { error: `rmd garden: ${GARDEN_PLAN_FLAG} names a managed target's plan and needs ${GARDEN_REPO_FLAG}` });
});

// W1-T13592 review (07:10Z): an env gate no deploy file set made gardenTargetContext("flow", <managed repo>) return
// {}, so the garden child read self and wrote no tagged row. These run the child's own entry with no env injected.
test("a managed repo runs the issue and flow gardens in shadow: the flow child builds over the target and its checkout", () => {
  const self = { owner: "craigoley", repo: "remudero" };
  assert.deepEqual(gardenTargetContext("flow", "acme/consumer", self, "/cfg"),
    { owner: "acme", repo: "consumer", isSelf: false, targetRoot: join("/cfg", "repos", "consumer") });
  assert.deepEqual(gardenTargetContext("flow", "CraigOley/Remudero", self, "/cfg"), {}, "naming self is self");
  // The built pass: the flow deps the registry hands flowGardenPass carry the target's checkout, never the self repo's.
  const target = gardenTargetContext("flow", "acme/consumer", self, "/cfg");
  const selfDeps = { stateDir: "/cfg/state", repoRoot: "/self/checkout", log: () => {}, openWorkspace: () => { throw new Error("none"); } } as unknown as Parameters<typeof managedFlowGardenDeps>[0];
  assert.equal(managedFlowGardenDeps(selfDeps, target).repoRoot, join("/cfg", "repos", "consumer"));
  assert.equal(managedFlowGardenDeps(selfDeps, {}).repoRoot, "/self/checkout", "a self pass keeps its own checkout");
});

test("W1-T13592 criterion 2: the managed flow child pass reads the target and ledgers tagged rows, filing nothing", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}managed-flow-child-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const mergedPr = (repo: string, head: string) => [
    { step: "pr.opened", ts: ago(210), pr_url: `https://github.com/acme/${repo}/pull/101`, head_sha: head },
    { step: "pr.terminal", ts: ago(30), pr_url: `https://github.com/acme/${repo}/pull/101`, pr_number: 101, state: "merged", merged_at: ago(30) },
  ];
  writeLedger([...mergedPr("consumer", "consumer-head"), ...mergedPr("other", "other-head")], { dir: join(root, "state") });
  const runs = { workflow_runs: [{ status: "completed", conclusion: "success", run_started_at: ago(60), updated_at: ago(55) }] };
  const empty = { issueCount: 0, pageInfo: { hasNextPage: false }, nodes: [] };
  const queue = { data: { repository: { pullRequests: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] } }, created: empty, closed: empty } };
  const shim = ghShim([{ when: "actions/workflows", stdout: JSON.stringify(runs) }, { when: "api graphql", stdout: JSON.stringify(queue) }]);
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const priorPath = process.env.PATH;
  t.after(() => { process.env.PATH = priorPath; });
  process.env.PATH = `${shim.dir}:${priorPath}`;
  const rows: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const parsed = parseGardenRunArgs(["run", "flow", GARDEN_REPO_FLAG, "acme/consumer"]);
  assert.ok(!("error" in parsed), JSON.stringify(parsed));
  const self = { owner: "craigoley", repo: "remudero" };
  const ctx: GardenBuildContext = { config: { root } as Config, repoRoot: root, owner: self.owner, repo: self.repo,
    log: (step, fields = {}) => { rows.push({ step, fields }); }, raiseDuplicate: () => { throw new Error("shadow escalated"); } };

  const code = await runRegisteredGardenPass(parsed.name, [], { ...ctx, ...gardenTargetContext(parsed.name, parsed.repoFlag, self, root) });

  assert.equal(code, 0, JSON.stringify(rows));
  const report = rows.filter((row) => row.step === "flow.report");
  assert.equal(report.length, 1, JSON.stringify(rows));
  assert.equal(report[0]!.fields.repository, "acme/consumer");
  assert.equal(report[0]!.fields.prs_current, 1, "only the target's merged PR is read");
  assert.ok(rows.length > 0 && rows.every(({ fields }) => fields.repository === "acme/consumer"), JSON.stringify(rows));
  assert.equal(rows.filter((row) => row.step === "flow.regression_filed").length, 0);
  const calls = shim.calls();
  assert.ok(calls.some((call) => call.includes("repos/acme/consumer/actions/workflows/ci.yml/runs?head_sha=consumer-head")), calls.join("\n"));
  assert.ok(calls.every((call) => !/craigoley|remudero|acme\/other|head_sha=other-head/i.test(call)), calls.join("\n"));
});

test("a managed repo runs the issue garden in shadow: two targets never share one pacing record", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}managed-garden-pacing-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const consumerPath = gardenPacingPath(stateDir, "issue-revalidation", "acme/consumer");
  const selfPath = gardenPacingPath(stateDir, "issue-revalidation");
  assert.notEqual(consumerPath, selfPath);
  assert.notEqual(consumerPath, gardenPacingPath(stateDir, "issue-revalidation", "acme/other"));
  const quiet = { policy: () => ({ mode: "off" as const, maxClosesPerPass: 5 }) };
  const ports = { ...productionIssueRevalidationPorts({ owner: "acme", repo: "consumer", stateDir, repoRoot: REPO_ROOT, log: () => {},
    hasReferent: () => false, referentVerdicts: async () => new Map(), judgeText: async () => "" }), ...quiet };
  await issueRevalidationGardenPass(stateDir, ports, managedGardenClock, "acme/consumer")();
  assert.ok(existsSync(consumerPath), "the target's pass records its own pacing");
  assert.equal(existsSync(selfPath), false, "and never the self repo's");
  // The garden the daemon builds over a managed target reads THAT record: quiet for days, it is not due; self has none.
  writeFileSync(consumerPath, JSON.stringify({ lastPassAt: new Date().toISOString(), lastNewAt: "2026-01-01T00:00:00.000Z" }) + "\n");
  const ctx: GardenBuildContext = { config: { root } as Config, repoRoot: REPO_ROOT, owner: "craigoley", repo: "remudero",
    log: () => {}, raiseDuplicate: () => "" };
  const managed = registeredGardenDueProbe("issue-revalidation", { ...ctx, owner: "acme", repo: "consumer", isSelf: false, targetRoot: root });
  const self = registeredGardenDueProbe("issue-revalidation", ctx);
  await flush();
  assert.equal(await managed(), false);
  assert.equal(await self(), true);
});
