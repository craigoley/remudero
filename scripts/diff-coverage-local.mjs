#!/usr/bin/env node
// scripts/diff-coverage-local.mjs
//
// LOCAL DIFF-COVERAGE, MEASURED TO MATCH CI (W1-T4084, rationale there for the two hand-rolled
// invocations this replaces: a coverage run missing `--enable-source-maps` mis-locates `DA:` lines
// against tsx-transpiled JS instead of the `.ts` `SF:` name; a two-dot `A..B` diff against a moved
// `origin/main` pulls in commits the branch never touched).
//
// NEITHER INPUT IS RE-DECIDED HERE: {@link extractCoverageFlags} READS the node invocation out of
// `.github/workflows/ci.yml`'s `coverage-ratchet` job's "Test with coverage" step, so an edit to
// that step's flags changes this script's own invocation with it. {@link mergeBaseDiff} always
// diffs `<base>...HEAD` (triple-dot, merge-base-relative), matching CI's own `HEAD^1...HEAD`. The
// per-diff gate itself is scripts/diff-coverage.mjs, spawned exactly as ci.yml spawns it -- this
// script reimplements neither lcov parsing nor line matching, only reproduces its two inputs.
//
// Usage: npm run diff-coverage:local -- <test files...>
//   --base <ref>   merge-base this against instead of origin/main (default origin/main)
//   --lcov <path>  where the run writes the lcov and the gate reads it (default coverage/lcov.info)
//   --dry-run      print the node invocation and diff base this WOULD use, run nothing
//
// The caller supplies the test files to run under coverage, so a run that never exercised a
// changed source file fails loudly (diff-coverage.mjs's own missing-SF-record check) naming which
// file needs a test, rather than passing vacuously.
//
// Falsifier: test/local-diff-coverage-matches-ci.test.ts.
//
// W1-T5485: `--lcov` resolves ONCE to an absolute path the run writes, the lcov check stats and
// the gate reads. Falsifier: test/diff-coverage-local-honours-the-lcov-path-it-is-given.test.ts.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { isMainModule } from "./lib/argv.mjs";
import { gitOrThrow } from "./lib/git.mjs";
import { REPO_ROOT } from "./lib/repo-root.mjs";

export const CI_YAML_RELATIVE_PATH = ".github/workflows/ci.yml";
export const COVERAGE_JOB_NAME = "coverage-ratchet";
export const COVERAGE_STEP_NAME_PREFIX = "Test with coverage";
const MERGER = join(REPO_ROOT, "scripts", "coverage-merge-ratchet.mjs");
const NODE_INVOCATION_MARKER = "node --enable-source-maps";
const TEST_FILES_PLACEHOLDER = '"${COVERAGE_TEST_FILES[@]}"';
const LCOV_REPORTER_FLAG = "--test-reporter=lcov";
const REPORTER_DESTINATION_PREFIX = "--test-reporter-destination=";

/**
 * The `coverage-ratchet` job's "Test with coverage" step's `run:` script, straight out of a
 * parsed ci.yml -- never hand-copied, so a step rename or removal fails this loudly instead of
 * silently returning stale flags.
 * @param {string} ciYamlText
 */
export function coverageStepRunScript(ciYamlText) {
  const doc = parseYaml(ciYamlText);
  const job = doc?.jobs?.[COVERAGE_JOB_NAME];
  if (!job) {
    throw new Error(
      `diff-coverage-local: ${CI_YAML_RELATIVE_PATH} has no "${COVERAGE_JOB_NAME}" job -- cannot read its coverage flags`,
    );
  }
  const step = (job.steps ?? []).find(
    (s) => typeof s?.name === "string" && s.name.startsWith(COVERAGE_STEP_NAME_PREFIX),
  );
  if (!step || typeof step.run !== "string") {
    throw new Error(
      `diff-coverage-local: ${CI_YAML_RELATIVE_PATH}'s "${COVERAGE_JOB_NAME}" job has no ` +
        `"${COVERAGE_STEP_NAME_PREFIX}" step with a run: script -- its shape has changed; update this script`,
    );
  }
  return step.run;
}

/**
 * Split a shell-ish flag string into argv tokens: whitespace-separated, honouring ONE level of
 * double quotes so `--test-coverage-exclude="test/**"` becomes the single token
 * `--test-coverage-exclude=test/**`, the same way a shell would join it. Not a general shell
 * parser -- this repo's ci.yml never asks for more (no single quotes, no nested quoting in the
 * coverage step), and a falsifier over the real file catches a future step that would need one.
 * @param {string} text
 */
