/**
 * W1-T14409 — a coverage shard whose named flake recovers on retry, in a run that also left a truncated V8 coverage
 * file, rebuilds its lcov from the parseable reports instead of passing the shard with no lcov.
 *
 * #20344: a product-routes test failed pass one and passed its uninstrumented retry, and the same pass one left a
 * child's raw report cut mid-write. Node then wrote no lcov ("failed to parse coverage file"), and coverageRetry
 * reported the flake recovered and exited 0, so the shard handed the coverage gate an empty report. Each case runs the
 * REAL wrapper the way ci.yml's coverage step does, over a real flaky node:test file that truncates a raw report.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const WRAPPER = join(REPO_ROOT, "scripts", "test-with-retry.mjs");
const TRUNCATED = "coverage-424242-1791500613083-7.json";
const PARTIAL_REPORT = '{"result":[{"scriptId":"1","url":"file:///x","functions":[{"functionName":"a';
const TEST_NAME = "flaky on its first run";
const REBUILT = /FLAKE-RETRY-RECOVERED: retry passed and rebuilt lcov/;

interface Shape {
  /** Pass one leaves a truncated raw report beside the real ones. */
  readonly truncate: boolean;
  /** The test fails every run, so the retry fails too. */
  readonly alwaysFail?: boolean;
}

/** A test file that fails its first run (or every run) and passes later ones, calling a different source function
 *  each time, so the lcov shows which run it came from. Only the instrumented pass one sees NODE_V8_COVERAGE. */
function fixture(t: TestContext, shape: Shape): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t14409-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "raw"));
  writeFileSync(join(dir, "src.mjs"), "export function firstPassOnly() {\n  return 1;\n}\nexport function onlyOnRetry() {\n  return 2;\n}\n");
  writeFileSync(join(dir, "flaky.test.mjs"), `
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
const { firstPassOnly, onlyOnRetry } = await import(${JSON.stringify(pathToFileURL(join(dir, "src.mjs")).href)});
test(${JSON.stringify(TEST_NAME)}, () => {
  const marker = ${JSON.stringify(join(dir, "attempted"))};
  if (${JSON.stringify(shape.truncate)} && process.env.NODE_V8_COVERAGE) {
    writeFileSync(join(process.env.NODE_V8_COVERAGE, ${JSON.stringify(TRUNCATED)}), ${JSON.stringify(PARTIAL_REPORT)});
  }
  if (${JSON.stringify(shape.alwaysFail ?? false)} || !existsSync(marker)) {
    writeFileSync(marker, "");
    firstPassOnly();
    assert.fail("first attempt");
  }
  onlyOnRetry();
});
`);
  return dir;
}

/** The real wrapper in --coverage-first-pass mode, with the coverage step's reporters, minus tsx and the repo harness. */
function runShard(dir: string, include = "src.mjs") {
  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_STEP_SUMMARY: join(dir, "summary"), RMD_TEST_FLAKE_LEDGER: join(dir, "ledger.ndjson") };
  env.NODE_V8_COVERAGE = ""; // blanked, never deleted: a deleted key is re-injected into the child
  const outer = process.env.NODE_V8_COVERAGE;
  if (outer) env.NODE_V8_COVERAGE = outer;
  delete env.NODE_TEST_CONTEXT;
  delete env.TEST_RETRY;
  delete env.TEST_RETRY_BUDGET_SECONDS;
  delete env.RMD_COVERAGE_PACKED;
  delete env.RMD_COVERAGE_HANG_MANIFEST;
  const result = spawnSync(process.execPath, [WRAPPER, "--coverage-first-pass", "raw", process.execPath,
    "--enable-source-maps", "--experimental-test-coverage", `--test-coverage-include=${include}`,
    "--test-reporter=tap", "--test-reporter-destination=stderr",
    "--test-reporter=lcov", "--test-reporter-destination=lcov.info", "--test", "flaky.test.mjs"],
  { cwd: dir, env, encoding: "utf8", timeout: 60_000 });
  assert.ifError(result.error);
  return { code: result.status, out: result.stdout + result.stderr };
}

const lcovOf = (dir: string): string => (existsSync(join(dir, "lcov.info")) ? readFileSync(join(dir, "lcov.info"), "utf8") : "");

