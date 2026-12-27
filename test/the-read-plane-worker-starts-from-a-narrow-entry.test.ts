// test/the-read-plane-worker-starts-from-a-narrow-entry.test.ts — W1-T9722.
//
// The daemon's read-plane worker was handed src/run-task.ts's own URL, so its isolate loaded the whole CLI
// (758 modules, 97.9 MiB heapUsed under tsx, offline) to run createTickReadProducer. The producer and the
// declarations only it uses now live in src/lib/tick-read-worker.ts, which is also the worker's entry.
// These tests start real workers from that entry (from the .ts source under tsx, and from a worker bundle under plain
// node) and compare their tick read with the inline producer's. a-narrow-entry-never-loads-the-cli.test.ts walks its imports.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startReadPlane } from "#src/lib/read-plane.js";
import { startWorker } from "#src/lib/child-entry-argv.js";
import { loadPlan } from "#src/lib/plan.js";
import { makeTempDir } from "#src/lib/tmp.js";
import {
  buildOpenPrViewsAsync, createTickReadProducer, startTickReadWorker, tickReadWorkerBoot, tickReadWorkerStartFacts,
  tickReadWorkerUrl, type TickReadFacts, type TickReadOptions, type TickReadRequest,
} from "#src/lib/tick-read-worker.js";
import { ghShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const ENTRY = "src/lib/tick-read-worker.ts";

const T0 = "2026-10-01T00:00:00Z";
const pull = (number: number, merged = false) => ({
  number, html_url: `https://github.com/o/r/pull/${number}`, state: merged ? "closed" : "open",
  merged_at: merged ? T0 : null, closed_at: merged ? T0 : null, title: `fix(read): implement ${number}`,
  body: merged ? "" : "Remudero-Task: A", head: { ref: `run-A-${number}`, sha: `sha${number}`, repo: { full_name: "o/r" } },
  base: { ref: "main" }, created_at: T0, updated_at: T0, draft: false, labels: [],
});
/** Scripted `gh api` answers, first match wins; every other read answers `[]`. */
const ROUTES: GhShimRoute[] = [
  { when: "state=open", stdout: JSON.stringify([pull(1), pull(2)]) },
  { when: "state=closed", stdout: JSON.stringify([pull(3, true)]) },
  { when: "/check-runs", stdout: JSON.stringify({ total_count: 1, check_runs: [{ id: 1, name: "advisory", status: "completed", conclusion: "failure" }] }) },
  { when: "/status", stdout: JSON.stringify({ state: "success", statuses: [{ context: "ci-gate", state: "success" }] }) },
  { when: "/files", stdout: JSON.stringify([{ filename: "src/a.ts" }]) },
  { when: "/actions/runs", stdout: JSON.stringify({ workflow_runs: [] }) },
  { when: "/compare/", stdout: JSON.stringify({ ahead_by: 2, behind_by: 0, files: [] }) },
  { when: "", stdout: "[]" },
];

/** One isolated tree: a plan, an empty ledger, a config root. Each producer gets its own, so no cache crosses. */
function tree(): { options: TickReadOptions; planPath: string; root: string } {
  const root = makeTempDir("tick-read-worker");
  mkdirSync(join(root, "state"), { recursive: true });
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, [
    "- {id: A, title: a, repo: r, type: implement, files: [src/a.ts], depends_on: [], status: queued}",
    "- {id: B, title: b, repo: r, type: implement, files: [src/b.ts], depends_on: [], status: queued}",
  ].join("\n") + "\n");
  const ledgerPath = join(root, "state", "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const options = { owner: "o", repo: "r", config: { root, claudeBin: process.execPath }, ledgerPath, checkoutRoot: root } as unknown as TickReadOptions;
  return { options, planPath, root };
}

/** The facts with each tree's own root replaced and the wall-clock board age dropped, so two reads compare. */
// ageHours, W1-T14644's projectionPhases and W1-T14883's readStageMs are clock readings, so two reads differ there.
const portable = (facts: unknown, root: string): unknown =>
  JSON.parse(JSON.stringify(facts).split(root).join("<root>"), (key, value) => (key === "ageHours" || key === "projectionPhases" || key === "readStageMs" ? undefined : value));

async function withShim<T>(run: () => Promise<T>): Promise<T> {
  const gh = ghShim(ROUTES, { kind: "tick-read-worker" });
  const saved = { PATH: process.env.PATH, RMD_BUNDLED_WORKERS: process.env.RMD_BUNDLED_WORKERS };
  process.env.PATH = `${gh.dir}:${saved.PATH}`;
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(gh.dir, { recursive: true, force: true });
  }
}

