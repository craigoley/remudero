#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { listRuleSuites } from "../src/lib/ci-parity.ts";
import { lowPriorityCommand, pressureWidth, readHostPressure } from "../src/lib/test-slot.ts";
import { repoSnapshot } from "../test/helpers/repo-snapshot.ts";
import { isMainModule } from "./lib/argv.mjs";
import { recordRuleSuiteReads, ruleSuiteShadowLine } from "./record-rule-suite-reads.mjs";
import { balanceFilesByDuration, boundedNodeTestArgs, loadManifest, medianMeasuredDurationMs, weightedDurationMs } from "./test-tier-manifest.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

export function ruleSuites(repoRoot = root) {
  return listRuleSuites(repoRoot);
}

// The spec reporter, named: W1-T7848's failed-suite reader parses its `✖ failing tests:` block.
const suiteArgs = (suite, repoRoot) => boundedNodeTestArgs(["--test", "--test-reporter=spec", "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts", suite], repoRoot);
/** One suite's child, started under `nice` (and `ionice` where it exists) so concurrent preflights yield the cores
 *  (W1-T11939); the wrapper execs the same pid, so the exit status and signals are the suite's own. */
export const suiteCommand = (suite, repoRoot) => lowPriorityCommand(process.execPath, suiteArgs(suite, repoRoot));

/** Record one suite's outcome; `true` when it failed. */
function reportSuite(suite, result) {
  if (result.error) {
    console.error(`rule-checks: ${suite}: ${result.error.message}`);
    return true;
  }
  if (result.status !== 0) {
    console.error(`rule-checks: ${suite}: failed (${result.status ?? result.signal ?? "unknown status"})`);
    return true;
  }
  return false;
}

/** A failing run's last line names every failed suite, in population order (W1-T7848): the sweep's
 *  base-reproduction probe reads it. */
function finish(suites, failedSet) {
  const failed = suites.filter((suite) => failedSet.has(suite));
  if (failed.length === 0) return 0;
  console.error(`rule-checks: failed suites: ${failed.join(" ")}`);
  return 1;
}

/** W1-T12401 — time one suite child from spawn to exit. `invoke` starts it and returns its result, or a
 *  promise of one; the helper never touches the child's arguments or environment. */
export function timedSuiteRun(invoke, now = () => performance.now()) {
  const started = now();
  const settle = (result) => ({ result, ms: Math.round(now() - started) });
  const outcome = invoke();
  return typeof outcome?.then === "function" ? outcome.then(settle) : settle(outcome);
}

/** The one timing line per suite: stdout, so the stderr verdict lines and the closing line keep their place. */
const reportTime = (suite, ms) => console.log(`rule-checks: ${suite}: ${ms} ms`);

/** Execute one file per child process, one at a time. Node's multi-file test runner may schedule files
 *  concurrently inside one runner; each suite here keeps a process of its own. */
export function runRuleSuites(repoRoot = root, run = spawnSync, now, suites = ruleSuites(repoRoot), runOrder = suites) {
  const failed = new Set();
  for (const suite of runOrder) {
    console.log(`rule-checks: ${suite}`);
    const { file, args } = suiteCommand(suite, repoRoot);
    const { result, ms } = timedSuiteRun(() => run(file, args, { cwd: repoRoot, stdio: "inherit" }), now);
    reportTime(suite, ms);
    if (reportSuite(suite, result)) failed.add(suite);
  }
  return finish(suites, failed);
}

/** Run one suite with its output captured, so concurrent suites never interleave their lines. */
export function spawnSuiteCaptured(suite, repoRoot, env = process.env) {
  return new Promise((resolve) => {
    const chunks = [];
    const { file, args } = suiteCommand(suite, repoRoot);
    const child = spawn(file, args, { cwd: repoRoot, env, stdio: ["ignore", "pipe", "pipe"] });
    const output = () => Buffer.concat(chunks).toString();
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    // A child that never starts emits `error` and may never emit `close`; the first settles the suite.
    child.once("error", (error) => resolve({ status: null, error, output: output() }));
    child.once("close", (status, signal) => resolve({ status, signal, output: output() }));
  });
}