test("W1-T14409 criterion 1: a recovered flake with a truncated report rebuilds a non-empty lcov from pass one's reports", (t) => {
  const dir = fixture(t, { truncate: true });
  const run = runShard(dir);
  // The premise: pass one both failed the named test and could not write its lcov.
  assert.match(run.out, /ERR_OPERATION_FAILED[^\n]*failed to parse coverage file /, run.out);
  assert.match(run.out, new RegExp(`^FLAKE-RETRY: first attempt failed — ${TEST_NAME}$`, "m"));
  assert.match(run.out, /^FLAKE-RETRY-FILES: retrying 1 failed file\(s\) uninstrumented — flaky\.test\.mjs$/m);

  assert.equal(run.code, 0, run.out);
  assert.match(run.out, new RegExp(`^FLAKE-RETRY-RECOVERED: retry passed and rebuilt lcov after dropping unreportable coverage ` +
    `file\\(s\\) — ${TEST_NAME}, .*${TRUNCATED.replaceAll(".", "\\.")} \\(truncated, kept in .*raw-unparseable\\)$`, "m"));
  assert.doesNotMatch(run.out, /a flake, not a pass/, "the rebuilt shard is not reported as an ordinary flake");
  assert.match(readFileSync(join(dir, "summary"), "utf8"), REBUILT, "the recovery reaches the step summary");

  // The lcov is non-empty and pass one's: the function only the retry calls was never hit.
  const lcov = lcovOf(dir);
  assert.match(lcov, /^SF:src\.mjs$/m);
  assert.match(lcov, /^FNDA:1,firstPassOnly$/m);
  assert.doesNotMatch(lcov, /^FNDA:[1-9]\d*,onlyOnRetry$/m);
  // The truncated report is moved aside as evidence, never deleted.
  assert.equal(existsSync(join(dir, "raw", TRUNCATED)), false);
  assert.equal(readFileSync(join(dir, "raw-unparseable", TRUNCATED), "utf8"), PARTIAL_REPORT);
});

test("W1-T14409 criterion 2: a retry that also fails keeps the shard red and leaves the truncated report in place", (t) => {
  const dir = fixture(t, { truncate: true, alwaysFail: true });
  const run = runShard(dir);
  assert.notEqual(run.code, 0, run.out);
  assert.match(run.out, new RegExp(`^FLAKE-RETRY: retry ALSO failed — ${TEST_NAME}$`, "m"));
  assert.doesNotMatch(run.out, /FLAKE-RETRY-RECOVERED/);
  assert.equal(existsSync(join(dir, "raw", TRUNCATED)), true, "nothing is rebuilt for a run that stays failed");
  assert.equal(existsSync(join(dir, "raw-unparseable")), false);
});

test("W1-T14409 criterion 2: a passing retry whose lcov cannot be rebuilt non-empty keeps pass one's failing code", (t) => {
  const dir = fixture(t, { truncate: true });
  // No source matches the include glob, so the reports that remain hold no reportable file: the rebuild is empty.
  const run = runShard(dir, "no-such-source.mjs");
  assert.match(run.out, /ERR_OPERATION_FAILED[^\n]*failed to parse coverage file /, run.out);
  assert.match(run.out, /^FLAKE-RETRY-FILES: retrying 1 failed file\(s\) uninstrumented — flaky\.test\.mjs$/m);
  assert.notEqual(run.code, 0, run.out);
  assert.match(run.out, /coverage rebuild failed: no source coverage remains/);
  assert.doesNotMatch(run.out, /FLAKE-RETRY-RECOVERED/);
  assert.equal(lcovOf(dir).trim(), "", "no lcov was written");
});

test("W1-T14409 criterion 3: an ordinary flake with every report parseable retries exactly as before", (t) => {
  const dir = fixture(t, { truncate: false });
  const run = runShard(dir);
  assert.equal(run.code, 0, run.out);
  assert.doesNotMatch(run.out, /ERR_OPERATION_FAILED/);
  assert.match(run.out, new RegExp(`^FLAKE-RETRY: first attempt failed — ${TEST_NAME}$`, "m"));
  assert.match(run.out, /^FLAKE-RETRY-FILES: retrying 1 failed file\(s\) uninstrumented — flaky\.test\.mjs$/m);
  assert.match(run.out, new RegExp(`^FLAKE-RETRY-RECOVERED: a flake, not a pass — coverage figures are pass one's — ${TEST_NAME}$`, "m"));
  assert.doesNotMatch(run.out, REBUILT);
  // Pass one's own lcov stands, and no coverage file was moved or rebuilt.
  const lcov = lcovOf(dir);
  assert.match(lcov, /^FNDA:1,firstPassOnly$/m);
  assert.match(lcov, /^FNDA:0,onlyOnRetry$/m);
  assert.equal(existsSync(join(dir, "raw-unparseable")), false);
});
