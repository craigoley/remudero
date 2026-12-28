#!/usr/bin/env node
// scripts/flake-screen.mjs — a test file a pull request ADDS runs again and again, under load,
// before the pull request can merge.
//
// WHY: main went red three times on 2026-10-10 (about 1,170 PR-minutes held), and each red test
// was ADDED by a pull request whose own CI ran it ONCE, and passed. Selection was not the gap.
//   - a-starved-plan-pr-preflight-leg-times-out-and-is-asked-again (#10660) passed on its PR and
//     on four main runs, then failed both attempts at f76df1f45 (CI run 38059460748).
//   - a-missing-memory-ledger-never-reads-as-empty (#10344) raced a clock tick; first red dbca9031a.
// Replayed at their parents through {@link screen}, both went red within two minutes on a Mac.
//
// HOW MANY RUNS: no constant. The screen spends the time the pull request already waits for its
// slowest required lane: the coverage makespan the committed ledgers predict, from the packer the
// coverage shards use. A fast file repeats hundreds of times, a slow one a few, each at least once.
// That window opened when the JOB did (the admission step's started_ms output, handed in as
// RMD_JOB_STARTED_MS; never GITHUB_ENV, which a suite replaying that step rewrites), so whatever shard 1 ran
// first — the ~14-minute guard mutation on a ci.yml diff — is paid out of it. Measured from the
// screen's own start, the two summed past the 35-minute cap and cancelled #11308's shard 1.
// HOW MUCH LOAD: twice availableParallelism() copies at once. MEASURED on a 10-core Mac at #10660's
// tree: 8 copies passed 197 runs in a row; 16 and 20 copies failed it in 9-20 s, 4 trials of 4.
//
// MEMORY BOUNDS THAT LOAD (W1-T16863): the runner was shut down (exit 143, no test result) at #20917
// and #21093, each screening one heavy added suite 8 at a time, and a fix round was sent after a red no
// diff could mend. So each file first runs once alone, and the width is what free memory can hold.
//
// SCOPE: only files the pull request ADDS. A modified file can carry an inherited flake the screen
// cannot tell from a new one. A push, a merge group and every shard but 1 screen nothing.

