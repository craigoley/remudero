// test/worker/only-the-run-child-itself-runs-with-its-allocator-setting.test.ts — W1-T18940.
//
// MEASURED offline 2026-12-25 (Node 24.24.0, core's plan): a waiting build's process kept 91 to 99 MiB of C heap, and 41 to 46 with
// blocks from 64 KiB on mapped on their own. The setting must reach that process and nothing it starts. These tests drive the real
// spawnRunChild through its spawn seam and the real runChildMain, which starts a real program.
import assert from "node:assert/strict";
import { execFile, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import type { LearnedReservation } from "#src/lib/host-memory-learning.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { RUN_CHILD_SCHEMA, runDir, writeSpec, type RunChildProbe } from "#src/lib/run-child-contract.js";
import { spawnRunChild } from "#src/lib/run-child.js";
import { runChildMain } from "#src/run-child-main.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const HOST = "glibc.malloc.arena_max=2:glibc.malloc.trim_threshold=131072";
const SETTING = "glibc.malloc.mmap_threshold=65536";
const probe: RunChildProbe = { process: () => ({ state: "alive", start: "proc:1" }), generation: () => ({ containerId: "c", initStart: "i" }) };

/** The environment the real launcher hands a run child when it runs with `own` itself. */
async function handedOver(t: TestContext, own: string | undefined): Promise<NodeJS.ProcessEnv> {
  const root = ownedFixtureDir(t, "child-allocator-launch").dir;
  const state = join(root, "state"), sourceHash = "a".repeat(64), sha = "b".repeat(40), engine = join(state, "engines", sourceHash);
  mkdirSync(engine, { recursive: true });
  writeFileSync(join(engine, "engine.json"), JSON.stringify({ sha, sourceHash, builtAt: Date.now() }));
  const env = own === undefined ? { MARK: "kept" } : { MARK: "kept", GLIBC_TUNABLES: own };
  const before = { ...env };
  const started: NodeJS.ProcessEnv[] = [];
  const launch = await spawnRunChild({
    taskId: "T-1", stateRoot: state, repoDir: root, root, options: { skipGitSync: false, handOffAtPrOpen: true, pairedTrialHost: "daemon" },
    plan: async () => ({ plan: { tasks: [{ id: "T-1", title: "t", repo: "remudero", depends_on: [], type: "implement", verify: "auto", status: "queued" }] } }),
    log: () => {},
  } as never, {
    mainSha: async () => sha, engine: { isCurrent: () => true }, watch: false, pollMs: 60_000, env, workerAdmissionHold: () => undefined,
    reserve: async () => ({ id: "r", workerClass: "implement", estimateMib: 1, estimateSource: "default", bindRoot: () => {}, releaseOccupancy: () => {} }) as unknown as LearnedReservation,
    outOfMemory: { platform: "linux", noted: new Set<string>(), read: () => "0", write: () => {} },
    priority: { setPriority: () => {}, ionice: "/usr/bin/ionice", runIonice: async () => {}, noted: new Set<string>() },
    launch: () => ({ argv: ["/engine/run-child.mjs"], cwd: engine, engineRoot: engine, kind: "bundle", reason: "test" }),
    spawn: (_command: string, _args: readonly string[], options: { env: NodeJS.ProcessEnv }) => {
      started.push(options.env);
      return Object.assign(new EventEmitter(), { pid: 424_242, unref: () => {} }) as unknown as ChildProcess;
    },
  } as never);
  assert.ok(launch.started, JSON.stringify(launch));
  launch.settled.catch(() => {}); // the fake child never settles; only its start is read here
  launch.detach?.();
  assert.equal(started.length, 1);
  assert.equal(started[0]?.MARK, "kept");
  assert.deepEqual(env, before, "the launcher's own environment is unchanged");
  return started[0]!;
}

/** The tuning, and any name of ours, that a program started by the real run child sees when the child runs in `handed`. */
async function inherited(t: TestContext, handed: NodeJS.ProcessEnv): Promise<{ tunables: string | null; ours: string[] }> {
  const root = ownedFixtureDir(t, "child-allocator-inherit").dir;
  const runId = "run-allocator", dir = runDir(join(root, "state"), runId);
  mkdirSync(dir, { recursive: true });
  writeSpec(dir, { schema: RUN_CHILD_SCHEMA, taskId: "T-1", runId, instance: "i", engine: { sourceHash: "a".repeat(64), sha: "b".repeat(40) },
    planSnapshotPath: join(root, "none.json"), reservationId: "r", options: { allowStale: false } } as Parameters<typeof writeSpec>[1]);
  const names = Object.keys(handed).filter((name) => /TUNABLES/.test(name));
  const before = new Map(["GLIBC_TUNABLES", ...names].map((name) => [name, process.env[name]]));
  const restore = (): void => {
    for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  };
  t.after(restore);
  delete process.env.GLIBC_TUNABLES;
  for (const name of names) process.env[name] = handed[name];
  let seen: { tunables: string | null; ours: string[] } | undefined;
  await withLiveWritesAllowed(() => runChildMain(["--run-dir", dir, "--probe"], {
    probe, env: {}, stderr: () => {},
    loadRunPath: async () => {
      const print = "JSON.stringify({ tunables: process.env.GLIBC_TUNABLES ?? null, ours: Object.keys(process.env).filter((name) => /^RMD_.*TUNABLES/.test(name)) })";
      seen = JSON.parse((await promisify(execFile)(process.execPath, ["-p", print])).stdout);
      return {};
    },
  }));
  restore();
  assert.ok(seen !== undefined, "the child started a program");
  return seen;
}

test("W1-T18940: a run child is started with the setting beside the ones the host already has", async (t) => {
  assert.equal((await handedOver(t, HOST)).GLIBC_TUNABLES, `${HOST}:${SETTING}`);
  assert.equal((await handedOver(t, undefined)).GLIBC_TUNABLES, undefined, "a launcher without any tuning adds none");
});

test("W1-T18940: a limit the operator already set is left as it is", async (t) => {
  // The second is the very limit this task sets: it is the operator's, so it stays for everything the child starts.
  for (const own of [`${HOST}:glibc.malloc.mmap_threshold=262144`, `${HOST}:${SETTING}`, SETTING]) {
    const handed = await handedOver(t, own);
    assert.equal(handed.GLIBC_TUNABLES, own);
    assert.deepEqual(await inherited(t, handed), { tunables: own, ours: [] });
  }
});

test("W1-T18940: nothing the run child starts inherits the setting, and the host's own settings stay", async (t) => {
  assert.deepEqual(await inherited(t, await handedOver(t, HOST)), { tunables: HOST, ours: [] });
  assert.deepEqual(await inherited(t, await handedOver(t, undefined)), { tunables: null, ours: [] });
});
