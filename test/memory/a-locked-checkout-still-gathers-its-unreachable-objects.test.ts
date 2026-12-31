import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { runRepositoryMaintenance } from "#src/lib/object-reaper.js";
import { type GitRepo, gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const policy = { intervalMs: 86400000, probeIntervalMs: 60000, timeoutMs: 300000,
  backoffMs: 60000, maxBackoffMs: 3600000, maxFailures: 3, maxActiveLanes: 1 };

/** Runs the image's own line that sets git's system file, with that file in the test's folder, and leaves it in force. */
function applyImageSetting(t: TestContext, store: GitRepo): void {
  const steps = readFileSync(join(REPO_ROOT, "deploy/Dockerfile"), "utf8").split("\n");
  const at = steps.findIndex((line) => /^RUN git config --system gc\.cruftPacks true( |$)/.test(line));
  assert.notEqual(at, -1, "the image sets gc.cruftPacks for every checkout");
  assert.ok(at < steps.indexOf("USER node"), "git's system file belongs to root, so the line comes before the runtime user");
  const old = { system: process.env.GIT_CONFIG_SYSTEM, off: process.env.GIT_CONFIG_NOSYSTEM };
  t.after(() => {
    if (old.system === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = old.system;
    if (old.off === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = old.off;
  });
  process.env.GIT_CONFIG_SYSTEM = join(store.dir, ".git", "rmd-test-system-config");
  delete process.env.GIT_CONFIG_NOSYSTEM;
  const run = spawnSync("sh", ["-c", steps[at]!.slice("RUN ".length)], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
}

/** The empty, read-only file that a stopped sandbox leaves where it had covered the lock's path. */
function leaveConfigLock(store: GitRepo): string {
  const lock = join(store.dir, ".git", "config.lock");
  writeFileSync(lock, "", { mode: 0o444 });
  return lock;
}

/** Git as the fleet starts it, with this process's environment; the fixture's own git ignores the system file. */
function fleetGit(store: GitRepo, args: string[], input = ""): string {
  const run = spawnSync("git", ["-C", store.dir, ...args], { input, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

async function upkeepRow(store: GitRepo): Promise<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  await runRepositoryMaintenance(store.dir, join(store.dir, ".git", "rmd-test-state.json"), policy,
    (step, fields) => { rows.push({ step, ...fields }); },
    { clock: clockFromMillisFn(() => 1e12), context: () => ({ activeLanes: 5, disk: "healthy" }) });
  return rows[0]!;
}

test("W1-T20305: with the image's setting a checkout whose config is locked gathers its unreachable objects and loses none", async (t) => {
  const store = gitRepo({ kind: "cruft-system" });
  store.git("commit", "--allow-empty", "-m", "kept");
  const id = fleetGit(store, ["hash-object", "-w", "--stdin"], "unreachable\n");
  const lock = leaveConfigLock(store);
  assert.match(String((await upkeepRow(store)).cruft_packs), /^not written: .*could not lock config file/, "without it the store stays unset");

  applyImageSetting(t, store);
  assert.equal(fleetGit(store, ["config", "--get", "gc.cruftPacks"]), "true");
  fleetGit(store, ["gc", "--quiet"]);
  assert.match(store.git("count-objects", "-v"), /^count: 0$/m);
  assert.equal(store.git("cat-file", "-p", id), "unreachable");
  assert.ok(existsSync(lock), "nothing removed the lock");
});

test("W1-T20305: the upkeep pass reads the image's setting and no longer tries to write a locked config", async (t) => {
  const store = gitRepo({ kind: "cruft-system-row" });
  leaveConfigLock(store);
  applyImageSetting(t, store);
  const row = await upkeepRow(store);
  assert.equal(row.step, "repository_maintenance.defer");
  assert.equal(row.cruft_packs, "true");
});

test("W1-T20305: a store's own gc.cruftPacks value still wins over the image's", (t) => {
  const store = gitRepo({ kind: "cruft-system-own" });
  store.git("config", "gc.cruftPacks", "false");
  applyImageSetting(t, store);
  assert.equal(fleetGit(store, ["config", "--get", "gc.cruftPacks"]), "false");
});
