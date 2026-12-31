#!/usr/bin/env node
// scripts/test-tier-manifest.mjs — per-test-file duration ledger and fast/slow tiering (W1-T2904).
//
// WHY: ci.yml's `ci` matrix shards `test/**/*.test.ts` by FILE COUNT, which cannot balance a
// suite where one file (test/run-task.test.ts, ~58s) sits wherever its hash lands while most
// finish in well under a second. The human-readable Node reporters are not a stable API, so CI
// pairs TAP with scripts/test-duration-reporter.mjs, which consumes the test runner's structured
// `test:complete` events and records their file and duration_ms fields.
//
// THIS FILE is the manifest side: a recorded `durationMs` per test-file path
// (scripts/test-tier-manifest.json), `tierForDuration`, and (until W1-T4430) a `--check` mode
// that refused a test file the manifest had never heard of.
//
// W1-T4430 — AN ABSENT FILE IS THE FAST TIER, PERIOD, SO A NEW TEST NEVER TOUCHES THE MANIFEST.
// MEASURED: this JSON file was the single most-conflicted file in the repo (changed by 46 of the
// 150 most recent merged PRs) precisely because the retired `--check` demanded a seeded row for
// every new test file, and `hooks/pre-commit` supplied it — two independent PRs adding tests
// collided on the same JSON keys every time. `--check` now refuses the OPPOSITE condition: a row
// that NAMES A FILE THAT DOES NOT EXIST (see {@link findGhostRows}), which is the one thing left
// that can go wrong once nothing routinely writes a placeholder. `hooks/pre-commit` no longer
// seeds; the manifest's only writer is now `flake-retry-aggregate`'s reviewed `--adopt` (design
// iii below), so an entry only ever exists once someone has actually reviewed a measurement of it.
//
// `--seed` still exists for that reviewed writer to use, but nothing in this repo's own hooks or
// CI calls it anymore. `--select-all` and `--run` likewise stopped refusing an untiered file —
// {@link tierFiles} already defaults a missing entry to duration 0 (fast), so refusing execution
// on that same absence was blocking the exact case this task makes normal.
//
// CI writes per-shard evidence outside the checkout and `--record-evidence` merges that evidence
// into a separate proposal artifact. Applying that proposal remains a reviewed baseline change; a
// running job never dirties its checkout.
//
// W1-T3699: the proposal artifact had zero consumers, so 300 of 1,566 files stayed at duration 0
// forever and the SHARD ALLOCATOR (not `tierForDuration`) treated each as free. Three additions,
// scoped to this file: (a) `weightedDurationMs`/`medianMeasuredDurationMs` make the allocator
// weigh an unmeasured file at the ledger's measured median rather than zero; (b) `unmeasuredSummary`
// and the default summary line make the blind spot readable instead of hand-derived; (c)
// `proposalIsMaterial` (wired to `--propose`) decides whether a proposal actually differs enough
// from what is committed to be worth a pull request — the gating a future "open the PR" rung needs.
// That rung itself (downloading CI's proposal artifact and calling it) is not part of this change.
//
// Why: recon-2026-09-05 R-40 — plan/tasks.d/W1-T2904-*.yaml; plan/tasks.d/W1-T3699-*.yaml.

import { appendFileSync, readFileSync, writeFileSync, readdirSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  clockShiftArgs, POOL_ISOLATION_FLAG, RUN_PAST_DEADLINE, UNREPORTED_FILE_PREFIX,
  runShardWithPool, spawnJudgedRun, spawnWithinTestDeadline, testFilesInArgv, unfinishedTestFiles,
} from "./pure-test-pool.mjs";
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_MANIFEST_RELATIVE_PATH = "scripts/test-tier-manifest.json";

/** W1-T4436: the ONE shard count every caller of this script derives when it does not pass its
 *  own `--shard <index>/<count>` (ci.yml's matrices always do — this is the fallback for a local
 *  or CI-aggregator invocation that only ever names a total, never a specific shard). Mirrors
 *  ci.yml's `ci` and `coverage-ratchet` matrices' own `strategy.matrix.shard` length; the two
 *  move together by hand, the same as every other cross-file CI constant in this repo (e.g.
 *  ci.yml's own HEAVY-band timeouts against ci-gate.yml's WAIT_CAP_SECONDS). */
export const DEFAULT_CI_SHARD_COUNT = 8;

/** A test file at or above this duration (ms) is SLOW. Chosen well below
 *  `test/run-task.test.ts`'s measured ~58s and `test/serve.live-state.test.ts`'s measured ~40s
 *  (both recorded in the shipped manifest) and well above the sub-second common case, so an
 *  ordinary file stays fast and only genuinely long-running files move tiers. */
export const DEFAULT_SLOW_THRESHOLD_MS = 5000;

/**
 * A HUNG FAST-TIER TEST FAILS BY NAME instead of holding its ci-shard to the job's 35-minute cancel.
 *
 * A fast-tier FILE is one whose whole recorded run is under the tier threshold, so one test inside it
 * running this many times that threshold is stuck, not slow (the longest top-level test across six
 * 2026-10-11 ci-shard logs, ~17,600 results, was 5.4 s). It is a backstop, not a tuning knob: it scales
 * with `thresholdMs`, a test that sets its own `timeout` keeps it, and `--test-force-exit` beside it
 * lets the process end once every test has a result, so a handle a timed-out test leaked cannot keep a
 * finished run alive. Neither can fire while the event loop is blocked synchronously.
 */
export const FAST_TIER_TEST_TIMEOUT_FACTOR = 24;

/** The node flags that bound a fast-tier run: a per-test timeout derived from the tier threshold,
 *  and an exit once every test has finished. */
export function fastTierHangBoundArgs(manifest) {
  const thresholdMs = Number.isFinite(manifest?.thresholdMs) && manifest.thresholdMs > 0 ? manifest.thresholdMs : DEFAULT_SLOW_THRESHOLD_MS;
  return [`--test-timeout=${thresholdMs * FAST_TIER_TEST_TIMEOUT_FACTOR}`, "--test-force-exit", forceExitChildStdoutSetupArg()];
}

/** The `--import` that switches piped stdout to blocking writes in a file child AND in the `node --test` runner
 *  itself, so `--test-force-exit` drops neither the child's last results before they reach the runner nor the
 *  runner's last verdicts and `# tests` footer before they reach its reader. Both tiers force-exit, so both carry it. */
export function forceExitChildStdoutSetupArg() {
  // Node 24 force-exits file children before their asynchronous result pipe drains. The v8
  // reporter uses stdout; blocking writes preserve its final results and per-file summary.
  // W1-T15754: the runner (no NODE_TEST_CONTEXT) force-exits the same way, with its TAP still queued for a
  // reader that fell behind (nodejs/node#64833); a pooled fast shard lost its footer and 19 verdicts so.
  // A process with file-backed or ignored stdout has no libuv handle; those writes are already
  // synchronous. Only piped stdout needs its handle switched to blocking mode.
  const childSetup = 'if (process.env.NODE_TEST_CONTEXT === "child-v8" || process.env.NODE_TEST_CONTEXT === undefined) process.stdout._handle?.setBlocking?.(true);';
  return `--import=data:text/javascript,${encodeURIComponent(childSetup)}`;
}