/** One tick read from a real worker started by `start`, beside the inline producer's on a twin tree. */
async function workerAgainstInline(start: (options: TickReadOptions) => ReturnType<typeof startTickReadWorker>) {
  const worker = tree();
  const inline = tree();
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const plane = startReadPlane<TickReadRequest, TickReadFacts>({
    workerUrl: tickReadWorkerUrl(), workerInput: worker.options, spawn: () => start(worker.options),
    inline: () => { throw new Error("the inline fallback ran"); },
    log: (step, extra) => rows.push({ step, extra }),
  });
  try {
    const generation = await plane.read({ plan: loadPlan(worker.planPath) });
    const expected = await createTickReadProducer(inline.options)({ plan: loadPlan(inline.planPath) });
    // Main's revision-only requests must reach the narrow entry, including its bundled form.
    const pinned = gitRepo({ kind: "tick-read-revision", seedCommit: false });
    try {
      const planPath = join(pinned.dir, "plan", "tasks.yaml");
      mkdirSync(join(pinned.dir, "plan", "tasks.d"), { recursive: true });
      writeFileSync(planPath, readFileSync(worker.planPath, "utf8"));
      writeFileSync(join(pinned.dir, "plan", "tasks.d", "c.yaml"),
        "- {id: C, title: c, repo: r, type: implement, files: [src/c.ts], depends_on: [], status: queued}\n");
      const plan = loadPlan(planPath);
      pinned.git("add", "plan");
      pinned.git("commit", "--quiet", "-m", "plan revision");
      const commit = pinned.git("rev-parse", "HEAD");
      const key = `${pinned.git("rev-parse", "HEAD:plan/tasks.yaml")}:${pinned.git("rev-parse", "HEAD:plan/tasks.d")}`;
      const request: TickReadRequest = { planRevision: { key, commit, repoDir: pinned.dir, relPath: "plan/tasks.yaml" } };
      writeFileSync(planPath, "[]\n"); // The pinned commit, including its shard, wins over the working tree.
      const revised = await plane.read(request);
      assert.equal(revised.source, "worker", "revision-only requests never degrade to the inline fallback");
      assert.equal("plan" in revised.facts, false, "the worker never clones the revision's plan back");
      const direct = await createTickReadProducer(inline.options)({ plan });
      assert.ok(direct.projection.some(([id]) => id === "C"), "the pinned shard participates in the read");
      const { plan: _plan, ...directFacts } = direct;
      assert.deepEqual(portable(revised.facts, worker.root), portable(directFacts, inline.root));
      pinned.cleanup();
      const cached = await plane.read(request);
      assert.equal(cached.source, "worker");
      assert.equal("plan" in cached.facts, false);
      assert.deepEqual(cached.facts.projection, revised.facts.projection,
        "the worker retains its newest plan revision between reads without rereading git");
    } finally {
      pinned.cleanup();
    }
    return { generation, expected, rows, worker, inline };
  } finally {
    await plane.stop();
    rmSync(worker.root, { recursive: true, force: true });
    rmSync(inline.root, { recursive: true, force: true });
  }
}

test("W1-T17669 criterion 2: the supported TypeScript and bundled entries load in real workers — TypeScript", async () => {
  await withShim(async () => {
    process.env.RMD_BUNDLED_WORKERS = "0"; // the .ts source under tsx: this tree carries no worker bundle
    const { generation, expected, rows, worker, inline } = await workerAgainstInline((options) => startTickReadWorker(options));
    assert.equal(generation.source, "worker", "the read came from the worker thread, not the inline fallback");
    assert.ok(expected.openPrViews.length > 0, "positive control: the scripted reads produce open-PR views");
    assert.deepEqual(portable(generation.facts, worker.root), portable(expected, inline.root));
    const started = rows.find((row) => row.step === "read_plane.worker_started");
    assert.ok(started, `the worker reports its start: ${JSON.stringify(rows)}`);
    assert.equal(started.extra?.entry, ENTRY);
    assert.equal(started.extra?.bundled, false);
    assert.ok(Number(started.extra?.loaded_modules) > 0, "the boot counted the modules the isolate loaded");
    assert.ok(Number(started.extra?.heap_used_bytes) > 0);
  });
});