export function tokenizeShellWords(text) {
  const tokens = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    while (i < n && /\s/.test(text[i])) i++;
    if (i >= n) break;
    let token = "";
    while (i < n && !/\s/.test(text[i])) {
      if (text[i] === '"') {
        i++;
        while (i < n && text[i] !== '"') {
          token += text[i];
          i++;
        }
        i++; // skip the closing quote
      } else {
        token += text[i];
        i++;
      }
    }
    tokens.push(token);
  }
  return tokens;
}

/**
 * The exact node coverage flags ci.yml's "Test with coverage" step passes -- everything between
 * `node` and the shard's own `${COVERAGE_TEST_FILES[@]}` placeholder, backslash-newline
 * continuations joined first so the flags spread across several `run:` lines read as one.
 * READ, NOT COPIED (W1-T4084 design (i)): change the step's flags in ci.yml and this changes with
 * them on the next run, so the local and CI invocations cannot silently drift apart.
 * @param {string} ciYamlText
 */
export function extractCoverageFlags(ciYamlText) {
  const runScript = coverageStepRunScript(ciYamlText);
  const start = runScript.indexOf(NODE_INVOCATION_MARKER);
  if (start === -1) {
    throw new Error(
      `diff-coverage-local: could not find "${NODE_INVOCATION_MARKER}" in ${CI_YAML_RELATIVE_PATH}'s ` +
        `"${COVERAGE_STEP_NAME_PREFIX}" step -- its shape has changed; update this script's extraction`,
    );
  }
  const end = runScript.indexOf(TEST_FILES_PLACEHOLDER, start);
  if (end === -1) {
    throw new Error(
      `diff-coverage-local: could not find ${TEST_FILES_PLACEHOLDER} after the node invocation in ` +
        `${CI_YAML_RELATIVE_PATH}'s "${COVERAGE_STEP_NAME_PREFIX}" step -- its shape has changed; update this script`,
    );
  }
  // Drop the leading "node" itself (this script supplies its own process.execPath); join
  // backslash-continued lines with a space so a multi-line `run:` block reads as one command.
  const segment = runScript.slice(start + "node".length, end).replace(/\\\s*\n/g, " ");
  return tokenizeShellWords(segment);
}

/** `git diff <base>...<head>` (triple-dot, merge-base-relative) -- the semantics CI's own
 *  `git diff HEAD^1...HEAD` has, and the fix for W1-T4084's measured false BLOCKED from a two-dot
 *  diff against a moved `origin/main`. A plain function so a falsifier can assert on the exact
 *  argv without spawning git.
 * @param {string} base
 * @param {string} head
 */
export function mergeBaseDiffArgs(base, head) {
  return ["diff", `${base}...${head}`];
}

/** Run {@link mergeBaseDiffArgs} for real, returning the diff text (never trimmed -- a trailing
 *  newline is part of a valid unified diff). */
export function mergeBaseDiff({ cwd = REPO_ROOT, base = "origin/main", head = "HEAD" } = {}) {
  const result = gitOrThrow(mergeBaseDiffArgs(base, head), { cwd });
  return result.length > 0 ? `${result}\n` : result;
}

/** `resolve`, never `join`: join nests an absolute path under the root (W1-T5485 (a)). */
export function resolveLcovPath(lcov, root = REPO_ROOT) {
  return resolve(root, lcov);
}

/** ci.yml's flags with the lcov reporter's destination set to `lcovPath` (W1-T5485 (b)); one that
 *  already resolves there (the default) is left as ci.yml spells it. No lcov reporter: throws. */
export function withLcovDestination(flags, lcovPath, root = REPO_ROOT) {
  const reporterAt = flags.indexOf(LCOV_REPORTER_FLAG);
  const destinationAt =
    reporterAt === -1
      ? -1
      : flags.findIndex((f, i) => i > reporterAt && f.startsWith(REPORTER_DESTINATION_PREFIX));
  if (destinationAt === -1) {
    throw new Error(
      `diff-coverage-local: ${CI_YAML_RELATIVE_PATH}'s "${COVERAGE_STEP_NAME_PREFIX}" step has no ` +
        `"${LCOV_REPORTER_FLAG}" followed by a "${REPORTER_DESTINATION_PREFIX}<path>" -- cannot point ` +
        "the run at --lcov; its shape has changed; update this script",
    );
  }
  const current = flags[destinationAt].slice(REPORTER_DESTINATION_PREFIX.length);
  if (resolve(root, current) === lcovPath) return [...flags];
  const rewritten = [...flags];
  rewritten[destinationAt] = `${REPORTER_DESTINATION_PREFIX}${lcovPath}`;
  return rewritten;
}