import { spawn as spawnChild, spawnSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { availableParallelism, freemem } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CI_COVERAGE_SHARD_COUNT } from "./coverage-floor.mjs";
import { isMainModule, parseArgv } from "./lib/argv.mjs";
import { closeJudgedRun, judgedNodeTestArgs, prepareJudgedRun } from "./pure-test-pool.mjs";
import {
  COVERAGE_SHARD_WORKERS,
  instrumentedManifest,
  listTestFiles,
  loadManifest,
  packFilesByMakespan,
  predictMakespanMs,
  reportManifestFallbacks,
} from "./test-tier-manifest.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** Test files (`test/**\/*.test.ts`) that `base...HEAD` adds and that exist in the tree. */
export function addedTestFiles(base, { cwd = ROOT, spawn = spawnSync } = {}) {
  const r = spawn("git", ["diff", "--name-only", "--diff-filter=A", `${base}...HEAD`, "--", "test"], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git diff against ${base} failed: ${String(r.stderr ?? "").trim()}`);
  return r.stdout.split("\n").filter((f) => f.endsWith(".test.ts") && existsSync(join(cwd, f))).sort();
}

/** The predicted wall time of the slowest coverage shard: the time a pull request already waits.
 *  W1-T14648: packed at the coverage lane's own width, CI_COVERAGE_SHARD_COUNT, not the ci lane's. */
export function screenBudgetMs(root = ROOT) {
  const manifest = instrumentedManifest(
    loadManifest(join(root, "scripts/test-tier-manifest.json")),
    loadManifest(join(root, "scripts/test-tier-coverage-manifest.json")),
  );
  const testFiles = listTestFiles(root);
  reportManifestFallbacks(testFiles, manifest);
  const shards = packFilesByMakespan(testFiles, manifest, CI_COVERAGE_SHARD_COUNT, COVERAGE_SHARD_WORKERS);
  return Math.max(0, ...shards.map((files) => predictMakespanMs(files, manifest, COVERAGE_SHARD_WORKERS)));
}

/** Milliseconds this job has spent since `startedMs` (ci.yml's RMD_JOB_STARTED_MS), or `undefined`
 *  when the stamp is absent or unreadable — the caller then says it is screening the full window. */
export function jobSpentMs(startedMs, nowMs) {
  const started = Number(startedMs);
  if (!startedMs || !Number.isFinite(started) || started <= 0) return undefined;
  return Math.max(0, nowMs - started);
}

/** One `node --test` run of `file`, with the same preloads the suite runs under. Judged
 *  (scripts/pure-test-pool.mjs): a run whose file exits 0 before its own summary is a failed run. */
export function runTestFile(file, root = ROOT) {
  return new Promise((done) => {
    const judged = prepareJudgedRun();
    const args = judgedNodeTestArgs(["--test", "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts", "--test-reporter=tap", file], judged.args);
    // A run under a parent `node --test` inherits NODE_TEST_CONTEXT and reports to it, exiting 0 on a failure.
    const { NODE_TEST_CONTEXT: _parent, ...env } = process.env;
    const child = spawnChild(process.execPath, args, { cwd: root, env: { ...env, ...judged.env }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (code, signal) => {
      const judge = closeJudgedRun(judged, [file], { status: code ?? (signal ? 1 : 0), root, role: "screen", prefix: "flake-screen", log: () => {} });
      done({ ok: judge.status === 0, output: `${output}\n${judge.line}\n` });
    });
  });
}

const MEMORY_SAMPLE_MS = 100;

/** How many of `concurrency` copies fit in three quarters of `freeBytes`, each taking `runBytes`; never
 *  below one. The spare quarter covers a run that peaks between samples. */
export function memoryWidth(concurrency, freeBytes, runBytes) {
  if (runBytes <= 0) return concurrency;
  return Math.max(1, Math.min(concurrency, Math.floor((freeBytes * 0.75) / runBytes)));
}

/** One run of `file` with nothing beside it, and the most free memory it was seen to take. */
async function measuredRun(file, runFile, freeMemory) {
  const before = freeMemory();
  let lowest = before;
  const sample = () => (lowest = Math.min(lowest, freeMemory()));
  const timer = setInterval(sample, MEMORY_SAMPLE_MS);
  try {
    const result = await runFile(file);
    sample();
    return { result, free: before, bytes: before - lowest };
  } finally {
    clearInterval(timer);
  }
}

/**
 * Runs `files` round-robin on `concurrency` slots until `budgetMs` has passed and every file has
 * run once, or until a run fails. Returns each file's pass count and the first failure.
 * With `freeMemory`, each file first runs alone and `concurrency` narrows to what memory holds; those
 * solo runs stop after a quarter of the budget, and every file still runs on the slots.
 */
export async function screen({ files, budgetMs, concurrency, runFile, now = Date.now, freeMemory, onNarrow, log = console.log }) {
  const passes = new Map(files.map((f) => [f, 0]));
  // #15638: a run started whenever any budget was left, so a ~67 s suite (far longer under the screen's own load)
  // overran the budget into the job's 35-minute cancel. A repeat starts only if that file's slowest run still fits.
  const slowestMs = new Map(files.map((f) => [f, 0]));
  const started = now();
  let next = 0;
  let failure;
  let live = 0;
  const run = async (file) => {
    const free = (freeMemory ?? freemem)();
    log(`flake-screen: starting ${file} — ${Math.round(free / 2 ** 20)} MiB free, ${live + 1} live copies.`);
    live++;
    try {
      return await runFile(file);
    } finally {
      live--;
    }
  };
  const record = (file, result, runStarted) => {
    slowestMs.set(file, Math.max(slowestMs.get(file), now() - runStarted));
    if (result.ok) passes.set(file, passes.get(file) + 1);
    else failure ??= { file, passesBefore: passes.get(file), output: result.output };
  };
  let width = concurrency;
  if (freeMemory !== undefined && concurrency > 1) {
    for (const [i, file] of files.entries()) {
      if (failure !== undefined || (i > 0 && now() - started >= budgetMs / 4)) break;
      const runStarted = now();
      const { result, free, bytes } = await measuredRun(file, run, freeMemory);
      record(file, result, runStarted);
      const fits = memoryWidth(concurrency, free, bytes);
      if (fits < width) {
        width = fits;
        onNarrow?.({ file, width, bytes, free });
      }
    }
  }
  const slot = async () => {
    while (failure === undefined && files.length > 0) {
      const file = files[next % files.length];
      if (next >= files.length && now() - started + slowestMs.get(file) > budgetMs) break;
      next++;
      const runStarted = now();
      record(file, await run(file), runStarted);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, width) }, slot));
  return { passes, failure };
}

export async function main(argv, deps = {}) {
  const { values } = parseArgv(argv, { shard: { type: "string" }, list: { type: "boolean" } }, { allowPositionals: false });
  const env = deps.env ?? process.env;
  const root = deps.root ?? ROOT;
  const log = deps.log ?? console.log;
  if (!env.GITHUB_BASE_REF) {
    if (!values.list) log("flake-screen: no pull-request base (a push, a merge group, or a dispatch) — nothing was added to screen.");
    return 0;
  }
  const files = addedTestFiles(`origin/${env.GITHUB_BASE_REF}`, { cwd: root, spawn: deps.spawn });
  if (values.list) {
    for (const f of files) log(f);
    return 0;
  }
  if (values.shard !== "1" || files.length === 0) {
    log(`flake-screen: shard ${values.shard ?? "?"} — ${files.length} added test file(s); shard 1 screens them.`);
    return 0;
  }
  const makespanMs = deps.budgetMs ?? screenBudgetMs(root);
  const spentMs = jobSpentMs(env.RMD_JOB_STARTED_MS, (deps.now ?? Date.now)());
  const budgetMs = Math.max(0, makespanMs - (spentMs ?? 0));
  const concurrency = deps.concurrency ?? 2 * availableParallelism();
  const windowText = spentMs === undefined
    ? "the predicted coverage makespan; no RMD_JOB_STARTED_MS, so none of it is counted as spent"
    : `the predicted coverage makespan of ${Math.round(makespanMs / 1000)}s, less ${Math.round(spentMs / 1000)}s this job already ran`;
  log(`flake-screen: ${files.length} added test file(s), ${concurrency} at a time, for ${Math.round(budgetMs / 1000)}s (${windowText}).`);
  const { passes, failure } = await screen({
    files,
    budgetMs,
    concurrency,
    log,
    runFile: deps.runFile ?? ((f) => runTestFile(f, root)),
    now: deps.now,
    freeMemory: deps.freeMemory ?? freemem,
    onNarrow: ({ file, width, bytes, free }) => log(
      `flake-screen: ${width} at a time, not ${concurrency} — one run of ${file} takes ${Math.round(bytes / 2 ** 20)} MiB of ${Math.round(free / 2 ** 20)} MiB free.`,
    ),
  });
  for (const [file, n] of passes) log(`flake-screen: ${file} passed ${n} run(s).`);
  if (failure === undefined) return 0;
  log(failure.output);
  const line = `FLAKE-SCREEN: ${failure.file} failed after ${failure.passesBefore} passing run(s) — a test this pull request adds is nondeterministic.`;
  log(line);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `- ${line}\n`);
  return 1;
}

if (isMainModule(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