/** One pressure reading, or undefined when the sampler cannot answer — the width then stays where it is. */
function samplePressure(pressure) {
  try {
    return pressure();
  } catch {
    // An unreadable pressure source is no reading: pressureWidth keeps the current width, never zero (W1-T11939).
    return undefined;
  }
}

/** 134 suites one at a time took ~11 of light-gates' 15 minutes, and 3 of 55 runs hit that ceiling (2026-10-29).
 *  Still one file per child process, `concurrency` at a time; each suite prints its header and output as one
 *  block when it ends, and the closing line is the same as {@link runRuleSuites}'. Given a `pressure` sampler
 *  (W1-T11939), the width is re-derived from host pressure at the start and whenever a suite ends — up when the
 *  host is idle, down when it is busy, never below one; `concurrency` is only the width an unreadable sample keeps.
 *  With `rerunAlone` (W1-T12003), a suite that failed while another suite was in flight is run once more, alone,
 *  after the pass: green alone passes it, red alone fails it as before. A suite that already ran alone is not rerun. */
export async function runRuleSuitesConcurrently(repoRoot = root, { concurrency = 1, run = spawnSuiteCaptured, write = (text) => process.stdout.write(text), pressure, now, rerunAlone = false, suites = ruleSuites(repoRoot), runOrder = suites } = {}) {
  const failed = new Set();
  const running = new Set();
  const shared = new Set();
  const passMs = new Map();
  let width = Math.max(1, concurrency);
  let next = 0;
  let inFlight = 0;
  const writeOutput = (output) => { if (output) write(output.endsWith("\n") ? output : `${output}\n`); };
  await new Promise((resolve, reject) => {
    const settle = (suite, { result, ms }) => {
      inFlight--;
      running.delete(suite);
      passMs.set(suite, ms);
      console.log(`rule-checks: ${suite}`);
      writeOutput(result.output);
      reportTime(suite, ms);
      if (reportSuite(suite, result)) failed.add(suite);
      launch();
    };
    const launch = () => {
      if (pressure !== undefined) width = pressureWidth(samplePressure(pressure), width, inFlight);
      while (next < runOrder.length && inFlight < width) {
        const suite = runOrder[next++];
        inFlight++;
        if (running.size > 0) for (const peer of [suite, ...running]) shared.add(peer);
        running.add(suite);
        Promise.resolve().then(() => timedSuiteRun(() => run(suite, repoRoot), now)).then((timed) => settle(suite, timed)).catch(reject);
      }
      if (next >= runOrder.length && inFlight === 0) resolve();
    };
    launch();
  });
  if (rerunAlone) await rerunSharedReds(suites, failed, shared, passMs, { repoRoot, run, now, writeOutput });
  return finish(suites, failed);
}

/** W1-T12003 — rerun each suite that failed beside others, once and one at a time, in population order. A suite
 *  green alone leaves `failed` and prints RERUN-GREEN with both durations; one red alone stays failed, with the
 *  output of both runs printed. The closing count line comes before the failed-suites line, which stays last. */
async function rerunSharedReds(suites, failed, shared, passMs, { repoRoot, run, now, writeOutput }) {
  const reds = suites.filter((suite) => failed.has(suite) && shared.has(suite));
  let green = 0;
  for (const suite of reds) {
    console.log(`rule-checks: ${suite}: rerun alone`);
    const { result, ms } = await timedSuiteRun(() => run(suite, repoRoot), now);
    writeOutput(result.output);
    const durations = `${passMs.get(suite)} ms in the concurrent pass, ${ms} ms alone`;
    if (reportSuite(suite, result)) {
      console.error(`rule-checks: ${suite}: still red alone (${durations})`);
      continue;
    }
    green += 1;
    failed.delete(suite);
    console.log(`rule-checks: RERUN-GREEN ${suite}: ${durations}`);
  }
  console.log(`rule-checks: reran ${reds.length} suites alone: ${green} green alone, ${reds.length - green} still red`);
}

