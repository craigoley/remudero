#!/usr/bin/env node
// scripts/test-with-retry.mjs — ONE bounded, evidence-preserving failed-file retry (W1-T255,
// W1-T2904).
//
// WHY: the merge gate runs the SAME ~90-file suite in TWO required check runs per PR (the `ci`
// job's `npm test`, and the `coverage-ratchet` job's same test/**/*.test.ts glob under
// --experimental-test-coverage) -- BOTH required, and `node --test` has no native retry facility.
// One nondeterministic (flaky) test therefore gets two independent chances to red an otherwise-
// unrelated PR's required checks, and today's only remedy -- a manual re-run -- OVERWRITES the
// job's own conclusion, so the flake's evidence disappears with it and the flake rate is
// unmeasurable (the gap W1-T220 deliberately left unfiled).
//
// THIS WRAPPER spawns the command it is given, inheriting stdio (the CI log sees exactly
// what a direct invocation would show, live, in order) while also capturing that same output for
// parsing. A ZERO exit does nothing further -- the command is spawned EXACTLY ONCE on green, so a
// healthy PR pays no extra wall-time. A NON-ZERO exit:
//   1. parses the failing test names out of the first attempt's combined stdout+stderr,
//   2. prints ONE greppable, machine-countable line to stdout --
//      `FLAKE-RETRY: first attempt failed — <names>` -- and appends the same line to
//      $GITHUB_STEP_SUMMARY when that env var is set (CI), so the flake leaves a record instead
//      of erasing it,
//   3. uses Node's TAP `location:` evidence to re-run only failed test files. If the child is not
//      a recognized Node test command, or emitted no trustworthy file location, it fails safe to
//      the identical whole command. The final exit code is the SECOND run's.
//
// W1-T4398: the coverage lane uses it as `--coverage-first-pass <raw-dir>`. Pass 1 is the instrumented
// run, the only process given NODE_V8_COVERAGE=<raw-dir> (not this wrapper, which would otherwise
// write its own raw report), and the ONLY source of coverage figures; a failed file is re-run once
// UNINSTRUMENTED (no coverage flags, no reporter files), so a retry can never move the lcov. A failure
// no file can be named for keeps its verdict, except W1-T6592's all-pass empty-coverage failure:
// drop empty reports, rebuild lcov, or retry coverage once. Recovery prints FLAKE-RETRY-RECOVERED.
//
// A deterministic failure fails BOTH attempts -- red is unchanged, the retry cannot mask a real
// break. TEST_RETRY=0 disables the retry entirely (the first attempt's exit code is final) -- a
// kill switch for when the retry mechanism itself is suspected of hiding something real.
//
// W1-T4112: A FLAKE WAS PRINTED, NEVER RECORDED. `recordFlakeEvidence`'s FLAKE-RETRY line has
// always been stdout-only (plus $GITHUB_STEP_SUMMARY in CI), so nothing could ever ask "which
// file flakes the most" without hand-reading logs. Every FLAKE-RETRY headline now ALSO appends one
// `test.flake_retry` row per named `{file, test}` pair into the fleet's own ledger (`appendFlakeLedger`,
// default `<root>/state/ledger.ndjson`) -- the same ledger `src/lib/test-gardener.ts` reads back
// through the union resolver to retier a repeat flaker into the slow tier.
//
// W1-T2433: DO NOT START A PASS YOU CANNOT FINISH. The wrapper already knows how long pass 1
// took, because it waited for it. When $TEST_RETRY_BUDGET_SECONDS is set, pass 2 is spawned only
// when the remaining budget (budget minus pass 1's elapsed time) is at least what pass 1 itself
// consumed -- otherwise a second pass would be truncated by the job's own timeout, which returns
// a cancellation that names nothing rather than pass 1's real, already-diagnosed red. A declined
// retry still records pass 1's failing-test evidence and exits with pass 1's own code.

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gitOrThrow } from "./lib/git.mjs";
import { assertPinnedNodeVersion, newTestCoverage, renderCoverageSummary } from "./coverage-merge-ratchet.mjs";
import { topLevelTapFailures } from "../src/lib/base-reproduction.ts";
import { clockShiftArgs, closeJudgedRun, judgedNodeTestArgs, POOL_ISOLATION_FLAG, prepareJudgedRun, testFilesInArgv, unfinishedTestFiles, unreportedFilesIn } from "./pure-test-pool.mjs";
import { signalGroup } from "./run-with-deadline.mjs";
import {
  boundedNodeTestArgs, COVERAGE_HANG_MANIFEST_ENV, NODE_EXIT_DEADLOCK_WORKAROUND_ARGS,
  coverageShardDeadlineMs, reportTierDeadline, withCoverageHangBound,
} from "./test-tier-manifest.mjs";

/**
 * W1-T2715 — A TEST THAT WRITES INTO THE TRACKED TREE IS OBSERVED BY EVERY OTHER WORKER, and the
 * check for it belongs HERE, around the whole suite, rather than inside each test-file process.
 *
 * MEASURED, THREE INSTANCES IN ONE SESSION (2026-09-02), each found by accident rather than by a
 * gate: the shipped-tree check ran the REAL source-size ratchet against the REAL baseline and that
 * script RECORDS a newly-seen source file, so it wrote twice and left the tree dirty (worse than
 * debris — a test that writes a gate's own baseline MOVES the gate); a probe shard under
 * test/fixtures/ removed only in a `finally` survived a killed run and made the NEXT run fail that
 * suite's own "the probe shard must not already exist" assertion, READING AS A REGRESSION; and a
 * fixture task file was left modified in a third worktree.
 *
 * WHY NOT PER-PROCESS, WHICH IS WHAT THE SHARD FIRST DESCRIBED. That design was built and MEASURED
 * UNSOUND. `node --test` runs test files in parallel, so a per-process before/after snapshot sees
 * OTHER workers' in-flight fixtures and blames whoever happens to exit while they exist. Over the
 * full 13,961-test suite it fired three times and every one was a MISATTRIBUTION — the blamed
 * processes were not the creators, and run alone all four files involved were clean. The shard's
 * own falsifier names exactly that outcome: "Re-design rather than build if the check proves
 * unable to attribute a path to the process that made it under parallel execution."
 *
 * ONE WRAPPER, ONE BEFORE, ONE AFTER. This wrapper owns the suite and its optional failed-file
 * retry, so there is no concurrent wrapper snapshot to confuse it and no attribution to get wrong. It
 * also SEES CHILD-PROCESS WRITES — instance 1 was a spawned ratchet, which no in-process `fs`
 * wrapper could ever observe. Cost is two `git status` calls per WRAPPER (~104ms measured) against
 * ~2,148 for the per-process design (~112s).
 *
 * WHAT IS GIVEN UP, STATED: this names the PATH but not the test file that wrote it. Criterion 1
 * asks for the path, and finding the writer from it is one `git grep` — measured at under a minute
 * for all three instances above. A check that is right beats one that is precise and wrong.
 *
 * SNAPSHOT-AND-COMPARE, NEVER A BARE `git status`: a checkout may legitimately be dirty when a run
 * starts (an operator's own edits), and only paths absent BEFORE and present AFTER are the suite's.
 */

/** `git status --porcelain` as a sorted line set, or `null` when git could not be read at all —
 *  not a repo, no git binary, a permission error. `null`, never `[]`: "could not look" and "looked
 *  and found nothing" must not collapse into the same value. */
export function readTrackedTreeState(cwd = process.cwd(), runGit = defaultStatusReader) {
  try {
    return runGit(cwd).split("\n").filter(Boolean).sort();
  } catch {
    return null;
  }
}

