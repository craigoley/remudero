// A build, repair or review in its own process grew to hundreds of megabytes and then forked every git command itself, and a fork
// copies its parent's page tables while the process waits. It now starts a small helper first, as the daemon does. Each test runs
// the real entry with a real helper; the started program names its parent, so the answer says which process forked it.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { RUN_CHILD_SCHEMA, runDir, writeSpec, type RunChildProbe } from "#src/lib/run-child-contract.js";
import type { RunResult } from "#src/lib/run-result.js";
import { execFileRouted, installedSpawnHelper } from "#src/lib/spawn-helper.js";
import { runChildMain } from "#src/run-child-main.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const RESULT: RunResult = { taskId: "W1-T1", runId: "run-helper", merged: false, costUsd: 0, verdict: "no_pr" };
const probe: RunChildProbe = { process: () => ({ state: "alive", start: "proc:1" }), generation: () => ({ containerId: "c", initStart: "i" }) };

/** The process that forked a program started now. */
const parentOfAStart = async (): Promise<number> =>
  Number((await execFileRouted("sh", ["-c", "echo $PPID"], { encoding: "utf8", timeout: 20_000 })).stdout.trim());

/** Runs one build through the entry; what it wrote to stderr, and what `during` saw while the build ran. */
async function runBuild<T>(t: TestContext, env: NodeJS.ProcessEnv, during: () => Promise<T>): Promise<{ saw: T; stderr: string }> {
  const dir = runDir(ownedFixtureDir(t, "run-child-helper").dir, "run-helper");
  mkdirSync(dir, { recursive: true });
  writeSpec(dir, { schema: RUN_CHILD_SCHEMA, taskId: "W1-T1", runId: "run-helper", instance: "core",
    engine: { sourceHash: "d".repeat(64), sha: "c".repeat(40) }, planSnapshotPath: "unread", reservationId: "reservation-1", options: { skipGitSync: true } });
  const errors: string[] = [];
  const seen: T[] = [];
  const code = await runChildMain(["--run-dir", dir], { signals: { on: () => {}, off: () => {} }, probe, env, stderr: (text) => { errors.push(text); },
    loadRunPath: async () => ({}), runTask: async () => { seen.push(await during()); return RESULT; } });
  assert.equal(code, 0, errors.join(""));
  return { saw: seen[0]!, stderr: errors.join("") };
}

test("a build's own process starts its programs through a helper, which ends with the build", async (t) => {
  const { saw } = await runBuild(t, {}, async () => ({ helper: installedSpawnHelper()?.pid, parent: await parentOfAStart() }));
  assert.ok(saw.helper !== undefined && saw.helper !== process.pid);
  assert.equal(saw.parent, saw.helper, "the helper forked the program");
  assert.equal(installedSpawnHelper(), undefined);
  assert.equal(await parentOfAStart(), process.pid, "after the build a program starts directly again");
});

test("the daemon's helper switch also keeps a build's program starts direct", async (t) => {
  const { saw, stderr } = await runBuild(t, { RMD_SPAWN_HELPER: "off" }, parentOfAStart);
  assert.equal(saw, process.pid);
  assert.doesNotMatch(stderr, /spawn helper/);
});

test("a build whose helper cannot start names it on stderr and starts its programs itself", async (t) => {
  const execPath = process.execPath;
  t.after(() => { process.execPath = execPath; });
  // The first is a program that does not exist; the second is a path that the start itself refuses.
  for (const [path, reason] of [["/nonexistent/node", /helper_error: spawn \S+ ENOENT/], ["not\0a path", /ERR_INVALID_ARG_VALUE/]] as const) {
    process.execPath = path;
    const { saw, stderr } = await runBuild(t, {}, parentOfAStart);
    assert.equal(saw, process.pid);
    assert.match(stderr, /programs start directly, without the spawn helper/);
    assert.match(stderr, reason);
  }
});
