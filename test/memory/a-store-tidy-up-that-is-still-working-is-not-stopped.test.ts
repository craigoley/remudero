import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { maintenanceArgs, processGroupCpu, runMaintenanceGit, runRepositoryMaintenance, type MaintenanceExtension } from "#src/lib/object-reaper.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const LIMIT_MS = 150;

/** A repository whose `git` on PATH is the given shell script. */
function scripted(t: TestContext, body: string): string {
  const store = gitRepo({ scope: t, kind: "maintenance-progress" });
  const bin = join(store.dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, "git"), 0o755);
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  t.after(() => { process.env.PATH = previous; });
  return store.dir;
}

function gc(repo: string, extend: MaintenanceExtension) {
  return runMaintenanceGit(repo, maintenanceArgs("gc"), LIMIT_MS, extend);
}

test("a store tidy-up still using CPU at its time limit goes on and finishes", async (t) => {
  const repo = scripted(t, "sleep 1; echo tidied");
  let reads = 0;
  const result = await gc(repo, { maxMs: 60_000, cpu: () => ++reads });
  assert.deepEqual(result, { ok: true, stdout: "tidied\n" });
  assert.ok(reads >= 2, `the limit passed ${reads} time(s)`);
});

test("a store tidy-up that stops using CPU is stopped with everything it started", async (t) => {
  const repo = scripted(t, "(sleep 2; touch \"$2/survived\") &\nwait");
  for (const cpu of [() => 7, () => undefined]) {
    const result = await gc(repo, { maxMs: 60_000, cpu });
    assert.equal(!result.ok && result.timedOut, true);
  }
  await new Promise((resolve) => setTimeout(resolve, 2300));
  assert.equal(existsSync(join(repo, "survived")), false);
});

test("a store tidy-up that never ends is stopped at the longest time it may take", async (t) => {
  const repo = scripted(t, "exec sleep 30");
  let reads = 0;
  const result = await gc(repo, { maxMs: 4 * LIMIT_MS, cpu: () => ++reads });
  assert.equal(!result.ok && result.timedOut, true);
  assert.ok(reads >= 1 && reads <= 3, `${reads} extension(s) inside four limits`);
});

test("the CPU of a tidy-up is that of its own process group, ended children included", (t) => {
  const proc = join(gitRepo({ scope: t, kind: "maintenance-proc" }).dir, "proc");
  const stat = (pid: number, pgid: number, times: string) => {
    mkdirSync(join(proc, String(pid)), { recursive: true });
    writeFileSync(join(proc, String(pid), "stat"), `${pid} (git (x) y) S 1 ${pgid} 0 0 -1 0 0 0 0 0 ${times} 20 0 1 0 900 0 0\n`);
  };
  stat(50, 50, "1 2 30 40");
  stat(51, 50, "5 5 0 0");
  stat(60, 60, "900 900 0 0");
  mkdirSync(join(proc, "52")); // ended while it was read
  mkdirSync(join(proc, "self"));
  assert.equal(processGroupCpu(50, proc), 83);
  assert.equal(processGroupCpu(99, proc), undefined);
  assert.equal(processGroupCpu(50, join(proc, "absent")), undefined);
});

test("a tidy-up that works past its limit is seen working by the real CPU reading", { skip: process.platform !== "linux" && "needs /proc" }, async (t) => {
  const repo = scripted(t, "end=$(($(date +%s) + 2)); while [ \"$(date +%s)\" -lt \"$end\" ]; do :; done; echo tidied");
  assert.deepEqual(await gc(repo, { maxMs: 60_000 }), { ok: true, stdout: "tidied\n" });
});

test("the daemon lets a store tidy-up work for up to its own interval", async (t) => {
  const repo = gitRepo({ scope: t, kind: "maintenance-bound" }).dir;
  const policy = { intervalMs: 86_400_000, probeIntervalMs: 60_000, timeoutMs: 300_000, backoffMs: 60_000, maxBackoffMs: 3_600_000, maxFailures: 3, maxActiveLanes: 1 };
  const calls: unknown[] = [];
  await runRepositoryMaintenance(repo, join(repo, "maintenance.json"), policy, () => {}, {
    clock: fixedClock(100), context: () => ({ activeLanes: 0, disk: "healthy" }),
    run: async (_repo, _args, timeoutMs, extend) => { calls.push([timeoutMs, extend]); return { ok: true, stdout: "" }; },
  });
  assert.deepEqual(calls, [[policy.timeoutMs, { maxMs: policy.intervalMs }]]);
});