function defaultStatusReader(cwd) {
  // UNTRACKED ENTRIES INCLUDED (no `-uno`): instance 2 was an untracked probe shard and it still
  // broke the next run. Measured cost of the two forms here: 52ms with untracked, 9ms without —
  // and the cheap one is blind to the instance that cost the most diagnosis.
  return gitOrThrow(["status", "--porcelain"], { cwd, stdio: ["ignore", "pipe", "ignore"] });
}

/** Porcelain lines present after the suite and absent before it. `null` on either side ⇒ `[]`:
 *  an unreadable snapshot attributes nothing and must never render as "everything is new". A line
 *  that DISAPPEARED is not dirt either — a fixture cleaning up after itself is the healthy case. */
export function newTrackedTreeDirt(before, after) {
  if (before === null || after === null) return [];
  const seen = new Set(before);
  return after.filter((line) => !seen.has(line));
}

/** The message a dirty run prints, naming every path — a gate that reported only a count would
 *  cost the diagnosis the debris already costs. `null` when there is nothing to report. */
export function trackedTreeDirtReport(dirt) {
  if (dirt.length === 0) return null;
  return (
    `TRACKED-TREE DIRT: the suite left ${dirt.length} change(s) in the tracked tree, which every ` +
    `other worker in a concurrent run observes and the NEXT run reads as a regression:\n` +
    dirt.map((d) => `  ${d}`).join("\n") +
    `\nWrite fixtures under mkdtemp, never into the tracked tree. ` +
    `Find the writer with: git grep -n '<the path above>' -- test/ scripts/`
  );
}

/**
 * Extracts failing test names from a Node test-runner run's combined output. Handles both
 * reporter shapes this repo's CI actually emits: TAP (`node --test`'s default when stdout is not
 * a TTY -- true for every CI invocation) and `spec` (explicitly requested by the coverage job's
 * dual-reporter step). Output with neither shape leaves the retry's test names empty.
 */
export function parseFailingTestNames(output) {
  const names = new Set();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const tap = line.match(/^not ok \d+ - (.+)$/);
    if (tap) {
      names.add(tap[1].trim());
      continue;
    }
    const spec = line.match(/^\s*✖\s+(.+?)\s+\(\d+(?:\.\d+)?ms\)$/);
    if (spec) {
      names.add(spec[1].trim());
    }
  }
  return [...names];
}

/** Extracts test-file paths from TAP failure diagnostic blocks. Test titles are not identities:
 * two files may contain the same title, while Node's `location:` field names the file that must
 * be retried. Paths outside `cwd` are ignored rather than granting a retry access to another
 * checkout. */
export function parseFailingTestFiles(output, cwd = process.cwd()) {
  return [...new Set(parseFailingTestEntries(output, cwd).map((entry) => entry.file))].sort();
}

/**
 * W1-T4112 (design note i) — the SAME TAP scan as {@link parseFailingTestFiles}, paired with the failing test's
 * own title, so each failure becomes one `{ file, test }` pair the ledger can carry. W1-T13790: both read only the
 * column-0 blocks' own `location:` keys (`topLevelTapFailures`), never a path a failure's message quotes.
 */
export function parseFailingTestEntries(output, cwd = process.cwd()) {
  const entries = [];
  for (const failure of topLevelTapFailures(output)) {
    if (failure.location === undefined || !/\.test\.(?:[cm]?[jt]s)$/.test(failure.location)) continue;
    let path = failure.location;
    if (path.startsWith("file://")) path = fileURLToPath(path);
    const rel = (isAbsolute(path) ? relative(cwd, path) : path).split(sep).join("/");
    if (rel !== ".." && !rel.startsWith("../")) entries.push({ test: failure.test, file: rel });
  }
  return entries;
}

/**
 * W1-T4112 (design note i) — THE SAME LEDGER EVERY OTHER FLEET STEP WRITES INTO, not a bespoke
 * file this wrapper invents. `test.flake_retry` is a step name like any other (grep it from
 * source with `git grep -oh '"test\\.[a-z_.]+"'`, per this repo's own "step names come from
 * source" lesson), so `src/lib/test-gardener.ts` reads it back through the ledger UNION resolver
 * (`readLedgerUnionRecordsSync`), never a glob over `state/ledger.*` that only names one rotation
 * form. Defaults to `ledgerPathFor`'s own path (`<root>/state/ledger.ndjson`) under this
 * process's own cwd, which is the repo root in every caller (package.json's `test:ci`, ci.yml's
 * direct invocations) -- overridable for a fixture that must not touch a real checkout's state.
 * `state/` is gitignored, so a run with nothing to retry never dirties the tracked tree.
 */
export function flakeLedgerPath(env = process.env, cwd = process.cwd()) {
  return env.RMD_TEST_FLAKE_LEDGER ?? join(cwd, "state", "ledger.ndjson");
}

/** One ledger row per failing `{ file, test }` pair -- a RECORD, not only the console/step-summary
 *  line `recordFlakeEvidence` already prints. `headline` carries which attempt produced it (first
 *  attempt failed / retry ALSO failed), so a reader can tell a healed flake from one still red on
 *  its own retry, matching `recordFlakeEvidence`'s own two headlines. */
export function flakeLedgerLines(entries, headline) {
  return entries.map((e) => JSON.stringify({ ts: new Date().toISOString(), step: "test.flake_retry", file: e.file, test: e.test, headline }));
}

/** Appends one ledger line per entry. Best-effort, matching `recordFlakeEvidence`'s own posture:
 *  a ledger write that cannot be made must never fail the suite it is only recording evidence
 *  about, so a failure here is reported to stderr and otherwise swallowed. A run with no named
 *  failing file (no TAP `location:` evidence) writes nothing rather than a placeholder row. */
export function appendFlakeLedger(entries, headline, { path = flakeLedgerPath(), append = appendFileSync, mkdir = mkdirSync } = {}) {
  if (entries.length === 0) return;
  try {
    mkdir(dirname(path), { recursive: true });
    for (const line of flakeLedgerLines(entries, headline)) append(path, line + "\n");
  } catch (error) {
    console.error(`test-with-retry: warning: could not append the flake ledger (${error.message})`);
  }
}

function isNodeCommand(cmd) {
  return basename(cmd) === "node" || basename(cmd).startsWith("node.");
}

/** The failure parsers above read TAP only. Node 22 defaulted a piped `node --test` to TAP; Node 24
 *  defaults to `spec` on every stream, which would leave a failing run with no attributable file, no
 *  scoped retry and no flake-ledger row. So a Node test command that names no reporter is given TAP
 *  explicitly; one that names its own reporter is left as written. */
export function withTapReporter(cmd, args) {
  if (!isNodeCommand(cmd) || !args.includes("--test") || args.some((arg) => arg.startsWith("--test-reporter"))) return [...args];
  const at = args.indexOf("--test") + 1;
  return [...args.slice(0, at), "--test-reporter=tap", ...args.slice(at)];
}

function isTestFileSelector(arg) {
  return /\.test\.(?:[cm]?[jt]s)$/.test(arg) || (/[*?[\]]/.test(arg) && /\.test\./.test(arg));
}

/** Builds pass two. Known Node test invocations are narrowed to the exact failed files; unknown
 * commands retain the old whole-command retry as a fail-safe. A shard selector is removed because
 * exact files have already been attributed to this shard and Node could otherwise hash them out. */