test("W1-T17669 criterion 2: the supported TypeScript and bundled entries load in real workers — bundled", async (t) => {
  const build = createRequire(import.meta.url)("#scripts/build-child-entries.mjs") as {
    WORKER_ENTRIES: readonly string[]; workerBundleName(module: string): string;
    buildChildEntries(opts: { root: string; entries: never[]; workers: string[]; outDir: string }): Promise<unknown>;
  };
  assert.ok(build.WORKER_ENTRIES.includes(ENTRY), "the narrow entry is a declared worker entry");
  // Inside the tree, at dist/child-entries' depth (gitignored): the bundle resolves its packages from the tree's
  // node_modules and each module's source URL relative to itself, as a real build's bundle does.
  mkdirSync(join(REPO_ROOT, "dist"), { recursive: true });
  const distDir = join(REPO_ROOT, "dist"); // already gitignored (`dist/`), so this fixture is never tree dirt
  const out = mkdtempSync(join(distDir, "w9722-bundle-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  await build.buildChildEntries({ root: REPO_ROOT, entries: [], workers: [ENTRY], outDir: out });
  const bundle = join(out, build.workerBundleName(ENTRY));
  assert.ok(existsSync(bundle), "the build emitted the read-plane worker bundle");
  await withShim(async () => {
    delete process.env.RMD_BUNDLED_WORKERS;
    // The real startWorker, told this bundle is current. The execArgv is given, as serve's bundle test gives it:
    // this runner preloads a TypeScript setup file, which startWorker rightly refuses to drop from a bundle's.
    const { generation, expected, rows, worker, inline } = await workerAgainstInline((options) => startTickReadWorker(options, {
      start: (url, workerOptions, opts) => startWorker(url, { ...workerOptions, execArgv: ["--import", "tsx"] }, {
        ...opts, storeRoot: false, hash: () => "test", check: () => ({ current: true, reason: "test-bundle", bundle }),
      }),
    }));
    assert.equal(generation.source, "worker");
    assert.deepEqual(portable(generation.facts, worker.root), portable(expected, inline.root));
    const started = rows.find((row) => row.step === "read_plane.worker_started");
    assert.equal(started?.extra?.bundled, true, "the worker isolate ran the bundle");
    assert.ok(Number(started?.extra?.loaded_modules) > 0);
  });
});

test("W1-T17669 criterion 1: an untrusted worker entry is rejected before import", async () => {
  const selected = tickReadWorkerUrl().href;
  const untrusted = "data:text/javascript," + encodeURIComponent(
    "import { parentPort } from 'node:worker_threads'; parentPort.postMessage('untrusted entry imported');");
  for (const entry of [untrusted, `${selected}?untrusted`, `${selected}#untrusted`]) {
    const worker = new Worker(tickReadWorkerBoot(selected), { eval: true, execArgv: [], workerData: { entry } });
    const messages: unknown[] = [];
    let failure: Error | undefined;
    worker.on("message", (message) => messages.push(message));
    worker.on("error", (error) => { failure = error; });
    try {
      const code = await new Promise<number>((resolve) => worker.once("exit", resolve));
      assert.equal(messages.length, 0, "the untrusted module must never execute its import side effect");
      assert.match(failure?.message ?? "", /untrusted read-plane worker entry/);
      assert.notEqual(code, 0);
    } finally {
      await worker.terminate();
    }
  }
});

test("W1-T9722: the boot registers tsx only for a TypeScript entry", () => {
  const ts = tickReadWorkerBoot(pathToFileURL(join(REPO_ROOT, ENTRY)).href);
  assert.match(ts, /tsx/);
  assert.match(ts, /registerHooks/);
  const bundled = tickReadWorkerBoot("file:///tree/dist/child-entries/worker-lib-tick-read-worker.mjs");
  assert.equal(/tsx/.test(bundled), false, "a bundle loads under plain node");
});

test("W1-T9722: the start row leaves an uncounted module total absent, never zero", () => {
  const key = "__rmdTickReadLoadedModules";
  const saved = (globalThis as Record<string, unknown>)[key];
  delete (globalThis as Record<string, unknown>)[key];
  try {
    const facts = tickReadWorkerStartFacts();
    assert.equal("loaded_modules" in facts, false);
    assert.equal("entry" in facts, false, "no workerData on the main thread, so no entry");
    assert.equal(facts.bundled, false);
    assert.ok(Number(facts.heap_used_bytes) > 0);
    assert.equal(tickReadWorkerStartFacts({ entry: pathToFileURL(join(REPO_ROOT, "src", "run-task.ts")).href }).entry, "src/run-task.ts",
      "the row names the entry the worker was started from, tree-relative");
    assert.equal(tickReadWorkerStartFacts({ entry: "data:text/javascript,0" }).entry, "data:text/javascript,0");
  } finally {
    if (saved !== undefined) (globalThis as Record<string, unknown>)[key] = saved;
  }
});

test("W1-T9722: the moved open-PR views stay fail-soft when the main plan cannot be read", async () => {
  const dir = makeTempDir("tick-read-worker-unreadable-plan");
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    writeFileSync(ledgerPath, "");
    const mainPlanPath = join(dir, "tasks.yaml");
    writeFileSync(mainPlanPath, "[]\n");
    let asked = 0;
    const views = await buildOpenPrViewsAsync("o", "r", ledgerPath, {
      fetchAsync: async () => [], requiredContexts: () => ["ci-gate"], readCiGateRequired: () => [], mainPlanPath,
      readMainPlan: () => { asked++; throw new Error("the main plan is unreadable"); },
    });
    assert.equal(asked, 1, "the plan read was attempted");
    assert.deepEqual(views, [], "an unreadable plan only disables trailer repair; the read itself completes");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
