import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runBuildScriptInChild, type StoreLog } from "#src/lib/child-entry-store.js";
import { compiledSourceStoreRoot, fillFromStoredEngine } from "#src/lib/compiled-source-store.js";
import { ENGINE_RECORD, pruneEngineTrees } from "#src/lib/engine-tree.js";
import { acquireInflightLock, inflightLockPath } from "#src/lib/inflight-lock.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function fixture(t: TestContext, source: string) {
  const { dir: root } = ownedFixtureDir(t, "t19613");
  const state = join(root, "state");
  const engines = join(state, "engines");
  const hash = "a".repeat(64);
  const engine = join(engines, hash);
  const modules = realpathSync(join(REPO_ROOT, "node_modules"));
  mkdirSync(join(engine, "scripts"), { recursive: true });
  mkdirSync(join(engine, "src", "lib"), { recursive: true });
  symlinkSync(modules, join(engine, "node_modules"));
  writeFileSync(join(engine, "package.json"), '{"type":"module"}');
  copyFileSync(join(REPO_ROOT, "tsconfig.json"), join(engine, "tsconfig.json"));
  for (const name of ["fill-compiled-sources.mjs", "compiled-source-preload.cjs"]) {
    copyFileSync(join(REPO_ROOT, "scripts", name), join(engine, "scripts", name));
  }
  writeFileSync(join(engine, "src", "lib", "clock.ts"), "export const now = (): number => Date.now();");
  writeFileSync(join(engine, "src", "fixture.ts"), source);
  const newer = "b".repeat(64);
  mkdirSync(join(engines, newer));
  for (const [sourceHash, builtAt] of [[hash, 1], [newer, 2]] as const) {
    writeFileSync(join(engines, sourceHash, ENGINE_RECORD), JSON.stringify({
      sourceHash, builtAt, sha: sourceHash.slice(0, 40),
    }));
  }
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const log: StoreLog = (step, extra) => { rows.push({ step, extra }); };
  const stored = { kind: "present", hash } as const;
  const prune = () => pruneEngineTrees(state, { repoDir: root, git: async () => "" });

  // The real filler runs scripts from this disposable fixture.
  const coverage = process.env.NODE_V8_COVERAGE;
  process.env.NODE_V8_COVERAGE = "";
  t.after(() => { process.env.NODE_V8_COVERAGE = coverage ?? ""; });
  return { root, engine, engines, hash, log, rows, stored, prune };
}

test("W1-T19613: compiled_sources.fill_failed no longer recurs", async (t) => {
  const f = fixture(t, "export const answer: number = 42;");
  let removed: string[] | undefined;
  await fillFromStoredEngine(f.root, f.stored, f.log, async (script, args, cwd) => {
    removed = await f.prune();
    return runBuildScriptInChild(script, args, cwd);
  });
  assert.deepEqual(f.rows.map(({ step }) => step), ["compiled_sources.filled"]);
  assert.deepEqual(removed, [], "the fill pins the older engine while its child needs it");
  assert.equal(existsSync(join(compiledSourceStoreRoot(f.root), "preload.cjs")), true);
  assert.deepEqual(await f.prune(), [f.hash], "retention can remove the engine once the fill is done");
});

test("W1-T19613: the symptom is still recorded when its failure occurs", async (t) => {
  const f = fixture(t, "export const invalid = ;");
  const pinPath = inflightLockPath(f.engines, `${f.hash}.pin`);
  const pinnedWhileRecording: boolean[] = [];
  const log: StoreLog = (step, extra) => {
    pinnedWhileRecording.push(existsSync(pinPath));
    f.log(step, extra);
  };
  for (let i = 0; i < 2; i++) await fillFromStoredEngine(f.root, f.stored, log);
  assert.deepEqual(f.rows.map(({ step }) => step), ["compiled_sources.fill_failed", "compiled_sources.fill_failed"]);
  assert.deepEqual(pinnedWhileRecording, [true, true]);
  for (const { extra } of f.rows) {
    assert.equal(extra?.engine, f.engine);
    assert.ok(typeof extra?.reason === "string" && extra.reason.length > 0);
  }
  assert.equal(existsSync(join(compiledSourceStoreRoot(f.root), "preload.cjs")), false);
  assert.deepEqual(await f.prune(), [f.hash], "a failed fill releases the pin too");
});

test("a fill leaves an engine whose lifecycle pin is already held to its current owner", async (t) => {
  const f = fixture(t, "export const answer: number = 42;");
  const pin = acquireInflightLock(f.engines, `${f.hash}.pin`, { run_id: "advance" });
  try {
    await fillFromStoredEngine(f.root, f.stored, f.log, async () => assert.fail("engine is being updated"));
    assert.deepEqual(f.rows, []);
  } finally {
    pin.release();
  }
  await fillFromStoredEngine(f.root, f.stored, f.log);
  assert.deepEqual(f.rows.map(({ step }) => step), ["compiled_sources.filled"]);
});

test("a filesystem error while taking the engine pin is recorded", async (t) => {
  const { dir: root } = ownedFixtureDir(t, "t19613-pin-error");
  mkdirSync(join(root, "state"));
  writeFileSync(join(root, "state", "engines"), "");
  const hash = "a".repeat(64);
  let failure: Record<string, unknown> | undefined;
  await fillFromStoredEngine(root, { kind: "present", hash }, (step, extra) => {
    assert.equal(step, "compiled_sources.fill_failed");
    failure = extra;
  });
  assert.equal(failure?.engine, join(root, "state", "engines", hash));
  assert.match(String(failure?.reason), /EEXIST|ENOTDIR/);
});
