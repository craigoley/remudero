// 2026-12-30: runs started together each cut the engine for the daemon's new code, each in a process of its own. Nothing kept
// them apart after the first look, so the later one deleted the engine the first had just published, moved its own tree inside
// it, or failed on `git worktree move`. Every build here runs real git; `ensureEngineTree` joins calls by the state root's
// spelling, so a second spelling of the same folder stands for the second process.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { ENGINE_RECORD, enginePath, enginesRoot, ensureEngineTree, hardenedEngineGit, pinEngineForRun, type EngineBuildOptions, type EngineGit } from "#src/lib/engine-tree.js";
import { acquireInflightLock } from "#src/lib/inflight-lock.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const HASH = "a".repeat(64);

function world(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "engine-race");
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "engine-race" });
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, "src", "entry.ts"), "export {};\n");
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "one");
  const install = join(dir, "install");
  mkdirSync(install);
  const state = join(dir, "state");
  const final = enginePath(state, HASH);
  const sha = repo.git("rev-parse", "HEAD").trim();
  const rows: Array<{ step: string; pin?: unknown }> = [];
  const build = (stateRoot: string, over: Partial<EngineBuildOptions> = {}) => ensureEngineTree(stateRoot, sha, HASH, {
    repoDir: repo.dir, storeRoot: join(dir, "store"), worktreeRoots: [], resolveModulesSource: () => install,
    linkNodeModules: () => "linked", materialize: () => ({ outcome: "hit", hash: HASH }) as never,
    log: (step) => void rows.push({ step }), ...over,
  });
  return {
    state, other: `${state}/`, final, sha, build, rows,
    /** A published engine that no launch may use, because its packages are not a link. A build replaces it. */
    plantBroken: () => {
      mkdirSync(join(final, "node_modules"), { recursive: true });
      writeFileSync(join(final, ENGINE_RECORD), JSON.stringify({ sha, sourceHash: HASH, builtAt: 1 }));
    },
    record: () => readFileSync(join(final, ENGINE_RECORD), "utf8"),
    /** The engines git knows, and what is left under the engines folder or inside the engine. */
    trees: () => repo.git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length - 1,
    leftovers: () => [...readdirSync(enginesRoot(state)), ...readdirSync(final)].filter((name) => name.startsWith(".build-") || name.endsWith(".lock")),
  };
}

test("an engine another process published during a build is kept, not deleted and cut again", async (t) => {
  const w = world(t);
  let first = "";
  // The other process publishes after this one has looked for an engine and cut its own tree.
  const git: EngineGit = async (dir, args) => {
    const out = await hardenedEngineGit(dir, args);
    if (args[1] === "add") {
      assert.equal((await w.build(w.other)).kind, "built");
      writeFileSync(join(w.final, "in-use"), "a run started from this engine\n");
      first = w.record();
    }
    return out;
  };
  assert.deepEqual(await w.build(w.state, { git }), { kind: "present", root: w.final });
  assert.notEqual(first, "", "positive control: the other build did publish");
  assert.equal(w.record(), first);
  assert.ok(existsSync(join(w.final, "in-use")));
  assert.equal(w.trees(), 1);
  assert.deepEqual(w.leftovers(), []);
  assert.deepEqual(w.rows.map(({ step }) => step), ["engine.built"], "the second build is no failure");
});

test("a build waits while another process moves the same engine into place", async (t) => {
  const w = world(t);
  let atMove!: () => void, move!: () => void;
  const reachedMove = new Promise<void>((resolve) => { atMove = resolve; });
  const mayMove = new Promise<void>((resolve) => { move = resolve; });
  const slow: EngineGit = async (dir, args) => {
    if (args[1] === "move") { atMove(); await mayMove; }
    return hardenedEngineGit(dir, args);
  };
  const first = w.build(w.state, { git: slow });
  await reachedMove;
  let waited = 0;
  const second = w.build(w.other, { pinWait: { sleep: async () => { if (++waited === 2) move(); await new Promise((r) => setTimeout(r, 5)); } } });
  // Without the wait the second build publishes first, and the first one then moves its tree inside that engine.
  void second.then(() => move());
  assert.equal((await first).kind, "built");
  assert.deepEqual(await second, { kind: "present", root: w.final });
  assert.ok(waited >= 2);
  assert.equal(w.trees(), 1);
  assert.deepEqual(w.leftovers(), []);
});

test("a broken engine that another process replaced meanwhile is kept", async (t) => {
  const w = world(t);
  w.plantBroken();
  const other = acquireInflightLock(enginesRoot(w.state), `${HASH}.pin`, { run_id: "another-build" });
  const replacement = JSON.stringify({ sha: w.sha, sourceHash: HASH, builtAt: 2 });
  const result = await w.build(w.state, { pinWait: { sleep: async () => {
    rmSync(join(w.final, "node_modules"), { recursive: true });
    writeFileSync(join(w.final, ENGINE_RECORD), replacement);
    other.release();
  } } });
  assert.deepEqual(result, { kind: "present", root: w.final });
  assert.equal(w.record(), replacement);
});

test("a build gives up on an engine whose pin stays busy and leaves nothing behind", async (t) => {
  const w = world(t);
  mkdirSync(enginesRoot(w.state), { recursive: true });
  const other = acquireInflightLock(enginesRoot(w.state), `${HASH}.pin`, { run_id: "a-held-run" });
  const busy = await w.build(w.state, { pinWait: { waitMs: 0 } });
  assert.match(busy.kind === "failed" ? busy.reason : busy.kind, /pin busy: .*a-held-run/);
  assert.deepEqual(readdirSync(enginesRoot(w.state)).filter((name) => name.startsWith(".build-")), []);
  // The same for an engine it would replace.
  w.plantBroken();
  const held = await w.build(w.state, { pinWait: { waitMs: 0 } });
  assert.match(held.kind === "failed" ? held.reason : held.kind, /pin busy/);
  other.release();
  assert.equal((await w.build(w.state)).kind, "built", "the next build replaces it");
  assert.deepEqual(await pinEngineForRun(w.state, HASH, "run-1", () => {}), { sourceHash: HASH, sha: w.sha });
});