/** The same duration policy also prices already-resolved proof targets without discovering files again. */
export function derivedNodeTestTimeoutMs(files, manifest = {}, root = ".") {
  manifest ??= {};
  const threshold = Number.isFinite(manifest.thresholdMs) && manifest.thresholdMs > 0 ? manifest.thresholdMs : DEFAULT_SLOW_THRESHOLD_MS;
  const durations = files.map(file => manifestEntryFor(manifest,
    (isAbsolute(file) ? relative(root, file) : file).split(sep).join("/").replaceAll("\\", "/").replace(/^\.\//, "")));
  return Math.ceil(Math.max(threshold, ...durations.filter(ms => Number.isFinite(ms) && ms > 0)) * FAST_TIER_TEST_TIMEOUT_FACTOR);
}

/** Native local runners use the selected files' measured duration, with the existing fast-tier
 * floor and safety factor. This adds only a deadline: targets, reporters and admission stay intact.
 * Explicit finite positive caller bounds take precedence; zero must never silently disable it. */
export function boundedNodeTestArgs(args, root = ".", manifest, resolvedFiles) {
  if (!args.includes("--test")) return [...args];
  let explicit = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--test-name-pattern" || args[i] === "--test-skip-pattern") { i += 1; continue; }
    if (args[i] !== "--test-timeout" && !args[i].startsWith("--test-timeout=")) continue;
    const value = Number(args[i] === "--test-timeout" ? args[i + 1] : args[i].slice("--test-timeout=".length));
    if (!Number.isFinite(value) || value <= 0) throw new RangeError("test timeout must be finite and positive");
    explicit = true;
  }
  if (explicit) return [...args];
  manifest ??= loadManifest(join(root, DEFAULT_MANIFEST_RELATIVE_PATH));
  const timeout = derivedNodeTestTimeoutMs(resolvedFiles ?? testFilesInArgv(args, root), manifest, root);
  // Preserve the entry/reporter header without splitting an option from its value.
  let insertion = args.indexOf("--test") + 1;
  if (args[insertion] === "--test-reporter") insertion += 2;
  else if (args[insertion]?.startsWith("--test-reporter=")) insertion += 1;
  return [...args.slice(0, insertion), `--test-timeout=${timeout}`, ...args.slice(insertion)];
}

/**
 * A HUNG SLOW-TIER TEST FAILS BY NAME too. Unbounded, one stuck test held test-slow-shard (2/2) to its
 * 35-minute cancel on #15181 (2026-10-28): test/worker-containment.test.ts, recorded at 8 s, was still
 * in flight 5.5 minutes later and the shard reported only "cancelled". The longest top-level test across
 * seven 2026-10-28 slow-tier logs (~7,500 results) was 71 s; three minutes is 2.5x that, and short enough
 * that a hang late in a ~30-minute shard still fails inside the job ceiling. A test that sets its own
 * `timeout` keeps it.
 */
export const SLOW_TIER_TEST_TIMEOUT_MS = 180_000;

/** The node flags that bound a slow-tier run: a fixed per-test timeout and an exit once every test has finished. */
export function slowTierHangBoundArgs() {
  return [`--test-timeout=${SLOW_TIER_TEST_TIMEOUT_MS}`, "--test-force-exit", forceExitChildStdoutSetupArg()];
}

/**
 * W1-T12415 — A HUNG COVERAGE TEST FAILS BY NAME too. coverage-shard (4/8) on #14880 (2026-10-27, job
 * 122319121555) reported all eight results of test/operator-agent-gets-read-the-read-model.test.ts
 * by 16:36:08Z, but that file's child never exited, and the unbounded shard waited 41 minutes for
 * its 49-minute cancel. The coverage shard now carries the fast tier's duration policy
 * ({@link derivedNodeTestTimeoutMs} over the shard's files in the instrumented manifest), and the same
 * `--test-force-exit` and blocking-stdout child setup as the slow tier, so a file whose tests all have
 * results exits even if a handle stays open.
 *
 * The policy is capped. A full shard holds files whose whole instrumented run is many minutes, so the
 * uncapped value (24x the longest file) is hours. The cap is about 2x the longest healthy top-level
 * test measured under coverage: 305 s, across 79,539 top-level results in 16 successful coverage-shard
 * logs on 2026-11-16 (the six tests over 120 s set no timeout of their own, so the fast tier's 120 s
 * would fail them). Those 16 jobs spent at most 9 minutes before the test step, so a test that hangs
 * in the first 30 minutes of the test step fails by its name before {@link COVERAGE_SHARD_JOB_CEILING_MS}.
 */
export const COVERAGE_SHARD_TEST_TIMEOUT_CAP_MS = 10 * 60_000;

/** W1-T12415 — coverage-shard's `timeout-minutes` in ci.yml (the coverage-ratchet job), as milliseconds. */
export const COVERAGE_SHARD_JOB_CEILING_MS = 49 * 60_000;

/**
 * A COVERAGE RUNNER THAT PRINTED `# fail 0` CAN STILL HANG IN ITS OWN EXIT. On #20045, coverage-shard
 * (7/12) (2026-11-21, job 136996675838) and coverage-shard (4/12) (2026-11-22, job 137055015964) printed
 * every result and the stream end, but the wrapper never saw `node --test` close, and each idled to the
 * job ceiling. Their surviving processes were the wrapper, its tee and the `node --test` runner itself,
 * not a test's child. The runner leaves through `process.exit()` (`--test-force-exit`) straight after
 * the allocation-heavy coverage summary. On Node 24.22.3 that call can deadlock: the main thread joins
 * the V8 worker threads while a concurrent baseline (Sparkplug) or optimizing compile job waits on it for
 * a garbage collection (nodejs/node#64274, fixed upstream by 77fdeb6 on 2026-11-20, with no v24 release
 * carrying it yet). A local repro on 24.22.3 hung 8 of 400 runs with those two stacks, and 0 of 200 with
 * these flags. They must be on the command line, because NODE_OPTIONS rejects them. Drop them once the
 * pinned Node carries the fix.
 */
export const NODE_EXIT_DEADLOCK_WORKAROUND_ARGS = Object.freeze(["--no-concurrent-sparkplug", "--no-concurrent-recompilation"]);

/** The node flags that bound a coverage-shard run of `files`: a per-test timeout from the fast tier's
 *  duration policy, capped at {@link COVERAGE_SHARD_TEST_TIMEOUT_CAP_MS}, an exit once every test has finished,
 *  and {@link NODE_EXIT_DEADLOCK_WORKAROUND_ARGS}, so that exit cannot hang. */
export function coverageShardHangBoundArgs(files, manifest, root = ".") {
  const timeout = Math.min(derivedNodeTestTimeoutMs(files, manifest, root), COVERAGE_SHARD_TEST_TIMEOUT_CAP_MS);
  return [`--test-timeout=${timeout}`, ...slowTierHangBoundArgs().filter((arg) => !arg.startsWith("--test-timeout=")),
    ...NODE_EXIT_DEADLOCK_WORKAROUND_ARGS];
}

/** W1-T12415 — ci.yml's coverage shard sets this on scripts/test-with-retry.mjs to the instrumented
 *  duration manifest; the wrapper then bounds the shard's `node --test` run with {@link withCoverageHangBound}. */
export const COVERAGE_HANG_MANIFEST_ENV = "RMD_COVERAGE_HANG_MANIFEST";

/** `args` (a `node ... --test ...` argv) with {@link coverageShardHangBoundArgs} for its own test files
 *  inserted after `--test`, priced from the manifest at `manifestPath`. A missing or unreadable manifest
 *  throws: the shard must not run unbounded, or bounded by an empty manifest's guess. An explicit
 *  `--test-timeout` the caller wrote is kept, and nothing is added.
 *
 *  A file the instrumented manifest has never recorded is priced from the ordinary manifest under `root`, when that
 *  one is there. A shard at the shortest bound names its files that neither has recorded. Unpriced, such files left their shard at that bound: the clock-drift suite,
 *  recorded at 195 s, had 120 s for a test that needs 106 to 131 s once an even split gave it a shard of its own. */
export function withCoverageHangBound(args, manifestPath, root = ".", log = console.error) {
  if (!args.includes("--test") || args.some((arg) => arg === "--test-timeout" || arg.startsWith("--test-timeout="))) return [...args];
  const manifest = JSON.parse(readFileSync(resolve(root, manifestPath), "utf8"));
  if (!manifest || typeof manifest.files !== "object") throw new Error(`${manifestPath} is not a duration manifest`);
  const files = testFilesInArgv(args, root);
  const ordinary = loadManifest(resolve(root, DEFAULT_MANIFEST_RELATIVE_PATH));
  const priced = { ...manifest, files: { ...ordinary.files, ...manifest.files } };
  const unpriced = files.filter((file) => !(manifestEntryFor(priced, isAbsolute(file) ? relative(root, file) : file) > 0));
  if (unpriced.length > 0 && derivedNodeTestTimeoutMs(files, priced, root) === derivedNodeTestTimeoutMs([], priced, root)) {
    log(`test-tier-manifest: shortest per-test bound, with no recorded duration for ${unpriced.length} file(s): ${unpriced.join(", ")}`);
  }
  const at = args.indexOf("--test") + 1;
  return [...args.slice(0, at), ...coverageShardHangBoundArgs(files, priced, root), ...args.slice(at)];
}

/** W1-T11206 — test-slow-shard's `timeout-minutes` in ci.yml, as milliseconds. A shard cancelled at
 *  this ceiling prints nothing, so the shard count below keeps every shard well inside it. */
export const SLOW_TIER_JOB_CEILING_MS = 35 * 60_000;

/** W1-T18318 — ci-shard's `timeout-minutes` in ci.yml, as milliseconds. */
export const FAST_TIER_JOB_CEILING_MS = 35 * 60_000;

export function tierDeadlineMs(tier, env, log) {
  if (env.GITHUB_ACTIONS !== "true") return undefined;
  try {
    const { mtimeMs, birthtimeMs } = statSync(env.GITHUB_EVENT_PATH);
    // Actions rewrites the payload before each step. Its inode keeps the first write's time.
    // Fall back to mtime where the filesystem supplies no birth time.
    const started = Math.min(mtimeMs, birthtimeMs || mtimeMs);
    const elapsed = Math.max(1, Date.now() - started);
    if (tier === "coverage") return Math.floor(COVERAGE_SHARD_JOB_CEILING_MS - 2 * elapsed);
    if (tier === "slow") return Math.floor(SLOW_TIER_JOB_CEILING_MS - 2 * elapsed);
    if (elapsed < FAST_TIER_JOB_CEILING_MS) return Math.floor(FAST_TIER_JOB_CEILING_MS - 2 * elapsed);
    // A job older than its ceiling is already cancelled, so this start time is wrong (a stepped clock).
    log("test-tier-manifest: fast-tier deadline unavailable (GITHUB_EVENT_PATH is older than the job ceiling)");
    return undefined;
  } catch (error) {
    log(`test-tier-manifest: ${tier}-tier deadline unavailable (cannot stat GITHUB_EVENT_PATH: ${error.code})`);
    return undefined;
  }
}

/** Only the manifest-bound run at the Actions workspace root owns the coverage job ceiling. */
export function coverageShardDeadlineMs(env, cwd, log) {
  if (!env.RMD_COVERAGE_HANG_MANIFEST || env.GITHUB_WORKSPACE !== cwd) return undefined;
  return tierDeadlineMs("coverage", env, log);
}

export function reportTierDeadline(tier, files, deadlineMs, log) {
  log(deadlineMs > 0
    ? `test-tier-manifest: ${tier} shard ended at its ${deadlineMs} ms deadline`
    : `test-tier-manifest: ${tier} shard could not start before its deadline`);
  for (const file of files) log(`${UNREPORTED_FILE_PREFIX}${file}`);
  return 1;
}

/** W1-T11206 — CALIBRATION: 3 workers, matching ubuntu-latest's default file concurrency.
 *  2026-10-30 job 124081712339 (run 41059481182), shard 2: 297 file durations from the
 *  test-duration-slow evidence retained by proposal artifact 12981014507 predict 31.6133 min;
 *  the runner's measured # duration_ms is 1896788.608482 (31.6131 min).
 *  2026-11-03 job 125907116846 (run 41632922598), shard 1: 300 file durations in
 *  test-duration-slow-1 artifact 13231715859 predict 32.0083 min; measured 1920495.516399 ms
 *  (32.0083 min). Both errors are below 0.01%, within the required 15%; 2 and 4 workers fail.
 *  The calibration test preserves both ordered duration samples. Cancelled shard 2 has an empty
 *  artifact, not a completed wall-time measurement. Install and retry time are outside these walls. */
export const SLOW_TIER_WORKERS = 3;

/** W1-T11206 — the largest predicted shard makespan may use this share of the job ceiling. The share decides how long a
 *  pull request waits, not only whether a shard is cancelled: at 0.6 the count was the fewest shards under 21 minutes, so
 *  the slowest one ran 24 while the next-longest job of the same run took 14 (2026-12-27, run 52115265839). By 2026-12-28
 *  the next-longest jobs took 10, so 0.3 plans for ten and a half. The same tests run, so the load on the runners grows
 *  only by each extra job's minute of setup. */
export const SLOW_TIER_HEADROOM = 0.3;

/**
 * W1-T11206 — THE SLOW TIER'S SHARD COUNT IS DERIVED, NOT HARD-CODED. Two shards held 164 serial
 * minutes by 2026-11-03 and shard 2/2 was cancelled at the 35-minute ceiling on main (run
 * 41632922598). Returns the smallest count, never below 2, whose slowest shard (the split the run
 * really makes, {@link balanceSlowFilesByDuration}) has a predicted makespan at most `headroom` x
 * `ceilingMs`; `fits` is false when no count gets there (one file alone exceeds the budget).
 */
export function slowTierShardPlan(manifest, {
  ceilingMs = SLOW_TIER_JOB_CEILING_MS,
  workers = SLOW_TIER_WORKERS,
  headroom = SLOW_TIER_HEADROOM,
  testFiles = Object.keys(manifest.files ?? {}),
} = {}) {
  if (!(ceilingMs > 0) || !(headroom > 0 && headroom <= 1)) throw new RangeError("ceilingMs must be positive and headroom in (0, 1]");
  if (!Number.isInteger(workers) || workers < 1) throw new RangeError("workers must be a positive integer");
  const { slow } = tierFiles(testFiles, manifest);
  const budgetMs = Math.floor(ceilingMs * headroom);
  const slowestAt = (count) =>
    Math.max(0, ...balanceSlowFilesByDuration(slow, manifest, count).map((files) => predictMakespanMs(files, manifest, workers)));
  const isolated = new Set(manifest.isolatedSlowFiles);
  const singles = slow.filter(file => isolated.has(file)).length;
  let count = Math.max(2, singles + Number(singles < slow.length));
  let makespanMs = slowestAt(count);
  // A file longer than the budget by itself fits at no count, so no larger one is tried.
  const medianMs = medianMeasuredDurationMs(manifest);
  const longestMs = slow.reduce((ms, file) => Math.max(ms, weightedDurationMs(file, manifest, medianMs)), 0);
  while (makespanMs > budgetMs && longestMs <= budgetMs && count < slow.length) {
    count += 1;
    makespanMs = slowestAt(count);
  }
  return { count, makespanMs, budgetMs, slowFiles: slow.length, fits: makespanMs <= budgetMs };
}

/** W1-T11206 — {@link slowTierShardPlan}'s count alone. */
export function slowTierShardCount(manifest, options) {
  return slowTierShardPlan(manifest, options).count;
}

/** W1-T11206 — the reporter a slow-tier run adds so its FAILING TESTS block can name each failure.
 *  It rides the argv as a data: URL, so it needs no file in the checkout. A parent whose only failure
 *  is a failing subtest is not listed again; a file that fails to load is. */
export const FAILING_TESTS_REPORTER_SOURCE = `export default async function* failingTests(source) {
  for await (const event of source) {
    if (event?.type !== "test:fail") continue;
    const data = event.data ?? {};
    if (data.details?.error?.failureType === "subtestsFailed") continue;
    yield JSON.stringify({ file: typeof data.file === "string" ? data.file : null, name: String(data.name ?? "") }) + "\\n";
  }
}
`;

/** W1-T11206 — the `node --test` reporter flags that write {@link FAILING_TESTS_REPORTER_SOURCE}'s lines to `destination`. */
export function failingTestsReporterArgs(destination, { append = false, progressPath, asCompleted = false } = {}) {
  // A scoped retry keeps these reporter flags. Append each attempt's events to one private file
  // instead of letting Node truncate pass one's evidence when pass two opens its destination.
  const progress = progressPath ? `import { recordTestFileSummaries } from ${JSON.stringify(new URL("./pure-test-pool.mjs", import.meta.url).href)};` : "";
  const events = progressPath ? `recordTestFileSummaries(source, ${JSON.stringify(progressPath)})` : "source";
  // Node holds a file's `test:fail` back while an earlier file runs; `test:complete` comes at once.
  const reporter = FAILING_TESTS_REPORTER_SOURCE.replace("export default ", "");
  const emit = append ? `appendFileSync(${JSON.stringify(destination)}, line)` : "yield line";
  const source = append || progressPath
    ? `${append ? 'import { appendFileSync } from "node:fs";' : ""}
${progress}
${asCompleted ? reporter.replace('event?.type !== "test:fail"', 'event?.type !== "test:complete" || event.data?.details?.passed !== false') : reporter}
export default async function* collect(source) {
  for await (const line of failingTests(${events})) ${emit};
}`
    : FAILING_TESTS_REPORTER_SOURCE;
  const url = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
  return [`--test-reporter=${url}`, `--test-reporter-destination=${append ? "stdout" : destination}`];
}

/** W1-T11206 — the failures that reporter wrote, with each file made relative to `root`. */
export function readFailingTests(text, root = ".") {
  const failures = [];
  const seen = new Set();
  for (const line of String(text).split("\n")) {
    if (!line.trim()) continue;
    try {
      const { file, name } = JSON.parse(line);
      const shown = typeof file === "string" ? relative(resolve(root), file.replace(/^file:\/\//, "")).split(sep).join("/") : "(no file)";
      const failure = { file: shown, name: String(name) };
      const key = JSON.stringify(failure);
      if (!seen.has(key)) failures.push(failure);
      seen.add(key);
    } catch {
      failures.push({ file: "(unreadable reporter line)", name: line.slice(0, 200) });
    }
  }
  return failures;
}

/** W1-T11206 — the block a slow-tier run prints LAST, so the job log's tail always names its failures. */
export function formatFailingTests(failures) {
  const oneLine = (text) => String(text).replaceAll("\r", "\\r").replaceAll("\n", "\\n");
  return [`FAILING TESTS (${failures.length})`, ...failures.map(({ file, name }) => `  ${oneLine(file)} > ${oneLine(name)}`)];
}

/** A materially different observation is worth naming before it is applied to the next proposal.
 * Two is intentionally a factor, not an absolute-ms tolerance: the ledger ranges from sub-ms
 * fixtures to multi-minute browser suites, and the same absolute delta would be noise in one
 * direction and a planning defect in the other. */
export const DURATION_STALENESS_FACTOR = 2;

/** Every `test/**\/*.test.ts` file, found by a plain recursive `readdirSync` walk — no
 *  subprocess, no glob dependency — returned as `root`-relative POSIX paths, sorted for a
 *  deterministic report. Mirrors scripts/source-size-ratchet.mjs's `listSourceFiles` shape. A
 *  `root` with no `test/` directory yields an empty list rather than throwing. */
export function listTestFiles(root) {
  const testDir = join(root, "test");
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      if (e && e.code === "ENOENT") return;
      throw e;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
        out.push(relative(root, full).split(sep).join("/"));
      }
    }
  };
  walk(testDir);
  return out.sort();
}

/** Loads the manifest at `path`, or an empty one (default threshold, no files) when the path does
 *  not exist yet — a fresh checkout with no manifest is "nothing recorded," never a crash. Any
 *  other read/parse failure propagates: an unreadable or corrupt manifest must not silently read
 *  as empty. */
export function loadManifest(path) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if (e && e.code === "ENOENT") return { thresholdMs: DEFAULT_SLOW_THRESHOLD_MS, files: {} };
    throw e;
  }
  const parsed = JSON.parse(raw);
  const isolatedSlowFiles = parsed.isolatedSlowFiles;
  if (isolatedSlowFiles !== undefined &&
      (!Array.isArray(isolatedSlowFiles) || isolatedSlowFiles.some(file => typeof file !== "string" || file === ""))) {
    throw new TypeError("isolatedSlowFiles must contain test file paths");
  }
  return {
    ...(isolatedSlowFiles === undefined ? {} : { isolatedSlowFiles }),
    thresholdMs: typeof parsed.thresholdMs === "number" ? parsed.thresholdMs : DEFAULT_SLOW_THRESHOLD_MS,
    files: parsed.files ?? {},
  };
}

