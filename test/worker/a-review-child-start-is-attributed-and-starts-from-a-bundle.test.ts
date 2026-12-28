// @census-reads: bin/rmd scripts/build-child-entries.mjs — copied into executable fixture trees.
import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { adoptRunChildren, createDetachedWorkHost, readWorkSpec, runDetachedReview, spawnRunChild, type DetachedReviewCommand, type DetachedWorkSpec, type SpawnRunChildInput, type SpawnRunChildPorts } from "#src/lib/run-child.js";
import { materializeMainEntryFromStore } from "#src/lib/child-entry-store.js";
import { RUN_CHILD_SCHEMA, readSpec, writeStatus } from "#src/lib/run-child-contract.js";
import { adoptChildWork, childWorkHoldsReviewKey } from "#src/lib/sweep.js";
import { buildFreshTreeReviewRunner, buildReviewerCodeFreshnessGate, reviewOptionFlags, reviewOptionsFromFlags, spawnRmdReviewForFreshTree } from "#src/run-task.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const build = createRequire(import.meta.url)("#scripts/build-child-entries.mjs");
const sha = "a".repeat(40);
const sourceHash = "b".repeat(64);
type Row = Record<string, unknown>;

test("test/worker/a-review-child-start-is-attributed-and-starts-from-a-bundle.test.ts", async () => {
  for (const terminalFirst of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), "rmd-review-launch-segments-"));
    const stateRoot = join(root, "state");
    const engineRoot = join(stateRoot, "engines", sourceHash);
    mkdirSync(engineRoot, { recursive: true });
    writeFileSync(join(engineRoot, "engine.json"), JSON.stringify({ sha, sourceHash, builtAt: 1 }));
    const capability = join(engineRoot, "entry.mjs");
    writeFileSync(capability, "console.log('detached-work-v1:review');");
    const rows: Row[] = [];
    const entryKind = terminalFirst ? "tsx" as const : "bundle" as const;
    let now = 100;
    let released = 0;
    const child = Object.assign(new EventEmitter(), { pid: 4242, unref() {} }) as ChildProcess;
    let dir = "";
    let settled: Promise<unknown> | undefined;
    const result = { taskId: "PR7", runId: "review", merged: false, verdict: "no_pr" as const, costUsd: 0 };
    const status = (state: "running" | "done") => writeStatus(dir, {
      schema: RUN_CHILD_SCHEMA, runId: basename(dir), engineSha: sha, entryKind,
      identity: { pid: 4242, startTicks: "proc:1", containerGeneration: { containerId: "fixture", initStart: "1" } },
      state, phase: "review", heartbeatAt: now, ...(state === "done" ? { result } : {}),
    });
    try {
      const handle = await spawnRunChild({ taskId: "PR7", lane: "review", stateRoot, repoDir: root, root,
        work: { kind: "review", prNumber: 7, headSha: sha, reviewKey: "review-7" },
        plan: async () => { now += 5; return { plan: { tasks: [] } }; }, options: {},
        log: (step, extra) => { rows.push({ step, ...extra }); },
      }, {
        clock: () => now, mainSha: async () => { now += 11; return sha; },
        engine: { isCurrent: () => { now += 2; return true; }, git: async () => "" },
        launch: () => { now += 7; return { argv: [capability], kind: entryKind, reason: "fixture-entry", cwd: engineRoot, engineRoot }; },
        reserve: async () => { now += 29; return { id: "held", workerClass: "review", estimateMib: 1,
          estimateSource: { kind: "default-unmeasured" }, bindRoot() {}, releaseOccupancy() { released++; } }; },
        workerAdmissionHold: () => undefined,
        spawn: (_cmd, args) => { dir = String(args.at(-1)); return child; },
        watch: false, pollMs: 2,
        probe: { process: () => ({ state: "alive", start: "proc:1" }), generation: () => ({ containerId: "fixture", initStart: "1" }) },
      });
      assert.ok(handle.started);
      settled = handle.settled;
      assert.equal(rows.some(row => row.step === "run_child.launch_segments"), false, "no heartbeat has been observed");
      now += 43;
      status(terminalFirst ? "done" : "running");
      for (let i = 0; i < 50 && !rows.some(row => row.step === "run_child.launch_segments"); i++) await delay(2);
      const segments = rows.filter(row => row.step === "run_child.launch_segments");
      assert.equal(segments.length, 1);
      assert.deepEqual(segments[0], { step: "run_child.launch_segments", task_id: "PR7", run_id: handle.runId,
        lane: "review", engine_ms: 13, entry_ms: 7, entry_kind: entryKind, entry_reason: "fixture-entry",
        plan_ms: 5, admission_wait_ms: 29, setup_ms: 0, spawn_to_heartbeat_ms: 43 });
      now += 100;
      status("done");
      assert.deepEqual(await handle.settled, result);
      assert.equal(rows.filter(row => row.step === "run_child.launch_segments").length, 1);
      assert.equal(released, 1);
    } finally {
      if (dir) status("done");
      child.emit("exit", 0, null);
      await settled;
      rmSync(root, { recursive: true, force: true });
    }
  }
});

