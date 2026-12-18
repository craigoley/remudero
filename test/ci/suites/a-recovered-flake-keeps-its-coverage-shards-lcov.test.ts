import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const wrapper = join(REPO_ROOT, "scripts/test-with-retry.mjs");
const truncated = "coverage-999999-1791500613083-0.json";
const partialReport = '{"result":[';

function runShard(t: TestContext, { corrupt = true, retryFails = false, include = "source.mjs" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}flake-coverage-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "raw"));
  const source = join(dir, "source.mjs");
  writeFileSync(source, `
export function firstPass() { return 1; }
export function retryPass() { return 2; }
`);
  writeFileSync(join(dir, "fixture.test.mjs"), `
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { firstPass, retryPass } from ${JSON.stringify(pathToFileURL(source).href)};

test("fixture flake", () => {
  const raw = process.env.NODE_V8_COVERAGE;
  appendFileSync("attempts", raw ? "instrumented\\n" : "uninstrumented\\n");
  if (raw) {
    firstPass();
    if (${corrupt}) writeFileSync(join(raw, ${JSON.stringify(truncated)}), ${JSON.stringify(partialReport)});
    assert.fail("fails on the instrumented pass");
  }
  retryPass();
  if (${retryFails}) assert.fail("fails on the retry too");
});
`);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_V8_COVERAGE: "",
    GITHUB_STEP_SUMMARY: join(dir, "summary"),
    RMD_TEST_FLAKE_LEDGER: join(dir, "flake.ndjson"),
  };
  for (const key of ["NODE_TEST_CONTEXT", "RMD_COVERAGE_PACKED", "RMD_COVERAGE_HANG_MANIFEST", "TEST_RETRY", "TEST_RETRY_BUDGET_SECONDS"]) {
    delete env[key];
  }
  const result = spawnSync(process.execPath, [
    wrapper, "--coverage-first-pass", "raw", process.execPath,
    "--experimental-test-coverage", `--test-coverage-include=${include}`,
    "--test-reporter=tap", "--test-reporter-destination=stderr",
    "--test-reporter=lcov", "--test-reporter-destination=lcov.info",
    "--test", "fixture.test.mjs",
  ], { cwd: dir, env, encoding: "utf8", timeout: 20_000 });
  assert.ifError(result.error);
  const output = result.stdout + result.stderr;
  assert.equal(readFileSync(join(dir, "attempts"), "utf8"), "instrumented\nuninstrumented\n", output);
  if (corrupt) assert.match(output, /ERR_OPERATION_FAILED[^\n]*failed to parse coverage file/, output);
  return { dir, output, status: result.status, summary: readFileSync(join(dir, "summary"), "utf8") };
}

function assertFirstPassCoverage(dir: string) {
  const lcov = readFileSync(join(dir, "lcov.info"), "utf8");
  assert.match(lcov, /^SF:source\.mjs$/m);
  assert.match(lcov, /^FNDA:1,firstPass$/m);
  assert.match(lcov, /^FNDA:0,retryPass$/m);
}

test("W1-T14409 criterion 1: a recovered flake rebuilds lcov and names the truncated report", (t) => {
  const { dir, output, status, summary } = runShard(t);
  assert.equal(status, 0, output);
  assertFirstPassCoverage(dir);
  assert.equal(existsSync(join(dir, "raw", truncated)), false);
  assert.equal(readFileSync(join(dir, "raw-unparseable", truncated), "utf8"), partialReport);
  const recovered = /^FLAKE-RETRY-RECOVERED:.*fixture flake.*coverage-999999-1791500613083-0\.json/m;
  assert.match(output, recovered);
  assert.match(summary, recovered);
});

test("W1-T14409 criterion 2: a failed retry preserves its failing verdict and the raw report", (t) => {
  const { dir, output, status } = runShard(t, { retryFails: true });
  assert.equal(status, 1, output);
  assert.match(output, /^FLAKE-RETRY: retry ALSO failed — fixture flake$/m);
  assert.doesNotMatch(output, /^FLAKE-RETRY-RECOVERED:/m);
  assert.equal(readFileSync(join(dir, "raw", truncated), "utf8"), partialReport);
  assert.equal(readFileSync(join(dir, "lcov.info"), "utf8"), "");
});

test("W1-T14409 criterion 2: an unrebuildable lcov keeps the shard failed after a passing retry", (t) => {
  const { dir, output, status } = runShard(t, { include: "missing.mjs" });
  assert.equal(status, 1, output);
  assert.match(output, /coverage rebuild failed: no source coverage remains/);
  assert.doesNotMatch(output, /^FLAKE-RETRY-RECOVERED:/m);
  assert.equal(readFileSync(join(dir, "lcov.info"), "utf8"), "");
  assert.equal(readFileSync(join(dir, "raw-unparseable", truncated), "utf8"), partialReport);
});

test("W1-T14409 criterion 3: a normal flake retry preserves the verdict, evidence and coverage files", (t) => {
  const { dir, output, status, summary } = runShard(t, { corrupt: false });
  assert.equal(status, 0, output);
  assertFirstPassCoverage(dir);
  assert.equal(existsSync(join(dir, "raw-unparseable")), false);
  const rawReports = readdirSync(join(dir, "raw"));
  assert.ok(rawReports.length > 0);
  for (const file of rawReports) {
    assert.ok(Array.isArray(JSON.parse(readFileSync(join(dir, "raw", file), "utf8")).result));
  }
  assert.deepEqual(output.match(/^FLAKE-RETRY.*$/gm), [
    "FLAKE-RETRY: first attempt failed — fixture flake",
    "FLAKE-RETRY-FILES: retrying 1 failed file(s) uninstrumented — fixture.test.mjs",
    "FLAKE-RETRY-RECOVERED: a flake, not a pass — coverage figures are pass one's — fixture flake",
  ]);
  assert.equal(summary, "FLAKE-RETRY: first attempt failed — fixture flake\n" +
    "FLAKE-RETRY-RECOVERED: a flake, not a pass — coverage figures are pass one's — fixture flake\n");
});
