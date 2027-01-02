// @census-reads: package.json package-lock.json stryker.conf.json test/fixtures/mutation-ratchet/ — dependency identity, runner settings and real mutation reports.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// ── The mutation nightly's RUN-VALIDITY guard ─────────────────────────────────────────────────
//
// A VALIDITY guard, not a quality floor. It answers one question -- did the configured test
// command actually REACH the files this run mutated? -- and nothing about how good the tests are.
// Every assertion below is written to keep that distinction visible, because a later session that
// mistakes a passing validity check for evidence of test quality would set
// scripts/mutation-baseline.json's `nightly.scorePct` from a broken run and permanently satisfy
// the real floor.
//
// THE FIXTURES ARE REAL STRYKER OUTPUT, not hand-written JSON. Both were produced by running the
// repo's own `stryker.conf.json` command runner (test/classify.test.ts + test/block-reason.test.ts)
// against Stryker 9.6.1 in this checkout, then stripped of each file's `source` text (which the
// guard never reads) purely to keep the fixture small:
//
//   real-runner-reached.json    src/lib/classify.ts          108 mutants, 70 killed + 12 timeout
//                              -- a file the runner's two test files genuinely exercise. Its
//                              75.93% matches scripts/mutation-baseline.json's recorded 75.92.
//   real-runner-unreached.json  src/lib/dispatch-governor.ts  36 mutants, ALL survived, 0 caught
//                              -- a file no test in that runner imports. This is the nightly's
//                              defect reproduced at small scale, not a simulation of it.
//   real-runner-mixed.json      both of the above in one report -- the shape the real nightly
//                              actually has, where SOME file was reached and most were not.
//
// The mixed fixture is the load-bearing one: a whole-report "did anything get caught?" predicate
// passes it (82 mutants were caught), which is exactly why the guard is per-file instead.
//
// WHY NOT A PER-MUTANT FIELD: real-runner-unreached.json records `testsCompleted: 1` on every one
// of its 36 unreachable mutants, carries no `coveredBy`/`killedBy`, and reports zero NoCoverage --
// so the report schema itself cannot distinguish "reached" from "never run". A test below pins
// that, because it is the reason the predicate has the shape it does.

const SCRIPT = join(REPO_ROOT, "scripts", "mutation-ratchet.mjs");
const FIXTURES = join(REPO_ROOT, "test", "fixtures", "mutation-ratchet");
// The default baseline mirrors production's bootstrap zero, so the score ratchet can never be
// what decides a test whose subject is validity. The 80% fixture is used ONCE below, deliberately,
// to prove the ORDER of the two checks.
const BASELINE_ZERO = join(FIXTURES, "nightly-baseline-zero.json");
const BASELINE_80 = join(FIXTURES, "nightly-baseline.json");

function runNightly(reportFixture: string, mutateScope?: string, baseline: string = BASELINE_ZERO) {
  return spawnSync(process.execPath, [
    SCRIPT,
    "--nightly-ratchet",
    "--report",
    join(FIXTURES, reportFixture),
    "--baseline",
    baseline,
    ...(mutateScope === undefined ? [] : ["--mutate-scope", mutateScope]),
  ]);
}

const out = (r: ReturnType<typeof spawnSync>) => r.stdout?.toString() + r.stderr?.toString();

// ── It REFUSES the broken shape ───────────────────────────────────────────────────────────────

test("a mutated file whose mutants were all left uncaught is refused as an INVALID run", () => {
  const r = runNightly("real-runner-unreached.json", "src/lib/dispatch-governor.ts");
  assert.notEqual(r.status, 0, out(r));
  assert.match(r.stderr.toString(), /NIGHTLY BLOCKED -- INVALID RUN/);
});

test("the refusal names every unreachable file and its mutant count, not just a total", () => {
  const r = runNightly("real-runner-unreached.json", "src/lib/dispatch-governor.ts");
  assert.match(r.stderr.toString(), /src\/lib\/dispatch-governor\.ts -- 36 valid mutant\(s\), 0 caught/);
});