export function retryInvocationForFailedFiles(cmd, args, failedFiles, env = {}) {
  if (failedFiles.length === 0 || !isNodeCommand(cmd)) return { cmd, args: [...args], scoped: false };

  if (args[0]?.endsWith("scripts/test-tier-manifest.mjs")) {
    return {
      cmd,
      args: ["--test", "--test-reporter=tap", "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts", ...clockShiftArgs(env), ...failedFiles],
      scoped: true,
    };
  }

  if (args.includes("--test")) {
    const retained = args.filter((arg) => !arg.startsWith("--test-shard=") && !isTestFileSelector(arg));
    return { cmd, args: [...retained, ...failedFiles], scoped: true };
  }

  return { cmd, args: [...args], scoped: false };
}

/** Flags that make a Node test run write coverage or reporter files; a value-taking one also
 *  owns the argument after it when it is not written `--flag=value`. */
const COVERAGE_FLAGS = new Set(["--experimental-test-coverage"]);
const COVERAGE_VALUE_FLAGS = new Set([
  "--test-coverage-exclude",
  "--test-coverage-include",
  "--test-reporter",
  "--test-reporter-destination",
]);

/** Node's compile cache can reduce V8 coverage precision, including branch detail. W1-T12415: the
 *  hang-bound manifest is this wrapper's own input, so no test process gets it. A test that runs a copy
 *  of this wrapper in a fixture directory would otherwise look for the manifest there, and fail. */
export function coverageChildEnvironment(env) {
  const childEnv = { ...env, NODE_DISABLE_COMPILE_CACHE: "1" };
  delete childEnv.NODE_COMPILE_CACHE;
  delete childEnv[COVERAGE_HANG_MANIFEST_ENV];
  delete childEnv[COVERAGE_PACKED_ENV];
  return childEnv;
}

/** W1-T17155: the directory a coverage shard packs its raw reports into. When it is set, Node builds no report. */
const COVERAGE_PACKED_ENV = "RMD_COVERAGE_PACKED";

/** The coverage command without Node's own coverage report: its coverage flags and its lcov reporter are gone, and
 *  every other reporter stays. NODE_V8_COVERAGE alone makes each process write its raw report. */
export function withoutNodeCoverageReport(args) {
  const kept = [];
  const reporters = { "--test-reporter": [], "--test-reporter-destination": [] };
  for (let i = 0; i < args.length; i += 1) {
    const [flag] = args[i].split("=");
    if (COVERAGE_FLAGS.has(args[i])) continue;
    if (!COVERAGE_VALUE_FLAGS.has(flag)) {
      kept.push(args[i]);
      continue;
    }
    const value = args[i].includes("=") ? args[i].slice(flag.length + 1) : args[(i += 1)];
    reporters[flag]?.push(value);
  }
  const pairs = reporters["--test-reporter"].flatMap((reporter, index) =>
    reporter === "lcov" ? [] : [`--test-reporter=${reporter}`, `--test-reporter-destination=${reporters["--test-reporter-destination"][index]}`]);
  const testAt = kept.indexOf("--test");
  return testAt === -1 ? [...kept, ...pairs] : [...kept.slice(0, testAt), ...pairs, ...kept.slice(testAt)];
}

/** W1-T4398 — pass two of the coverage lane: the same Node test command narrowed to the failed files,
 *  with every coverage and reporter flag removed and NODE_V8_COVERAGE emptied in the environment,
 *  so the retry writes nothing the coverage gates read. `null` when there is no file to retry or
 *  the command is not a Node test run: the coverage lane then keeps pass one's verdict. */
export function coverageRetryInvocation(cmd, args, failedFiles, env = process.env) {
  if (failedFiles.length === 0 || !isNodeCommand(cmd) || !args.includes("--test")) return null;
  const retained = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const flag = arg.split("=")[0];
    if (COVERAGE_FLAGS.has(arg) || isTestFileSelector(arg)) continue;
    if (COVERAGE_VALUE_FLAGS.has(flag)) {
      if (!arg.includes("=")) i += 1;
      continue;
    }
    retained.push(arg);
  }
  // EMPTY, NOT DELETED: Node copies its own NODE_V8_COVERAGE into any child whose env lacks the
  // key, so a deleted key still hands an enclosing coverage run's directory to the retry.
  const retryEnv = { ...env, NODE_V8_COVERAGE: "" };
  delete retryEnv[COVERAGE_HANG_MANIFEST_ENV];
  // As for the first attempt: a retried test that runs a copy of this wrapper would otherwise inherit it.
  delete retryEnv[COVERAGE_PACKED_ENV];
  return { cmd, args: [...withTapReporter(cmd, retained), ...failedFiles], env: retryEnv };
}

/**
 * A PASS IS A RUN THAT FINISHED (2026-10-11 follow-up to #10894). Every attempt this wrapper spawns
 * that is itself a `node --test` run — `test:ci`, the coverage shard's instrumented pass, every
 * failed-file retry — is judged by scripts/pure-test-pool.mjs: it passes only when every test file it
 * names reached its own summary with `# fail 0`. Node reports a file whose child exits 0 part-way as
 * `ok`, so exit 0 alone is not a pass. A file the judge names as unreported is one this wrapper
 * retries, like a file with a `not ok`. A wrapped runner that is not `node --test` itself
 * (scripts/test-tier-manifest.mjs) judges its own children and prints the same lines.
 */
function isNodeTestRun(cmd, args) {
  return isNodeCommand(cmd) && args.includes("--test");
}

/**
 * THE VERDICT TEXT COMES FROM A FILE, NOT THE PIPE. Under `--test-force-exit` Node's runner calls
 * process.exit() while its piped stdout still holds queued bytes, so the TAP tail (the last verdicts
 * and the `# tests` footer) is lost whenever the reader falls behind (nodejs/node#64833). A file
 * destination is flushed before that exit. Each judged run therefore also writes TAP to a file, and the
 * wrapper parses that file. Stdout still streams live; when it lost the file's final summary block,
 * that block is printed after a marked line so the log carries the run's real totals.
 */
export function verdictTapArgs(path, progressPath) {
  // The TAP formatter drops the file from some verdicts. Save file summaries before formatting
  // so the deadline report can tell a finished file from one that only reported some test results.
  const reporter = progressPath ? coverageProgressTapReporter(progressPath) : "tap";
  return [`--test-reporter=${reporter}`, `--test-reporter-destination=${path}`];
}

/** The verdict file's own summary block (from its last `# tests` line), or null when it has none. */
export function finalSummaryBlock(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trimEnd());
  const start = lines.findLastIndex((line) => /^# tests \d+$/.test(line));
  if (start < 0 || finalSummary(text) === null) return null;
  return lines.slice(start).filter((line) => SUMMARY_LINE.test(line));
}

const TOP_LEVEL_VERDICT = /^(?:not )?ok \d+ - /;

/**
 * Reconciles one judged run. `output` is the text the failure parsers read: the verdict file when it
 * was written, else the streamed text. `recovered` is what stdout lost, as lines to print: the file's
 * exact tail when stdout is a prefix of it, else every top-level verdict line stdout lacks plus the
 * file's summary block; null when stdout already holds the file's verdicts and summary.
 * `status` never drops: a run that exited 0 with no complete footer in its verdict file did not
 * finish, so it fails by name.
 */