const basenameIndexes = new WeakMap();

function manifestKeyFor(manifest, file) {
  const files = manifest.files ?? {};
  if (Object.hasOwn(files, file)) return file;
  let index = basenameIndexes.get(files);
  if (!index) {
    index = new Map();
    for (const key of Object.keys(files)) {
      const name = posix.basename(key);
      index.set(name, index.has(name) ? undefined : key);
    }
    basenameIndexes.set(files, index);
  }
  return index.get(posix.basename(file));
}

/** Exact paths win; only a unique basename may carry a moved test's measurement. */
export function manifestEntryFor(manifest, file) {
  const key = manifestKeyFor(manifest, file);
  return key === undefined ? undefined : manifest.files[key];
}

export function reportManifestFallbacks(testFiles, manifest, log = console.error) {
  const count = new Set(testFiles.filter(file => {
    const key = manifestKeyFor(manifest, file);
    return key !== undefined && key !== file;
  })).size;
  log(`tier: ${count} files matched by basename`);
}

/** Pure classifier: a duration at or above `thresholdMs` is "slow", everything else "fast". */
export function tierForDuration(durationMs, thresholdMs) {
  return durationMs >= thresholdMs ? "slow" : "fast";
}

/** The median across every RECORDED, MEASURED (> 0) duration in `manifest` — the seed placeholder
 *  and any absent entry are excluded, so one unmeasured file cannot drag its own stand-in down.
 *  Zero when nothing has been measured yet, which only matters before the very first evidence pass. */
export function medianMeasuredDurationMs(manifest) {
  const measured = Object.values(manifest.files ?? {})
    .filter((d) => typeof d === "number" && d > 0)
    .sort((a, b) => a - b);
  if (measured.length === 0) return 0;
  const mid = Math.floor(measured.length / 2);
  return measured.length % 2 === 0 ? (measured[mid - 1] + measured[mid]) / 2 : measured[mid];
}

/** The duration the SHARD ALLOCATOR weighs `file` at: its own recorded duration when that is a
 *  real measurement, or the ledger-wide measured median when the file is unmeasured (no entry, or
 *  the explicit 0 seed placeholder — see the file header) — never zero. A recorded zero is not a
 *  claim that a file is free; weighting it as such is exactly the blind spot W1-T3699 measured (300
 *  of 1,566 files distributed as though weightless). The median is strictly better than zero on
 *  every distribution without inventing a per-file estimate. */
export function weightedDurationMs(file, manifest, medianMs = medianMeasuredDurationMs(manifest)) {
  const recorded = manifestEntryFor(manifest, file);
  return typeof recorded === "number" && recorded > 0 ? recorded : medianMs;
}

/** How many of `testFiles` carry NO real measurement (absent, or the explicit 0 seed placeholder)
 *  and what share of the suite that is — the number recon-2026-09-16 could only get by hand-deriving
 *  it from the manifest JSON. `share` is 0 when `testFiles` is empty rather than NaN. */
export function unmeasuredSummary(testFiles, manifest) {
  const unmeasuredCount = testFiles.filter((f) => !(manifestEntryFor(manifest, f) > 0)).length;
  const total = testFiles.length;
  return { unmeasuredCount, total, share: total === 0 ? 0 : unmeasuredCount / total };
}

/** Rows in `manifest` that name a file NOT present in `testFiles` — a GHOST row: the file was
 *  deleted, renamed, or never existed, so the row can no longer be trusted as a measurement of
 *  anything on disk. This is the ONLY condition W1-T4430's `--check` refuses: an absent file is
 *  never an error (§ file header — it defaults to the fast tier at duration 0), only a row that
 *  outlived the file it named is. Sorted for a deterministic report. */
export function findGhostRows(testFiles, manifest) {
  const known = new Set(testFiles);
  return Object.keys(manifest.files ?? {})
    .filter((f) => !known.has(f))
    .sort();
}

/** Buckets every file in `testFiles` into `{ fast, slow }` using `manifest`'s recorded duration
 *  (missing entries default to 0ms, i.e. fast — W1-T4430: this is not a degrade, it is the whole
 *  point, so no caller needs to refuse an untiered file before calling this). */
export function tierFiles(testFiles, manifest) {
  const fast = [];
  const slow = [];
  const isolated = new Set(manifest.isolatedSlowFiles);
  for (const f of testFiles) {
    const durationMs = manifestEntryFor(manifest, f) ?? 0;
    (isolated.has(f) || tierForDuration(durationMs, manifest.thresholdMs) === "slow" ? slow : fast).push(f);
  }
  return { fast, slow };
}

/** Reserve the final slow shards for individual suites. The other files are packed by predicted wall time, as the coverage
 *  shards are: node runs a shard's files three at a time in name order, so shards of one summed duration ended up to 160 s apart. */
export function balanceSlowFilesByDuration(testFiles, manifest, shardCount) {
  if (!Number.isInteger(shardCount) || shardCount < 1) throw new RangeError("shardCount must be a positive integer");
  const isolated = new Set(manifest.isolatedSlowFiles);
  const singles = [];
  const rest = [];
  for (const file of testFiles) (isolated.has(file) ? singles : rest).push(file);
  const remaining = shardCount - singles.length;
  if (remaining < Number(rest.length > 0)) throw new RangeError("not enough slow shards for the isolated suites");
  const packed = remaining === 0 ? [] : packFilesByMakespan(rest, manifest, remaining, SLOW_TIER_WORKERS);
  return packed.concat(singles.sort().map(file => [file]));
}

/** Longest-processing-time scheduling over recorded durations. It minimizes the largest shard's
 * predicted wall time without requiring a service or a hash convention. Ties use file count and
 * shard index, so zero-duration placeholders still spread evenly. */
export function balanceFilesByDuration(testFiles, manifest, shardCount) {
  if (!Number.isInteger(shardCount) || shardCount < 1) throw new RangeError("shardCount must be a positive integer");
  const medianMs = medianMeasuredDurationMs(manifest);
  const weight = (file) => weightedDurationMs(file, manifest, medianMs);
  const shards = Array.from({ length: shardCount }, () => ({ files: [], durationMs: 0 }));
  const ordered = [...testFiles].sort((a, b) => weight(b) - weight(a) || a.localeCompare(b));
  for (const file of ordered) {
    const target = shards.reduce((best, shard) => {
      if (shard.durationMs !== best.durationMs) return shard.durationMs < best.durationMs ? shard : best;
      return shard.files.length < best.files.length ? shard : best;
    });
    target.files.push(file);
    target.durationMs += weight(file);
  }
  return shards.map((shard) => shard.files);
}

/** W1-T5923 — THE COVERAGE LANE IS WEIGHED ON ITS OWN, INSTRUMENTED, CLOCK. `instrumented` holds
 *  per-file durations the coverage shards measured under `--experimental-test-coverage`; a file it
 *  has not measured yet is weighed at its uninstrumented duration scaled by the median
 *  instrumented/uninstrumented ratio over files both ledgers measured (1 when none overlap), so a
 *  partial instrumented ledger never weighs an unmeasured file as cheaper than a measured one. */
export function instrumentedManifest(uninstrumented, instrumented) {
  const measured = (value) => typeof value === "number" && value > 0;
  const ratios = Object.entries(instrumented.files ?? {})
    .filter(([file, duration]) => measured(duration) && measured(manifestEntryFor(uninstrumented, file)))
    .map(([file, duration]) => duration / manifestEntryFor(uninstrumented, file))
    .sort((a, b) => a - b);
  const mid = Math.floor(ratios.length / 2);
  const ratio = ratios.length === 0 ? 1 : ratios.length % 2 === 0 ? (ratios[mid - 1] + ratios[mid]) / 2 : ratios[mid];
  const files = {};
  const uninstrumentedOnly = Object.keys(uninstrumented.files).filter(file => {
    const key = manifestKeyFor(instrumented, file);
    return key === undefined || key === file;
  });
  for (const file of new Set([...uninstrumentedOnly, ...Object.keys(instrumented.files ?? {})])) {
    const own = manifestEntryFor(instrumented, file);
    const fallback = manifestEntryFor(uninstrumented, file);
    files[file] = measured(own) ? own : measured(fallback) ? Math.ceil(fallback * ratio) : (fallback ?? own ?? 0);
  }
  return { thresholdMs: uninstrumented.thresholdMs, files, ratio, instrumentedCount: ratios.length };
}