test("a report where SOME file was reached is still refused for the files that were not", () => {
  // The load-bearing case: this is the real nightly's shape. A whole-report predicate would pass.
  const r = runNightly(
    "real-runner-mixed.json",
    "src/lib/classify.ts,src/lib/dispatch-governor.ts",
  );
  assert.notEqual(r.status, 0, out(r));
  assert.match(r.stderr.toString(), /dispatch-governor\.ts -- 36 valid mutant\(s\), 0 caught/);
  assert.doesNotMatch(r.stderr.toString(), /classify\.ts -- \d+ valid mutant\(s\), 0 caught/);
});

test("the refusal fires BEFORE the score comparison, so an invalid run is never reported as a floor breach", () => {
  // An 80% floor against a 0.00% report: the score check WOULD fire here, so its absence from the
  // output is evidence of ordering rather than a vacuous assertion.
  const r = runNightly("real-runner-unreached.json", "src/lib/dispatch-governor.ts", BASELINE_80);
  assert.match(r.stderr.toString(), /INVALID RUN, not a low score/);
  assert.doesNotMatch(r.stderr.toString(), /dropped below the recorded nightly baseline/);
});

test("the refusal says in as many words that it is not a quality floor and must not set one", () => {
  const r = runNightly("real-runner-unreached.json", "src/lib/dispatch-governor.ts");
  assert.match(r.stderr.toString(), /VALIDITY guard, NOT a quality floor/);
  assert.match(r.stderr.toString(), /Do NOT set scripts\/mutation-baseline\.json's nightly\.scorePct/);
});

// ── It PASSES a run whose mutants were genuinely tested ───────────────────────────────────────

test("a run whose mutated file was genuinely exercised passes the guard", () => {
  const r = runNightly("real-runner-reached.json", "src/lib/classify.ts");
  assert.equal(r.status, 0, out(r));
  assert.match(r.stdout.toString(), /NIGHTLY OK -- at or above baseline/);
});

test("passing the guard reports reachability only, and survivors alone never trip it", () => {
  // 26 of classify.ts's mutants SURVIVED. Surviving is not the trigger -- catching nothing is.
  const r = runNightly("real-runner-reached.json", "src/lib/classify.ts");
  assert.match(r.stdout.toString(), /26 survived/);
  assert.match(r.stdout.toString(), /1 file\(s\) judged, 0 with ZERO caught mutants/);
});

// ── The scope is this run's mutate list, which is what makes it immune to the incremental cache ─

test("only the files this run declared it mutated are judged, not every file the report accumulated", () => {
  // real-runner-mixed.json carries both files, as an incrementally-accumulated report does. A run
  // that only mutated classify.ts must not be failed by a stale entry from an earlier night.
  const r = runNightly("real-runner-mixed.json", "src/lib/classify.ts");
  assert.equal(r.status, 0, out(r));
  assert.match(r.stdout.toString(), /scope from declared, 1 file\(s\) judged/);
});

test("with no declared scope the whole report is judged, and the log says which was used", () => {
  const r = runNightly("real-runner-mixed.json");
  assert.notEqual(r.status, 0, out(r));
  assert.match(r.stdout.toString(), /scope from report, 2 file\(s\) judged/);
});

test("a declared file absent from the report is counted as having nothing to judge, never as a pass", () => {
  const r = runNightly("real-runner-reached.json", "src/lib/classify.ts,src/lib/not-in-report.ts");
  assert.equal(r.status, 0, out(r));
  assert.match(r.stdout.toString(), /1 file\(s\) judged, 0 with ZERO caught mutants, 1 with no valid mutants/);
});

test("a leading ./ on a declared path still matches the report's own key", () => {
  const r = runNightly("real-runner-unreached.json", "./src/lib/dispatch-governor.ts");
  assert.notEqual(r.status, 0, out(r));
  assert.match(r.stderr.toString(), /dispatch-governor\.ts -- 36 valid mutant\(s\), 0 caught/);
});

// ── The measured fact the predicate's shape rests on ──────────────────────────────────────────

test("the report schema cannot distinguish an unreachable mutant from a tested one", () => {
  // Every unreachable mutant still claims a completed test, carries no coverage arrays, and is
  // never labelled NoCoverage -- so a per-mutant predicate is not available and the guard has to
  // read the file's outcome distribution instead.
  const report = JSON.parse(readFileSync(join(FIXTURES, "real-runner-unreached.json"), "utf8")) as {
    files: Record<string, { mutants: Array<Record<string, unknown>> }>;
  };
  const mutants = Object.values(report.files).flatMap((f) => f.mutants);
  assert.equal(mutants.length, 36);
  assert.ok(mutants.every((m) => m.testsCompleted === 1));
  assert.ok(mutants.every((m) => m.coveredBy === undefined && m.killedBy === undefined));
  assert.ok(mutants.every((m) => m.status !== "NoCoverage"));
});

// ── The required PR-gate check is untouched ───────────────────────────────────────────────────

test("the PR gate's own mode has no validity guard, so the required check cannot be broken by it", () => {
  // ci.yml's mutation-ratchet job invokes --report/--baseline with no --nightly-ratchet. Driving
  // the unreachable fixture through THAT mode must behave exactly as it did before this guard.
  const r = spawnSync(process.execPath, [
    SCRIPT,
    "--report",
    join(FIXTURES, "real-runner-unreached.json"),
    "--baseline",
    join(FIXTURES, "baseline.json"),
  ]);
  assert.doesNotMatch(r.stderr.toString() + r.stdout.toString(), /INVALID RUN/);
});

test("the PR gate's real mutate target passes the guard even where it does not run", () => {
  // classify.ts is what stryker.conf.json mutates. Proven rather than assumed, so widening the
  // guard later is a decision with evidence behind it rather than a gamble on the required check.
  const r = runNightly("real-runner-reached.json", "src/lib/classify.ts");
  assert.equal(r.status, 0, out(r));
});

const STRYKER_PACKAGE = createRequire(import.meta.url).resolve("@stryker-mutator/core/package.json");
const STRYKER_CLI = join(dirname(STRYKER_PACKAGE), "bin", "stryker.js");
const QUALIFIED_VERSION = "10.1.1";

function qualifiedInstallation() {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(REPO_ROOT, "package-lock.json"), "utf8"));
  const installed = JSON.parse(readFileSync(STRYKER_PACKAGE, "utf8"));
  assert.equal(manifest.devDependencies["@stryker-mutator/core"], `^${QUALIFIED_VERSION}`);
  assert.equal(lock.packages[""].devDependencies["@stryker-mutator/core"], `^${QUALIFIED_VERSION}`);
  for (const name of ["core", "api", "instrumenter", "util"]) {
    assert.equal(lock.packages[`node_modules/@stryker-mutator/${name}`].version, QUALIFIED_VERSION);
  }
  assert.equal(installed.version, QUALIFIED_VERSION);
  return installed;
}

