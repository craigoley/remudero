// W1-T15903 — a retro/triage/plan lane cut in a product repo must not borrow core's node_modules.
// Real git, real symlinks, and the real install root: the fallback under test is the production one.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import test, { after, type TestContext } from "node:test";
import { FIXTURE_CONFIG_PATH_SEGMENTS } from "#src/lib/config.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { addLaneWorktree, materializePlanRoundWorktree, materializePlanRoundWorktreeAsync, prepareWorktreeToolchainAsync } from "#test/helpers/run-task-test.js";

// An account-level dependency seed would replace the link under test with a private install.
const savedSeedRoot = process.env.RMD_DEPENDENCY_SEED_ROOT;
process.env.RMD_DEPENDENCY_SEED_ROOT = "";
after(() => {
  if (savedSeedRoot === undefined) delete process.env.RMD_DEPENDENCY_SEED_ROOT;
  else process.env.RMD_DEPENDENCY_SEED_ROOT = savedSeedRoot;
});

type Row = Record<string, unknown>;

function fixture(t: TestContext, manifest: string | undefined, ownModules: boolean) {
  const { dir: root } = ownedFixtureDir(t, "plan-toolchain");
  const { clone } = originWithClone(join(root, "clone"), {
    scope: t,
    seed: manifest === undefined ? {} : { "package.json": manifest },
  });
  if (ownModules) mkdirSync(join(clone.dir, "node_modules"));
  return { root, clone };
}

async function cutLane(t: TestContext, manifest: string | undefined, runId: string, ownModules = false) {
  const { root, clone } = fixture(t, manifest, ownModules);
  const rows: Row[] = [];
  const { worktreePath } = await addLaneWorktree(clone.dir, join(root, "worktrees"), runId, (step, extra = {}) => void rows.push({ step, ...extra }));
  const modules = join(worktreePath, "node_modules");
  return {
    clone: clone.dir,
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

test("a product repo plan round without its own node_modules is refused, not linked", async (t) => {
  const { root, clone } = fixture(t, product, false);
  const config = { root, claudeBin: "/bin/true" };
  // The old cross-package fallback logs its failed provisioning attempt. Keep that write in the fixture.
  const configFile = join(root, ...FIXTURE_CONFIG_PATH_SEGMENTS);
  mkdirSync(dirname(configFile), { recursive: true });
  writeFileSync(configFile, JSON.stringify(config));
  const home = t.mock.method(os, "homedir", () => root);
  syncBuiltinESMExports();
  t.after(() => {
    home.mock.restore();
    syncBuiltinESMExports();
  });

  const probe = clone.addWorktree(join(root, "probe"), "probe");
  assert.equal(await prepareWorktreeToolchainAsync(clone.dir, probe.dir), false);
  assert.equal(lstatSync(join(probe.dir, "node_modules"), { throwIfNoEntry: false }), undefined);

  for (const materialize of [materializePlanRoundWorktree, materializePlanRoundWorktreeAsync]) {
    const cut = clone.addWorktree(join(root, materialize.name), materialize.name);
    const result = await materialize(config, clone.dir, 1, cut.git("rev-parse", "HEAD"), {
      materialize: () => ({ worktreePath: cut.dir }),
    });
    assert.equal(result.worktreePath, undefined);
    assert.equal(result.failure?.message, "plan round toolchain unavailable");
    assert.equal(existsSync(cut.dir), false);
  }
});

async function assertRoundLinks(t: TestContext, manifest: string, ownModules: boolean) {
  const { root, clone } = fixture(t, manifest, ownModules);
  const expected = realpathSync(join(ownModules ? clone.dir : REPO_ROOT, "node_modules"));
  for (const materialize of [materializePlanRoundWorktree, materializePlanRoundWorktreeAsync]) {
    const cut = clone.addWorktree(join(root, materialize.name), materialize.name);
    const result = await materialize({ root, claudeBin: "/bin/true" }, clone.dir, 1, cut.git("rev-parse", "HEAD"), {
      materialize: () => ({ worktreePath: cut.dir }),
    });
    assert.equal(result.worktreePath, cut.dir, result.failure?.message);
    assert.equal(readlinkSync(join(cut.dir, "node_modules")), expected);
  }
}

test("a product repo plan round links its own checkout's node_modules when there is one", async (t) => {
  await assertRoundLinks(t, product, true);
});

test("a core plan round still links the install root's node_modules", async (t) => {
  await assertRoundLinks(t, JSON.stringify({ name: "remudero" }), false);
});