/** How many suites `--run` executes at once: `RMD_RULE_SUITE_CONCURRENCY` when it is a positive integer,
 *  else the machine's available parallelism. */
export function ruleSuiteConcurrency(env = process.env, cores = availableParallelism()) {
  const raw = env.RMD_RULE_SUITE_CONCURRENCY;
  if (raw !== undefined && /^[1-9]\d*$/.test(raw)) return Number(raw);
  return Math.max(1, cores);
}

/** The host-pressure sampler `--run` follows, or undefined when `RMD_RULE_SUITE_CONCURRENCY` pins the width. */
export function ruleSuitePressure(env = process.env) {
  const raw = env.RMD_RULE_SUITE_CONCURRENCY;
  return raw !== undefined && /^[1-9]\d*$/.test(raw) ? undefined : () => readHostPressure();
}

/** W1-T12003 — whether `--run` reruns a suite red beside others alone: yes, except in hosted CI, which runs every
 *  suite once and stays the gate for a suite that is red only beside others. */
export function ruleSuiteRerunsAlone(env = process.env) {
  return env.GITHUB_ACTIONS !== "true";
}

/** The middle of an ascending list; the mean of the two middles when its length is even. */
function median(sorted) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/** Use the same manifest fallback and longest-processing-time allocator as the test-tier lane. */
export function ruleShardPlan(suites, manifest, measurements) {
  const valid = measurements.filter(value => Number.isFinite(value) && value > 0).sort((a, b) => a - b);
  if (valid.length === 0) throw new Error("rule-checks: no valid hosted wall-time measurements");
  const targetMs = median(valid);
  const fallbackMs = medianMeasuredDurationMs(manifest);
  const totalMs = suites.reduce((sum, suite) => sum + weightedDurationMs(suite, manifest, fallbackMs), 0);
  const shardCount = Math.max(1, Math.min(suites.length, Math.ceil(totalMs / targetMs)));
  return { targetMs, shards: balanceFilesByDuration(suites, manifest, shardCount) };
}

function repoShardPlan(repoRoot) {
  const manifest = loadManifest(join(repoRoot, "scripts/test-tier-manifest.json"));
  const samples = JSON.parse(readFileSync(join(repoRoot, "scripts/rule-checks-wall-time-baseline.json"), "utf8"));
  const suites = ruleSuites(repoRoot);
  return { suites, ...ruleShardPlan(suites, manifest, samples.map(sample => sample.milliseconds)) };
}

/** Interleave the balanced shards in path order within each shard. On #21777, the
 * three most expensive censuses took longer when they started together on hosted runners.
 * Any idle worker can still take the next suite under the shared pressure limit. */
function interleaveShards(shards) {
  const queues = shards.map(shard => [...shard].sort().reverse());
  const order = [];
  while (queues.some(queue => queue.length > 0)) {
    for (const queue of queues) if (queue.length > 0) order.push(queue.pop());
  }
  return order;
}

/** W1-T12401 — `--measure-starts <n> [suite]`: start one suite child `n` times, one after another, in the
 *  caller's environment (no `env` of its own, so a NODE_COMPILE_CACHE is measured only when the caller sets
 *  one), and print each start, then the median and the min and max. Exits 1 when any start fails. */
export function measureSuiteStarts(n, suite, { repoRoot = root, run = spawnSync, now } = {}) {
  const times = [];
  let failed = false;
  for (let start = 1; start <= n; start += 1) {
    const { result, ms } = timedSuiteRun(() => run(process.execPath, suiteArgs(suite, repoRoot), { cwd: repoRoot, stdio: "ignore" }), now);
    console.log(`rule-checks: measure-starts: ${suite}: start ${start}/${n}: ${ms} ms`);
    if (reportSuite(suite, result)) failed = true;
    times.push(ms);
  }
  const sorted = [...times].sort((a, b) => a - b);
  console.log(`rule-checks: measure-starts: ${suite}: n=${n} median ${median(sorted)} ms, min ${sorted[0]} ms, max ${sorted.at(-1)} ms`);
  return failed ? 1 : 0;
}

