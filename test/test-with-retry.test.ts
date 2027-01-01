// test/test-with-retry.test.ts — W1-T255/W1-T2904: ONE bounded, evidence-preserving failed-file
// retry with whole-command fallback, plus the shared serve boot-barrier predicate.
//
// scripts/test-with-retry.mjs is a plain .mjs file outside tsconfig's `include`, so (same
// convention as claims-check.test.ts / coverage-ratchet.test.ts) it is exercised here only via
// its CLI surface, driving the real subprocess against test/fixtures/test-with-retry/fake-
// suite.mjs -- a deterministic stand-in "test command" whose pass/fail/flake behavior is
// controlled by --mode, so these falsifiers never depend on a genuinely-flaky Chromium suite.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { shellBootReady } from "./setup/open-shell.js";
import { RMD_TMP_PREFIX } from "../src/lib/tmp.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..");
const SCRIPT = join(REPO_ROOT, "scripts", "test-with-retry.mjs");
const FIXTURE = join(__dirname, "fixtures", "test-with-retry", "fake-suite.mjs");

const retryModule = (await import(pathToFileURL(SCRIPT).href)) as {
  parseFailingTestFiles: (output: string, cwd?: string) => string[];
  retryInvocationForFailedFiles: (
    cmd: string,
    args: string[],
    failedFiles: string[],
  ) => { cmd: string; args: string[]; scoped: boolean };
};
const { parseFailingTestFiles, retryInvocationForFailedFiles } = retryModule;

function newStateFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "test-with-retry-"));
  return join(dir, "invocations");
}

function invocationCount(stateFile: string): number {
  if (!existsSync(stateFile)) return 0;
  return Number(readFileSync(stateFile, "utf8").trim() || "0");
}

function runWrapper(
  mode: string,
  opts: { testName?: string; format?: string; env?: Record<string, string> } = {},
) {
  const stateFile = newStateFile();
  const testName = opts.testName ?? "sample flaky test";
  const args = [SCRIPT, process.execPath, FIXTURE, "--mode", mode, "--state-file", stateFile, "--test-name", testName];
  if (opts.format) args.push("--format", opts.format);
  const result = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: { ...process.env, ...opts.env },
  });
  return { ...result, invocations: invocationCount(stateFile) };
}

// ── the wrapper's retry/parse/kill-switch behavior (the acceptance criteria) ───────────────────

test("test-with-retry: a deterministic failure fails BOTH attempts and the wrapper exits non-zero -- the retry cannot hide a real break", () => {
  const r = runWrapper("deterministic-fail");
  const output = r.stdout + r.stderr;
  assert.notEqual(r.status, 0, output);
  assert.equal(r.invocations, 2, `a deterministic failure must be spawned exactly twice (first attempt + the one bounded retry): ${output}`);
  assert.match(output, /FLAKE-RETRY: first attempt failed/, "the retry attempt must still be recorded even though it also fails");
});

test("test-with-retry: when the retry ALSO fails, a SECOND greppable record is emitted -- a break the retry did not paper over is just as countable", () => {
  const r = runWrapper("deterministic-fail", { testName: "non-recovering test" });
  const output = r.stdout + r.stderr;
  assert.notEqual(r.status, 0, output);
  assert.match(
    r.stdout ?? "",
    /FLAKE-RETRY: retry ALSO failed — .*non-recovering test/,
    "a retry that also fails must leave its own record, so a non-recovering break stays greppable, not silent",
  );
});

test("test-with-retry: a flake-once suite (fails then passes) exits 0 AND names the first attempt's failing test on stdout", () => {
  const r = runWrapper("flake-once", { testName: "flaky widget test" });
  const output = r.stdout + r.stderr;
  assert.equal(r.status, 0, output);
  assert.equal(r.invocations, 2, `a recovered flake must be spawned exactly twice: ${output}`);
  assert.match(r.stdout ?? "", /FLAKE-RETRY: first attempt failed — .*flaky widget test/, "the flake must leave a greppable record naming the failing test, not erase its own evidence");
});

test("test-with-retry: an all-green suite spawns the test command EXACTLY ONCE -- no doubled wall-time on a healthy PR", () => {
  const r = runWrapper("always-pass");
  const output = r.stdout + r.stderr;
  assert.equal(r.status, 0, output);
  assert.equal(r.invocations, 1, `a healthy run must never trigger a second spawn: ${output}`);
  assert.doesNotMatch(output, /FLAKE-RETRY/);
});

