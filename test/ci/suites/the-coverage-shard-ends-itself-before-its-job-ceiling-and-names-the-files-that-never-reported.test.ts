import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error — plain .mjs, no declaration file.
import { COVERAGE_SHARD_JOB_CEILING_MS } from "#scripts/test-tier-manifest.mjs";

const wrapper = join(REPO_ROOT, "scripts/test-with-retry.mjs");
const pass = 'test("coverage passes", () => assert.equal(touched(), 1));';
const stall = 'test("stalls the shard", async () => { await new Promise(resolve => setTimeout(resolve, 6000)); });';
const totals = (tap: string) => tap.match(/^# (?:tests|pass|fail|cancelled) \d+$/gm);
const unreported = (log: string) => [...log.matchAll(/^test-judge: UNREPORTED FILE (.+)$/gm)].map((match) => match[1]);

function fixture(t: TestContext, files: Record<string, string>) {
  const dir = realpathSync(ownedFixtureDir(t, "coverage-shard-deadline").dir);
  const temp = join(dir, "tmp");
  const raw = join(dir, "raw");
  mkdirSync(temp);
  mkdirSync(raw);
  const event = join(dir, "event.json");
  const clock = join(dir, "clock.mjs");
  const lcov = join(dir, "lcov.info");
  writeFileSync(event, "{}");
  writeFileSync(join(dir, "touched.mjs"), "export const touched = () => 1;\n");
  for (const [file, body] of Object.entries(files)) {
    writeFileSync(join(dir, file),
      `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { touched } from ${JSON.stringify(join(dir, "touched.mjs"))};\n${body}\n`);
  }
  const manifest = join(dir, "durations.json");
  writeFileSync(manifest, JSON.stringify({ thresholdMs: 5000, files: Object.fromEntries(Object.keys(files).map((file) => [file, 190_000])) }));
  return {
    lcov,
    run({ budget = 60_000, rewritten = false, actions = true, retry = false, packed = false, ciShard = true, atWorkspace = true } = {}) {
      const started = statSync(event).birthtimeMs;
      const now = started + (COVERAGE_SHARD_JOB_CEILING_MS - budget) / 2;
      if (rewritten) {
        writeFileSync(event, '{"step":2}');
        utimesSync(event, now / 1000, now / 1000);
        assert.equal(statSync(event).birthtimeMs, started);
        assert.ok(Math.abs(statSync(event).mtimeMs - now) < 2);
      }
      // Only the wrapper's job-start calculation sees the aged clock. Child tests and timers use real time.
      writeFileSync(clock, `Date.now = () => ${now};\n`);
      const env = {
        ...process.env, NODE_V8_COVERAGE: "", NODE_TEST_CONTEXT: undefined, TMPDIR: temp,
        GITHUB_ACTIONS: actions ? "true" : undefined, GITHUB_EVENT_PATH: event, GITHUB_STEP_SUMMARY: "",
        GITHUB_WORKSPACE: atWorkspace ? dir : REPO_ROOT,
        RMD_COVERAGE_HANG_MANIFEST: ciShard ? manifest : undefined, RMD_COVERAGE_PACKED: packed ? join(dir, "packed") : "",
        RMD_TEST_FLAKE_LEDGER: join(dir, "flakes.ndjson"),
        TEST_RETRY: retry ? "1" : "0", TEST_RETRY_BUDGET_SECONDS: "",
      };
      const run = spawnSync(process.execPath, [
        "--import", clock, wrapper, "--coverage-first-pass", raw,
        process.execPath, "--enable-source-maps", "--experimental-test-coverage",
        "--test-reporter=spec", "--test-reporter-destination=stdout",
        "--test-reporter=tap", "--test-reporter-destination=stderr",
        "--test-reporter=lcov", `--test-reporter-destination=${lcov}`,
        "--test", "--test-concurrency=1", ...Object.keys(files),
      ], { cwd: dir, env, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" });
      assert.ifError(run.error);
      assert.equal(run.signal, null);
      return { status: run.status, tap: run.stderr, output: `${run.stdout}\n${run.stderr}` };
    },
  };
}

test("W1-T18319 criterion 1: a coverage shard past its job ceiling names the files with no result and exits red", (t) => {
  const run = fixture(t, {
    "done.test.mjs": pass,
    "stall.test.mjs": `test("partially reported file", () => {});\n${stall}`,
    "waiting.test.mjs": pass,
  }).run({ budget: 3500, retry: true, packed: true });
  assert.equal(run.status, 1, run.output);
  assert.match(run.tap, /^ok 1 - coverage passes$/m);
  assert.match(run.tap, /^ok 2 - partially reported file$/m);
  assert.match(run.tap, /^test-tier-manifest: coverage shard ended at its 3500 ms deadline$/m);
  assert.deepEqual(unreported(run.tap), ["stall.test.mjs", "waiting.test.mjs"]);
  assert.doesNotMatch(run.output, /FLAKE-RETRY-FILES: retrying/);
});

test("W1-T18319 criterion 2: a coverage run measures its deadline from the job start, not from a rewritten payload", (t) => {
  const repo = fixture(t, { "would-pass.test.mjs": pass });
  const run = repo.run({ budget: -1000, rewritten: true });
  assert.equal(run.status, 1, run.output);
  assert.match(run.tap, /^test-tier-manifest: coverage shard could not start before its deadline$/m);
  assert.deepEqual(unreported(run.tap), ["would-pass.test.mjs (unattributed)"]);
  assert.equal(totals(run.tap), null);
});

test("an uninstrumented coverage retry uses the first attempt's remaining deadline", (t) => {
  const run = fixture(t, { "retry.test.mjs": `test("fails then runs past the remaining budget", async () => {
    await new Promise(resolve => setTimeout(resolve, 3200));
    if (process.env.NODE_V8_COVERAGE) assert.fail("retry this file");
  });` }).run({ budget: 5000, retry: true });
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, /^FLAKE-RETRY-FILES: retrying 1 failed file\(s\) uninstrumented — retry.test.mjs$/m);
  assert.match(run.tap, /^test-tier-manifest: coverage shard ended at its 5000 ms deadline$/m);
  assert.deepEqual(unreported(run.tap), ["retry.test.mjs"]);
});

test("W1-T18319 criterion 3: a coverage shard that finishes inside its ceiling keeps its totals and exit status", (t) => {
  for (const red of [false, true]) {
    const repo = fixture(t, {
      "ordinary.test.mjs": red ? 'test("ordinary failure", () => assert.equal(touched(), 2));' : pass,
    });
    const run = repo.run({ packed: !red });
    assert.equal(run.status, Number(red), run.output);
    assert.deepEqual(totals(run.tap), ["# tests 1", `# pass ${Number(!red)}`, `# fail ${Number(red)}`, "# cancelled 0"]);
    assert.match(readFileSync(repo.lcov, "utf8"), /^SF:.*touched\.mjs$/m);
    assert.doesNotMatch(run.output, /coverage shard .*deadline/);
  }
});

test("W1-T18319 criterion 4: the coverage shard keeps its per-test cap and exit-deadlock flags", (t) => {
  const run = fixture(t, { "flags.test.mjs": `test("runner flags", () => {
    for (const arg of ["--test-timeout=600000", "--test-force-exit", "--no-concurrent-sparkplug", "--no-concurrent-recompilation"]) {
      assert.ok(process.execArgv.includes(arg), arg);
    }
  });` }).run();
  assert.equal(run.status, 0, run.output);
  assert.match(run.tap, /^ok 1 - runner flags$/m);
});

test("W1-T18319 criterion 5: a local coverage run outside GitHub Actions applies no whole-run deadline", (t) => {
  const run = fixture(t, { "local.test.mjs": pass }).run({ budget: -1000, actions: false });
  assert.equal(run.status, 0, run.output);
  assert.match(run.tap, /^ok 1 - coverage passes$/m);
  assert.doesNotMatch(run.output, /coverage shard .*deadline/);
});

test("the nightly coverage wrapper does not use the CI shard's job ceiling", (t) => {
  const run = fixture(t, { "nightly.test.mjs": pass }).run({ budget: -1000, ciShard: false });
  assert.equal(run.status, 0, run.output);
  assert.match(run.tap, /^ok 1 - coverage passes$/m);
});

test("a coverage fixture inside an Actions job does not use its enclosing job's deadline", (t) => {
  const run = fixture(t, { "nested.test.mjs": pass }).run({ budget: -1000, atWorkspace: false });
  assert.equal(run.status, 0, run.output);
  assert.match(run.tap, /^ok 1 - coverage passes$/m);
});