export function reconcileVerdict({ status, streamed, stdout = streamed, stderr = "", fileText }) {
  if (fileText === null) return { status, output: streamed, recovered: null, missingFooter: false };
  const block = finalSummaryBlock(fileText);
  const missingFooter = block === null;
  // Stdout's reporter text is the file's text again, so only stderr (Node's own warnings) rides along.
  const output = `${fileText}\n${stderr}`;
  const failed = missingFooter && status === 0 ? 1 : status;
  if (block === null || stdout === fileText) return { status: failed, output, recovered: null, missingFooter };
  if (fileText.startsWith(stdout)) {
    const tail = fileText.slice(stdout.length).split(/\r?\n/);
    if (tail.at(-1) === "") tail.pop();
    return { status: failed, output, recovered: tail, missingFooter };
  }
  const have = new Set(stdout.split(/\r?\n/).map((line) => line.trimEnd()));
  const lostVerdicts = fileText.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => TOP_LEVEL_VERDICT.test(line) && !have.has(line));
  const streamedBlock = finalSummaryBlock(stdout);
  const lostSummary = streamedBlock === null || streamedBlock.join("\n") !== block.join("\n");
  const recovered = lostVerdicts.length > 0 || lostSummary ? [...lostVerdicts, ...block] : null;
  return { status: failed, output, recovered, missingFooter };
}

function readVerdictFile(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null; // no file: Node never started a reporter, so the pipe is all there is
    throw error;
  }
}

function coverageProgressTapReporter(path) {
  const source = `import { appendFileSync } from "node:fs";
import { tap } from "node:test/reporters";
const path = ${JSON.stringify(path)};
async function* progress(events) {
  appendFileSync(path, "");
  for await (const event of events) {
    const { type, data } = event;
    if (type === "test:summary" && typeof data.file === "string") appendFileSync(path, JSON.stringify(data.file) + "\\n");
    yield event;
  }
}
export default async function* report(events) {
  yield* tap(progress(events));
}`;
  return `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
}

async function runOnce(cmd, args, env = process.env, deadline) {
  if (!isNodeTestRun(cmd, args)) return runChild(cmd, args, env);
  const files = testFilesInArgv(args, process.cwd());
  const judged = prepareJudgedRun({ files, root: process.cwd() });
  const verdictDir = mkdtempSync(join(tmpdir(), "rmd-verdict-tap-"));
  const verdictPath = join(verdictDir, "verdict.tap");
  const progressPath = deadline && join(verdictDir, "summaries.ndjson");
  let first;
  let reconciled;
  try {
    const reporters = [...judged.args, ...verdictTapArgs(verdictPath, progressPath)];
    const run = await runChild(cmd, judgedNodeTestArgs(boundedNodeTestArgs(args, process.cwd()), reporters), { ...env, ...judged.env }, deadline);
    reconciled = reconcileVerdict({ status: run.code, streamed: run.output, stdout: run.stdout, stderr: run.stderr, fileText: readVerdictFile(verdictPath) });
    first = { code: reconciled.status, output: reconciled.output, signal: run.signal };
  } catch (error) {
    judged.cleanup();
    if (error === COVERAGE_DEADLINE) {
      deadline.unreported = files.length > 0 && existsSync(progressPath)
        ? unfinishedTestFiles(files, progressPath, process.cwd())
        : unattributedFiles(files);
    }
    throw error;
  } finally {
    rmSync(verdictDir, { recursive: true, force: true });
  }
  if (reconciled.recovered !== null) {
    process.stdout.write(`\ntest-verdict: STDOUT LOST THE END OF THE RUN'S TAP; the reporter file's own lines follow (nodejs/node#64833)\n${reconciled.recovered.join("\n")}\n`);
  }
  if (reconciled.missingFooter) {
    process.stderr.write("test-verdict: THE TAP REPORTER FILE HAS NO COMPLETE `# tests` SUMMARY — the run did not finish, so it is FAILED\n");
  }
  const lines = [];
  const { status, verdict } = closeJudgedRun(judged, files, {
    status: first.code,
    pool: args.includes(POOL_ISOLATION_FLAG),
    root: process.cwd(),
    role: "node --test",
    log: (line) => {
      lines.push(line);
      process.stderr.write(`${line}\n`);
    },
  });
  if (deadline) deadline.unreported = verdict.missing;
  return { ...first, code: status, output: `${first.output}\n${lines.join("\n")}\n`, unreported: verdict.missing };
}

/**
 * The files a failed attempt names: each `not ok` file, and each file the judge never heard finish.
 * An attempt this wrapper judged itself carries its verdict's `unreported` list, and only that list
 * is trusted: the output also holds what the tests printed, and a test of the judge prints judge lines
 * about its own fixture files. A wrapped runner that judges its own children (the tier manifest) is
 * read from its output, keeping only files that exist here.
 */
export function failedFilesOf(attempt, cwd = process.cwd()) {
  const named = attempt.unreported ?? unreportedFilesIn(attempt.output).filter((file) => existsSync(resolve(cwd, file)));
  const unreported = named.map((file) => (isAbsolute(file) ? relative(cwd, file) : file).split(sep).join("/"));
  return [...new Set([...parseFailingTestFiles(attempt.output, cwd), ...unreported.filter((rel) => rel !== ".." && !rel.startsWith("../"))])].sort();
}

const COVERAGE_DEADLINE = Symbol("coverage shard deadline");

function checkCoverageDeadline(deadline) {
  if (deadline && performance.now() >= deadline.end) throw COVERAGE_DEADLINE;
}

function unattributedFiles(files) {
  return files.length > 0 ? files.map((file) => `${file} (unattributed)`) : ["(unattributed: no explicit test file)"];
}

async function runChild(cmd, args, env = process.env, deadline) {
  checkCoverageDeadline(deadline);
  const result = await new Promise((resolve, reject) => {
    const detached = Boolean(deadline) && process.platform !== "win32";
    const child = spawn(cmd, args, { stdio: ["inherit", "pipe", "pipe"], env, detached });
    let combined = "";
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      process.stdout.write(chunk);
      combined += chunk.toString("utf8");
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
      combined += chunk.toString("utf8");
      stderr += chunk.toString("utf8");
    });
    const timer = deadline && setTimeout(() => {
      if (detached && child.pid) signalGroup(child.pid, "SIGKILL");
      else child.kill("SIGKILL");
      // A descendant can keep a pipe open after the runner has been killed.
      child.stdout.destroy();
      child.stderr.destroy();
    }, Math.max(1, Math.ceil(deadline.end - performance.now())));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: code ?? (signal ? 1 : 0), output: combined, stdout, stderr, signal });
    });
  });
  checkCoverageDeadline(deadline);
  return result;
}

/**
 * Parses $TEST_RETRY_BUDGET_SECONDS into a positive finite number of seconds, or `undefined` when
 * unset/blank/non-numeric/non-positive -- `undefined` means "no budget given," which preserves
 * this wrapper's pre-W1-T2433 behavior exactly (retry unconditionally on a non-zero first pass).
 * This retry heuristic is separate from the coverage shard's whole-run deadline.
 */
export function parseBudgetSeconds(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === "") {
    return undefined;
  }
  const parsed = Number(rawValue);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * DO NOT START A PASS YOU CANNOT FINISH. Given how long pass 1 took and the total budget the
 * caller was handed, decides whether pass 2 -- an identical whole-command re-run -- can plausibly
 * finish inside it. With no budget supplied, always retries (unchanged pre-W1-T2433 behavior).
 * With a budget, retries only when what's left (budget minus pass 1's elapsed time) is at least
 * what pass 1 itself consumed -- the same two-pass-at-the-median arithmetic the task is sized
 * against, expressed generically so it never hardcodes this repo's specific job bound.
 */
export function shouldAttemptRetry({ budgetSeconds, firstPassElapsedMs }) {
  if (budgetSeconds === undefined) {
    return true;
  }
  const firstPassSeconds = firstPassElapsedMs / 1000;
  const remainingSeconds = budgetSeconds - firstPassSeconds;
  return remainingSeconds >= firstPassSeconds;
}