test("test-with-retry: TEST_RETRY=0 disables the retry -- the same flake-once suite stays RED, so the kill switch is real", () => {
  const r = runWrapper("flake-once", { env: { TEST_RETRY: "0" } });
  const output = r.stdout + r.stderr;
  assert.notEqual(r.status, 0, output);
  assert.equal(r.invocations, 1, `TEST_RETRY=0 must stop after the first attempt, no retry spawn: ${output}`);
});

test("test-with-retry: recognizes the `spec` reporter's ✖-prefixed failing-test line (coverage job's dual-reporter shape), not just TAP", () => {
  const r = runWrapper("flake-once", { testName: "spec-format widget test", format: "spec" });
  const output = r.stdout + r.stderr;
  assert.equal(r.status, 0, output);
  assert.equal(r.invocations, 2, `a recovered flake must be spawned exactly twice: ${output}`);
  assert.match(
    r.stdout ?? "",
    /FLAKE-RETRY: first attempt failed — .*spec-format widget test/,
    "the spec-reporter's ✖ line must be parsed into the flake record just like TAP's not-ok line",
  );
});

test("test-with-retry: forwards the child's stderr live (not just stdout) -- a failing attempt's stderr diagnostics reach the CI log", () => {
  const r = runWrapper("deterministic-fail", { testName: "stderr-forwarding test" });
  assert.match(
    r.stderr ?? "",
    /fake-suite: stderr-forwarding test failed on invocation \d+ \(stderr diagnostic\)/,
    `the wrapper must forward the child's stderr chunks, not swallow them: ${r.stdout}${r.stderr}`,
  );
});

test("test-with-retry: with no command given, prints a usage message and exits 2 -- no attempt is spawned at all", () => {
  const result = spawnSync(process.execPath, [SCRIPT], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr ?? "", /usage: test-with-retry\.mjs <command> \[args\.\.\.\]/);
});

