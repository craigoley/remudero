/**
 * W1-T18553: `rmd approve`, `rmd reframe` and a fresh-tree review start from the prebuilt entry, and wait for a missing
 * build of it. Before, a commit the store held no build of was compiled from source by every child that started in the
 * meantime, 0.5 GiB more each for the child's whole life. The tests start the real bin/rmd in a small tree with the real
 * build script; only GitHub, git and the verb itself are replaced.
 */
// @census-reads: bin/rmd scripts/build-child-entries.mjs — copied into executable fixture trees.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  awaitMainEntryFromStore, buildIntoStore, runBuildScriptInChild, type BuildIntoStoreOptions, type RunBuildScript, type StoreBuildResult,
} from "#src/lib/child-entry-store.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { buildFreshTreeReviewRunner, fleetRatifyGateway, spawnRmdReviewForFreshTree } from "#test/helpers/run-task-test.js";

const build = createRequire(import.meta.url)("#scripts/build-child-entries.mjs");
const MAIN = "b".repeat(40);
const ENV = { ...process.env, NODE_V8_COVERAGE: "" };
type Row = Record<string, unknown>;
interface Observed { bundled: boolean; args: string[] }

/** A tree whose verb writes down how it was started. Every tree holds the same source, so one build serves them all. */
function fillTree(tree: string): string {
  mkdirSync(join(tree, "bin"), { recursive: true });
  mkdirSync(join(tree, "scripts"));
  writeFileSync(join(tree, "package.json"), '{"type":"module"}');
  for (const source of [...build.CHILD_ENTRIES.map((entry: { source: string }) => entry.source), ...build.WORKER_ENTRIES]) {
    mkdirSync(dirname(join(tree, source)), { recursive: true });
    writeFileSync(join(tree, source), source === "src/run-task.ts" ? [
      "import { appendFileSync } from 'node:fs';",
      "appendFileSync(process.env.T18553_OBSERVED, JSON.stringify({ bundled: globalThis.__rmd_bundled === true, args: process.argv.slice(2) }) + '\\n');",
    ].join("\n") : "export const fixture = true;\n");
  }
  copyFileSync(join(REPO_ROOT, "bin/rmd"), join(tree, "bin/rmd"));
  copyFileSync(join(REPO_ROOT, "scripts/build-child-entries.mjs"), join(tree, "scripts/build-child-entries.mjs"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(tree, "node_modules"));
  return tree;
}

function setup(t: TestContext) {
  const root = ownedFixtureDir(t, "t18553").dir;
  const observedPath = join(root, "observed.ndjson");
  const rows: Row[] = [];
  const log = (step: string, extra?: Row) => { rows.push({ step, ...extra }); };
  const builds: string[] = [];
  const countingScript: RunBuildScript = (script, args, cwd) => {
    if (args.includes("--out")) builds.push(cwd);
    return runBuildScriptInChild(script, args, cwd);
  };
  const countedBuild = (tree: string, opts: BuildIntoStoreOptions) => buildIntoStore(tree, { ...opts, runScript: countingScript });
  const fixture = { root, store: join(root, "store"), rows, log, builds, countedBuild, ledgerPath: join(root, "state", "ledger.ndjson"),
    observed: (): Observed[] => existsSync(observedPath) ? readFileSync(observedPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Observed) : [],
    env: { ...ENV, T18553_OBSERVED: observedPath } };
  mkdirSync(join(root, "state"));
  return fixture;
}
type Fixture = ReturnType<typeof setup>;

const treeTools = (f: Fixture) => ({
  git: () => "", addWorktree: (_repo: string, path: string) => { fillTree(path); }, removeWorktree: (_repo: string, _path: string) => {},
  inspectExistingWorktree: () => "reusable" as const, prepareWorktree: () => true,
  withWorktreeLease: async <T>(_tree: string, action: () => Promise<T>) => action(), worktreeRoot: join(f.root, "trees"),
});

function gatewayOf(f: Fixture, storeFill: { build?: Fixture["countedBuild"]; waitMs?: number } = {}, tools: Partial<ReturnType<typeof treeTools>> = {}) {
  return fleetRatifyGateway(REPO_ROOT, join(f.root, "logs"), f.ledgerPath, {
    ...treeTools(f), ...tools, mainTip: async () => MAIN,
    spawn: ((command: string, args: string[], options: { cwd: string; stdio: "ignore"; env: NodeJS.ProcessEnv }) =>
      spawn(command, args, { ...options, env: { ...f.env, RMD_SELF_SYNC_DONE: options.env.RMD_SELF_SYNC_DONE } })) as never,
    storeFill: { storeRoot: f.store, log: f.log, build: f.countedBuild, ...storeFill },
  });
}
const startedRows = (f: Fixture): Row[] =>
  readFileSync(f.ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Row).filter((row) => row.step === "ratify.cli_started");

test("W1-T18553 criterion 1: approve and reframe wait for a missing build and start from it", { timeout: 120_000 }, async (t) => {
  const f = setup(t);
  const gateway = gatewayOf(f);
  await gateway.approve("proposal-1");
  assert.deepEqual(f.observed(), [{ bundled: true, args: ["approve", "proposal-1"] }], "the first approve of a commit already runs the prebuilt entry");
  assert.deepEqual(startedRows(f).map((row) => row.entry), ["store-hit"]);
  assert.ok(Number(startedRows(f)[0]!.entry_waited_ms) > 0, "the row says how long the start waited");
  await gateway.reframe("proposal-1", "say it shorter");
  assert.deepEqual(f.observed()[1], { bundled: true, args: ["reframe", "proposal-1", "--feedback", "say it shorter"] });
  assert.equal(startedRows(f)[1]!.entry_waited_ms, 0, "a stored build is used without a wait");
  assert.equal(f.builds.length, 1, "the second tree of the commit took the first one's build");
  assert.equal(f.rows.filter((row) => row.step === "child_entry.store_build_requested")[0]!.source, "ratify");
});

test("W1-T18553 criterion 2: a build that fails or outlasts the wait starts the child from source", { timeout: 120_000 }, async (t) => {
  const f = setup(t);
  await gatewayOf(f, { build: async (): Promise<StoreBuildResult> => ({ kind: "failed", reason: "fixture" }) }).approve("after-a-failure");
  let finish: (result: StoreBuildResult) => void = () => {};
  const stuck = new Promise<StoreBuildResult>((resolve) => { finish = resolve; });
  await gatewayOf(f, { build: () => stuck, waitMs: 20 }).approve("beside-a-stuck-build");
  finish({ kind: "failed", reason: "released by the test" });
  assert.deepEqual(f.observed().map((seen) => [seen.bundled, seen.args[1]]), [[false, "after-a-failure"], [false, "beside-a-stuck-build"]]);
  assert.deepEqual(f.rows.filter((row) => row.step === "child_entry.store_build_awaited").map((row) => row.outcome), ["failed", "late"]);
  assert.deepEqual(startedRows(f).map((row) => row.entry), ["store-empty", "store-empty"], "each start names why it had no prebuilt entry");
});

test("W1-T18553 criterion 2: a build that outlasts its start keeps its tree, finishes, and serves the next start", { timeout: 120_000 }, async (t) => {
  const f = setup(t);
  const removed: string[] = [];
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let built: Promise<StoreBuildResult> | undefined;
  const heldBuild = (tree: string, opts: BuildIntoStoreOptions) => {
    built = buildIntoStore(tree, { ...opts, runScript: async (script, args, cwd) => {
      if (args.includes("--out")) await held;
      return runBuildScriptInChild(script, args, cwd);
    } });
    return built;
  };
  const remover = { removeWorktree: (_repo: string, path: string) => { rmSync(path, { recursive: true }); removed.push(path); } };
  await gatewayOf(f, { build: heldBuild, waitMs: 20 }, remover).approve("late");
  assert.deepEqual(removed, [], "the approve has answered, and the tree its build reads is still there");
  release();
  assert.equal((await built!).kind, "built", "the late build finishes");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(removed.length, 1, "the tree goes once its build ended");
  await gatewayOf(f, {}, remover).approve("next");
  assert.deepEqual(f.observed().map((seen) => [seen.bundled, seen.args[1]]), [[false, "late"], [true, "next"]]);
  assert.equal(removed.length, 2, "a tree with no running build goes with its attempt");
});

test("W1-T18553 criterion 3: starts that wait for one source share one build", { timeout: 120_000 }, async (t) => {
  const f = setup(t);
  const trees = ["one", "two", "three"].map((name) => fillTree(join(f.root, name)));
  const wait = (tree: string) => awaitMainEntryFromStore(tree, { storeRoot: f.store, source: "fixture", log: f.log, build: f.countedBuild });
  const answers = await Promise.all([...trees, trees[0]!].map(wait));
  assert.equal(f.builds.length, 1, `one build for three trees and four waiters: ${f.builds.join(", ")}`);
  assert.ok(answers.every((answer) => answer.lookup.outcome === "hit" || answer.lookup.outcome === "current"), JSON.stringify(answers));
  assert.equal(f.rows.filter((row) => row.step === "child_entry.store_built").length, 1, "the build is counted once");
  for (const tree of trees) assert.equal(build.childEntryIsCurrent(tree, "run-task").current, true);
});

test("W1-T18553 criterion 3: a shared build that fails answers every waiter, and a later start builds again", { timeout: 120_000 }, async (t) => {
  const f = setup(t);
  const trees = ["one", "two"].map((name) => fillTree(join(f.root, name)));
  const failing: RunBuildScript = async (script, args, cwd) => {
    if (!args.includes("--out")) return runBuildScriptInChild(script, args, cwd);
    f.builds.push(cwd);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    throw new Error("fixture build failure");
  };
  const results = await Promise.all(trees.map((tree) => buildIntoStore(tree, { storeRoot: f.store, runScript: failing })));
  assert.deepEqual(results.map((result) => result.kind), ["failed", "failed"]);
  assert.equal(f.builds.length, 1);
  assert.equal((await f.countedBuild(trees[1]!, { storeRoot: f.store })).kind, "built", "a failed build is not kept");
});

test("W1-T18553 criterion 4: a review from a fresh tree waits for the build too, in the shared tree and in its own", { timeout: 120_000 }, async (t) => {
  for (const shared of [true, false]) {
    await t.test(shared ? "shared tree" : "own tree", async (st) => {
      const f = setup(st);
      const kinds: string[] = [];
      const review = buildFreshTreeReviewRunner(REPO_ROOT, {
        ...treeTools(f),
        // A shared tree that is not proven clean sends the review to a tree of its own.
        inspectExistingWorktree: (_repo, path) => shared || !path.endsWith(`reviewer-${MAIN.slice(0, 12)}`) ? shared ? existsSync(path) ? "reusable" : "absent" : "reusable" : "unsafe",
        storeFill: { log: f.log, build: f.countedBuild },
        spawnReview: (tree, args, failure, _env, entry, store, exit) =>
          spawnRmdReviewForFreshTree(tree, args, failure, f.env, entry, { ...store, storeRoot: f.store }, exit),
      });
      assert.equal(await review("7", [], { originMainSha: MAIN }, (why) => assert.fail(why), (entry) => { kinds.push(`${entry.kind} ${entry.reason}`); }), 0);
      assert.deepEqual(kinds, ["bundle source-hash-match; store-hit"], "the first review of the commit already runs the prebuilt entry");
      assert.equal(f.observed()[0]!.bundled, true);
      assert.equal(f.builds.length, 1);
    });
  }
});

test("W1-T18553 criterion 5: bin/rmd starts approve from the prebuilt entry only where no self-sync can restart it, and never builds one", { timeout: 120_000 }, (t) => {
  const f = setup(t);
  // A repository on a branch, where self-sync may restart the .ts entry, which a prebuilt start cannot do.
  const tree = fillTree(gitRepo({ scope: t, kind: "t18553-tree" }).dir);
  const run = (env: NodeJS.ProcessEnv = {}) =>
    execFileSync(join(tree, "bin/rmd"), ["approve", "p"], { cwd: tree, env: { ...f.env, RMD_SELF_SYNC_DONE: "", ...env }, stdio: "pipe" });
  run({ RMD_SELF_SYNC_DONE: "1" });
  assert.equal(existsSync(join(tree, "dist")), false, "a missing build is not made here: the caller that can wait makes it");
  execFileSync(process.execPath, [join(tree, "scripts/build-child-entries.mjs"), "--root", tree], { env: ENV, stdio: "pipe" });
  run({ RMD_SELF_SYNC_DONE: "1" });
  run();
  assert.deepEqual(f.observed().map((seen) => seen.bundled), [false, true, false]);
  assert.equal(existsSync(join(tree, build.OUT_DIR, build.MAIN_ATTEMPT_NAME)), false, "an approve never touches the daemon's boot attempt");
});