type MutationReport = {
  schemaVersion: string;
  framework: { name: string; version: string };
  files: Record<string, { mutants: Array<{ status: string; duration: number; statusReason: string }> }>;
};

function runV10Ratchet(reportPath: string, mode: "pr" | "nightly") {
  return spawnSync(process.execPath, [
    SCRIPT, "--report", reportPath,
    "--baseline", mode === "nightly" ? BASELINE_ZERO : join(FIXTURES, "baseline.json"),
    ...(mode === "nightly" ? ["--nightly-ratchet", "--mutate-scope", "positive.cjs"] : []),
  ], { encoding: "utf8", timeout: 10_000, env: { ...process.env, RMD_ROOT: undefined } });
}

test("W1-T12789 criterion 1: Stryker 10 manifest lock and CLI agree", () => {
  const installed = qualifiedInstallation();
  assert.equal(installed.engines.node, ">=22.0.0");
  assert.ok(Number(process.versions.node.split(".")[0]) >= 24, "run on the supported repository runtime");
  // CLI bootstrap exceeded 10 seconds on the shared host; use the fixture run's bounded budget.
  const cli = spawnSync(process.execPath, [STRYKER_CLI, "--version"], {
    cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000,
  });
  assert.ifError(cli.error);
  assert.equal(cli.status, 0, out(cli));
  assert.equal(cli.stdout.trim(), QUALIFIED_VERSION);
});