const HELP_TEXT = `Usage: npm run diff-coverage:local -- <test files...>

Runs exactly the coverage flags ci.yml's "${COVERAGE_STEP_NAME_PREFIX}" step uses (read from
.github/workflows/ci.yml, never copied) over the given test files, then checks the result with
scripts/diff-coverage.mjs against a merge-base (<base>...HEAD) diff -- the same per-diff gate CI
runs, on the same inputs CI would produce.

  --base <ref>   diff base (default origin/main)
  --lcov <path>  where the run writes the lcov report and the gate reads it
                 (default coverage/lcov.info; relative paths resolve against the repo root)
  --dry-run      print the node invocation and diff base this would use; run nothing
  --keep-raw     retain the temporary raw V8 coverage directory and print its path
  --batch-size N run serial admitted batches, compacting closed raw output between batches
  --disk-profile <path> batch disk reservations; cannot lower the existing coverage reserve
`;

// ── The real implementation behind each injectable seam, each its OWN export a test calls directly.

export function readCiYaml() {
  return readFileSync(join(REPO_ROOT, CI_YAML_RELATIVE_PATH), "utf8");
}

export function ensureRawCoverageDir() {
  mkdirSync(join(REPO_ROOT, "coverage", "raw"), { recursive: true });
}

/** Removes a stale lcov at `lcovPath` first -- inside the seam every `main` test fakes, so none can
 *  delete the lcov an enclosing coverage run is writing (W1-T5485). */
export function runInstrumentedTests(nodeArgs, lcovPath, { keepRaw = false, spawn = spawnSync, log = console.log, cwd = REPO_ROOT } = {}) {
  if (lcovPath !== undefined) {
    rmSync(lcovPath, { force: true });
    mkdirSync(dirname(lcovPath), { recursive: true });
  }
  for (const arg of nodeArgs) {
    if (!arg.startsWith(REPORTER_DESTINATION_PREFIX)) continue;
    const destination = arg.slice(REPORTER_DESTINATION_PREFIX.length);
    if (destination === "stdout" || destination === "stderr") continue;
    mkdirSync(dirname(resolve(cwd, destination)), { recursive: true });
  }
  const rawDir = mkdtempSync(join(tmpdir(), "rmd-diff-coverage-raw-"));
  try {
    const run = spawn(process.execPath, nodeArgs, {
      stdio: "inherit",
      cwd,
      env: { ...process.env, NODE_V8_COVERAGE: rawDir },
    });
    if (run.status !== 0 || lcovPath === undefined || !nodeArgs.includes("--experimental-test-coverage")) return run;
    // W1-T17156: Node's own report calls every line above a class covered, so the gate reads CI's merger instead.
    return spawn(process.execPath, ["--expose-internals", MERGER, "--output", lcovPath, "--process-lines", rawDir], {
      stdio: "inherit",
      cwd,
      env: { ...process.env, NODE_V8_COVERAGE: "" },
    });
  } finally {
    if (keepRaw) log(`diff-coverage-local: kept raw coverage at: ${rawDir}`);
    else rmSync(rawDir, { recursive: true, force: true });
  }
}

/** @param {string} lcovPath absolute, or relative to the repo root */
export function statLcov(lcovPath) {
  return statSync(resolveLcovPath(lcovPath));
}

/** @param {string} base @param {string} head */
export function computeMergeBaseDiff(base, head) {
  return mergeBaseDiff({ cwd: REPO_ROOT, base, head });
}

/** @param {string} lcovPath absolute (main passes {@link resolveLcovPath}'s) @param {string} diffPath absolute */
export function runDiffCoverageGate(lcovPath, diffPath) {
  return spawnSync(
    process.execPath,
    [join(REPO_ROOT, "scripts", "diff-coverage.mjs"), "--lcov", lcovPath, "--diff", diffPath],
    { stdio: "inherit", cwd: REPO_ROOT },
  );
}

export function makeTempDiffDir() {
  return mkdtempSync(join(tmpdir(), "rmd-diff-coverage-local-"));
}

/** @param {string} path @param {string} text */
export function writeDiffFile(path, text) {
  writeFileSync(path, text);
}

/** @param {string} path */
export function removeTempDiffDir(path) {
  rmSync(path, { recursive: true, force: true });
}