const USAGE = "usage: node --import tsx scripts/list-rule-suites.mjs [--list|--run] | --measure-starts <n> [suite] | --refresh-reads | [--list|--run] --scope <base> | --run --shard <k/N|all> | --shard-count";

/** The CLI: `--list` (the default) prints the population, `--run` executes it at a width that follows host
 *  pressure, starting from {@link ruleSuiteConcurrency}, or one at a time through an injected `run`, and
 *  `--measure-starts <n> [suite]` times `n` starts of one suite (the population's first when none is named). */
export function main(argv, run, concurrency = ruleSuiteConcurrency(), runConcurrently = runRuleSuitesConcurrently, pressure = ruleSuitePressure(), rerunAlone = ruleSuiteRerunsAlone(), options = {}) {
  const loadShardPlan = options.loadShardPlan ?? repoShardPlan;
  if (argv.length === 1 && argv[0] === "--shard-count") {
    console.log(loadShardPlan(root).shards.length);
    return 0;
  }
  if (argv[0] === "--run" && argv[1] === "--shard") {
    if (argv.length === 3 && argv[2] === "all") {
      if (process.env.RMD_RULE_REPO_SNAPSHOT) repoSnapshot(root);
      const { shards, suites, targetMs } = loadShardPlan(root);
      console.log(`rule-checks: running ${suites.length} suites in ${shards.length} shards (target ${targetMs} ms)`);
      const runOrder = interleaveShards(shards);
      if (run !== undefined || concurrency === 1) return runRuleSuites(root, run ?? spawnSync, undefined, suites, runOrder);
      return runConcurrently(root, { concurrency, pressure, rerunAlone, suites, runOrder });
    }
    const match = argv.length === 3 && /^([1-9]\d*)\/([1-9]\d*)$/.exec(argv[2]);
    if (!match) {
      console.error(USAGE);
      return 2;
    }
    const { shards } = loadShardPlan(root);
    const suites = shards[Number(match[1]) - 1];
    if (Number(match[2]) !== shards.length || !suites?.length) {
      console.error(`rule-checks: shard ${argv[2]} does not exist in the ${shards.length}-shard plan`);
      return 2;
    }
    if (run !== undefined || concurrency === 1) return runRuleSuites(root, run ?? spawnSync, undefined, suites);
    return runConcurrently(root, { concurrency, pressure, rerunAlone, suites });
  }
  if (argv[0] === "--measure-starts") {
    const [, count, suite = ruleSuites()[0], ...extra] = argv;
    if (!/^[1-9]\d*$/.test(count ?? "") || extra.length > 0) {
      console.error(USAGE);
      return 2;
    }
    return measureSuiteStarts(Number(count), suite, { run: run ?? spawnSync });
  }
  if (argv.length === 1 && argv[0] === "--refresh-reads") {
    const { repoRoot = root, suites = ruleSuites(repoRoot) } = options;
    return recordRuleSuiteReads(repoRoot, suites, suiteArgs);
  }
  const scopeAt = argv.indexOf("--scope");
  const base = scopeAt < 0 ? undefined : argv[scopeAt + 1];
  const modes = argv.filter((_, i) => scopeAt < 0 || (i !== scopeAt && i !== scopeAt + 1));
  if ((scopeAt >= 0 && (!base || base.startsWith("-"))) || modes.length > 1 ||
      modes.some((arg) => arg !== "--run" && arg !== "--list")) {
    console.error(USAGE);
    return 2;
  }
  if (base !== undefined) {
    console.log(ruleSuiteShadowLine(root, ruleSuites, base));
  }
  if (modes[0] === "--run") {
    if (run !== undefined || concurrency === 1) return runRuleSuites(root, run ?? spawnSync);
    return runConcurrently(root, { concurrency, pressure, rerunAlone });
  }
  if (base === undefined || modes[0] === "--list") {
    for (const suite of ruleSuites()) console.log(suite);
  }
  return 0;
}

if (isMainModule(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