test("W1-T12789 criterion 2: real Stryker 10 mutants reach the ratchet", (t) => {
  qualifiedInstallation();
  const dir = makeTempDir("stryker-10");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "positive.cjs"), "module.exports = (value) => value > 0;\n");
  writeFileSync(join(dir, "positive.test.cjs"), [
    'const assert = require("node:assert/strict");',
    'const test = require("node:test");',
    'const positive = require("./positive.cjs");',
    'test("positive boundary", () => {',
    '  assert.equal(positive(1), true);',
    '  assert.equal(positive(0), false);',
    '  assert.equal(positive(-1), false);',
    '});',
  ].join("\n"));
  writeFileSync(join(dir, "stryker.conf.json"), JSON.stringify({
    testRunner: "command",
    commandRunner: { command: `"${process.execPath}" --test positive.test.cjs` },
    mutate: ["positive.cjs"],
    reporters: ["clear-text", "json"],
    jsonReporter: { fileName: "mutation.json" },
    coverageAnalysis: "off", concurrency: 1, incremental: false, timeoutMS: 1_000,
  }));
  const run = spawnSync(process.execPath, [STRYKER_CLI, "run", "stryker.conf.json"], {
    cwd: dir, encoding: "utf8", timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
    // A fresh Node runner must propagate failed tests to its exit status, rather than inherit
    // this suite's child-runner context through Stryker's command runner.
    env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  assert.equal(run.status, 0, out(run));
  assert.match(run.stdout, /Initial test run succeeded/);
  const reportPath = join(dir, "mutation.json");
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as MutationReport;
  assert.equal(report.framework.version, QUALIFIED_VERSION);
  assert.deepEqual(Object.keys(report.files), ["positive.cjs"]);
  const mutants = report.files["positive.cjs"].mutants;
  assert.ok(mutants.length > 0, "the installed instrumenter must generate real mutants");
  assert.ok(mutants.some((mutant) => mutant.status === "Killed" && /AssertionError/.test(mutant.statusReason)),
    "a failing assertion must detect a mutant");
  for (const mode of ["pr", "nightly"] as const) {
    const ratchet = runV10Ratchet(reportPath, mode);
    assert.equal(ratchet.status, 0, out(ratchet));
    assert.match(ratchet.stdout, mode === "nightly" ? /NIGHTLY OK/ : /OK -- at or above baseline/);
  }
});