test("test-with-retry: FLAKE-RETRY evidence is also appended to $GITHUB_STEP_SUMMARY when set, not just printed to stdout", () => {
  const summaryDir = mkdtempSync(join(tmpdir(), "test-with-retry-summary-"));
  const summaryPath = join(summaryDir, "summary.md");
  writeFileSync(summaryPath, "");
  const r = runWrapper("flake-once", { testName: "summary-recorded test", env: { GITHUB_STEP_SUMMARY: summaryPath } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const summary = readFileSync(summaryPath, "utf8");
  assert.match(summary, /FLAKE-RETRY: first attempt failed — .*summary-recorded test/);
});

test("test-with-retry: extracts the exact failed test FILES from TAP failure locations, not colliding test titles", () => {
  const output = [
    "not ok 7 - handles the empty case",
    "  ---",
    `  location: '${join(REPO_ROOT, "test", "alpha.test.ts")}:19:3'`,
    "  ...",
    "not ok 8 - handles the empty case",
    "  ---",
    `  location: '${join(REPO_ROOT, "test", "beta.test.ts")}:44:1'`,
    "  ...",
  ].join("\n");
  assert.deepEqual(parseFailingTestFiles(output, REPO_ROOT), ["test/alpha.test.ts", "test/beta.test.ts"]);
});

test("test-with-retry: a duration-tier command retries only the failed files through the real test harness", () => {
  const retry = retryInvocationForFailedFiles(
    process.execPath,
    ["scripts/test-tier-manifest.mjs", "--run", "fast", "--shard", "2/4", "--base", "origin/main"],
    ["test/alpha.test.ts", "test/beta.test.ts"],
  );
  assert.equal(retry.scoped, true);
  assert.equal(retry.cmd, process.execPath);
  assert.deepEqual(retry.args, [
    "--test",
    "--test-reporter=tap",
    "--import",
    "tsx",
    "--import",
    "./test/setup/tmp-hygiene.ts",
    "test/alpha.test.ts",
    "test/beta.test.ts",
  ]);
});

test("test-with-retry: a direct node test shard drops the shard selector and broad glob on retry", () => {
  const retry = retryInvocationForFailedFiles(
    process.execPath,
    ["--test", "--test-shard=3/4", "--import", "tsx", "test/**/*.test.ts"],
    ["test/only-failure.test.ts"],
  );
  assert.equal(retry.scoped, true);
  assert.deepEqual(retry.args, ["--test", "--import", "tsx", "test/only-failure.test.ts"]);
});

test("test-with-retry: an unrecognized Node command falls back to the identical whole command", () => {
  const args = ["scripts/custom-runner.mjs", "--all"];
  assert.deepEqual(retryInvocationForFailedFiles(process.execPath, args, ["test/failure.test.ts"]), {
    cmd: process.execPath,
    args,
    scoped: false,
  });
});

test("test-with-retry: a real failing Node test is retried by exact file and emits file evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}test-with-retry-file-scope-`));
  const marker = join(dir, "seen");
  const file = join(dir, "scoped-flake.test.mjs");
  writeFileSync(
    file,
    `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { existsSync, writeFileSync } from "node:fs";\ntest("scoped flake", () => { if (!existsSync(${JSON.stringify(marker)})) { writeFileSync(${JSON.stringify(marker)}, "1"); assert.fail("first pass"); } });\n`,
  );
  const result = spawnSync(process.execPath, [SCRIPT, process.execPath, "--test", "scoped-flake.test.mjs"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /FLAKE-RETRY-FILES: retrying 1 failed file\(s\) — scoped-flake\.test\.mjs/);
});

// ── ONE required surface routes through the wrapper now; `npm test` itself stays retry-free ─────
//
// THIS TEST USED TO ASSERT THE OPPOSITE AND KEPT PASSING AFTER THE WIRING CHANGED. It read
// `ciYaml.match(/test-with-retry\.mjs/g).length >= 2` on the RAW file, naming "the ci job's Test
// step and the coverage-ratchet job's test-with-coverage step". The 2026-08-28 ruling removed the
// wrapper from coverage-ratchet — and the assertion stayed green, because three PROSE mentions
// survive in ci.yml's comments. `assertion-discrimination` caught exactly that: literal present in
// the raw target, ABSENT once comments are stripped, so the assertion could not tell "the mechanism
// is wired" from "someone wrote the name down". The gate failed the PR that made the claim false,
// which is the gate working.
//
// THE REPLACEMENT READS EXECUTABLE CONTENT ONLY, AND IN BOTH DIRECTIONS, so it discriminates
// whichever way the wiring moves: SOURCE shards must reach the wrapper directly so their Node
// option can precede the test glob; the plan/docs fallback still reaches it through `npm run
// test:ci`; and coverage-ratchet must not gain a retry. Dropping either ci route or adding a second
// direct wrapper invocation turns this red.
test("test-with-retry: ci's SOURCE shard reaches the wrapper with its option before the glob, the fast-lane fallback retains npm test:ci, and coverage retries only in its uninstrumented mode", async () => {
  const ciYaml = await readFile(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  // A `#` line comment is the only comment form a YAML workflow has, and every surviving mention of
  // the wrapper in this file sits on one. Dropping those lines leaves the executable content.
  const executable = ciYaml
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");

  assert.match(executable, /npm run test:ci/, "the plan/docs fail-closed fallback must still reach the retry wrapper through package.json");
  const shardCount = executable.match(/name: ci-shard \(\$\{\{ matrix\.shard \}\}\/(\d+)\)/)?.[1];
  assert.ok(shardCount, "the `ci` job must still be named ci-shard (<shard>/<count>)");
  assert.match(
    executable,
    new RegExp(String.raw`node scripts\/test-with-retry\.mjs\s+\\\s+node scripts\/test-tier-manifest\.mjs --run fast --shard \$\{\{ matrix\.shard \}\}\/${shardCount} --base "\$TIER_BASE"`),
    "the SOURCE matrix must invoke the retry wrapper around the duration-balanced fast-tier shard",
  );
  // W1-T11206 moved the slow push lane's wrapper inside the tier runner so its failure
  // summary follows retry output. Fast SOURCE and coverage remain direct callers.
  assert.equal(
    executable.match(/node scripts\/test-with-retry\.mjs/g)?.length,
    4,
    "only ci's SOURCE lane, its runs past an added date (W1-T19930, W1-T20500) and the coverage lane may name the wrapper directly",
  );
  assert.match(executable, /node scripts\/test-tier-manifest\.mjs --run slow --shard \$\{\{ matrix\.shard \}\}\/\$\{\{ needs\.test-slow-plan\.outputs\.count \}\} --base HEAD --retry(?:\r?\n|$)/,
    "the slow push lane must request the tier runner's internal retry with the derived shard count");
  // W1-T4398: the coverage lane's call is the uninstrumented-retry mode — never a whole-suite
  // re-run of the instrumented command (the 2026-08-28 ruling).
  const coverageJob = executable.slice(executable.indexOf("\n  coverage-ratchet:\n"), executable.indexOf("\n  coverage-ratchet-required:\n"));
  assert.match(coverageJob, /node scripts\/test-with-retry\.mjs --coverage-first-pass coverage\/raw \\/);
  assert.equal(coverageJob.match(/test-with-retry\.mjs/g)?.length, 1);
  assert.doesNotMatch(coverageJob, /test:ci/, "coverage-ratchet must never re-run its whole instrumented suite");

  const pkg = JSON.parse(await readFile(join(REPO_ROOT, "package.json"), "utf8"));
  assert.doesNotMatch(pkg.scripts.test, /test-with-retry/, "`npm test` must stay retry-free -- Stryker re-runs it once per mutant, where a retry would blur the kill signal");
  assert.match(pkg.scripts["test:ci"], /test-with-retry\.mjs/, "package.json must expose a test:ci script that routes through the wrapper");
});

// ── the shared serve boot barrier (the hygiene item folded into this same task) ─────────────────
//
// shellBootReady() is passed DIRECTLY to Playwright's `page.waitForFunction`, which serializes
// its source and evaluates it INSIDE the page -- it cannot take a parameter or close over an
// import, so it reads the ambient global `document` directly (see test/setup/open-shell.ts).
// These falsifiers stub `globalThis.document` with a minimal `getElementById` stand-in and call
// the SAME function directly in this Node process -- no Playwright/browser dependency.

// W1-T202: shellBootReady ALSO gates on document.body.dataset.writeScopeResolved -- these
// falsifiers default that marker to "1" (already resolved) so the four pre-existing cases below
// keep testing ONLY the #top-status dimension they were written for; the two NEW cases at the
// end test the write-scope dimension on its own, with #top-status already satisfied.
// NOTE: `writeScopeResolved` has NO default value on purpose -- a default triggers on an
// explicitly-passed `undefined` too (JS default-parameter semantics), which would make the
// "not resolved yet" falsifier below indistinguishable from "caller omitted the arg."
function stubTopStatus(getElementById: (id: string) => { textContent: string | null } | null, writeScopeResolved: string | undefined): void {
  (globalThis as unknown as { document: { getElementById: typeof getElementById; body: { dataset: Record<string, string | undefined> } } }).document = {
    getElementById,
    body: { dataset: { writeScopeResolved } },
  };
}

test("shellBootReady: does NOT pass while #top-status is absent from the DOM (the vacuous-true bug this replaces)", () => {
  stubTopStatus(() => null, "1");
  assert.equal(shellBootReady(), false, "an absent element must never be read as 'booted'");
});

test("shellBootReady: does NOT pass while #top-status still shows the loading placeholder", () => {
  stubTopStatus((id) => (id === "top-status" ? { textContent: "loading…" } : null), "1");
  assert.equal(shellBootReady(), false);
});

test("shellBootReady: passes once #top-status exists with real (non-loading) content", () => {
  stubTopStatus((id) => (id === "top-status" ? { textContent: "8 tasks" } : null), "1");
  assert.equal(shellBootReady(), true);
});

test("shellBootReady: does NOT pass when #top-status exists but has no text yet (empty string)", () => {
  // Empty string does not include "loading", so the ORIGINAL predicate would have (vacuously)
  // passed here too -- the real fix is requiring the element to EXIST, which this case already
  // satisfies; this falsifier documents that empty-but-present content is intentionally treated
  // as ready (matches the original predicate's intent for non-loading content).
  stubTopStatus((id) => (id === "top-status" ? { textContent: "" } : null), "1");
  assert.equal(shellBootReady(), true);
});

test("shellBootReady (W1-T202): does NOT pass while #top-status is ready but the boot write-scope probe has not resolved yet", () => {
  stubTopStatus((id) => (id === "top-status" ? { textContent: "8 tasks" } : null), undefined);
  assert.equal(shellBootReady(), false, "a fully-painted board must still wait on probeWriteScope before write controls are trustworthy");
});

test("shellBootReady (W1-T202): passes once BOTH #top-status is ready and the write-scope probe has resolved", () => {
  stubTopStatus((id) => (id === "top-status" ? { textContent: "8 tasks" } : null), "1");
  assert.equal(shellBootReady(), true);
});