/** Every I/O `main` performs, as one injectable seam; the defaults are the real CLI. */
export function defaultMainDeps() {
  return {
    readCiYaml,
    runInstrumentedTests,
    statLcov,
    computeMergeBaseDiff,
    runDiffCoverageGate,
    makeTempDiffDir,
    writeDiffFile,
    removeTempDiffDir,
    log: console.log,
    error: console.error,
  };
}

export function main(argv, deps = {}) {
  const {
    readCiYaml: readCi,
    runInstrumentedTests,
    statLcov,
    computeMergeBaseDiff,
    runDiffCoverageGate,
    makeTempDiffDir,
    writeDiffFile,
    removeTempDiffDir,
    log,
    error,
  } = { ...defaultMainDeps(), ...deps };

  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      base: { type: "string", default: "origin/main" },
      lcov: { type: "string", default: "coverage/lcov.info" },
      "dry-run": { type: "boolean", default: false },
      "keep-raw": { type: "boolean", default: false },
      "batch-size": { type: "string" },
      "disk-profile": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    log(HELP_TEXT);
    return 0;
  }
  if (values['disk-profile'] !== undefined && values['batch-size'] === undefined) {
    error('diff-coverage-local: --disk-profile requires --batch-size; a reservation must never be silently ignored.');
    return 1;
  }

  const testFiles = positionals;
  if (testFiles.length === 0) {
    error("diff-coverage-local: no test files given.\n\n" + HELP_TEXT);
    return 1;
  }

  const lcovPath = resolveLcovPath(values.lcov);
  let flags;
  try {
    flags = withLcovDestination(extractCoverageFlags(readCi()), lcovPath);
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return 1;
  }
  const nodeArgs = [...flags, ...testFiles];

  if (values["dry-run"]) {
    log(`diff-coverage-local: would run: NODE_V8_COVERAGE=<fresh temp directory> node ${nodeArgs.join(" ")}`);
    log(`diff-coverage-local: would then read the lcov at: ${lcovPath}`);
    log(`diff-coverage-local: would then check: git diff ${mergeBaseDiffArgs(values.base, "HEAD")[1]}`);
    return 0;
  }

  if (values["batch-size"] !== undefined) {
    const result = spawnSync(process.execPath, ["--import", "tsx", join(REPO_ROOT, "scripts/coverage-batches.mjs"), ...argv],
      { cwd: REPO_ROOT, stdio: "inherit", env: { ...process.env, NODE_V8_COVERAGE: "" } });
    return result.status ?? 1;
  }

  log(
    `diff-coverage-local: running the instrumented suite exactly as ci.yml's "${COVERAGE_STEP_NAME_PREFIX}" ` +
      `step does, over ${testFiles.length} file(s)...`,
  );
  const testResult = runInstrumentedTests(nodeArgs, lcovPath, { keepRaw: values["keep-raw"], log });

  // THE ONE THING CHECKED BEFORE THE TEST EXIT CODE, mirroring ci.yml's own step: no lcov means
  // the gate below has nothing to read, which is the vacuous pass this whole script exists to
  // prevent.
  let lcovStat;
  try {
    lcovStat = statLcov(lcovPath);
  } catch (err) {
    error(
      `diff-coverage-local: no lcov produced at ${lcovPath} (${err instanceof Error ? err.message : String(err)}) ` +
        "-- the coverage gate below would have nothing to read. FAILING.",
    );
    return 1;
  }
  if (lcovStat.size === 0) {
    error("diff-coverage-local: lcov produced but empty -- FAILING.");
    return 1;
  }
  if (testResult.status !== 0) {
    error(
      `diff-coverage-local: the instrumented suite exited ${testResult.status} -- lcov was still checked ` +
        "above; this is a real test failure, not necessarily a coverage gap.",
    );
    return testResult.status ?? 1;
  }

  let diffText;
  try {
    diffText = computeMergeBaseDiff(values.base, "HEAD");
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return 1;
  }
  if (diffText.trim() === "") {
    log(`diff-coverage-local: OK -- ${values.base}...HEAD is empty, nothing to check.`);
    return 0;
  }

  const tmpDir = makeTempDiffDir();
  const diffPath = join(tmpDir, "pr.diff");
  try {
    writeDiffFile(diffPath, diffText);
    const gateResult = runDiffCoverageGate(lcovPath, diffPath);
    if (gateResult.status !== 0) {
      error(
        "diff-coverage-local: see the gate output above -- for a missing SF record, add a test file " +
          "that exercises the named source file(s) to your <test files...> argument and re-run.",
      );
    }
    return gateResult.status ?? 1;
  } finally {
    removeTempDiffDir(tmpDir);
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
