import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { type MaintenanceSurvey, runRepositoryMaintenance } from "#src/lib/object-reaper.js";
import { type GitRepo, gitRepo } from "#test/helpers/git-repo.js";

const policy = { intervalMs: 86400000, probeIntervalMs: 60000, timeoutMs: 300000,
  backoffMs: 60000, maxBackoffMs: 3600000, maxFailures: 3, maxActiveLanes: 1 };
const BLOBS = 1200;

/** A store with young loose objects that nothing refers to and with packs, more of both than the limits here tolerate. Git
 *  gathers unreachable objects only in the gc that many packs call for; loose objects alone call for a smaller one. */
function storeWithYoungUnreachableObjects(kind: string): { store: GitRepo; ids: string[] } {
  const store = gitRepo({ kind });
  store.git("config", "gc.autoPackLimit", "2");
  store.git("config", "gc.autoDetach", "false");
  for (const n of [1, 2, 3]) {
    store.git("commit", "--allow-empty", "-m", `pack ${n}`);
    store.git("repack", "-d");
  }
  const dir = join(store.dir, "blobs");
  mkdirSync(dir);
  const paths = Array.from({ length: BLOBS }, (_, i) => join(dir, String(i)));
  paths.forEach((path, i) => writeFileSync(path, `unreachable ${i}\n`));
  const made = spawnSync("git", ["-C", store.dir, "hash-object", "-w", "--stdin-paths"], { input: paths.join("\n") + "\n", encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  rmSync(dir, { recursive: true });
  return { store, ids: made.stdout.trim().split("\n") };
}

/** Whether git's own automatic upkeep finds the store due from a worktree that was just cut. The suite's
 *  setup turns automatic gc off through the environment, so the limit is named on the command line, which wins. */
function tidiesWhenNew(store: GitRepo, name: string): boolean {
  const tree = store.addWorktree(join(store.dir, ".git", `rmd-test-${name}`), name);
  const run = spawnSync("git", ["-C", tree.dir, "-c", "gc.auto=1", "gc", "--auto"], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  assert.equal(run.status, 0, run.stderr);
  return /Auto packing the repository/.test(run.stderr);
}

const looseCount = (store: GitRepo): number => Number(/^count: (\d+)$/m.exec(store.git("count-objects", "-v"))![1]);

function missing(store: GitRepo, ids: string[]): number {
  const out = spawnSync("git", ["-C", store.dir, "cat-file", "--batch-check"], { input: ids.join("\n") + "\n", encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  return (out.stdout.match(/ missing$/gm) ?? []).length;
}

/** One upkeep pass at `now`; returns the rows it logged. */
async function pass(store: GitRepo, now: number, activeLanes: number, survey?: () => Promise<MaintenanceSurvey>) {
  const rows: Array<Record<string, unknown>> = [];
  await runRepositoryMaintenance(store.dir, join(store.dir, ".git", "rmd-test-state.json"), policy,
    (step, fields) => { rows.push({ step, ...fields }); },
    { clock: clockFromMillisFn(() => now), survey, context: () => ({ activeLanes, disk: "healthy" }) });
  return rows;
}

test("W1-T19167: after a deferred upkeep pass only the first new worktree tidies the store and no object is lost", async () => {
  const { store, ids } = storeWithYoungUnreachableObjects("cruft-on");
  const [row] = await pass(store, 1e12, 5);
  assert.equal(row!.step, "repository_maintenance.defer", "the load limit still holds the daily pass back");
  assert.equal(row!.cruft_packs, "enabled");
  assert.equal(store.git("config", "--local", "--get", "gc.cruftPacks"), "true");

  assert.equal(tidiesWhenNew(store, "first"), true);
  assert.equal(looseCount(store), 0);
  assert.equal(tidiesWhenNew(store, "second"), false);
  assert.equal(missing(store, ids), 0);

  const later = await pass(store, 1e12 + policy.probeIntervalMs, 0);
  assert.equal(later.at(-1)!.step, "repository_maintenance.complete");
  assert.equal(later.at(-1)!.cruft_packs, "true");
  assert.equal(missing(store, ids), 0, "the daily tasks keep every object of the pack");
  assert.equal(store.git("fsck", "--full", "--no-dangling"), "");
});

test("W1-T19167: a store's own gc.cruftPacks value is kept, and with it off every new worktree tidies again", async () => {
  const { store, ids } = storeWithYoungUnreachableObjects("cruft-off");
  store.git("config", "gc.cruftPacks", "false");
  const [row] = await pass(store, 1e12, 5);
  assert.equal(row!.cruft_packs, "false");
  assert.equal(store.git("config", "--local", "--get", "gc.cruftPacks"), "false");
  assert.equal(tidiesWhenNew(store, "first"), true);
  assert.equal(tidiesWhenNew(store, "second"), true);
  assert.equal(looseCount(store), BLOBS);
  assert.equal(missing(store, ids), 0);
});

test("W1-T19167: a held or broken git config is named on the row, the pass goes on and the next one tries again", async () => {
  const store = gitRepo({ kind: "cruft-held" });
  const survey = async (): Promise<MaintenanceSurvey> =>
    ({ readable: true, looseCount: 0, looseBytes: 0, gcLog: null, activeLanes: 5, disk: "healthy" });
  const lock = join(store.dir, ".git", "config.lock");
  writeFileSync(lock, "");
  const [held] = await pass(store, 1e12, 5, survey);
  assert.equal(held!.step, "repository_maintenance.defer");
  assert.match(String(held!.cruft_packs), /^not written: .*could not lock config file/);
  rmSync(lock);

  const config = join(store.dir, ".git", "config");
  const good = readFileSync(config, "utf8");
  writeFileSync(config, "[core\n");
  const [broken] = await pass(store, 1e12 + policy.probeIntervalMs, 5, survey);
  assert.equal(broken!.step, "repository_maintenance.defer");
  assert.match(String(broken!.cruft_packs), /^unreadable: .*bad config/);
  writeFileSync(config, good);

  const [fixed] = await pass(store, 1e12 + 2 * policy.probeIntervalMs, 5, survey);
  assert.equal(fixed!.cruft_packs, "enabled");
});

test("W1-T19167: an object a worktree uses again while it is in that pack outlives a gc that deletes the others", async () => {
  const { store, ids } = storeWithYoungUnreachableObjects("cruft-reuse");
  const [row] = await pass(store, 1e12, 5);
  assert.equal(row!.cruft_packs, "enabled", "the pack below comes from the pass, not from the default of the git that runs this");
  const tree = store.addWorktree(join(store.dir, ".git", "rmd-test-reuse"), "reuse");
  assert.equal(tidiesWhenNew(store, "first"), true);
  assert.equal(looseCount(store), 0);
  const [named, written, unused] = ids as [string, string, string];
  tree.git("update-index", "--add", "--cacheinfo", `100644,${named},named`);
  writeFileSync(join(tree.dir, "written"), "unreachable 1\n");
  tree.git("add", "written");
  tree.git("commit", "-m", "reuse");
  store.git("gc", "--quiet", "--prune=now");
  assert.equal(tree.git("cat-file", "-p", "HEAD:named"), "unreachable 0");
  assert.equal(tree.git("rev-parse", "HEAD:written"), written);
  assert.equal(missing(store, [named, written, unused]), 1);
  assert.equal(store.git("fsck", "--full", "--no-dangling"), "");
});