/**
 * W1-T7125: the label after `FLAKE-RETRY: <headline> — `. Names are normally joined with ", ", but a
 * test title may itself contain ", " -- a consumer splitting on ", " would read one title as two
 * incidents. So whenever the plain join would be ambiguous (a name containing ", ", or a label
 * that would start with "[" and be mistaken for the array form) the names are written as a JSON
 * string array instead. Consumers parse a "[...]" label as that array and still split the plain
 * form, so logs written before this change stay readable.
 */
export function formatFlakeLabel(names) {
  if (names.length === 0) return "(no test name parsed from output)";
  const plain = names.join(", ");
  return names.some((n) => n.includes(", ")) || plain.startsWith("[") ? JSON.stringify(names) : plain;
}

function recordFlakeEvidence(headline, names, failureClass) {
  // The em dash introduces test titles in downstream log readers.
  const line = failureClass
    ? `FLAKE-RETRY: ${headline} (unparsed-failure-class: ${failureClass})`
    : `FLAKE-RETRY: ${headline} — ${formatFlakeLabel(names)}`;
  console.log(line);
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    appendFileSync(summaryPath, line + "\n");
  }
}

function coverageOptions(args) {
  const values = (flag) => args.flatMap((arg, index) => {
    if (arg === flag) return [args[index + 1]];
    return arg.startsWith(`${flag}=`) ? [arg.slice(flag.length + 1)] : [];
  });
  const reporters = values("--test-reporter");
  const destinations = values("--test-reporter-destination");
  return {
    output: destinations[reporters.indexOf("lcov")],
    excludeGlobs: values("--test-coverage-exclude"),
    includeGlobs: values("--test-coverage-include"),
    sourceMaps: args.includes("--enable-source-maps"),
  };
}

/** W1-T14306: the argv of the `--rebuild-coverage` repair child, built in one place for both repair sites. The
 *  child builds the whole coverage summary and then exits through process.exit, the shape that can deadlock on
 *  Node 24.22.3 while a concurrent Sparkplug or Maglev compile job waits for a GC (nodejs/node#64274), so it runs
 *  with the shard runner's own NODE_EXIT_DEADLOCK_WORKAROUND_ARGS (#20139). Drop the flags here together with the
 *  shard runner's, once the pinned Node carries the upstream fix 77fdeb6. */
export function rebuildCoverageChildArgs(rawDir, args) {
  return [...NODE_EXIT_DEADLOCK_WORKAROUND_ARGS, "--expose-internals", fileURLToPath(import.meta.url), "--rebuild-coverage", rawDir, ...args];
}

function rebuildCoverage(rawDir, args) {
  try {
    assertPinnedNodeVersion();
    const { output, ...options } = coverageOptions(args);
    const { TestCoverage } = createRequire(import.meta.url)("internal/test_runner/coverage");
    const collector = newTestCoverage(TestCoverage, { cwd: process.cwd(), ...options });
    collector.coverageDirectory = resolve(rawDir);
    const summary = collector.summary();
    if (summary.files.length === 0) throw new Error("no source coverage remains after dropping unreportable files");
    writeFileSync(output, renderCoverageSummary(summary));
    return 0;
  } catch (error) {
    console.error(`test-with-retry: coverage rebuild failed: ${error.message}`);
    return /failed to parse coverage file/.test(error.message) || error instanceof TypeError ? 2 : 1;
  }
}

// W1-T8585: the run's OWN summary is the TAP summary block after the LAST `# tests` line. A nested
// `node --test` prints a bare summary of its own earlier. Only summary lines are read, so interleaved
// spec lines do not split the block; a label missing or repeated in it means no summary (null).
const SUMMARY_LINE = /^# (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) (\d+(?:\.\d+)?)$/;

function finalSummary(output) {
  const lines = output.split(/\r?\n/).map((line) => line.trimEnd().match(SUMMARY_LINE)).filter(Boolean);
  const start = lines.findLastIndex(([, label]) => label === "tests");
  if (start < 0) return null;
  const counts = {};
  for (const [, label, value] of lines.slice(start)) {
    if (label in counts) return null;
    counts[label] = Number(value);
  }
  return ["tests", "pass", "fail", "cancelled"].every((label) => label in counts) ? counts : null;
}

function finalSummaryAllPass(output) {
  const counts = finalSummary(output);
  return counts !== null && counts.pass > 0 && counts.tests === counts.pass + (counts.skipped ?? 0) &&
    counts.fail === 0 && counts.cancelled === 0 && (counts.todo ?? 0) === 0;
}

function unreportableCoverageFailure(cmd, args, output) {
  return isNodeCommand(cmd) && args.includes("--test") && args.includes("--experimental-test-coverage") &&
    /ERR_OPERATION_FAILED[^\n]*(?:coverage file is empty:|failed to parse coverage file )/.test(output);
}

// A child killed mid-write leaves a truncated report; it moves beside rawDir as evidence, never deleted.
function unparseableCoverage(path) {
  try {
    JSON.parse(readFileSync(path, "utf8"));
    return false;
  } catch {
    return true;
  }
}

/** Deletes each empty raw report and moves each truncated one aside; returns what it took, for the log. */
function setAsideUnreportable(rawDir) {
  const dropped = [];
  for (const entry of readdirSync(rawDir, { withFileTypes: true })) {
    if (!entry.isFile() || !RAW_REPORT.test(entry.name)) continue;
    const path = join(rawDir, entry.name);
    if (statSync(path).size === 0) {
      unlinkSync(path);
      dropped.push(path);
    } else if (unparseableCoverage(path)) {
      const aside = `${resolve(rawDir)}-unparseable`;
      mkdirSync(aside, { recursive: true });
      renameSync(path, join(aside, entry.name));
      dropped.push(`${path} (truncated, kept in ${aside})`);
    }
  }
  return dropped;
}

/** Sets aside empty or truncated reports and rebuilds lcov from the remaining first-pass reports. */
async function recoverEmptyCoverage(rawDir, args, deadline) {
  let dropped;
  try {
    dropped = setAsideUnreportable(rawDir);
  } catch (error) {
    console.error(`test-with-retry: could not drop empty or truncated coverage files: ${error.message}`);
    return null;
  }
  if (dropped.length === 0 || !coverageOptions(args).output) return null;
  const env = coverageChildEnvironment({ ...process.env, NODE_V8_COVERAGE: "" });
  // The rebuild is this script, not a test run, even though the coverage command's own args ride along.
  const rebuilt = await runChild(process.execPath, rebuildCoverageChildArgs(rawDir, args), env, deadline);
  return { code: rebuilt.code, dropped };
}

async function retryEmptyCoverage(treeBefore, first, cmd, args, rawDir, deadline) {
  const rebuilt = await recoverEmptyCoverage(rawDir, args, deadline);
  if (rebuilt === null) return reportTrackedTreeDirt(treeBefore, first.code);
  let { code } = rebuilt;
  const { dropped } = rebuilt;
  if (code === 1) {
    console.log(`FLAKE-RETRY: coverage rebuild failed — retrying the coverage shard once — ${dropped.join(", ")}`);
    const second = await runOnce(cmd, args, coverageChildEnvironment({ ...process.env, NODE_V8_COVERAGE: rawDir }), deadline);
    code = second.code;
    if (code !== 0) recordFlakeEvidence("retry ALSO failed", parseFailingTestNames(second.output));
  }
  if (code === 0) {
    recordCoverageRecovery("dropped unreportable coverage file(s)", dropped);
  }
  // W1-T8585: the rebuild repairs coverage only; a run whose own summary is not all-pass keeps its code.
  return reportTrackedTreeDirt(treeBefore, code === 0 && finalSummaryAllPass(first.output) ? 0 : first.code || 1);
}

