/**
 * A garden's measured CPU share outlives the daemon that measured it. Two lanes over one state directory stand in for
 * the daemon before and after a restart; the host is loaded, so the garden budget is its one-core floor.
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  cpuShareGardenPassSpawn, GARDEN_CPU_SHARES_FILE, type GardenPassOutcome, type GardenPassSpawn,
} from "#src/lib/garden-registry.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { daemonGardenPassSpawn } from "#test/helpers/run-task-test.js";

const LOADED = { cores: 8, load1: 45 };
type Row = { step: string; reason?: unknown };

function stateDirectory(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-shares-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A lane whose passes report `share` of a core at once, or run until released when `share` is undefined. */
function daemon(stateDir: string, share?: number) {
  let now = 0;
  const started: string[] = [];
  const rows: Row[] = [];
  const releases: Array<() => void> = [];
  const pass: GardenPassSpawn = (name, _args, signal) => new Promise<GardenPassOutcome>((resolve) => {
    signal.admitted?.();
    started.push(name);
    if (share === undefined) return void releases.push(() => resolve(0));
    now += 1_000;
    signal.onCpu?.({ cpuMs: share * 1_000, descendantCpuMs: null });
    resolve(0);
  });
  const run = cpuShareGardenPassSpawn(pass, { load: () => LOADED, nowMs: () => now, stateDir, log: (step, extra) => rows.push({ step, ...extra }) });
  return { run, started, rows, release: () => releases.splice(0).forEach((end) => end()) };
}

async function until(done: () => boolean): Promise<void> {
  const end = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > end) assert.fail("the expected state never came");
    await delay(5);
  }
}

const saved = (stateDir: string): Record<string, number> => {
  try {
    return JSON.parse(readFileSync(join(stateDir, GARDEN_CPU_SHARES_FILE), "utf8")) as Record<string, number>;
  } catch (error) {
    void error; // Not written yet.
    return {};
  }
};

/** What starts at once when four gardens ask on a loaded host. */
async function startedTogether(lane: ReturnType<typeof daemon>): Promise<string[]> {
  const passes = (["ci-friction", "selector-shadow", "plan", "hot-file"] as const).map((name) => lane.run(name, [], { stopped: false }));
  await delay(20);
  const first = [...lane.started];
  while (lane.started.length < 4) { lane.release(); await delay(5); }
  lane.release();
  await Promise.all(passes);
  return first;
}

test("a restarted daemon charges each garden the CPU share the last one measured", async (t) => {
  const stateDir = stateDirectory(t);
  const before = daemon(stateDir, 0.05);
  for (const name of ["ci-friction", "selector-shadow", "plan", "hot-file"] as const) {
    await before.run(name, [], { stopped: false });
    // One save at a time, so none is still writing when the directory is removed.
    await until(() => saved(stateDir)[name] !== undefined);
  }
  assert.deepEqual(saved(stateDir), { "ci-friction": 0.05, "selector-shadow": 0.05, plan: 0.05, "hot-file": 0.05 });

  assert.deepEqual(await startedTogether(daemon(stateDir)), ["ci-friction", "selector-shadow", "plan", "hot-file"], "0.2 of a core runs at once");
  assert.deepEqual(before.rows, []);
});

test("a first boot charges every garden as unmeasured and reports nothing", async (t) => {
  const lane = daemon(stateDirectory(t));
  assert.deepEqual(await startedTogether(lane), ["ci-friction", "selector-shadow"]);
  assert.deepEqual(lane.rows, []);
});

test("shares that cannot be read are named in a row and charge every garden as unmeasured", async (t) => {
  const stateDir = stateDirectory(t);
  writeFileSync(join(stateDir, GARDEN_CPU_SHARES_FILE), "{ torn");
  const lane = daemon(stateDir);
  assert.deepEqual(await startedTogether(lane), ["ci-friction", "selector-shadow"]);
  assert.deepEqual(lane.rows.map((row) => [row.step, row.reason]), [["garden.telemetry_failed", "cpu-shares-unreadable"]]);
});

test("a saved entry that is no garden's share is left out", async (t) => {
  const stateDir = stateDirectory(t);
  writeFileSync(join(stateDir, GARDEN_CPU_SHARES_FILE), JSON.stringify({ "ci-friction": 0.05, "selector-shadow": -1, plan: "0.05", unknown: 0.05 }));
  // ci-friction at 0.05 and one unmeasured garden at 0.5 fill the core; the next unmeasured one waits.
  assert.deepEqual(await startedTogether(daemon(stateDir)), ["ci-friction", "selector-shadow"]);
});

test("a share that cannot be saved is named in a row and the lane keeps running", async (t) => {
  const stateDir = stateDirectory(t);
  mkdirSync(join(stateDir, GARDEN_CPU_SHARES_FILE, "taken"), { recursive: true });
  const lane = daemon(stateDir, 0.05);
  assert.equal(await lane.run("plan", [], { stopped: false }), 0);
  assert.equal(await lane.run("test", [], { stopped: false }), 0);
  await until(() => lane.rows.length === 3);
  assert.deepEqual(lane.rows.map((row) => row.reason), ["cpu-shares-unreadable", "cpu-shares-write-failed", "cpu-shares-write-failed"]);
});

test("the daemon's own garden spawn keeps its shares in the state directory", async (t) => {
  const stateDir = stateDirectory(t);
  const pass: GardenPassSpawn = async (_name, _args, signal) => {
    signal.admitted?.();
    await delay(20);
    signal.onCpu?.({ cpuMs: 1, descendantCpuMs: null });
    return 0;
  };
  const run = daemonGardenPassSpawn(() => {}, pass, undefined, stateDir);
  assert.equal(await run("plan", [], { stopped: false }), 0);
  await until(() => saved(stateDir).plan !== undefined);
  assert.ok(saved(stateDir).plan! > 0);
});