test("W1-T12789 criterion 3: v10 validity accepts reached and refuses invalid runs", (t) => {
  const installed = qualifiedInstallation();
  const reportPath = join(FIXTURES, "stryker-10-reached.json");
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as MutationReport;
  assert.equal(report.framework.name, "StrykerJS");
  assert.equal(report.framework.version, installed.version);
  assert.equal(report.schemaVersion, "1.0");
  const mutants = report.files["positive.cjs"].mutants;
  assert.ok(mutants.length > 0 && mutants.some((mutant) => mutant.status === "Killed"));
  assert.ok(mutants.every((mutant) => typeof mutant.duration === "number"), "v10 records mutant durations");
  const accepted = runV10Ratchet(reportPath, "nightly");
  assert.equal(accepted.status, 0, out(accepted));
  assert.match(accepted.stdout, /NIGHTLY OK/);

  const dir = makeTempDir("stryker-10-invalid");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const invalidPath = join(dir, "mutation.json");
  for (const [body, reason] of [
    ["{", /report absent or unreadable/],
    [JSON.stringify({ ...report, files: {} }), /VACUOUS RUN/],
    [JSON.stringify({ ...report, files: { "positive.cjs": {
      ...report.files["positive.cjs"], mutants: mutants.map((mutant) => ({ ...mutant, status: "Survived" })),
    } } }), /INVALID RUN/],
  ] as const) {
    writeFileSync(invalidPath, body);
    const refused = runV10Ratchet(invalidPath, "nightly");
    assert.equal(refused.status, 1, out(refused));
    assert.match(refused.stderr, reason);
  }
});

const REPO_STRYKER_CONFIG_EXERCISED = join(REPO_ROOT, "stryker.conf.json");

function runConfiguredStryker(t: TestContext) {
  qualifiedInstallation();
  const config = JSON.parse(readFileSync(REPO_STRYKER_CONFIG_EXERCISED, "utf8"));
  const dir = makeTempDir("stryker-repo-config");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "positive.cjs"), "module.exports = (value) => value > 0;\n");
  writeFileSync(join(dir, "check.cjs"), [
    'const assert = require("node:assert/strict");',
    'const positive = require("./positive.cjs");',
    'assert.deepEqual([1, 0, -1].map(positive), [true, false, false]);',
  ].join("\n"));
  const configPath = join(dir, "stryker.conf.json");
  writeFileSync(configPath, JSON.stringify({
    ...config,
    commandRunner: { ...config.commandRunner, command: `"${process.execPath}" check.cjs` },
    mutate: ["positive.cjs"],
  }));
  const run = spawnSync(process.execPath, [STRYKER_CLI, "run", configPath], {
    cwd: dir, encoding: "utf8", timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, out(run));
  assert.match(run.stdout, /Initial test run succeeded/);
  return { config, dir, reportPath: join(dir, config.jsonReporter.fileName) };
}

test("W1-T20772 criterion 1: real Stryker run uses the repository incremental configuration", (t) => {
  const { config, dir, reportPath } = runConfiguredStryker(t);
  const schemaPath = join(dirname(STRYKER_PACKAGE), "schema", "stryker-schema.json");
  const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
  const coverageAnalysis = config.coverageAnalysis ?? schema.properties.coverageAnalysis.default;
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  assert.equal(config.incremental, true);
  assert.deepEqual(
    { incremental: report.config.incremental, coverageAnalysis: report.config.coverageAnalysis },
    { incremental: config.incremental, coverageAnalysis },
  );
  const incrementalReport = JSON.parse(readFileSync(join(dir, config.incrementalFile), "utf8")) as MutationReport;
  assert.deepEqual(Object.keys(incrementalReport.files), ["positive.cjs"]);
});

test("W1-T20772 criterion 3: real Stryker run still reaches the ratchet and checks its report", (t) => {
  const { reportPath } = runConfiguredStryker(t);
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as MutationReport;
  assert.equal(report.framework.version, QUALIFIED_VERSION);
  assert.deepEqual(Object.keys(report.files), ["positive.cjs"]);
  assert.ok(report.files["positive.cjs"].mutants.some(
    (mutant) => mutant.status === "Killed" && /AssertionError/.test(mutant.statusReason),
  ), "a failing assertion must detect a mutant");
  for (const mode of ["pr", "nightly"] as const) {
    const ratchet = runV10Ratchet(reportPath, mode);
    assert.equal(ratchet.status, 0, out(ratchet));
    assert.match(ratchet.stdout, mode === "nightly" ? /NIGHTLY OK/ : /OK -- at or above baseline/);
  }
});