/** W1-T4071 — the coverage shards run each file list with the runner's default concurrency, so
 *  a shard's wall time is a MAKESPAN over its workers, not the serial sum LPT packs by. ubuntu-
 *  latest has 4 vCPUs and node runs availableParallelism() - 1 = 3 files at once. */
export const COVERAGE_SHARD_WORKERS = 3;

/** W1-T4071 — how far one CI observation moves an instrumented duration. Half-weight halves a
 *  stale entry's error per run in either direction, while one noisy runner moves it only halfway. */
export const DURATION_EWMA_ALPHA = 0.5;

/** `node --test` sorts its file list (default UTF-16 order) before it schedules them, whatever
 *  order it was given, so the heaviest file can only start when its alphabetical turn comes. */
const runOrder = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function lexicographicallyLess(a, b) {
  const i = a.findIndex((value, k) => value !== b[k]);
  return i !== -1 && a[i] < b[i];
}

function insertionIndex(sorted, file) {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (sorted[mid] < file) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Wall time of `sortedFiles` (already in run order) on `workers` slots, each file starting on the
 *  first free slot, with `extra` inserted at `at` when given. */
function simulatedMakespanMs(sortedFiles, weight, workers, extra, at) {
  const free = new Array(workers).fill(0);
  const place = (ms) => {
    let slot = 0;
    for (let i = 1; i < workers; i += 1) if (free[i] < free[slot]) slot = i;
    free[slot] += ms;
  };
  for (let i = 0; i <= sortedFiles.length; i += 1) {
    if (extra !== undefined && i === at) place(extra);
    if (i < sortedFiles.length) place(weight(sortedFiles[i]));
  }
  return Math.max(0, ...free);
}

/** The predicted wall time of one shard's files on `workers` concurrent slots, in the order node
 *  really runs them. */
export function predictMakespanMs(files, manifest, workers, medianMs = medianMeasuredDurationMs(manifest)) {
  const weight = (file) => weightedDurationMs(file, manifest, medianMs);
  return simulatedMakespanMs([...files].sort(runOrder), weight, workers);
}

/** W1-T4071 — pack by MAKESPAN. The `shardCount` heaviest files seed one shard each, so no two
 *  files above the mean shard makespan share a shard while there are shards to spare. Every other
 *  file goes to the shard whose simulated wall time is lowest WITH it, then to the smaller rise,
 *  the lighter shard, the shorter list, the lower index. A long file is a floor: a file that would
 *  delay its alphabetical start lifts that shard's wall time, so it lands elsewhere. `workers === 1`
 *  is the serial sum, so it is exactly {@link balanceFilesByDuration}.
 *  W1-T18703: `onto` is an earlier pack's answer. Its files stay on their shards and `testFiles` are placed around
 *  them, so what `onto` holds never depends on what is added to it. */
export function packFilesByMakespan(testFiles, manifest, shardCount, workers = COVERAGE_SHARD_WORKERS, onto = undefined) {
  if (!Number.isInteger(workers) || workers < 1) throw new RangeError("workers must be a positive integer");
  if (workers === 1 && onto === undefined) return balanceFilesByDuration(testFiles, manifest, shardCount);
  if (!Number.isInteger(shardCount) || shardCount < 1) throw new RangeError("shardCount must be a positive integer");
  const medianMs = medianMeasuredDurationMs(manifest);
  const weight = (file) => weightedDurationMs(file, manifest, medianMs);
  const shards = Array.from({ length: shardCount }, (_, index) => {
    const files = [...(onto?.[index] ?? [])].sort(runOrder);
    return { files, makespanMs: simulatedMakespanMs(files, weight, workers), durationMs: files.reduce((sum, file) => sum + weight(file), 0) };
  });
  const ordered = [...testFiles].sort((a, b) => weight(b) - weight(a) || runOrder(a, b));
  ordered.forEach((file, rank) => {
    const ms = weight(file);
    let best;
    shards.forEach((shard, index) => {
      if (onto === undefined && rank < shardCount && index !== rank) return;
      const at = insertionIndex(shard.files, file);
      const after = simulatedMakespanMs(shard.files, weight, workers, ms, at);
      const key = [after, after - shard.makespanMs, shard.durationMs, shard.files.length, index];
      if (!best || lexicographicallyLess(key, best.key)) best = { shard, at, after, key };
    });
    best.shard.files.splice(best.at, 0, file);
    best.shard.makespanMs = best.after;
    best.shard.durationMs += ms;
  });
  return shards.map((shard) => shard.files);
}

/** W1-T7810 — how many RAW instrumented observations each file's history keeps. Equal to the test
 *  gardener's `DURATION_WINDOW_RUNS`, so the adopter's window and the fold's history are one window. */
export const DURATION_HISTORY_RUNS = 7;

/** W1-T7810 — how many robust standard deviations (of the measured noise) an observation may lie
 *  from its file's own history median before it is refused. The width it multiplies is measured,
 *  never chosen: the file's own spread, floored by the fleet-wide noise band. */
export const OUTLIER_SIGMAS = 3;

const medianOf = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** W1-T7810 — the robust spread (1.4826 x MAD) of the log of `values`; undefined below three. */
export function logSpread(values) {
  if (values.length < 3) return undefined;
  const logs = values.map(Math.log);
  const m = medianOf(logs);
  return 1.4826 * medianOf(logs.map((l) => Math.abs(l - m)));
}

/** W1-T7810 — the fleet-wide noise band: the median, over every file with at least three raw
 *  observations, of that file's robust log spread. Zero when no file has that many yet. */
export function fleetNoiseBandLog(history) {
  const spreads = [];
  for (const values of Object.values(history ?? {})) {
    const spread = Array.isArray(values) ? logSpread(values) : undefined;
    if (spread !== undefined) spreads.push(spread);
  }
  return spreads.length > 0 ? medianOf(spreads) : 0;
}

/** W1-T7810 — judge one observation against the file's OWN recent raw history. It is an outlier when
 *  |log(obs) - median(log history)| exceeds {@link OUTLIER_SIGMAS} x the history's robust spread,
 *  that spread floored by `bandLog` (and standing in for it below three observations). With no
 *  history, or no measured width at all, there is nothing to contradict it and it is admitted. */
export function judgeObservation(history, observed, bandLog) {
  if (history.length === 0) return { outlier: false };
  const center = medianOf(history.map(Math.log));
  const width = Math.max(logSpread(history) ?? 0, bandLog);
  const boundLog = OUTLIER_SIGMAS * width;
  const outlier = boundLog > 0 && Math.abs(Math.log(observed) - center) > boundLog;
  return { outlier, medianMs: Math.round(Math.exp(center)), bandLog: width, boundLog };
}

/** W1-T4071 — fold one run's observations into the instrumented ledger as an EWMA: a stale entry
 *  moves toward what was measured whether that is higher or lower, a zero or non-finite reading
 *  never moves (or seeds) anything, and a row naming no file in `knownFiles` is dropped.
 *
 *  W1-T7810 — an observation is folded only when the file's own raw history does not contradict it.
 *  The last {@link DURATION_HISTORY_RUNS} RAW observations per file ride along in `history` (from
 *  `opts.history`, else `manifest.history`); a refused observation is still appended to that
 *  history, so a sustained shift is folded once it has become the median, and it is listed under
 *  `outliers` with the median and band it was judged against. */
export function foldDurationsEwma(manifest, measured, { alpha = DURATION_EWMA_ALPHA, knownFiles, history } = {}) {
  if (!(alpha > 0 && alpha <= 1)) throw new RangeError("EWMA alpha must be in (0, 1]");
  const known = knownFiles ? new Set(knownFiles) : undefined;
  const current = known ? { files: Object.fromEntries([...known].map(file => [file, file])) } : undefined;
  const files = {};
  for (const file of known ?? Object.keys(manifest.files ?? {})) {
    const duration = manifestEntryFor(manifest, file);
    if (duration !== undefined) files[file] = duration;
  }
  const prior = {};
  for (const [recordedFile, values] of Object.entries(history ?? manifest.history ?? {})) {
    const file = current ? manifestEntryFor(current, recordedFile) : recordedFile;
    if (file === undefined) continue;
    if (Array.isArray(values)) prior[file] = values.filter((v) => typeof v === "number" && Number.isFinite(v) && v > 0);
  }
  const bandLog = fleetNoiseBandLog(prior);
  const nextHistory = { ...prior };
  const outliers = {};
  for (const [file, observed] of Object.entries(measured)) {
    if (!(typeof observed === "number" && Number.isFinite(observed) && observed > 0)) continue;
    if (known && !known.has(file)) continue;
    const own = prior[file] ?? [];
    nextHistory[file] = [...own, observed].slice(-DURATION_HISTORY_RUNS);
    const verdict = judgeObservation(own, observed, bandLog);
    if (verdict.outlier) {
      outliers[file] = { observedMs: observed, medianMs: verdict.medianMs, bandLog: verdict.bandLog, boundLog: verdict.boundLog };
      continue;
    }
    const before = files[file];
    files[file] = typeof before === "number" && before > 0 ? Math.round(before + alpha * (observed - before)) : Math.ceil(observed);
  }
  return { thresholdMs: manifest.thresholdMs, files, history: nextHistory, outliers,
    ...(manifest.isolatedSlowFiles === undefined ? {} : { isolatedSlowFiles: manifest.isolatedSlowFiles }),
  };
}

/** A usable ledger contains finite, non-negative instrumented durations. */
function parseInstrumentedLedger(raw) {
  const parsed = JSON.parse(raw);
  const files = parsed?.files;
  if (!files || typeof files !== "object" || Array.isArray(files) ||
      Object.values(files).some((d) => typeof d !== "number" || !Number.isFinite(d) || d < 0)) {
    throw new Error("not a { files: { path: ms } } ledger");
  }
  const manifest = { thresholdMs: typeof parsed.thresholdMs === "number" ? parsed.thresholdMs : DEFAULT_SLOW_THRESHOLD_MS, files };
  const history = parsed.history;
  if (history && typeof history === "object" && !Array.isArray(history)) {
    manifest.history = Object.fromEntries(Object.entries(history).filter(([, v]) => Array.isArray(v)));
  }
  return manifest;
}

const coverageLedgerDigest = (raw) => createHash("sha256").update(raw).digest("hex");

/** The producer alone chooses a ledger. Consumers bind its immutable bytes to this run's source. */
export function validateCoverageLedgerChoice(choice, expected = {}) {
  if (choice?.version !== 1 || typeof choice.runId !== "string" || !/^\d+$/.test(choice.runId) ||
      typeof choice.sourceSha !== "string" || !/^[0-9a-f]{40}$/.test(choice.sourceSha) ||
      typeof choice.digest !== "string" || !/^[0-9a-f]{64}$/.test(choice.digest) ||
      !["snapshot", "committed"].includes(choice.source) ||
      (choice.source === "snapshot" && (typeof choice.artifactId !== "string" || !/^\d+$/.test(choice.artifactId))) ||
      (choice.source === "committed" && choice.artifactId !== undefined)) {
    throw new Error("resolved coverage ledger choice is malformed");
  }
  if (expected.runId !== undefined && choice.runId !== expected.runId) throw new Error("resolved coverage ledger belongs to another run");
  if (expected.sourceSha !== undefined && choice.sourceSha !== expected.sourceSha) throw new Error("resolved coverage ledger belongs to another source SHA");
  return choice;
}

export function makeCoverageLedgerChoice(raw, identity) {
  parseInstrumentedLedger(raw);
  return validateCoverageLedgerChoice({ version: 1, ...identity, digest: coverageLedgerDigest(raw) });
}

function readCoverageLedgerChoice(path, env) {
  if (!env.GITHUB_RUN_ID || !env.GITHUB_SHA) throw new Error("resolved coverage ledger requires GITHUB_RUN_ID and GITHUB_SHA");
  return validateCoverageLedgerChoice(JSON.parse(readFileSync(path, "utf8")), { runId: env.GITHUB_RUN_ID, sourceSha: env.GITHUB_SHA });
}

/** W1-T9448: a resolved choice is mandatory and never falls back. Without one, preserve the
 *  W1-T4071 optional-snapshot contract for local/manual consumers. */
export function loadInstrumentedLedger(committedPath, snapshotPath, resolvedChoice) {
  if (resolvedChoice !== undefined) {
    validateCoverageLedgerChoice(resolvedChoice);
    const label = resolvedChoice.artifactId ?? resolvedChoice.source;
    let raw;
    try { raw = readFileSync(snapshotPath); }
    catch (error) { throw new Error(`resolved coverage ledger ${label} unreadable (${error.message}); refusing a different ledger`); }
    if (coverageLedgerDigest(raw) !== resolvedChoice.digest) throw new Error(`resolved coverage ledger ${label} digest mismatch; refusing a different ledger`);
    try { return { manifest: parseInstrumentedLedger(raw), source: resolvedChoice.source, digest: resolvedChoice.digest }; }
    catch (error) { throw new Error(`resolved coverage ledger ${label} invalid (${error.message}); refusing a different ledger`); }
  }
  const committed = () => ({ manifest: loadManifest(committedPath), source: "committed", digest: "committed" });
  if (!snapshotPath) return committed();
  let raw;
  try {
    raw = readFileSync(snapshotPath, "utf8");
  } catch {
    return { ...committed(), warning: `snapshot ${snapshotPath} is absent; weighing the committed ledger` };
  }
  try {
    const manifest = parseInstrumentedLedger(raw);
    return { manifest, source: "snapshot", digest: createHash("sha256").update(raw).digest("hex").slice(0, 16) };
  } catch (error) {
    return { ...committed(), warning: `snapshot ${snapshotPath} is unusable (${error.message}); weighing the committed ledger` };
  }
}

/** W1-T4071 — the coverage shards' selections must partition `testFiles` exactly and come from
 *  one ledger. Returns the problems found; an empty list is a clean partition. */
export function partitionProblems(testFiles, selections, resolvedDigest) {
  const problems = [];
  const digests = new Set(selections.map((s) => s.digest));
  const expected = resolvedDigest ?? selections[0]?.digest;
  if (digests.size > 1 || (resolvedDigest !== undefined && selections.some((s) => s.digest !== resolvedDigest))) {
    const diverged = selections.filter((s) => s.digest !== expected).map((s) => `shard ${s.shard}=${s.digest} (expected ${expected})`);
    problems.push(`shards weighed different ledgers: ${[...digests].sort().join(", ")}; ${diverged.join("; ")}`);
  }
  const owner = new Map();
  for (const { shard, files } of selections) {
    for (const file of files) {
      if (owner.has(file)) problems.push(`${file} ran on shard ${owner.get(file)} and shard ${shard}`);
      else owner.set(file, shard);
    }
  }
  for (const file of testFiles) if (!owner.has(file)) problems.push(`${file} ran on no shard`);
  const known = new Set(testFiles);
  for (const file of owner.keys()) if (!known.has(file)) problems.push(`${file} is not a test file on disk`);
  return problems;
}

function splitFilesByCount(testFiles, shardCount) {
  if (!Number.isInteger(shardCount) || shardCount < 1) throw new RangeError("shardCount must be a positive integer");
  const ordered = [...testFiles].sort();
  return Array.from({ length: shardCount }, (_unused, index) => {
    const start = Math.floor((index * ordered.length) / shardCount);
    const end = Math.floor(((index + 1) * ordered.length) / shardCount);
    return ordered.slice(start, end);
  });
}

function shardDurationMs(files, manifest, medianMs) {
  return files.reduce((sum, file) => sum + weightedDurationMs(file, manifest, medianMs), 0);
}

function maxDurationFile(files, manifest, medianMs) {
  return files.reduce((best, file) => {
    const durationMs = weightedDurationMs(file, manifest, medianMs);
    if (durationMs !== best.durationMs) return durationMs > best.durationMs ? { file, durationMs } : best;
    return file < best.file ? { file, durationMs } : best;
  }, { file: "", durationMs: 0 });
}

export function summarizeShardBalance(testFiles, manifest, shardCount, balancedShards) {
  if (!Number.isInteger(shardCount) || shardCount < 1) throw new RangeError("shardCount must be a positive integer");
  const medianMs = medianMeasuredDurationMs(manifest);
  const selectedDurationMs = testFiles.reduce((sum, file) => sum + weightedDurationMs(file, manifest, medianMs), 0);
  const selectedMeanDurationMs = selectedDurationMs / shardCount;
  const balancedDurations = balancedShards.map((files) => shardDurationMs(files, manifest, medianMs));
  const countSplitDurations = splitFilesByCount(testFiles, shardCount).map((files) => shardDurationMs(files, manifest, medianMs));
  const slowestShardDurationMs = Math.max(...balancedDurations, 0);
  const fastestShardDurationMs = balancedDurations.length === 0 ? 0 : Math.min(...balancedDurations);
  const countSplitSlowestDurationMs = Math.max(...countSplitDurations, 0);
  const longestFile = maxDurationFile(testFiles, manifest, medianMs);
  const bindingFloor = longestFile.durationMs > selectedMeanDurationMs
    ? {
        file: longestFile.file,
        durationMs: longestFile.durationMs,
        excessOverMeanMs: longestFile.durationMs - selectedMeanDurationMs,
      }
    : null;
  return {
    selectedDurationMs,
    selectedMeanDurationMs,
    slowestShardDurationMs,
    fastestShardDurationMs,
    shardSpreadMs: slowestShardDurationMs - fastestShardDurationMs,
    slowestShardExcessMs: slowestShardDurationMs - selectedMeanDurationMs,
    countSplitSlowestDurationMs,
    countSplitSlowestExcessMs: countSplitSlowestDurationMs - selectedMeanDurationMs,
    bindingFloor,
  };
}

/** Validate one newline-delimited conservative candidate set and select a duration-balanced
 * shard. The caller may execute only this returned subset. Any ambiguity throws so workflow
 * callers can take the complete source-CI fallback instead of manufacturing an empty green. A
 * candidate with no manifest row is NOT ambiguous (W1-T4430): it is the fast tier at duration 0. */
/** W1-T18703: with `workers` the candidates are packed by makespan, as a full coverage run packs its files. `alsoText`
 *  lists more suites, placed around the packed candidates: a shard given another list, or none, still runs its own
 *  candidates. Without either this is the plan-reading lane's split. */
export function selectPlanReadingShard(candidateText, testFiles, manifest, shard, { workers, alsoText = "" } = {}) {
  if (!shard || !Number.isInteger(shard.index) || !Number.isInteger(shard.count) ||
      shard.count < 1 || shard.index < 1 || shard.index > shard.count) {
    throw new Error("plan-reading candidates require a valid shard index/count");
  }
  if (typeof candidateText !== "string") throw new Error("plan-reading candidate input is unreadable");
  const lines = candidateText.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (lines.length === 0 || lines.some((line) => line.length === 0)) {
    throw new Error("plan-reading candidate set is empty or contains a blank entry");
  }

  const also = alsoText.split(/\r?\n/).filter((line) => line.length > 0);
  if (also.length > 0 && workers === undefined) throw new Error("added suites need a worker count to be placed by");
  const known = new Set(testFiles);
  const seen = new Set();
  for (const file of [...lines, ...also]) {
    if (
      file !== file.trim() ||
      file.includes("\\") ||
      isAbsolute(file) ||
      win32.isAbsolute(file) ||
      file !== posix.normalize(file) ||
      !file.startsWith("test/") ||
      !file.endsWith(".test.ts")
    ) {
      throw new Error(`unsafe or non-normalized plan-reading candidate: ${JSON.stringify(file)}`);
    }
    if (seen.has(file)) throw new Error(`duplicate plan-reading candidate: ${file}`);
    if (!known.has(file)) throw new Error(`unknown plan-reading candidate: ${file}`);
    // W1-T4430: a candidate with NO manifest row is admitted, not refused — an absent row is the
    // fast tier at duration 0 everywhere else in this file, and `balanceFilesByDuration` already
    // weights it (at the median measured duration, W1-T3699). MEASURED on this PR's own tree once the
    // 601 seeded rows were removed: 88 of 353 plan-reading candidates had no row, so the refusal
    // that used to live here sent EVERY plan/docs PR to the full source fallback. `known` (the file
    // is on disk) is the check that still matters, and it stays.
    seen.add(file);
  }

  const candidates = [...seen].sort();
  const own = [...lines].sort();
  const balanced = workers === undefined
    ? balanceFilesByDuration(candidates, manifest, shard.count)
    : packFilesByMakespan(also, manifest, shard.count, workers, packFilesByMakespan(own, manifest, shard.count, workers));
  const files = balanced[shard.index - 1];
  const balance = summarizeShardBalance(candidates, manifest, shard.count, balanced);
  return {
    selection: "narrow",
    candidates,
    files,
    predictedDurationMs: files.reduce((sum, file) => sum + weightedDurationMs(file, manifest), 0),
    balance,
    addedCount: also.length,
    ...(workers === undefined ? {} : { makespansMs: balanced.map((shardFiles) => predictMakespanMs(shardFiles, manifest, workers)) }),
  };
}

/** Pure merge: measurements replace rows, re-keying a unique basename to its measured path.
 *  Unrelated rows stay untouched. Never mutates `manifest`. */
export function mergeDurations(manifest, measured) {
  // W1-T3724 — A REAL MEASUREMENT IS NEVER REPLACED BY THE PLACEHOLDER.
  //
  // `--seed` writes `0` for a new test file so its PR is not born red (W1-T3205), and
  // `readDurationEvidence` accepts a `0` reading (it rejects only `< 0`). A plain spread therefore
  // lets a run that failed to time a file reset a number an earlier run measured -- and a file back
  // at `0` packs as FREE, which is how 338 of 1,604 files came to shard as costless.
  //
  // NOT A RATCHET. A duration may legitimately FALL -- a suite genuinely got faster -- so any real
  // number replaces any other real number, in either direction. Only `0` is refused, and only
  // against an existing real value: a file with no measurement yet still takes the placeholder.
  const files = { ...manifest.files };
  for (const [file, duration] of Object.entries(measured)) {
    const key = manifestKeyFor(manifest, file);
    const existing = manifestEntryFor(manifest, file);
    if (key !== undefined && key !== file && !Object.hasOwn(measured, key)) delete files[key];
    files[file] = duration === 0 && typeof existing === "number" && existing > 0 ? existing : duration;
  }
  return { thresholdMs: manifest.thresholdMs, files,
    ...(manifest.isolatedSlowFiles === undefined ? {} : { isolatedSlowFiles: manifest.isolatedSlowFiles }),
  };
}

/** W1-T3724 — how many files still carry the `0` placeholder, and of how many. THE MEASURE OF
 *  SUCCESS for adopting duration evidence at all: if this number does not fall, nothing landed. */
export function placeholderPopulation(manifest) {
  const files = Object.values(manifest.files ?? {});
  return { zero: files.filter((d) => d === 0).length, total: files.length };
}

/** Merge trusted, versioned reporter documents. Repeated observations keep the slowest value so
 * a fast retry cannot erase a slower first attempt; unknown paths and invalid numbers stay out. */
export function readDurationEvidence(paths, knownTestFiles) {
  const known = new Set(knownTestFiles);
  const measured = {};
  const warnings = [];
  for (const path of paths) {
    let document;
    try {
      document = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      warnings.push(`${path}: unreadable duration evidence (${error.message})`);
      continue;
    }
    if (document?.version !== 1 || !document.files || typeof document.files !== "object") {
      warnings.push(`${path}: unsupported duration evidence schema`);
      continue;
    }
    for (const [file, duration] of Object.entries(document.files)) {
      if (!known.has(file)) {
        warnings.push(`${path}: ignored unknown test path ${file}`);
      } else if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0) {
        warnings.push(`${path}: ignored invalid duration for ${file}`);
      } else {
        measured[file] = Math.max(measured[file] ?? 0, Math.ceil(duration));
      }
    }
  }
  return { measured, warnings };
}