function reviewerFixture() {
  const root = mkdtempSync(join(tmpdir(), "rmd-review-bundle-store-"));
  const tree = join(root, `reviewer-${sha.slice(0, 12)}`);
  mkdirSync(tree);
  writeFileSync(join(tree, "package.json"), '{"type":"module"}');
  for (const source of [...build.CHILD_ENTRIES.map((entry: { source: string }) => entry.source), ...build.WORKER_ENTRIES]) {
    mkdirSync(dirname(join(tree, source)), { recursive: true });
    writeFileSync(join(tree, source), source === "src/run-task.ts" ? [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(new URL('../observed.json', import.meta.url), JSON.stringify({",
      "  bundled: globalThis.__rmd_bundled === true, entry: process.env.RMD_MAIN_ENTRY, args: process.argv.slice(2) }));",
    ].join("\n") : "export const fixture = true;\n");
  }
  mkdirSync(join(tree, "bin"));
  mkdirSync(join(tree, "scripts"));
  copyFileSync(join(REPO_ROOT, "bin/rmd"), join(tree, "bin/rmd"));
  copyFileSync(join(REPO_ROOT, "scripts/build-child-entries.mjs"), join(tree, "scripts/build-child-entries.mjs"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(tree, "node_modules"));
  return { root, tree, store: join(root, "store") };
}

test("W1-T11152 criterion 2: a fresh-tree review runs the stored bundle and ledgers the actual wrapper choice", async () => {
  const f = reviewerFixture();
  try {
    const hash = build.sourceHash(f.tree);
    await build.buildChildEntries({ root: f.tree, outDir: join(f.store, hash), layoutDir: build.OUT_DIR });
    assert.equal(existsSync(join(f.tree, "dist")), false);
    const rows: Row[] = [];
    const env = { ...process.env, NODE_V8_COVERAGE: "" };
    const runner = buildFreshTreeReviewRunner("/repo", {
      git: () => "", addWorktree: () => {}, inspectExistingWorktree: () => "reusable", prepareWorktree: () => true,
      withWorktreeLease: async (_tree, action) => action(), worktreeRoot: f.root,
      spawnReview: (tree, args, failure, _env, entry) => spawnRmdReviewForFreshTree(tree, args, failure, env, entry, { storeRoot: f.store }),
    });
    const gate = buildReviewerCodeFreshnessGate(
      () => ({ status: "stale", codeSha: "old", originMainSha: sha, changedPaths: ["src/lib/review.ts"] }),
      (step, extra) => { rows.push({ step, ...extra }); }, async () => assert.fail("must use the fresh tree"), runner,
    );
    for (let i = 0; i < 2; i++) {
      assert.equal(await gate.call("7", [], {} as never), 0);
      const actual = JSON.parse(readFileSync(join(f.tree, "observed.json"), "utf8"));
      assert.equal(actual.bundled, true);
      assert.equal(actual.entry, "bundle:source-hash-match");
      assert.deepEqual(actual.args.slice(0, 4), ["review", "7", "--judge-at-own-start", "--exit-cause-file"]);
      assert.equal(actual.args.length, 5, "the result file path is the one argument after its flag");
      assert.equal(rows.at(-1)?.step, "review.ran_from_fresh_tree");
      assert.equal(rows.at(-1)?.entry_kind, "bundle");
      assert.equal(rows.at(-1)?.entry_reason, `source-hash-match; ${i === 0 ? "store-hit" : "tree-current"}`);
    }
    assert.equal(existsSync(join(f.tree, build.OUT_DIR, build.MAIN_ATTEMPT_NAME)), false, "reviews do not poison daemon boot attempts");
    writeFileSync(join(f.tree, build.OUT_DIR, build.MAIN_OFF_NAME), "");
    assert.equal(await gate.call("7", [], {} as never), 0);
    assert.equal(JSON.parse(readFileSync(join(f.tree, "observed.json"), "utf8")).bundled, false);
    assert.equal(rows.at(-1)?.entry_kind, "tsx");
    assert.equal(rows.at(-1)?.entry_reason, "switched-off; switched-off");
    rmSync(join(f.tree, build.OUT_DIR), { recursive: true });
    mkdirSync(join(f.tree, build.OUT_DIR), { recursive: true });
    writeFileSync(join(f.tree, build.OUT_DIR, build.MAIN_OFF_NAME), "");
    assert.equal(await gate.call("7", [], {} as never), 0);
    assert.equal(rows.at(-1)?.entry_kind, "tsx");
    assert.equal(rows.at(-1)?.entry_reason, "switched-off; switched-off");
    assert.equal(existsSync(join(f.tree, build.OUT_DIR, "manifest.json")), false, "a store copy cannot erase the off switch before the first launch");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

/** Rewrite the tree's own build script to the recipe after this one: a daemon that started before the bump judges it. */
function bumpRecipe(tree: string): number {
  const script = join(tree, "scripts/build-child-entries.mjs");
  const next = build.RECIPE_VERSION + 1;
  const before = readFileSync(script, "utf8");
  const after = before.replace(`export const RECIPE_VERSION = ${build.RECIPE_VERSION};`, `export const RECIPE_VERSION = ${next};`);
  assert.notEqual(after, before, "positive control: the fixture names another recipe");
  writeFileSync(script, after);
  return next;
}

test("a review of a tree with a newer build recipe starts from that tree's own build", async () => {
  const f = reviewerFixture();
  try {
    const recipe = bumpRecipe(f.tree);
    const rows: Row[] = [];
    const starts: { kind: string; reason: string }[] = [];
    const fill = { log: (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); } };
    for (let i = 0; i < 2; i++) {
      assert.equal(await spawnRmdReviewForFreshTree(f.tree, ["7"], undefined, { ...process.env, NODE_V8_COVERAGE: "" },
        (entry) => { starts.push(entry); }, { storeRoot: f.store, fill }), 0);
      assert.equal(JSON.parse(readFileSync(join(f.tree, "observed.json"), "utf8")).bundled, true);
      // The next review at this source cuts its own tree: it finds the stored build.
      if (i === 0) rmSync(join(f.tree, "dist"), { recursive: true });
    }
    assert.deepEqual(starts, Array.from({ length: 2 }, () => ({ kind: "bundle", reason: "source-hash-match; store-hit" })));
    assert.equal(rows.some((row) => row.step === "child_entry.store_build_failed"), false);
    assert.equal(rows.filter((row) => row.step === "child_entry.store_build_requested").length, 1, "one build serves both");
    assert.equal((build.readChildEntryManifest(f.tree) as { recipe: number }).recipe, recipe);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("a build of another recipe or with a changed byte is still refused for a tree with a newer recipe", async () => {
  const f = reviewerFixture();
  try {
    const old = build.sourceHash(f.tree);
    await build.buildChildEntries({ root: f.tree, outDir: join(f.store, old), layoutDir: build.OUT_DIR });
    bumpRecipe(f.tree);
    const now = build.sourceHash(f.tree);
    assert.notEqual(now, old);
    assert.deepEqual(materializeMainEntryFromStore(f.tree, f.store).lookup, { outcome: "miss", reason: "no-stored-build", hash: now });
    const judged = build.childEntryIsCurrent(f.tree, "run-task", { outDir: join(f.store, old) });
    assert.deepEqual([judged.current, judged.reason], [false, "source-changed"]);
    execFileSync(process.execPath, [join(f.tree, "scripts/build-child-entries.mjs"), "--root", f.tree, "--out", join(f.store, now)], { cwd: f.tree });
    writeFileSync(join(f.store, now, "run-task.mjs"), "throw new Error('changed payload');");
    const refused = materializeMainEntryFromStore(f.tree, f.store).lookup;
    assert.equal(refused.outcome, "miss");
    assert.match((refused as { reason: string }).reason, /^stored-bundle-/);
    const manifestPath = join(f.store, now, build.MANIFEST_NAME);
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), recipe: build.RECIPE_VERSION + 2 }));
    assert.deepEqual(materializeMainEntryFromStore(f.tree, f.store).lookup, { outcome: "miss", reason: "stored-manifest-unsupported", hash: now });
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("W1-T11152 criterion 2: a carried source hash is reused only while its source signature still matches", async () => {
  const f = reviewerFixture();
  const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const originalRead = fs.readFileSync;
  try {
    const hash = build.sourceHash(f.tree);
    await build.buildChildEntries({ root: f.tree, outDir: join(f.store, hash), layoutDir: build.OUT_DIR });
    const sourceReads: string[] = [];
    fs.readFileSync = ((path: Parameters<typeof readFileSync>[0], ...args: unknown[]) => {
      if (String(path).startsWith(join(f.tree, "src") + "/")) sourceReads.push(String(path));
      return Reflect.apply(originalRead, fs, [path, ...args]);
    }) as typeof readFileSync;
    syncBuiltinESMExports();
    const prepared = materializeMainEntryFromStore(f.tree, f.store);
    assert.deepEqual(prepared.lookup, { outcome: "hit", hash });
    assert.equal(prepared.source?.hash, hash);
    assert.ok(JSON.stringify(prepared.source).length < 256, "the carried witness fits one process argument regardless of source-file count");
    assert.ok(sourceReads.includes(join(f.tree, "src/run-task.ts")), "positive control: the first hash read the source corpus");
    sourceReads.length = 0;
    assert.equal((await build.mainEntry(f.tree, "review", { source: prepared.source })).kind, "bundle");
    assert.deepEqual(sourceReads, [], "the wrapper's judgement reuses the carried hash without reading source contents again");
    writeFileSync(join(f.tree, "src/run-task.ts"), "throw new Error('changed after materialization');\n");
    assert.deepEqual(await build.mainEntry(f.tree, "review", { source: prepared.source }), { kind: "tsx", reason: "source-signature-changed" });
  } finally {
    fs.readFileSync = originalRead;
    syncBuiltinESMExports();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T11152 criterion 2: a malformed carried witness falls back without leaking launcher arguments", () => {
  const f = reviewerFixture();
  try {
    execFileSync(join(f.tree, "bin/rmd"), ["--main-entry-source", "{", "review", "7"], {
      cwd: f.tree, env: { ...process.env, NODE_V8_COVERAGE: "" },
    });
    const actual = JSON.parse(readFileSync(join(f.tree, "observed.json"), "utf8"));
    assert.equal(actual.bundled, false);
    assert.match(actual.entry, /^tsx:invalid-source-witness:/);
    assert.deepEqual(actual.args, ["review", "7"]);
    assert.equal(existsSync(join(f.tree, "dist")), false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("W1-T11152 criterion 2: a missing, unreadable or corrupt store preserves tsx and reports why", async () => {
  const failures = { empty: /store-empty/, "no-match": /no-stored-build/, unreadable: /store-error: ENOTDIR/, corrupt: /stored-bundle-/ };
  for (const [failure, reason] of Object.entries(failures)) {
    const f = reviewerFixture();
    try {
      if (failure === "unreadable") writeFileSync(f.store, "not a directory");
      if (failure === "no-match") mkdirSync(join(f.store, "c".repeat(64)), { recursive: true });
      if (failure === "corrupt") {
        const hash = build.sourceHash(f.tree);
        await build.buildChildEntries({ root: f.tree, outDir: join(f.store, hash), layoutDir: build.OUT_DIR });
        writeFileSync(join(f.store, hash, "run-task.mjs"), "throw new Error('corrupt payload');");
      }
      let entry: { kind: string; reason: string } | undefined;
      assert.equal(await spawnRmdReviewForFreshTree(f.tree, ["7"], undefined,
        { ...process.env, NODE_V8_COVERAGE: "" }, value => { entry = value; }, { storeRoot: f.store }), 0);
      const actual = JSON.parse(readFileSync(join(f.tree, "observed.json"), "utf8"));
      assert.equal(actual.bundled, false);
      assert.equal(actual.entry, "tsx:no-manifest");
      assert.equal(entry?.kind, "tsx");
      assert.match(String(entry?.reason), reason);
      assert.equal(existsSync(join(f.tree, "dist")), false, "a miss must not build in the reviewer tree");
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }
});


test("W1-T11432 criterion 2: detached and fresh-tree reviews preserve provider exclusions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-t11432-child-exclusion-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const spawned: DetachedWorkSpec[] = [];
  const host = createDetachedWorkHost({
    stateRoot: root, repoDir: root, root, repo: "fixture", log: () => {}, readMode: () => "on",
    readLedger: () => [{ step: "daemon.freshness_drain.completed", duration_ms: 9_000,
      in_flight_reviews: 1, waited_on: [{ what: "review", kind: "review", settled_after_ms: 4_000 }] }],
    spawn: (async (input: { work?: DetachedWorkSpec }) => {
      assert.ok(input.work);
      spawned.push(input.work);
      return { started: true, runId: "detached-review-T11432", dir: root, pid: 1,
        settled: Promise.resolve({}), abort: async () => ({}) };
    }) as never,
  });
  const reviewAttemptId = "review-PR16758-12345678-1234-1234-1234-123456789012";
  const exclusion = ["claude"] as const;
  await host.spawnReview({
    pr: { prNumber: 16758, headSha: "a".repeat(40), taskId: "W1-T9716", excludeProviders: exclusion },
    reviewKey: "review-key-16758", reviewAttemptId,
  });
  assert.deepEqual(spawned[0]?.inputs, { repo: "fixture", reviewAttemptId, excludeProviders: ["claude"] });

  let detachedOptions: { executionMode?: string; reviewAttemptId?: string; excludeProviders?: readonly string[] } | undefined;
  await runDetachedReview(spawned[0]!, { runId: "detached-review-T11432", taskId: "W1-T9716" },
    async (_pr, _rest, options) => { detachedOptions = options; return 0; });
  assert.deepEqual(detachedOptions?.excludeProviders, ["claude"]);

  const stale = {
    status: "stale" as const,
    codeSha: "c0de000000000000000000000000000000000000",
    originMainSha: "fe94423b595a72b77bdb2ea7bf72daba603e3db7",
    changedPaths: ["src/run-task.ts"],
  };
  let freshTreeArgs: string[] = [];
  const gate = buildReviewerCodeFreshnessGate(
    () => stale, () => {}, async () => assert.fail("stale review must run from a fresh tree"),
    async (_pr, rest) => { freshTreeArgs = rest; return 0; },
  );
  const reviewOptions = { executionMode: "semantic" as const, reviewAttemptId, excludeProviders: [...exclusion] };
  await gate.call("16758", ["--repo", "fixture"], reviewOptions as never);
  assert.deepEqual(freshTreeArgs, [
    "--repo", "fixture", "--execution-mode", "semantic", "--review-attempt-id", reviewAttemptId,
    "--exclude-providers", "claude", "--judge-at-own-start",
  ]);
  assert.deepEqual(reviewOptionsFromFlags(freshTreeArgs), { ...reviewOptions, judgeAtOwnStart: true });
  assert.deepEqual(reviewOptionFlags({ excludeProviders: ["claude", "claude"] }), ["--exclude-providers", "claude"]);
});

const reviewAttemptId = "review-PR7-12345678-1234-1234-1234-123456789012";

/** A review child the real spawner wrote to disk and the daemon stopped watching, its review not yet posted: what a restart finds. */
async function pendingReviewChild(planOnlyFiling: boolean | undefined) {
  const root = mkdtempSync(join(tmpdir(), "rmd-pending-review-adoption-"));
  const stateRoot = join(root, "state");
  const engineRoot = join(stateRoot, "engines", sourceHash);
  mkdirSync(engineRoot, { recursive: true });
  writeFileSync(join(engineRoot, "engine.json"), JSON.stringify({ sha, sourceHash, builtAt: 1 }));
  const capability = join(engineRoot, "entry.mjs");
  writeFileSync(capability, "console.log('detached-work-v1:review');");
  const rows: Row[] = [];
  const log = (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); };
  const probe = { process: () => ({ state: "alive" as const, start: "proc:1" }), generation: () => ({ containerId: "fixture", initStart: "1" }) };
  let dir = "";
  const ports: SpawnRunChildPorts = {
    mainSha: async () => sha, engine: { isCurrent: () => true, git: async () => "" },
    launch: () => ({ argv: [capability], kind: "tsx", reason: "fixture-entry", cwd: engineRoot, engineRoot }),
    reserve: async () => ({ id: "held", workerClass: "review", estimateMib: 1,
      estimateSource: { kind: "default-unmeasured" }, bindRoot() {}, releaseOccupancy() {} }),
    workerAdmissionHold: () => undefined, opsOffer: () => undefined,
    spawn: (_cmd, args) => { dir = String(args.at(-1)); return Object.assign(new EventEmitter(), { pid: 4242, unref() {} }) as ChildProcess; },
    watch: false, pollMs: 2, probe, priority: { setPriority: () => {}, ionice: null }, outOfMemory: { platform: "darwin" },
  };
  const spawnThenStopWatching = async (input: SpawnRunChildInput) => {
    const launch = await spawnRunChild(input, ports);
    if (launch.started) launch.detach?.();
    return launch;
  };
  if (planOnlyFiling === true) {
    // The host keeps a plan filing in process (W1-T11162), so a spec holding `true` is handed to the spawner itself.
    await spawnThenStopWatching({ taskId: "PR7", lane: "review", stateRoot, repoDir: root, root,
      plan: async () => ({ plan: { tasks: [] } }), options: {}, log,
      work: { kind: "review", prNumber: 7, headSha: sha, reviewKey: "review-7", inputs: { repo: "fixture", reviewAttemptId, planOnlyFiling } } });
  } else {
    const host = createDetachedWorkHost({ stateRoot, repoDir: root, root, repo: "fixture", log, readMode: () => "on",
      readLedger: () => [{ step: "daemon.freshness_drain.completed", duration_ms: 9_000,
        in_flight_reviews: 1, waited_on: [{ what: "review", kind: "review", settled_after_ms: 4_000 }] }],
      spawn: spawnThenStopWatching });
    await host.spawnReview({ pr: { prNumber: 7, headSha: sha, ...(planOnlyFiling === undefined ? {} : { isPlanFiling: planOnlyFiling }) },
      reviewKey: "review-7", reviewAttemptId });
  }
  assert.ok(dir, `a child was started: ${JSON.stringify(rows)}`);
  const status = (state: "running" | "done") => writeStatus(dir, {
    schema: RUN_CHILD_SCHEMA, runId: basename(dir), engineSha: sha, entryKind: "tsx",
    identity: { pid: 4242, startTicks: "proc:1", containerGeneration: { containerId: "fixture", initStart: "1" } },
    state, phase: "review", heartbeatAt: 1,
    ...(state === "done" ? { result: { taskId: "PR-7", runId: basename(dir), merged: false, verdict: "no_pr", costUsd: 0 } } : {}),
  });
  status("running");
  const spec = readSpec(dir);
  assert.ok(spec.ok);
  const adopted = adoptRunChildren({ stateRoot, instance: spec.value.instance, log, settledRunIds: new Set() },
    { probe, watch: false, pollMs: 2, reserve: () => undefined });
  assert.equal(adopted.length, 1);
  const child = adopted[0]!;
  return {
    dir, rows, log, child,
    // The ref'd delay keeps the loop alive while the adopted child's unref'd poll reads the terminal status.
    async finish(settled: Promise<unknown>) { status("done"); await Promise.all([settled, delay(20)]); },
    remove() { child.detach?.(); rmSync(root, { recursive: true, force: true }); },
  };
}

/** What the child's review command is handed for this spec. */
async function reviewCommandCall(work: DetachedWorkSpec) {
  const calls: { prArg: string; rest: string[]; opts: Parameters<DetachedReviewCommand>[2] }[] = [];
  await runDetachedReview(work, { runId: "review", taskId: "PR-7" }, async (prArg, rest, opts) => { calls.push({ prArg, rest, opts }); return 0; });
  assert.equal(calls.length, 1);
  return calls[0]!;
}

test("pending review adoption preserves the plan filing classification in the child spec", async () => {
  for (const planOnlyFiling of [true, false, undefined]) {
    const pending = await pendingReviewChild(planOnlyFiling);
    try {
      const fromSpec = readWorkSpec(pending.dir);
      assert.ok(fromSpec !== undefined && fromSpec !== "malformed");
      assert.ok(pending.child.work);
      for (const work of [fromSpec, pending.child.work]) {
        const expected = planOnlyFiling === undefined ? {} : { planOnlyFiling };
        const carried = (from: object) => Object.fromEntries(Object.entries(from).filter(([key]) => key === "planOnlyFiling"));
        assert.deepEqual(carried(work.inputs ?? {}), expected, `spec for ${planOnlyFiling}`);
        assert.deepEqual(carried((await reviewCommandCall(work)).opts), expected, `review command for ${planOnlyFiling}`);
      }
      await pending.finish(pending.child.settled);
    } finally { pending.remove(); }
  }
});

test("review child adoption preserves its PR head mutex key and attempt identity", async () => {
  const pending = await pendingReviewChild(false);
  try {
    const { child } = pending;
    assert.ok(child.work);
    assert.equal(child.runId, basename(pending.dir));
    assert.equal(childWorkHoldsReviewKey("review-7"), false, "nothing holds the key before adoption registers it");
    const settled = adoptChildWork({ ...child, work: child.work }, pending.log);
    assert.equal(childWorkHoldsReviewKey("review-7"), true);
    assert.deepEqual([child.work.prNumber, child.work.headSha, child.work.reviewKey], [7, sha, "review-7"]);
    const call = await reviewCommandCall(child.work);
    assert.deepEqual([call.prArg, call.rest, call.opts.reviewAttemptId], ["7", ["--repo", "fixture"], reviewAttemptId]);
    await pending.finish(settled);
    assert.equal(childWorkHoldsReviewKey("review-7"), false, "settlement releases the same key");
    assert.equal(pending.rows.find((row) => row.step === "daemon.child_work_settled")?.pr, 7);
  } finally { pending.remove(); }
});