// W1-T12415 — A FORCE-EXITED FIXTURE MODULE DOES NOT COST THE SHARD ITS LCOV. Under --test-force-exit a
// worker thread's raw coverage can keep the source map of a module a test wrote into its own temp
// directory and has since deleted (read-model-worker.test.ts's restarted-publisher.mjs). Node then
// throws ERR_SOURCE_MAP_MISSING_SOURCE, writes no lcov, and exits 1 although every test passed. Node
// never reports a file outside the working directory, so that source map changes no reported figure.
// Only such an entry is dropped: its script and its missing source are both outside the working
// directory. A missing source inside the tree is never dropped, and the run stays failed.
const MISSING_SOURCE = /Cannot find '([^']+)' imported from the source map for '([^']+)'/g;
const MISSING_SOURCE_ROUNDS = 20;

function outsideTree(url, root) {
  try {
    const path = fileURLToPath(url);
    return !resolve(path).startsWith(root);
  } catch {
    return false;
  }
}

/** The script URLs whose source maps name a deleted source outside `cwd`, from node's coverage warnings in `output`. */
export function missingFixtureSourceMaps(output, cwd = process.cwd()) {
  const root = resolve(cwd) + sep;
  const scripts = new Set();
  for (const [, source, script] of output.matchAll(MISSING_SOURCE)) {
    if (outsideTree(source, root) && outsideTree(script, root) && !existsSync(fileURLToPath(source))) scripts.add(script);
  }
  return [...scripts];
}

const RAW_REPORT = /^coverage-\d+-\d{13}-\d+\.json$/;
const QUOTED_FILE_URL = Buffer.from('"file://');
const QUOTE = 0x22;
const BACKSLASH = 0x5c;

/** W1-T17938: every distinct quoted file URL in a report's bytes, as `/"file:\/\/[^"\\]+"/g` finds them in its text.
 *  Decoding a report to text costs several times the read, and a shard holds about 16 GB of them. */
export function quotedFileUrls(bytes) {
  const urls = new Set();
  for (let start = bytes.indexOf(QUOTED_FILE_URL); start !== -1;) {
    const first = start + QUOTED_FILE_URL.length;
    let end = first;
    while (end < bytes.length && bytes[end] !== QUOTE && bytes[end] !== BACKSLASH) end += 1;
    const quoted = bytes[end] === QUOTE && end > first;
    if (quoted) urls.add(bytes.toString("utf8", start + 1, end));
    start = bytes.indexOf(QUOTED_FILE_URL, quoted ? end + 1 : end);
  }
  return urls;
}

/** Every script in the raw reports whose source map names a deleted source, both outside `cwd` (W1-T17137). Node names
 *  one per failed report and each rebuild takes minutes, so the repair looks for all of them before its first rebuild.
 *  With `drop`, the same read also removes each one, and every script `drop.named` holds, from its report (W1-T17154):
 *  a shard holds thousands of reports, too many to read once to search and again to drop. A report that cannot be
 *  parsed is passed over, unless it holds a named script: then nothing can drop it, and the error stands. */
export function deletedFixtureSourceMaps(rawDir, cwd = process.cwd(), drop = undefined) {
  const root = resolve(cwd) + sep;
  const known = new Map();
  const gone = (url) => {
    let answer = known.get(url);
    if (answer === undefined) known.set(url, answer = outsideTree(url, root) && !existsSync(fileURLToPath(url)));
    return answer;
  };
  const named = drop?.named ?? [];
  const scripts = new Set(named);
  for (const name of readdirSync(rawDir)) {
    if (!RAW_REPORT.test(name)) continue;
    const path = join(rawDir, name);
    const bytes = readFileSync(path);
    if (drop) {
      drop.reports += 1;
      drop.bytes += bytes.length;
    }
    const holdsNamed = named.some((script) => bytes.includes(JSON.stringify(script)));
    // Decoding and parsing every report is slow, and most name no deleted file at all.
    if (!holdsNamed && ![...quotedFileUrls(bytes)].some(gone)) continue;
    let report;
    try {
      report = JSON.parse(bytes.toString("utf8"));
    } catch (error) {
      if (holdsNamed) throw error;
      continue;
    }
    for (const [script, entry] of Object.entries(report["source-map-cache"] ?? {})) {
      if (outsideTree(script, root) && entry?.data?.sources?.some(gone)) scripts.add(script);
    }
    if (drop && dropFromReport(rawDir, name, report, [...scripts])) drop.changed.push(path);
  }
  return [...scripts];
}

/** Removes `scripts` from one parsed raw report's source maps. The original moves beside rawDir as evidence. False when
 *  the report holds none of them. */
function dropFromReport(rawDir, name, report, scripts) {
  const cache = report["source-map-cache"];
  const present = cache && typeof cache === "object" ? scripts.filter((script) => Object.hasOwn(cache, script)) : [];
  if (present.length === 0) return false;
  for (const script of present) delete cache[script];
  const aside = `${resolve(rawDir)}-missing-source`;
  mkdirSync(aside, { recursive: true });
  renameSync(join(rawDir, name), join(aside, name));
  writeFileSync(join(rawDir, name), JSON.stringify(report));
  return true;
}

/** Removes the source-map-cache entries of `scripts`, and of every deleted fixture found on the way, from the raw
 *  reports in `rawDir`, reading each report once. Each changed report's original moves beside rawDir as evidence.
 *  Returns the changed report paths; `drop` receives the dropped scripts and what was read. */
export function dropFixtureSourceMaps(rawDir, scripts, drop = {}) {
  Object.assign(drop, { named: [...scripts], changed: [], reports: 0, bytes: 0 });
  drop.scripts = deletedFixtureSourceMaps(rawDir, process.cwd(), drop);
  return drop.changed;
}

/** Drops deleted fixtures' source maps from the raw coverage and rebuilds the lcov. The first round drops every one it
 *  can find; a later round only follows a source node still names. True when the lcov was rebuilt. */
async function repairFixtureSourceMaps(firstOutput, args, rawDir, deadline) {
  if (!coverageOptions(args).output) return false;
  const env = coverageChildEnvironment({ ...process.env, NODE_V8_COVERAGE: "" });
  const dropped = new Set();
  let output = firstOutput;
  for (let round = 0; round < MISSING_SOURCE_ROUNDS; round += 1) {
    const named = missingFixtureSourceMaps(output).filter((script) => !dropped.has(script));
    if (named.length === 0) return false;
    const drop = {};
    try {
      const startedAt = Date.now();
      dropFixtureSourceMaps(rawDir, named, drop);
      console.log(`test-with-retry: coverage repair read ${drop.reports} raw report(s), ${Math.round(drop.bytes / 1e6)} MB, ` +
        `in ${((Date.now() - startedAt) / 1000).toFixed(1)} s and dropped ${drop.scripts.length} deleted fixture source map(s)`);
    } catch (error) {
      console.error(`test-with-retry: could not drop deleted fixtures' source maps: ${error.message}`);
      return false;
    }
    for (const script of drop.scripts) dropped.add(script);
    const rebuilt = await runChild(process.execPath, rebuildCoverageChildArgs(rawDir, args), env, deadline);
    if (rebuilt.code === 0) {
      const line = `FLAKE-RETRY-RECOVERED: dropped the source maps of deleted fixture module(s) outside the tree and rebuilt lcov — ${[...dropped].join(", ")}`;
      console.log(line);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + "\n");
      return true;
    }
    output = rebuilt.output;
  }
  return false;
}

function recordCoverageRecovery(what, items) {
  const line = `FLAKE-RETRY-RECOVERED: ${what} — ${items.join(", ")}`;
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + "\n");
}