/**
 * Report measured evidence that materially disagrees with the recorded planning cost.
 *
 * A recorded zero is W1-T2904's explicit unmeasured placeholder, not a claim that the file is
 * free, so it is UNKNOWN and deliberately has no ratio. An absent observation is likewise
 * unknown: only a file that actually arrived in `measured` is compared or merged. The proposal
 * writer consequently preserves its old entry rather than manufacturing a zero-cost estimate.
 * @param {{ files: Record<string, number> }} manifest
 * @param {Record<string, number>} measured
 * @param {number} factor
 */
export function durationStalenessWarnings(manifest, measured, factor = DURATION_STALENESS_FACTOR) {
  if (!Number.isFinite(factor) || factor <= 1) throw new RangeError("duration staleness factor must be greater than 1");
  const warnings = [];
  for (const file of Object.keys(measured).sort()) {
    const recorded = manifestEntryFor(manifest, file);
    const observed = measured[file];
    if (!Number.isFinite(recorded) || recorded <= 0 || !Number.isFinite(observed) || observed < 0) continue;
    const low = Math.min(recorded, observed);
    const ratio = low === 0 ? Infinity : Math.max(recorded, observed) / low;
    if (ratio <= factor) continue;
    const ratioText = Number.isFinite(ratio) ? `${ratio.toFixed(2)}x` : "infinity";
    warnings.push(
      `stale duration for ${file}: recorded ${recorded}ms, observed ${observed}ms (${ratioText}; threshold ${factor}x)`,
    );
  }
  return warnings;
}

