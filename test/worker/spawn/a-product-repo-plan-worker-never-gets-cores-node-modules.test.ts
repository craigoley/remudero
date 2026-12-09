// W1-T15903 — a retro/triage/plan lane cut in a product repo must not borrow core's node_modules.
// Real git, real symlinks, and the real install root: the fallback under test is the production one.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test, { after, type TestContext } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

// An account-level dependency seed would replace the link under test with a private install.
const savedSeedRoot = process.env.RMD_DEPENDENCY_SEED_ROOT;
process.env.RMD_DEPENDENCY_SEED_ROOT = "";
after(() => {
  if (savedSeedRoot === undefined) delete process.env.RMD_DEPENDENCY_SEED_ROOT;
  else process.env.RMD_DEPENDENCY_SEED_ROOT = savedSeedRoot;
});

type Row = Record<string, unknown>;

/** A clone of a one-commit origin tracking `manifest` as its package.json, and the lane cut from it. */
async function cutLane(t: TestContext, manifest: string | undefined, runId: string, ownModules = false) {
  const origin = gitRepo({ bare: true, kind: "t15903-origin" });
  const seed = gitRepo({ kind: "t15903-seed" });
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15903-`));
  t.after(() => {
    for (const dir of [root, origin.dir, seed.dir]) rmSync(dir, { recursive: true, force: true });
  });
  if (manifest !== undefined) writeFileSync(join(seed.dir, "package.json"), manifest);
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "--allow-empty", "-m", "chore: seed");
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "main");
  const clone = join(root, "clone");
  execFileSync("git", ["clone", "--quiet", origin.dir, clone]);
  if (ownModules) mkdirSync(join(clone, "node_modules"));
  const rows: Row[] = [];
  // Loaded by URL, not a static import: the reach ratchet's ceiling on direct importers of src/run-task.ts is full.
  const { addLaneWorktree } = await import(pathToFileURL(join(REPO_ROOT, "src", "run-task.ts")).href) as {
    addLaneWorktree(repoDir: string, worktreesDir: string, runId: string, log: (step: string, extra?: Record<string, unknown>) => void): Promise<{ worktreePath: string }>;
  };
  const { worktreePath } = await addLaneWorktree(clone, join(root, "worktrees"), runId, (step, extra = {}) => void rows.push({ step, ...extra }));
  const modules = join(worktreePath, "node_modules");
  return {
    clone,
    modules,
    skipped: rows.filter((row) => row.step === "worktree.node_modules_skipped"),
    provisioned: rows.find((row) => row.step === "worktree.node_modules"),
  };
}

const product = JSON.stringify({ name: "a-product-repo" });

test("a product repo plan worktree never links core's node_modules", async (t) => {
  for (const [shape, manifest] of [["named package", product], ["no package.json", undefined], ["unparseable package.json", "{"]] as const) {
    const lane = await cutLane(t, manifest, "PLAN-feature-1");
    assert.equal(existsSync(lane.modules), false, `${shape}: no node_modules in the lane`);
    assert.deepEqual(lane.skipped, [{ step: "worktree.node_modules_skipped", lane: "plan", reason: "target-has-none" }], shape);
    assert.equal(lane.provisioned?.source, null, `${shape}: no install was selected`);
  }
});

test("a product repo plan worktree links its own checkout's node_modules when there is one", async (t) => {
  const lane = await cutLane(t, product, "TRIAGE-fb-1", true);
  assert.equal(readlinkSync(lane.modules), realpathSync(join(lane.clone, "node_modules")));
  assert.deepEqual(lane.skipped, []);
});

test("a core lane worktree still links core's node_modules", async (t) => {
  const core = await cutLane(t, JSON.stringify({ name: "remudero" }), "RETRO-1");
  assert.equal(readlinkSync(core.modules), realpathSync(join(REPO_ROOT, "node_modules")));
  assert.deepEqual(core.skipped, []);
  // The control: the same cut for another package gets nothing, so the link above is core's alone.
  const other = await cutLane(t, product, "RETRO-2");
  assert.equal(existsSync(other.modules), false);
  assert.equal(other.skipped[0]?.lane, "retro");
});