// W1-T17155 — A SHARD'S LINE REPORT COMES FROM THE DATA IT PACKS. Node built its own report serially after the last
// test (147 to 362 s in three hosted shards of 2026-12-16), and the shard then source-mapped the same raw reports
// again to pack them. The pack already holds each process's line hits, so the lcov is read back from it.
/** Packs `rawDir` into `packedDir` and writes `lcov` from the pack. Reports Node could not read and source maps of
 *  deleted fixtures are set aside first, as the repairs above do. False when there is no lcov. */
async function packCoverage(rawDir, packedDir, lcov, deadline) {
  const startedAt = Date.now();
  const env = coverageChildEnvironment({ ...process.env, NODE_V8_COVERAGE: "" });
  const merger = (...args) => runChild(process.execPath,
    [...NODE_EXIT_DEADLOCK_WORKAROUND_ARGS, "--expose-internals", fileURLToPath(new URL("./coverage-merge-ratchet.mjs", import.meta.url)), ...args], env, deadline);
  const pack = () => {
    // A pack that fails part-way leaves the chunks it already wrote, and the merger refuses a folder that holds any.
    rmSync(packedDir, { recursive: true, force: true });
    return merger("--premap-output", packedDir, rawDir);
  };
  const drop = {};
  try {
    dropFixtureSourceMaps(rawDir, [], drop);
    if (drop.scripts.length > 0) recordCoverageRecovery("dropped the source maps of deleted fixture module(s) outside the tree", drop.scripts);
    let packed = await pack();
    if (packed.code !== 0) {
      // Reading every report to find a bad one costs as much as a pack, so it waits for a pack to fail.
      const dropped = setAsideUnreportable(rawDir);
      if (dropped.length === 0) return false;
      recordCoverageRecovery("dropped unreportable coverage file(s)", dropped);
      packed = await pack();
    }
    if (packed.code !== 0 || (await merger("--output", lcov, "--process-lines", packedDir)).code !== 0) return false;
  } catch (error) {
    if (error === COVERAGE_DEADLINE) throw error;
    console.error(`test-with-retry: could not pack the raw coverage: ${error.message}`);
    return false;
  }
  console.log(`test-with-retry: packed ${drop.reports} raw report(s), ${Math.round(drop.bytes / 1e6)} MB, and wrote ${lcov} from the pack ` +
    `in ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
  return true;
}

const TIER_DEADLINE_LINE = /^test-tier-manifest: fast shard (?:ended at its \d+ ms|could not start before its) deadline$/m;

function classifyUnparsedFailure(attempt, cmd, args, coverageFirstPass, reachedTierDeadline) {
  const { output, signal, code, unreported } = attempt;
  if (reachedTierDeadline) return "shard-timeout";
  if (signal) return "shard-terminated-by-signal";
  const summary = finalSummary(output);
  if (summary?.cancelled > 0) return "cancelled-tests";
  if (coverageFirstPass && (/^(?:(?:#|ℹ) )?Warning: Could not report code coverage\b/m.test(output) ||
    unreportableCoverageFailure(cmd, args, output))) return "coverage-report-error";
  // Only the direct Node test runner is required to emit a TAP summary here.
  if (unreported !== undefined) {
    if (summary === null) return "missing-test-summary";
    if (unreported.length > 0) return "unreported-test-files";
    if (summary.tests === 0) return "no-tests-run";
  }
  return `exit-code-${code}`;
}

export async function main(argv) {
  if (argv[0] === "--rebuild-coverage") return rebuildCoverage(argv[1], argv.slice(2));
  const coverageFirstPass = argv[0] === "--coverage-first-pass";
  const rawCoverageDir = coverageFirstPass ? argv[1] : undefined;
  const [cmd, ...given] = coverageFirstPass ? argv.slice(2) : argv;
  const tapArgs = cmd ? withTapReporter(cmd, given) : given;
  // W1-T12415: the coverage shard names its instrumented duration manifest, so a hung test fails by
  // its name inside the job ceiling. The bound is in `args`, so the failed-file retry keeps it too.
  const hangManifest = coverageFirstPass ? process.env[COVERAGE_HANG_MANIFEST_ENV] : undefined;
  const args = hangManifest && cmd && isNodeCommand(cmd) ? withCoverageHangBound(tapArgs, hangManifest, process.cwd()) : tapArgs;
  if (!cmd || (coverageFirstPass && !rawCoverageDir)) {
    console.error("usage: test-with-retry.mjs <command> [args...]");
    console.error("       test-with-retry.mjs --coverage-first-pass <raw-coverage-dir> <command> [args...]");
    return 2;
  }
  // CI runs the manifest-bound shard at the workspace root. A nested fixture can set its own
  // manifest, and the nightly run has a different job ceiling.
  const deadlineMs = hangManifest && isNodeTestRun(cmd, args)
    ? coverageShardDeadlineMs(process.env, process.cwd(), console.error)
    : undefined;
  if (deadlineMs === undefined) return runWithRetry(cmd, args, coverageFirstPass, rawCoverageDir);
  const deadline = {
    end: performance.now() + deadlineMs,
    unreported: unattributedFiles(testFilesInArgv(args, process.cwd())),
  };
  try {
    checkCoverageDeadline(deadline);
    const code = await runWithRetry(cmd, args, coverageFirstPass, rawCoverageDir, deadline);
    checkCoverageDeadline(deadline);
    return code;
  } catch (error) {
    if (error !== COVERAGE_DEADLINE) throw error;
    return reportTierDeadline("coverage", deadline.unreported, deadlineMs, console.error);
  }
}

async function runWithRetry(cmd, args, coverageFirstPass, rawCoverageDir, deadline) {
  // W1-T2715: the BEFORE half, taken once around the whole suite — see this module's own doc for
  // why this is not per-test-process. Read before anything is spawned, so an operator's own
  // pre-existing edits are never attributed to the run.
  const treeBefore = readTrackedTreeState();

  const startedAt = Date.now();
  const firstEnv = coverageFirstPass
    ? coverageChildEnvironment({ ...process.env, NODE_V8_COVERAGE: rawCoverageDir })
    : process.env;
  const packedDir = coverageFirstPass && isNodeTestRun(cmd, args) ? process.env[COVERAGE_PACKED_ENV] : undefined;
  const first = await runOnce(cmd, packedDir ? withoutNodeCoverageReport(args) : args, firstEnv, deadline);
  // A shard with no lcov never passes, whatever its tests or their retry say.
  const packed = !packedDir || (await packCoverage(rawCoverageDir, packedDir, coverageOptions(args).output, deadline));
  if (first.code === 0) {
    return reportTrackedTreeDirt(treeBefore, packed ? 0 : 1);
  }

  // W1-T17154: naming the unparseable reports parses every one. When node's own reason is a deleted fixture's source
  // map the repair below comes first, and only a repair that fails goes on to name them.
  const repairable = coverageFirstPass && isNodeCommand(cmd) && missingFixtureSourceMaps(first.output).length > 0;
  if (coverageFirstPass && !repairable) reportUnparseableCoverage(first, rawCoverageDir);

  if (process.env.TEST_RETRY === "0") {
    if (repairable) reportUnparseableCoverage(first, rawCoverageDir);
    return reportTrackedTreeDirt(treeBefore, first.code);
  }

  const firstPassElapsedMs = Date.now() - startedAt;
  const firstNames = parseFailingTestNames(first.output);
  const failedFiles = failedFilesOf(first);
  const reachedTierDeadline = args[0]?.endsWith("scripts/test-tier-manifest.mjs") && TIER_DEADLINE_LINE.test(first.output);
  const failureClass = firstNames.length === 0
    ? classifyUnparsedFailure(first, cmd, args, coverageFirstPass, reachedTierDeadline)
    : undefined;
  recordFlakeEvidence("first attempt failed", firstNames, failureClass);
  appendFlakeLedger(parseFailingTestEntries(first.output), "first attempt failed");

  // W1-T18318: a tier shard its own deadline cut stays red: a second pass would run into the job's cancel.
  if (reachedTierDeadline) {
    recordFlakeEvidence("declined retry — the shard reached its own deadline", firstNames);
    return reportTrackedTreeDirt(treeBefore, first.code);
  }

  const budgetSeconds = parseBudgetSeconds(process.env.TEST_RETRY_BUDGET_SECONDS);
  if (!shouldAttemptRetry({ budgetSeconds, firstPassElapsedMs })) {
    const firstPassSeconds = (firstPassElapsedMs / 1000).toFixed(1);
    const remainingSeconds = (budgetSeconds - firstPassElapsedMs / 1000).toFixed(1);
    recordFlakeEvidence(
      `declined retry — pass 1 took ${firstPassSeconds}s, leaving ${remainingSeconds}s of a ` +
        `${budgetSeconds}s budget, not enough for another pass`,
      firstNames,
    );
    if (repairable) reportUnparseableCoverage(first, rawCoverageDir);
    return reportTrackedTreeDirt(treeBefore, first.code);
  }

  // W1-T8585: a run that names a failing test or file is never recovered by dropping coverage.
  const namedFailure = firstNames.length > 0 || failedFiles.length > 0;
  // W1-T12415: the lcov is repaired first, so a failed-file retry that passes still leaves the gates a report.
  if (repairable) {
    const repaired = await repairFixtureSourceMaps(first.output, args, rawCoverageDir, deadline);
    if (!repaired) reportUnparseableCoverage(first, rawCoverageDir);
    if (repaired && !namedFailure && finalSummaryAllPass(first.output)) return reportTrackedTreeDirt(treeBefore, 0);
  }
  const unreportable = coverageFirstPass && unreportableCoverageFailure(cmd, args, first.output);
  if (unreportable && !namedFailure && finalSummaryAllPass(first.output)) return retryEmptyCoverage(treeBefore, first, cmd, args, rawCoverageDir, deadline);
  if (coverageFirstPass) {
    const rebuild = unreportable && !packedDir ? { rawDir: rawCoverageDir, args } : undefined;
    const code = await coverageRetry(treeBefore, first.code, coverageRetryInvocation(cmd, args, failedFiles), failedFiles, firstNames, rebuild, deadline);
    return packed ? code : code || 1;
  }

  const retry = retryInvocationForFailedFiles(cmd, args, failedFiles, process.env);
  if (retry.scoped) {
    console.log(`FLAKE-RETRY-FILES: retrying ${failedFiles.length} failed file(s) — ${failedFiles.join(", ")}`);
  }
  const second = await runOnce(retry.cmd, retry.args);
  // Evidence-preserving on non-recovery too: a retry that ALSO fails (a deterministic break, or a
  // double flake) must leave its own greppable record rather than only the first attempt's — so a
  // break the retry did NOT paper over is just as countable as one it did.
  if (second.code !== 0) {
    recordFlakeEvidence("retry ALSO failed", parseFailingTestNames(second.output));
    appendFlakeLedger(parseFailingTestEntries(second.output), "retry ALSO failed");
  }
  return reportTrackedTreeDirt(treeBefore, second.code);
}

/**
 * W1-T5767: pass 1 failed with zero test failures and node warned it "Could not report code
 * coverage" -- a raw V8 file was unparseable (e.g. cut at 64 KiB). Names each such file (name,
 * bytes, pid) on stdout and $GITHUB_STEP_SUMMARY. Reports only: the exit code is untouched and
 * nothing is retried.
 */
function reportUnparseableCoverage(first, rawDir) {
  if (!/Could not report code coverage/.test(first.output)) return;
  if (Number(first.output.match(/^# fail (\d+)$/m)?.[1]) !== 0) return;
  let names;
  try {
    names = readdirSync(rawDir);
  } catch {
    return;
  }
  for (const name of names.sort()) {
    const m = name.match(/^coverage-(\d+)-.*\.json$/);
    if (!m) continue;
    const path = join(rawDir, name);
    try {
      JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      let bytes = -1;
      try {
        bytes = statSync(path).size;
      } catch {
        /* vanished between read and stat */
      }
      const line = `COVERAGE-REPORT-FAILED: ${name} bytes=${bytes} pid=${m[1]} (${err instanceof Error ? err.message : String(err)})`;
      console.log(line);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + "\n");
    }
  }
}

/** W1-T4398 — the coverage lane's pass two. Pass one's code stands when nothing can be retried. */
async function coverageRetry(treeBefore, firstCode, retry, failedFiles, firstNames, rebuild, deadline) {
  if (retry === null) {
    console.log("FLAKE-RETRY-FILES: no failed test file could be named — the instrumented run is not repeated, and its verdict stands");
    return reportTrackedTreeDirt(treeBefore, firstCode);
  }
  console.log(`FLAKE-RETRY-FILES: retrying ${failedFiles.length} failed file(s) uninstrumented — ${failedFiles.join(", ")}`);
  const second = await runOnce(retry.cmd, retry.args, retry.env, deadline);
  if (second.code !== 0) {
    recordFlakeEvidence("retry ALSO failed", parseFailingTestNames(second.output));
    appendFlakeLedger(parseFailingTestEntries(second.output), "retry ALSO failed");
    return reportTrackedTreeDirt(treeBefore, second.code);
  }
  if (rebuild) {
    const rebuilt = await recoverEmptyCoverage(rebuild.rawDir, rebuild.args, deadline);
    if (rebuilt?.code !== 0) return reportTrackedTreeDirt(treeBefore, firstCode);
    const names = firstNames.length > 0 ? firstNames : failedFiles;
    recordCoverageRecovery("retry passed and rebuilt lcov after dropping unreportable coverage file(s)", [...names, ...rebuilt.dropped]);
  } else {
    const line = `FLAKE-RETRY-RECOVERED: a flake, not a pass — coverage figures are pass one's — ${firstNames.join(", ") || "(no test name parsed from output)"}`;
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + "\n");
  }
  return reportTrackedTreeDirt(treeBefore, 0);
}

/**
 * W1-T2715: the AFTER half. Called on EVERY return path, so a run that failed its tests still says
 * whether it also dirtied the tree — the two are independent facts and a red suite must not hide a
 * leak. Never LOWERS an exit code: a failing suite keeps its own code, and only a green-but-dirty
 * run is turned red by this. Reads git; writes nothing.
 */
function reportTrackedTreeDirt(treeBefore, code) {
  const report = trackedTreeDirtReport(newTrackedTreeDirt(treeBefore, readTrackedTreeState()));
  if (report === null) return code;
  process.stderr.write(`${report}\n`);
  recordFlakeEvidence("tracked-tree dirt", []);
  return code === 0 ? 1 : code;
}

const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  // DRAIN, THEN EXIT. A pipe write is asynchronous on POSIX, so process.exit() straight after the last write
  // drops whatever a slow reader has not taken yet: the TAP tail and its footer. A write callback runs only
  // once every earlier write on that stream is flushed, so exit waits for both streams with the same code.
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
    process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
  });
}