/**
 * Whether adopting `proposed` in place of `committed` is worth a pull request (W1-T3699 design
 * ii): MATERIAL when a previously-unmeasured file (absent, or the explicit 0 seed placeholder —
 * file header) gains its first real measurement, OR when a measured entry moves enough to change
 * which shard `balanceFilesByDuration` assigns it to at `shardCount`. An unchanged manifest, or a
 * measured value nudged by millisecond noise that lands every file on the same shard as before,
 * is NOT material — no fixed cadence, no fixed byte threshold; the balancer's own assignment is
 * the only test. `shardCount` should match the real coverage matrix; this function does not guess it.
 */
export function proposalIsMaterial(committed, proposed, shardCount = DEFAULT_CI_SHARD_COUNT) {
  const files = [...new Set([...Object.keys(committed.files ?? {}), ...Object.keys(proposed.files ?? {})])].sort();
  if (files.length === 0) return false;

  const firstRealMeasurement = files.some((file) => {
    const before = manifestEntryFor(committed, file);
    const after = manifestEntryFor(proposed, file);
    return !(typeof before === "number" && before > 0) && typeof after === "number" && after > 0;
  });
  if (firstRealMeasurement) return true;

  const effectiveShardCount = Math.max(1, Math.min(shardCount, files.length));
  const shardOf = (shards) => {
    const map = new Map();
    shards.forEach((shardFiles, index) => shardFiles.forEach((file) => map.set(file, index)));
    return map;
  };
  const before = shardOf(balanceFilesByDuration(files, committed, effectiveShardCount));
  const after = shardOf(balanceFilesByDuration(files, proposed, effectiveShardCount));
  return files.some((file) => before.get(file) !== after.get(file));
}

/** Writes `manifest` to `path` as stable, sorted-key JSON — a deterministic diff on every
 *  recording pass, never a hash-order-dependent one. */
export function writeManifest(path, manifest) {
  const sorted = (rows) => Object.fromEntries(Object.entries(rows).sort(([a], [b]) => a.localeCompare(b)));
  const out = { thresholdMs: manifest.thresholdMs,
    ...(manifest.isolatedSlowFiles === undefined ? {} : { isolatedSlowFiles: manifest.isolatedSlowFiles }),
    files: sorted(manifest.files),
  };
  // W1-T7810: the fold's raw per-file history and refused outliers ride in the proposal artifact.
  if (manifest.history && Object.keys(manifest.history).length > 0) out.history = sorted(manifest.history);
  if (manifest.outliers && Object.keys(manifest.outliers).length > 0) out.outliers = sorted(manifest.outliers);
  writeFileSync(path, `${JSON.stringify(out, null, 2)}\n`);
}

function gitLines(spawn, cwd, args) {
  const res = spawn("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 26 });
  if (res.error || res.status !== 0) return undefined;
  return String(res.stdout).split("\n").map((l) => l.trim()).filter(Boolean);
}

/** W1-T5940: what a merge_group run tests. The queue chains one squash commit per member onto the
 *  group base, so `HEAD^1...HEAD` sees only the LAST member. The selection is the union of
 *  `select` over the combined diff and over each member commit's own diff; anything unreadable,
 *  any full-run verdict, or an empty union is a full run. `select` returns an AffectedSelection. */
export function mergeGroupSelection({ base, head = "HEAD", select, spawn = spawnSync, cwd = process.cwd() }) {
  const full = (reason) => ({ mode: "full", suites: [], members: 0, reason });
  if (!base || !head) return full("no merge group base");
  const combined = gitLines(spawn, cwd, ["diff", "--name-only", `${base}...${head}`]);
  const members = gitLines(spawn, cwd, ["rev-list", "--first-parent", "--reverse", `${base}..${head}`]);
  if (!combined || !members || combined.length === 0 || members.length === 0) {
    return full("the group's combined diff or member commits could not be read");
  }
  const diffs = [combined];
  for (const sha of members) {
    const own = gitLines(spawn, cwd, ["diff-tree", "--no-commit-id", "--name-only", "-r", `${sha}^1`, sha]);
    if (!own) return full(`member ${sha.slice(0, 12)}'s own diff could not be read`);
    if (own.length > 0) diffs.push(own);
  }
  const suites = new Set();
  for (const changed of diffs) {
    let sel;
    try {
      sel = select(changed);
    } catch (err) {
      return full(`the selector failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!sel || sel.fullRun) return full(sel?.reasons?.[0] ?? "the selector asked for a full run");
    for (const suite of sel.narrow ?? sel.suites ?? []) suites.add(suite);
  }
  if (suites.size === 0) return full("the selection is empty");
  return { mode: "affected", suites: [...suites].sort(), members: members.length, reason: `${suites.size} suite(s) over ${members.length} member(s)` };
}

/** W1-T5940: ci.yml's merge_group entry point (needs tsx). Selects with W1-T5705's narrow lane —
 *  symbols from the group's combined diff — and writes the suites, or `full`, to `outPath`.
 *  `load` imports a repo-relative module for us: a dynamic import in this file makes tsx attach a
 *  source map to it, and a coverage run that loads it from a since-deleted fixture checkout then
 *  cannot write its lcov (ERR_SOURCE_MAP_MISSING_SOURCE). */
export async function writeMergeGroupSelection(base, outPath, { load, root = process.cwd() } = {}) {
  if (typeof load !== "function") throw new Error("writeMergeGroupSelection needs a `load` module importer");
  const mod = await load("src/lib/affected-suites.ts");
  const { callerReachableSuites } = await load("src/lib/ci-parity.ts");
  const { defaultPreflightSpawn } = await load("src/lib/commit-message.ts");
  const diff = spawnSync("git", ["diff", "-U0", `${base}...HEAD`], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
  let symbolSuites;
  const select = (changed) => mod.affectedSelectionOrFull(changed, () => {
    symbolSuites ??= callerReachableSuites(
      mod.changedSymbols(diff.status === 0 ? diff.stdout : "", (p) => readFileSync(join(root, p), "utf8")), root, defaultPreflightSpawn,
    ).suites;
    return mod.readAffectedSuitesInput(root, changed, { symbolSuites });
  });
  const sel = mergeGroupSelection({ base, select, cwd: root });
  if (sel.mode === "affected") {
    // The candidate lane refuses unknown files and fewer candidates than shards; pad with the
    // fastest recorded suites rather than fall back to a full run.
    const known = listTestFiles(root);
    const manifest = loadManifest(join(root, DEFAULT_MANIFEST_RELATIVE_PATH));
    const picked = new Set(sel.suites.filter((s) => known.includes(s)));
    const median = medianMeasuredDurationMs(manifest);
    const spare = known.filter((f) => !picked.has(f)).sort((a, b) => weightedDurationMs(a, manifest, median) - weightedDurationMs(b, manifest, median));
    while (picked.size < DEFAULT_CI_SHARD_COUNT && spare.length > 0) picked.add(spare.shift());
    sel.suites = [...picked].sort();
    if (sel.suites.length < DEFAULT_CI_SHARD_COUNT) Object.assign(sel, { mode: "full", suites: [], reason: "too few suites to shard" });
  }
  writeFileSync(outPath, sel.mode === "full" ? "full\n" : `${sel.suites.join("\n")}\n`);
  console.log(`W1-T5940: merge group selection -> ${sel.mode === "full" ? `FULL: ${sel.reason}` : sel.reason}`);
  return sel;
}

function getFlagValue(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx === -1 ? undefined : argv[idx + 1];
}

function getFlagValues(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx === -1) return [];
  const values = [];
  for (let i = idx + 1; i < argv.length && !argv[i].startsWith("--"); i += 1) values.push(argv[i]);
  return values;
}

function parseShard(raw) {
  if (raw === undefined) return undefined;
  const match = /^(\d+)\/(\d+)$/.exec(raw);
  if (!match) return null;
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (count < 1 || index < 1 || index > count) return null;
  return { index, count };
}

/** The weights and the worker count one coverage split uses, from its flags (W1-T5923, W1-T4071). A full run and a
 *  short one read them here, so both weigh a file alike (W1-T18703). Throws a RangeError on a bad `--workers`. */
function coverageWeighing(argv, root, manifest, env) {
  const instrumentedPath = getFlagValue(argv, "--instrumented-manifest");
  const snapshotPath = getFlagValue(argv, "--snapshot");
  const workersRaw = getFlagValue(argv, "--workers");
  const workers = workersRaw === undefined ? undefined : Number(workersRaw);
  if (workers !== undefined && (!Number.isInteger(workers) || workers < 1)) {
    throw new RangeError(`--workers requires a positive integer, got ${JSON.stringify(workersRaw)}`);
  }
  const resolvedPath = getFlagValue(argv, "--resolved-ledger");
  if (argv.includes("--resolved-ledger") && !resolvedPath) throw new Error("resolved coverage ledger requires a choice path");
  if (resolvedPath !== undefined && (instrumentedPath === undefined || snapshotPath === undefined)) throw new Error("resolved coverage ledger requires an instrumented manifest and the chosen snapshot path");
  const choice = resolvedPath === undefined ? undefined : readCoverageLedgerChoice(resolve(root, resolvedPath), env);
  const ledger = instrumentedPath === undefined ? undefined : loadInstrumentedLedger(resolve(root, instrumentedPath),
    snapshotPath === undefined ? undefined : resolve(root, snapshotPath), choice);
  if (ledger?.warning) console.error(`test-tier-manifest: warning: ${ledger.warning}`);
  return { ledger, workers, weighed: ledger === undefined ? manifest : instrumentedManifest(manifest, ledger.manifest) };
}

// W1-T10171: `log` receives the pool ladder's lines (default stderr); a test running the fast tier over
// fixtures passes one, or its fixture POOL DEFECT verdict lands in the real CI log as a shard's failure.
// W1-T18318: `ownsJob` says this process is the shard. A test that calls main inside a CI job is not, and
// that job's age must not end the test's fixture run.
export function main(argv, { spawn = spawnSync, env = process.env, log = (line) => console.error(line), ownsJob = false } = {}) {
  const root = resolve(getFlagValue(argv, "--root") ?? ".");
  if (argv.includes("--write-resolved-ledger") || argv.includes("--verify-resolved-ledger")) {
    try {
      const snapshot = resolve(root, getFlagValue(argv, "--snapshot") ?? "coverage/ledger-snapshot.manifest");
      const choicePath = resolve(root, getFlagValue(argv, "--resolved-ledger") ?? "coverage/ledger-choice.json");
      let choice;
      if (argv.includes("--write-resolved-ledger")) {
        choice = makeCoverageLedgerChoice(readFileSync(snapshot), {
          runId: env.GITHUB_RUN_ID, sourceSha: env.GITHUB_SHA,
          source: getFlagValue(argv, "--ledger-source"), artifactId: getFlagValue(argv, "--artifact-id"),
        });
        writeFileSync(choicePath, `${JSON.stringify(choice)}\n`, { flag: "wx" });
      } else {
        choice = readCoverageLedgerChoice(choicePath, env);
        loadInstrumentedLedger(undefined, snapshot, choice);
      }
      const output = getFlagValue(argv, "--github-output");
      if (output) appendFileSync(output, `digest=${choice.digest}\nsource=${choice.source}\n`);
      console.log(`resolved coverage ledger: run=${choice.runId} source=${choice.source} artifact=${choice.artifactId ?? "committed"} digest=${choice.digest}`);
      return 0;
    } catch (error) {
      console.error(`test-tier-manifest: ${error.message}`);
      return 1;
    }
  }
  const manifestPath = resolve(root, getFlagValue(argv, "--manifest") ?? DEFAULT_MANIFEST_RELATIVE_PATH);
  const manifest = loadManifest(manifestPath);
  const testFiles = listTestFiles(root);
  reportManifestFallbacks(testFiles, manifest);

  // W1-T6085: `pool` appends --experimental-test-isolation=none so the files share ONE process;
  // `quiet` is a leak-locating re-run whose output and durations nobody wants. A role other than
  // "rest" writes its durations beside the main file (shard-1.pool.json), because the reporter
  // rewrites its destination and two children would otherwise erase each other's evidence.
  const spawnTestFiles = (files, { pool = false, quiet = false, role = "rest", bounded = false, deadlineMs, onCut, onFailedFiles, failures = false } = {}) => {
    // TAP on stdout always: test-with-retry parses this output, and Node 24 no longer defaults a
    // piped run to TAP. Reporters pair with destinations in order, so the duration reporter follows.
    const testArgs = ["--test", "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts", ...clockShiftArgs(env), "--test-reporter=tap", "--test-reporter-destination=stdout"];
    if (pool) testArgs.push(POOL_ISOLATION_FLAG);
    // Every bounded run force-exits, so it carries the exit-freeze flags too: a ci-shard file child froze in
    // process.exit() after its last test had passed and held the shard to its 35-minute cancel (W1-T17702).
    if (bounded) {
      const bound = bounded === "slow" ? slowTierHangBoundArgs() : fastTierHangBoundArgs(manifest);
      testArgs.push(...bound, ...NODE_EXIT_DEADLOCK_WORKAROUND_ARGS.filter((flag) => !bound.includes(flag)));
    }
    const durationOutputRaw = env.RMD_TEST_DURATION_OUTPUT;
    if (durationOutputRaw && !quiet) {
      const resolved = resolve(root, durationOutputRaw);
      const durationOutput = role === "rest" ? resolved : resolved.replace(/(\.[^./\\]*)?$/, (ext) => `.${role}${ext}`);
      mkdirSync(dirname(durationOutput), { recursive: true });
      if (bounded === "slow" && argv.includes("--retry")) {
        // Each retry is a separate Node process. Keep both attempts' duration artifacts, so a
        // one-file retry cannot replace the first attempt's complete shard measurement.
        const source = `import report from ${JSON.stringify(new URL("./test-duration-reporter.mjs", import.meta.url).href)};
import { writeFileSync } from "node:fs";
export default async function* perAttempt(source) {
  for await (const text of report(source)) writeFileSync(${JSON.stringify(durationOutput)} + "." + process.pid + ".json", text);
}`;
        testArgs.push(`--test-reporter=data:text/javascript;base64,${Buffer.from(source).toString("base64")}`, "--test-reporter-destination=stdout");
      } else {
        testArgs.push(
          `--test-reporter=${resolve(root, "scripts/test-duration-reporter.mjs")}`,
          `--test-reporter-destination=${durationOutput}`,
        );
      }
    }
    // EVERY run passes only with a complete summary from every file it was given: exit 0 alone let a
    // test's real process.exit(0) end shard 1's pool 92 files in and read green, and an isolated
    // file whose own child exits 0 part-way is reported `ok` — the rest, the slow tier and the
    // plan-reading candidates are judged the same way as the pool ladder.
    const prefix = role === "rest" ? "test-tier-manifest" : "pure-test-pool";
    // W1-T9426: a leak-locate probe carries a deadline measured from the full pool run.
    if (!failures && !onCut) return spawnJudgedRun(files, { spawn, cwd: root, args: testArgs, pool, quiet, role, prefix, log, deadlineMs, onFailedFiles });
    // W1-T11206: the job-log API keeps only the last ~5,000 lines, so a slow-tier run's failures are
    // named again as its final output. W1-T18318: a fast-tier run names them only when its deadline cut it.
    const failuresDir = mkdtempSync(join(tmpdir(), "rmd-failing-tests-"));
    const failuresPath = join(failuresDir, "failures.ndjson");
    try {
      const retry = argv.includes("--retry");
      const progressPath = deadlineMs > 0 ? join(failuresDir, "summaries.ndjson") : undefined;
      if (progressPath) writeFileSync(progressPath, "");
      const args = [...testArgs, ...failingTestsReporterArgs(failuresPath, { append: retry || Boolean(onCut), progressPath, asCompleted: Boolean(onCut) })];
      // The retry wrapper owns judging each attempt. Keeping it inside this runner makes this
      // summary follow all its output. One deadline around the wrapper covers both attempts.
      let status;
      if (retry) {
        const result = spawnWithinTestDeadline(spawn, [resolve(root, "scripts/test-with-retry.mjs"), process.execPath, ...args, ...files],
          { cwd: root, stdio: "inherit", env }, { deadlineMs, log });
        status = deadlineMs > 0 && result.error?.code === "ETIMEDOUT" ? RUN_PAST_DEADLINE : result.status ?? 1;
      } else {
        status = spawnJudgedRun(files, { spawn, cwd: root, args, pool, quiet, role, prefix, log, deadlineMs, onFailedFiles });
      }
      let text = "";
      try {
        text = readFileSync(failuresPath, "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        // No reporter output means no test:fail event reached it.
      }
      if (failures || status === RUN_PAST_DEADLINE) for (const line of formatFailingTests(readFailingTests(text, root))) log(line);
      if (status !== RUN_PAST_DEADLINE) return status;
      const unfinished = unfinishedTestFiles(files, progressPath, root);
      if (!onCut) return reportTierDeadline("slow", unfinished, deadlineMs, log);
      onCut(unfinished);
      return status;
    } finally {
      rmSync(failuresDir, { recursive: true, force: true });
    }
  };

  if (argv.includes("--record-evidence")) {
    const evidencePaths = getFlagValues(argv, "--record-evidence").map((path) => resolve(root, path));
    const output = getFlagValue(argv, "--output");
    if (evidencePaths.length === 0 || !output) {
      console.error("test-tier-manifest: --record-evidence requires one or more files and --output <path>");
      return 2;
    }
    const { measured, warnings } = readDurationEvidence(evidencePaths, testFiles);
    for (const warning of warnings) console.error(`test-tier-manifest: warning: ${warning}`);
    for (const warning of durationStalenessWarnings(manifest, measured)) {
      console.error(`test-tier-manifest: warning: ${warning}`);
    }
    // W1-T4071: `--ewma <alpha>` folds the observations into the ledger instead of replacing it.
    const ewmaRaw = getFlagValue(argv, "--ewma");
    const alpha = ewmaRaw === undefined ? undefined : Number(ewmaRaw);
    if (alpha !== undefined && !(alpha > 0 && alpha <= 1)) {
      console.error(`test-tier-manifest: --ewma requires an alpha in (0, 1], got ${JSON.stringify(ewmaRaw)}`);
      return 2;
    }
    const snapshot = getFlagValue(argv, "--snapshot");
    const ledger = snapshot === undefined ? { manifest } : loadInstrumentedLedger(manifestPath, resolve(root, snapshot));
    if (ledger.warning) console.error(`test-tier-manifest: warning: ${ledger.warning}`);
    const base = ledger.manifest;
    writeManifest(
      resolve(root, output),
      alpha === undefined ? mergeDurations(base, measured) : foldDurationsEwma(base, measured, { alpha, knownFiles: testFiles }),
    );
    console.log(
      `test-tier-manifest: wrote ${Object.keys(measured).length} measured file(s) to ${output}; ` +
        "the tracked manifest was not modified.",
    );
    return 0;
  }

  if (argv.includes("--adopt")) {
    // W1-T3724 — THE CONSUMER THE PROPOSAL NEVER HAD. `--record-evidence` has built a corrected
    // manifest on every run since W1-T2904 and uploaded it as a 7-day artifact nothing reads, so
    // the durations that would balance the shards expire instead of landing.
    const proposalPath = getFlagValue(argv, "--adopt");
    if (!proposalPath) {
      console.error("test-tier-manifest: --adopt requires <proposal path>");
      return 2;
    }
    const proposal = loadManifest(resolve(root, proposalPath));
    const before = placeholderPopulation(manifest);
    // PARTIAL EVIDENCE IS PARTIAL, NOT WRONG (design iv): a run where one shard died produces
    // evidence for three, and those three still land. Refusing the whole update is what keeps a
    // fifth of the corpus at zero.
    const adopted = mergeDurations(manifest, proposal.files ?? {});
    const after = placeholderPopulation(adopted);
    writeManifest(manifestPath, adopted);
    console.log(
      `test-tier-manifest: adopted ${Object.keys(proposal.files ?? {}).length} measured file(s); ` +
        `placeholder population ${before.zero} -> ${after.zero} of ${after.total}.`,
    );
    return 0;
  }

  if (argv.includes("--propose")) {
    const proposedPath = getFlagValue(argv, "--proposed");
    if (!proposedPath) {
      console.error("test-tier-manifest: --propose requires --proposed <path> (--committed defaults to --manifest)");
      return 2;
    }
    const committedPath = getFlagValue(argv, "--committed") ?? manifestPath;
    const shardCountRaw = getFlagValue(argv, "--shard-count");
    const shardCount = shardCountRaw ? Number(shardCountRaw) : DEFAULT_CI_SHARD_COUNT;
    const committed = loadManifest(resolve(root, committedPath));
    const proposed = loadManifest(resolve(root, proposedPath));
    if (proposalIsMaterial(committed, proposed, shardCount)) {
      console.log("test-tier-manifest: proposal is material — open a pull request adopting it.");
      return 0;
    }
    console.log("test-tier-manifest: proposal is not material — no pull request needed.");
    return 1;
  }

  if (argv.includes("--check")) {
    // W1-T4430 — THE REFUSAL FLIPPED. An absent file is never wrong (§ file header); the only row
    // this gate can no longer trust is one that names a file that isn't there to measure. `--base`
    // is still accepted (CI and hooks/pre-push both pass one) but is no longer read here — a ghost
    // row is exactly as stale whichever commit introduced it.
    const ghosts = findGhostRows(testFiles, manifest);
    if (ghosts.length > 0) {
      console.error(
        `test-tier-manifest: ${ghosts.length} row(s) in ${DEFAULT_MANIFEST_RELATIVE_PATH} name a ` +
          "test file that does not exist on disk — a new test file never needs a row (it defaults " +
          "to the fast tier), so a stale row is the one thing left this gate refuses:",
      );
      const current = { files: Object.fromEntries(testFiles.map(file => [file, file])) };
      let anyMoved = false;
      for (const f of ghosts) {
        const moved = manifestEntryFor(current, f);
        if (moved !== undefined) anyMoved = true;
        console.error(moved === undefined ? `  ${f}` : `  re-key: ${f} -> ${moved}`);
      }
      if (anyMoved) console.error("A `re-key:` row names a moved file — re-key it to the path shown.");
      console.error("Remove the row(s) above, or restore the file they name.");
      return 1;
    }
    console.log(
      `test-tier-manifest: OK — every row in ${DEFAULT_MANIFEST_RELATIVE_PATH} names an existing ` +
        `test file (${testFiles.length} test file(s) on disk).`,
    );
    return 0;
  }

  if (argv.includes("--seed")) {
    // `--seed` is no longer called by hooks/pre-commit (W1-T4430 design ii) — it survives for
    // `flake-retry-aggregate`'s reviewed --adopt writer to place a first placeholder ahead of a
    // real measurement, never for an author's own commit to carry one.
    const missing = testFiles.filter((f) => manifestEntryFor(manifest, f) === undefined);
    if (missing.length === 0) {
      console.log("test-tier-manifest: nothing to seed — every test file already has a recorded duration.");
      return 0;
    }
    const measured = Object.fromEntries(missing.map((f) => [f, 0]));
    writeManifest(manifestPath, mergeDurations(manifest, measured));
    console.log(
      `test-tier-manifest: seeded ${missing.length} new file(s) at duration 0 (unmeasured, defaults to the ` +
        "fast tier) — a real number replaces the placeholder on the next --record-evidence pass.",
    );
    return 0;
  }

  const candidateMode = argv.includes("--select-candidates")
    ? "select"
    : argv.includes("--run-candidates")
      ? "run"
      : undefined;
  if (candidateMode) {
    const flag = candidateMode === "select" ? "--select-candidates" : "--run-candidates";
    const candidatePath = getFlagValue(argv, flag);
    const shard = parseShard(getFlagValue(argv, "--shard"));
    if (!candidatePath || shard === undefined || shard === null) {
      console.error(`test-tier-manifest: ${flag} requires <candidate-file> and --shard <index>/<count>`);
      return 2;
    }
    try {
      const { ledger, weighed, workers } = coverageWeighing(argv, root, manifest, env);
      const alsoPath = getFlagValue(argv, "--also");
      const selection = selectPlanReadingShard(
        readFileSync(resolve(root, candidatePath), "utf8"),
        testFiles,
        weighed,
        shard,
        { workers, alsoText: alsoPath === undefined ? "" : readFileSync(resolve(root, alsoPath), "utf8") },
      );
      console.error(
        "test-tier-manifest: plan-reading shard summary " +
          `selection=${selection.selection} ` +
          `candidate_count=${selection.candidates.length} assigned_count=${selection.files.length} ` +
          `predicted_duration_ms=${selection.predictedDurationMs} ` +
          `selected_total_duration_ms=${selection.balance.selectedDurationMs} ` +
          `selected_mean_duration_ms=${selection.balance.selectedMeanDurationMs} ` +
          `slowest_shard_excess_ms=${selection.balance.slowestShardExcessMs} ` +
          `count_split_slowest_excess_ms=${selection.balance.countSplitSlowestExcessMs} ` +
          `binding_floor_file=${selection.balance.bindingFloor?.file ?? "none"} ` +
          `binding_floor_duration_ms=${selection.balance.bindingFloor?.durationMs ?? 0} ` +
          `binding_floor_excess_ms=${selection.balance.bindingFloor?.excessOverMeanMs ?? 0} ` +
          `fallback=none shard=${shard.index}/${shard.count}` +
          (selection.makespansMs === undefined
            ? ""
            : ` ledger=${ledger === undefined ? "uninstrumented" : `${ledger.source}:${ledger.digest}`} added_count=${selection.addedCount} workers=${workers} ` +
              `predicted_makespan_ms=${selection.makespansMs[shard.index - 1]} slowest_makespan_ms=${Math.max(...selection.makespansMs)}`),
      );
      if (candidateMode === "select") {
        if (selection.files.length > 0) console.log(selection.files.join("\n"));
        return 0;
      }
      if (selection.files.length === 0) return 0;
      return spawnTestFiles(selection.files);
    } catch (error) {
      console.error(
        `test-tier-manifest: plan-reading candidate selection refused — ${error && error.message ? error.message : String(error)}`,
      );
      return 1;
    }
  }

  if (argv.includes("--select-all")) {
    const shard = parseShard(getFlagValue(argv, "--shard"));
    if (shard === undefined || shard === null) {
      console.error('test-tier-manifest: --select-all requires --shard "<index>/<count>" with 1 <= index <= count');
      return 2;
    }
    // W1-T4430: an untiered file is no longer refused here — it defaults into the fast tier at
    // duration 0, same as `tierFiles` everywhere else. `--check` is the only gate left that cares
    // whether a manifest row is trustworthy (a GHOST row, never an absent one).
    if (testFiles.length < shard.count) {
      console.error(
        `test-tier-manifest: refusing to select coverage tests — ${testFiles.length} test file(s) cannot fill ${shard.count} shards.`,
      );
      return 1;
    }
    // W1-T5923: the coverage lane passes its instrumented ledger; without the flag this is
    // byte-for-byte the former uninstrumented split. W1-T4071: `--snapshot` names CI's folded
    // ledger, which replaces the committed one only when it is usable; `--workers` packs by makespan.
    let weighing;
    try {
      weighing = coverageWeighing(argv, root, manifest, env);
    } catch (error) {
      console.error(`test-tier-manifest: ${error.message}`);
      return error instanceof RangeError ? 2 : 1;
    }
    const { ledger, weighed, workers } = weighing;
    if (ledger !== undefined) reportManifestFallbacks(testFiles, weighed);
    const balanced = workers === undefined
      ? balanceFilesByDuration(testFiles, weighed, shard.count)
      : packFilesByMakespan(testFiles, weighed, shard.count, workers);
    const files = balanced[shard.index - 1];
    const balance = summarizeShardBalance(testFiles, weighed, shard.count, balanced);
    const makespans = workers === undefined ? [] : balanced.map((shardFiles) => predictMakespanMs(shardFiles, weighed, workers));
    console.error(
      "test-tier-manifest: coverage shard summary " +
        `assigned_count=${files.length} predicted_duration_ms=${files.reduce((sum, file) => sum + weightedDurationMs(file, weighed), 0)} ` +
        `selected_total_duration_ms=${balance.selectedDurationMs} selected_mean_duration_ms=${balance.selectedMeanDurationMs} ` +
        `slowest_shard_excess_ms=${balance.slowestShardExcessMs} binding_floor_file=${balance.bindingFloor?.file ?? "none"} ` +
        `binding_floor_duration_ms=${balance.bindingFloor?.durationMs ?? 0} shard=${shard.index}/${shard.count}` +
        (ledger === undefined
          ? ""
          : ` instrumented_files=${weighed.instrumentedCount} instrumented_ratio=${weighed.ratio.toFixed(3)} ledger=${ledger.source}:${ledger.digest}`) +
        (workers === undefined
          ? ""
          : ` workers=${workers} predicted_makespan_ms=${makespans[shard.index - 1]} slowest_makespan_ms=${Math.max(...makespans)}`),
    );
    const selectionOut = getFlagValue(argv, "--selection-output");
    if (selectionOut) {
      // W1-T4071: what this shard ran and which ledger chose it, for the aggregator's partition check.
      writeFileSync(resolve(root, selectionOut), `${JSON.stringify({ shard: shard.index, digest: ledger?.digest ?? "uninstrumented", files })}\n`);
    }
    console.log(files.join("\n"));
    return 0;
  }

  if (argv.includes("--check-partition")) {
    const paths = getFlagValues(argv, "--check-partition");
    let selections;
    try {
      selections = paths.map((path) => JSON.parse(readFileSync(resolve(root, path), "utf8")));
    } catch (error) {
      console.error(`test-tier-manifest: --check-partition could not read a selection (${error.message})`);
      return 1;
    }
    const resolvedDigest = getFlagValue(argv, "--resolved-digest");
    if (argv.includes("--resolved-digest") && (typeof resolvedDigest !== "string" || !/^[0-9a-f]{64}$/.test(resolvedDigest))) {
      console.error("test-tier-manifest: resolved coverage ledger digest is missing or malformed");
      return 1;
    }
    const problems = paths.length === 0 ? ["no shard selections were given"] : partitionProblems(testFiles, selections, resolvedDigest);
    for (const problem of problems.slice(0, 50)) console.error(`test-tier-manifest: partition: ${problem}`);
    if (problems.length > 0) {
      console.error(`test-tier-manifest: the coverage shards do NOT partition the ${testFiles.length} test file(s): ${problems.length} problem(s).`);
      return 1;
    }
    console.log(`test-tier-manifest: ${selections.length} coverage shard(s) partition all ${testFiles.length} test file(s) from one ledger.`);
    return 0;
  }

  if (argv.includes("--print-slow-shards")) {
    // W1-T11206: ci.yml's test-slow-plan job appends these two lines to $GITHUB_OUTPUT.
    const plan = slowTierShardPlan(manifest);
    console.error(
      `test-tier-manifest: slow tier ${plan.slowFiles} file(s) in ${plan.count} shard(s); slowest predicted makespan ` +
        `${(plan.makespanMs / 60_000).toFixed(1)} min against a ${(plan.budgetMs / 60_000).toFixed(1)} min budget ` +
        `(${SLOW_TIER_HEADROOM} x the ${SLOW_TIER_JOB_CEILING_MS / 60_000} min job ceiling, ${SLOW_TIER_WORKERS} workers).`,
    );
    if (!plan.fits) {
      console.error("test-tier-manifest: no slow-tier shard count fits the budget — one file alone is longer than it.");
      return 1;
    }
    console.log(`shards=${JSON.stringify(Array.from({ length: plan.count }, (_, i) => i + 1))}`);
    console.log(`count=${plan.count}`);
    return 0;
  }

  const runTier = getFlagValue(argv, "--run");
  if (runTier !== undefined) {
    if (runTier !== "fast" && runTier !== "slow") {
      console.error(`test-tier-manifest: --run requires "fast" or "slow", got ${JSON.stringify(runTier)}`);
      return 2;
    }
    const shard = parseShard(getFlagValue(argv, "--shard"));
    if (shard === null) {
      console.error('test-tier-manifest: --shard requires "<index>/<count>" with 1 <= index <= count');
      return 2;
    }
    // W1-T4430: an untiered file runs in the fast tier rather than blocking the run — see the
    // `--select-all` comment just above.
    const { fast, slow } = tierFiles(testFiles, manifest);
    const tier = runTier === "fast" ? fast : slow;
    const pack = runTier === "slow" ? balanceSlowFilesByDuration : balanceFilesByDuration;
    const files = shard ? pack(tier, manifest, shard.count)[shard.index - 1] : tier;
    if (files.length === 0) {
      console.log(`test-tier-manifest: no ${runTier}-tier test files recorded yet — nothing to run.`);
      if (runTier === "slow") for (const line of formatFailingTests([])) log(line);
      return 0;
    }
    const deadlineMs = runTier === "slow" || ownsJob ? tierDeadlineMs(runTier, env, log) : undefined;
    if (deadlineMs <= 0) return reportTierDeadline(runTier, files, deadlineMs, log);
    if (runTier === "slow") return spawnTestFiles(files, { bounded: runTier, failures: true, deadlineMs });
    // W1-T6085: only the fast tier shares processes; a slow file keeps its own child. RMD_TEST_POOL=0 pools none.
    const { status, unreported } = runShardWithPool(files, {
      fast: env.RMD_TEST_POOL === "0" ? [] : fast, root, env, log, deadlineMs, run: (subset, opts) => spawnTestFiles(subset, { ...opts, bounded: true }),
    });
    return unreported ? reportTierDeadline(runTier, unreported, deadlineMs, log) : status;
  }

  const { fast, slow } = tierFiles(testFiles, manifest);
  const unmeasured = unmeasuredSummary(testFiles, manifest);
  console.log(
    `test-tier-manifest: ${testFiles.length} test file(s) — ${fast.length} fast, ${slow.length} slow ` +
      `(threshold ${manifest.thresholdMs}ms); ${unmeasured.unmeasuredCount} unmeasured ` +
      `(${(unmeasured.share * 100).toFixed(1)}% of the suite).`,
  );
  return 0;
}

const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = main(process.argv.slice(2), { ownsJob: true });
}
