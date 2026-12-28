import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { PreflightSpawn } from "#src/lib/commit-message.js";
import { CI_COVERAGE_SHARD_COUNT, runPreflightCoverage as runPreflightCoverageEngine, type PreflightCoverageDeps } from "#src/lib/ci-parity.js";
import { FAST_GATE_STEPS, runPreflightFast } from "#src/lib/ci-parity.js";
import { preflightCommand } from "#src/run-task.js";
import { coverageParitySpawnResult } from "#test/helpers/coverage-parity-spawn.js";
import { finishJudgedRun } from "#test/helpers/judged-pool-run.js";

// ── W1-T1074: `rmd preflight --coverage` — diff-coverage, at author-time, on its OWN base ────
//
// `scripts/diff-coverage.mjs` is a correct gate that today runs ONLY in CI's coverage-ratchet
// job — prose to the author until a push has already been spent. This suite proves the new
// `--coverage` mode: it derives its own three-dot `origin/main...HEAD` base rather than trusting
// a caller-supplied diff, it REFUSES (rather than reports a pass) on an empty diff or a tree left
// dirty in a diffed file, it asserts every changed source file actually carries an lcov `SF:`
// record before it may report a PASS (else UNPROVEN, naming the file), and `--fast` still shells
// no test suite now that this mode exists beside it.

const REPO_ROOT = process.cwd();

// Fake gates need private scratch as well as private locks: the scratch name derives from
// repoRoot, so distinct lock discriminators on the real checkout still erase each other's raw files.
function runPreflightCoverage(repoRoot: string, deps: PreflightCoverageDeps = {}) {
  const privateRoot = repoRoot === REPO_ROOT ? mkdtempSync("/tmp/rmd-coverage-mode-fixture-") : undefined;
  // A private slot dir with room for the overlapping run: the host-wide default has cores/4 slots
  // (one on a small runner) and waits up to 45 minutes, so a nested gate would block on the outer
  // gate's slot until the shard's own timeout instead of reaching the artifact assertion.
  const slotDir = mkdtempSync("/tmp/rmd-coverage-mode-slots-");
  try {
    return runPreflightCoverageEngine(privateRoot ?? repoRoot, {
      ...deps,
      coverageLockDiscriminator: randomUUID(),
      testSlot: { dir: slotDir, slots: 4, waitBoundMs: 1_000, ...deps.testSlot },
    });
  } finally {
    rmSync(slotDir, { recursive: true, force: true });
    if (privateRoot !== undefined) rmSync(privateRoot, { recursive: true, force: true });
  }
}

/** Records every spawn call and answers from a lookup table keyed by a substring of
 *  `[file, ...args].join(" ")`, falling back to a clean `{status: 0}` for anything unlisted —
 *  duplicated locally per test/preflight-ci-parity.test.ts's own file-scoping convention. */
/** W1-T3017 — the sha this suite's fake resolves `origin/main` to. SHA-SHAPED because
 *  `pinnedBase` refuses anything that is not 40 hex characters rather than diffing against it. */
const PINNED_BASE_SHA = "0123456789abcdef0123456789abcdef01234567";
/** The three-dot range every diff-consuming step must now name — the SHA, never the moving ref. */
const PINNED_RANGE = `${PINNED_BASE_SHA}...HEAD`;

function recordingSpawn(map: Record<string, { status: number; stdout?: string; stderr?: string }> = {}) {
  const calls: { file: string; args: string[]; opts?: { cwd?: string; input?: string } }[] = [];
  const spawn: PreflightSpawn = (file, args, opts) => {
    calls.push({ file, args, opts });
    const key = [file, ...args].join(" ");
    for (const [needle, result] of Object.entries(map)) {
      if (key.includes(needle)) {
        return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
      }
    }
    // W1-T3017: real git answers `rev-parse origin/main` with a sha, and every diff below now
    // names that sha rather than the moving ref. Below the map, so a test wanting a failed
    // resolve can still override it.
    if (file === "git" && args[0] === "rev-parse") return { status: 0, stdout: `${PINNED_BASE_SHA}\n`, stderr: "" };
    if (file === process.execPath && args.some((arg) => arg.endsWith("scripts/test-tier-manifest.mjs")) && args.includes("--select-all")) {
      const shard = args[args.indexOf("--shard") + 1]?.match(new RegExp(`^(\\d+)/${CI_COVERAGE_SHARD_COUNT}$`))?.[1];
      return shard ? { status: 0, stdout: `test/coverage-shard-${shard}.test.ts\n`, stderr: "" } : { status: 1, stdout: "", stderr: "invalid selector shard" };
    }
    const coverage = coverageParitySpawnResult(file, args, opts);
    if (coverage) return coverage;
    return { status: 0, stdout: "", stderr: "" };
  };
  return { spawn, calls };
}

const SOME_LCOV = "TN:\nSF:src/lib/example.ts\nDA:1,1\nend_of_record\n";

test("overlapping fake coverage gates preserve the first run's raw artifacts in private scratch", () => {
  const answers = {
    [`diff --name-only ${PINNED_RANGE}`]: { status: 0, stdout: "src/lib/example.ts\n" },
    [`diff ${PINNED_RANGE}`]: { status: 0, stdout: "diff --git a/src/lib/example.ts b/src/lib/example.ts\n+x\n" },
  };
  const first = recordingSpawn(answers);
  let overlapped = false;
  const spawn: PreflightSpawn = (file, args, opts) => {
    const result = first.spawn(file, args, opts);
    if (args.includes("--experimental-test-coverage") && !overlapped) {
      overlapped = true;
      const peer = recordingSpawn(answers);
      const second = runPreflightCoverage(REPO_ROOT, {
        coverageFreeBytes: () => Number.MAX_SAFE_INTEGER, spawn: peer.spawn, lcovText: SOME_LCOV,
      });
      assert.equal(second.ok, true, JSON.stringify(second.steps));
    }
    return result;
  };
  const result = runPreflightCoverage(REPO_ROOT, {
    coverageFreeBytes: () => Number.MAX_SAFE_INTEGER, spawn, lcovText: SOME_LCOV,
  });
  assert.equal(overlapped, true, "positive control: a second gate ran after the first produced real raw files");
  assert.equal(result.ok, true, JSON.stringify(result.steps));
});

// ── acceptance 1: the mode derives its OWN three-dot base, never a caller-supplied one ──────

test("runPreflightCoverage: takes no diff/range parameter at all — a caller cannot supply one, only (repoRoot, deps)", () => {
  // `Function.length` counts only parameters BEFORE the first default-valued one, so
  // `(repoRoot, deps = {})` reports 1 — that itself is the falsifiable part of this claim: a
  // THIRD parameter (a diff, a range) would push the count to 2 whether or not it carried a
  // default, so 1 proves no scope/diff-injecting parameter exists alongside `deps`.
  assert.equal(runPreflightCoverageEngine.length, 1, "runPreflightCoverage must accept only (repoRoot, deps = {}) — no scope/diff-injecting parameter");
});

test("runPreflightCoverage: refreshes origin/main (git fetch) BEFORE deriving the three-dot changed-file list, and BEFORE the diff piped into diff-coverage.mjs", () => {
  const { spawn, calls } = recordingSpawn({
    [`diff --name-only ${PINNED_RANGE}`]: { status: 0, stdout: "src/lib/example.ts\n" },
    [`diff ${PINNED_RANGE}`]: { status: 0, stdout: "diff --git a/src/lib/example.ts b/src/lib/example.ts\n+x\n" },
  });
  runPreflightCoverage(REPO_ROOT, { coverageFreeBytes: () => Number.MAX_SAFE_INTEGER,  spawn, lcovText: SOME_LCOV });

  const fetchIdx = calls.findIndex((c) => c.file === "git" && c.args.join(" ") === "fetch origin main");
  assert.ok(fetchIdx >= 0, "expected a `git fetch origin main` call to refresh the base");

  const changedFilesIdx = calls.findIndex((c, i) => i > fetchIdx && c.file === "git" && c.args.join(" ") === `diff --name-only ${PINNED_RANGE}`);
  assert.ok(changedFilesIdx > fetchIdx, "the changed-file list must be derived AFTER the refresh, never before");

  const diffCoverageDiffIdx = calls.findIndex((c, i) => i > fetchIdx && c.file === "git" && c.args.join(" ") === `diff ${PINNED_RANGE}`);
  assert.ok(diffCoverageDiffIdx > fetchIdx, "the diff fed to diff-coverage.mjs must also be derived AFTER the refresh");

  const twoDot = calls.some((c) => c.file === "git" && c.args.some((a) => /^origin\/main\.\.HEAD$/.test(a)));
  assert.equal(twoDot, false, "must never fall back to a two-dot range — three-dot only, the same range --ci-parity's coverage-ratchet job uses");
});

test("runPreflightCoverage: the diff piped into diff-coverage.mjs is exactly what the refreshed three-dot `git diff` produced, never a hand-built or cached one", () => {
  const sentinelDiff = "diff --git a/src/lib/example.ts b/src/lib/example.ts\n+added line\n";
  const { spawn, calls } = recordingSpawn({
    [`diff --name-only ${PINNED_RANGE}`]: { status: 0, stdout: "src/lib/example.ts\n" },
    [`diff ${PINNED_RANGE}`]: { status: 0, stdout: sentinelDiff },
  });
  runPreflightCoverage(REPO_ROOT, { coverageFreeBytes: () => Number.MAX_SAFE_INTEGER,  spawn, lcovText: SOME_LCOV });

  const diffCoverageCall = calls.find((c) => c.args.some((a) => a.includes("diff-coverage.mjs")));
  assert.ok(diffCoverageCall, "expected a diff-coverage.mjs invocation");
  assert.equal(diffCoverageCall!.opts?.input, sentinelDiff, "diff-coverage.mjs must receive the refreshed three-dot diff verbatim as stdin");
});

test("runPreflightCoverage: a base-refresh failure REFUSES immediately — no changed-file derivation, no suite run, nothing further spawned", () => {
  const { spawn, calls } = recordingSpawn({
    "fetch origin main": { status: 1, stderr: "could not resolve origin" },
  });
  const result = runPreflightCoverage(REPO_ROOT, { coverageFreeBytes: () => Number.MAX_SAFE_INTEGER,  spawn, lcovText: SOME_LCOV });

  assert.equal(result.ok, false);
  assert.equal(result.steps.length, 1, "only the base-refresh step should be reported once it fails");
  const refreshStep = result.steps.find((s) => s.name === "coverage-mode:base-refresh")!;
  assert.equal(refreshStep.ok, false);

  const laterCalls = calls.filter((c) => !(c.file === "git" && c.args.join(" ") === "fetch origin main"));
  assert.equal(laterCalls.length, 0, "nothing else may run once the base itself could not be refreshed");
});

// ── acceptance 2: refuse — never report a pass — on an empty diff or a dirty diffed file ────

test("runPreflightCoverage: an EMPTY diff (origin/main...HEAD touches nothing) is REFUSED, not reported as a pass, and the expensive suite never runs", () => {
  const { spawn, calls } = recordingSpawn({
    [`diff --name-only ${PINNED_RANGE}`]: { status: 0, stdout: "" },
  });
  const result = runPreflightCoverage(REPO_ROOT, { coverageFreeBytes: () => Number.MAX_SAFE_INTEGER,  spawn, lcovText: SOME_LCOV });

  assert.equal(result.ok, false, "an empty diff must never read as a pass");
  const scopeStep = result.steps.find((s) => s.name === "coverage-mode:diff-scope")!;
  assert.equal(scopeStep.ok, false);
  assert.match(scopeStep.detail, /REFUSED/, "an empty diff is a REFUSAL, not an ordinary FAIL");

  const suiteCalled = calls.some((c) => c.args.some((a) => a.includes("test-with-retry.mjs")));
  assert.equal(suiteCalled, false, "the multi-minute suite must never run once the diff is already known to be empty");
  const diffCoverageCalled = calls.some((c) => c.args.some((a) => a.includes("diff-coverage.mjs")));
  assert.equal(diffCoverageCalled, false, "diff-coverage.mjs itself must never run over an empty diff either");
});

test("runPreflightCoverage: a TREE DIRTY in a diffed file is REFUSED, not reported as a pass, and the expensive suite never runs", () => {
  const { spawn, calls } = recordingSpawn({
    [`diff --name-only ${PINNED_RANGE}`]: { status: 0, stdout: "src/lib/example.ts\n" },
    "status --porcelain": { status: 0, stdout: " M src/lib/example.ts\n" },
  });
  const result = runPreflightCoverage(REPO_ROOT, { coverageFreeBytes: () => Number.MAX_SAFE_INTEGER,  spawn, lcovText: SOME_LCOV });

  assert.equal(result.ok, false, "a dirty diffed file must never read as a pass");
  const treeStep = result.steps.find((s) => s.name === "coverage-mode:tree-clean")!;
  assert.equal(treeStep.ok, false);
  assert.match(treeStep.detail, /REFUSED/, "a dirty tree is a REFUSAL, not an ordinary FAIL");
  assert.match(treeStep.detail, /src\/lib\/example\.ts/, "the refusal must NAME the dirty diffed file");

  const suiteCalled = calls.some((c) => c.args.some((a) => a.includes("test-with-retry.mjs")));
  assert.equal(suiteCalled, false, "the multi-minute suite must never run once the tree is already known to be dirty in a diffed file");
});

test("runPreflightCoverage: a diffed file with NO uncommitted change (clean tree) is a positive control — tree-clean PASSES and the run proceeds", () => {
  const { spawn } = recordingSpawn({
    [`diff --name-only ${PINNED_RANGE}`]: { status: 0, stdout: "src/lib/example.ts\n" },
    "status --porcelain": { status: 0, stdout: "" },
  });
  const result = runPreflightCoverage(REPO_ROOT, { coverageFreeBytes: () => Number.MAX_SAFE_INTEGER,  spawn, lcovText: SOME_LCOV });

  const treeStep = result.steps.find((s) => s.name === "coverage-mode:tree-clean")!;
  assert.equal(treeStep.ok, true, "a clean tree must pass this step");
  assert.ok(result.steps.some((s) => s.name === "coverage-mode:test-with-coverage"), "the run must proceed to the suite once the tree checks out clean");
});

test("runPreflightCoverage: the dirty-tree check is SCOPED to exactly the diffed pathspec, never a bare tree-wide `git status --porcelain` — a dirty file outside the diff cannot refuse the run", () => {
  const { spawn, calls } = recordingSpawn({
    [`diff --name-only ${PINNED_RANGE}`]: { status: 0, stdout: "src/lib/example.ts\n" },
    "status --porcelain": { status: 0, stdout: "" },
  });
  runPreflightCoverage(REPO_ROOT, { coverageFreeBytes: () => Number.MAX_SAFE_INTEGER,  spawn, lcovText: SOME_LCOV });

  const statusCall = calls.find((c) => c.file === "git" && c.args[0] === "status");
  assert.ok(statusCall, "expected a git status --porcelain call");
  assert.deepEqual(statusCall!.args, ["status", "--porcelain", "--", "src/lib/example.ts"], "must scope the porcelain query to exactly the diffed file(s), never a bare `git status --porcelain` over the whole tree");
});

// ── acceptance 3: instrumentation must be asserted BEFORE a PASS may be reported ────────────

test("runPreflightCoverage: a changed source file with NO lcov SF: record yields UNPROVEN and NAMES the file — never a bare pass over an empty set", () => {
  const { spawn, calls } = recordingSpawn({
    [`diff --name-only ${PINNED_RANGE}`]: { status: 0, stdout: "src/lib/example.ts\n" },
    "status --porcelain": { status: 0, stdout: "" },
  });
  // lcov this run produced never saw src/lib/example.ts at all — no SF: record for it.
  const lcovMissingTheFile = "TN:\nSF:src/lib/other.ts\nDA:1,1\nend_of_record\n";
  const result = runPreflightCoverage(REPO_ROOT, { coverageFreeBytes: () => Number.MAX_SAFE_INTEGER,  spawn, lcovText: lcovMissingTheFile });

  assert.equal(result.ok, false, "an unproven file must never let the overall run read as a pass");
  const instrumentation = result.steps.find((s) => s.name === "coverage-mode:instrumentation")!;
  assert.equal(instrumentation.ok, false);
  assert.match(instrumentation.detail, /UNPROVEN/, "must say UNPROVEN, distinct from an ordinary FAIL");
  assert.match(instrumentation.detail, /src\/lib\/example\.ts/, "must NAME the uninstrumented file");

  const diffCoverageCalled = calls.some((c) => c.args.some((a) => a.includes("diff-coverage.mjs")));
  assert.equal(diffCoverageCalled, false, "diff-coverage.mjs must never even be asked for a verdict once instrumentation cannot be proven");
});

test("runPreflightCoverage: a changed TEST file with no SF: record is fine — the instrumentation assertion only names SOURCE files, never test files", () => {
  const { spawn } = recordingSpawn({
    [`diff --name-only ${PINNED_RANGE}`]: { status: 0, stdout: "src/lib/example.ts\ntest/example.test.ts\n" },
    "status --porcelain": { status: 0, stdout: "" },
  });
  // lcov instruments the source file but (as node --test's own coverage does) carries no SF:
  // record for the test file itself.
  const result = runPreflightCoverage(REPO_ROOT, { coverageFreeBytes: () => Number.MAX_SAFE_INTEGER,  spawn, lcovText: SOME_LCOV });

  const instrumentation = result.steps.find((s) => s.name === "coverage-mode:instrumentation")!;
  assert.equal(instrumentation.ok, true, "a test file carrying no SF: record must never be treated as an unproven SOURCE file");
  assert.doesNotMatch(instrumentation.detail, /example\.test\.ts/, "the test file must never be named as uninstrumented");
});

test("runPreflightCoverage: every changed source file instrumented — the positive control — PASSES and proceeds to the real diff-coverage.mjs", () => {
  const { spawn, calls } = recordingSpawn({
    [`diff --name-only ${PINNED_RANGE}`]: { status: 0, stdout: "src/lib/example.ts\n" },
    "status --porcelain": { status: 0, stdout: "" },
    [`diff ${PINNED_RANGE}`]: { status: 0, stdout: "diff --git a/src/lib/example.ts b/src/lib/example.ts\n+x\n" },
  });
  const result = runPreflightCoverage(REPO_ROOT, { coverageFreeBytes: () => Number.MAX_SAFE_INTEGER,  spawn, lcovText: SOME_LCOV });

  const instrumentation = result.steps.find((s) => s.name === "coverage-mode:instrumentation")!;
  assert.equal(instrumentation.ok, true);
  assert.match(instrumentation.detail, /PASS/);

  const diffCoverageCall = calls.find((c) => c.args.some((a) => a.includes("diff-coverage.mjs")));
  assert.ok(diffCoverageCall, "diff-coverage.mjs must run once instrumentation is proven for every changed source file");
  assert.equal(result.ok, true, "a fully instrumented, clean-tree, non-empty diff with a passing diff-coverage.mjs must read as an overall pass");
});

test("runPreflightCoverage: the suite run itself failing (e.g. a real test failure) is reported as its own FAIL and short-circuits — instrumentation is never asserted over a failed run's lcov", () => {
  const { spawn, calls } = recordingSpawn({
    [`diff --name-only ${PINNED_RANGE}`]: { status: 0, stdout: "src/lib/example.ts\n" },
    "status --porcelain": { status: 0, stdout: "" },
    // W1-T3299: the coverage suite no longer routes through test-with-retry.mjs. CI's own
    // coverage-shard job says so outright — "`scripts/test-with-retry.mjs` is GONE from this
    // invocation and STAYS in the `ci` job" — and this local run exists to MIRROR that job, so
    // keying the stub on the retry wrapper pinned a mechanism CI had already removed. The shard
    // invocation is what fails now; the short-circuit it must produce is unchanged.
    "test/coverage-shard-1.test.ts": { status: 1, stderr: "1 test failed" },
  });
  const result = runPreflightCoverage(REPO_ROOT, { coverageFreeBytes: () => Number.MAX_SAFE_INTEGER,  spawn, lcovText: SOME_LCOV });

  const testStep = result.steps.find((s) => s.name === "coverage-mode:test-with-coverage")!;
  assert.equal(testStep.ok, false);
  assert.equal(result.ok, false);
  assert.equal(result.steps.find((s) => s.name === "coverage-mode:instrumentation"), undefined, "instrumentation must never be asserted once the suite itself failed to run cleanly");

  const diffCoverageCalled = calls.some((c) => c.args.some((a) => a.includes("diff-coverage.mjs")));
  assert.equal(diffCoverageCalled, false);
});

test("runPreflightCoverage: the coverage runs retain source-map and test exclusions while every duration-balanced selector shard covers the complete manifest", () => {
  const { spawn, calls } = recordingSpawn({
    [`diff --name-only ${PINNED_RANGE}`]: { status: 0, stdout: "src/lib/example.ts\n" },
    "status --porcelain": { status: 0, stdout: "" },
  });
  runPreflightCoverage(REPO_ROOT, { coverageFreeBytes: () => Number.MAX_SAFE_INTEGER,  spawn, lcovText: SOME_LCOV });

  const coverageCalls = calls.filter((c) => c.args.includes("--experimental-test-coverage"));
  assert.equal(coverageCalls.length, CI_COVERAGE_SHARD_COUNT, "expected one coverage invocation for each CI shard");
  for (const coverageCall of coverageCalls) {
    assert.ok(coverageCall.args.includes("--enable-source-maps"), "source maps must be enabled");
    assert.ok(coverageCall.args.includes("--test-coverage-exclude=test/**"), "test/** must stay excluded from the ratio");
    assert.equal(coverageCall.args.includes("test/**/*.test.ts"), false, "coverage must execute the duration-balanced manifest selection, not a glob mixed with a shard option");
  }
  const selectorShards = calls
    .filter((c) => c.args.some((arg) => arg.endsWith("scripts/test-tier-manifest.mjs")) && c.args.includes("--select-all"))
    .map((c) => c.args[c.args.indexOf("--shard") + 1])
    .sort();
  assert.deepEqual(selectorShards, Array.from({ length: CI_COVERAGE_SHARD_COUNT }, (_, i) => `${i + 1}/${CI_COVERAGE_SHARD_COUNT}`).sort(), "all selectors must partition the complete manifest");
});

test(
  "runPreflightCoverage: the lcov this run was supposed to produce being UNREADABLE is a toolchain " +
    "FAIL, not a silent pass — the real readFileSync arm every other test in this file injects past",
  () => {
    // Every other test here supplies `deps.lcovText`, so the production read — `readFileSync` on
    // the lcov the coverage step just wrote — never executes, and neither does its catch arm.
    // That is exactly why diff-coverage reported those lines as added-and-uncovered. This test
    // omits `lcovText` so the REAL read runs, against a repoRoot that carries no
    // `coverage/lcov.info` at all, so it throws and the catch arm is the thing under test.
    // This is a second fake repository. Anchor it outside the parent gate's nested TMPDIR so
    // this fixture reaches the unreadable-lcov arm, not the unrelated scratch path-length guard.
    const emptyRoot = mkdtempSync(join("/tmp", "rmd-no-lcov-"));
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = "/tmp";
    try {
      const { spawn, calls } = recordingSpawn({
        [`diff --name-only ${PINNED_RANGE}`]: { status: 0, stdout: "src/lib/example.ts\n" },
        "status --porcelain": { status: 0, stdout: "" },
      });
      const result = runPreflightCoverage(emptyRoot, { coverageFreeBytes: () => Number.MAX_SAFE_INTEGER,  spawn });

      assert.equal(result.ok, false, "an unreadable lcov must never let the overall run read as a pass");
      const instrumentation = result.steps.find((s) => s.name === "coverage-mode:instrumentation");
      assert.ok(instrumentation, "the failure is reported under the instrumentation step, not swallowed");
      assert.equal(instrumentation.ok, false);
      assert.match(
        instrumentation.detail,
        /toolchain unavailable/,
        `an unreadable lcov is reported as a toolchain failure (got: ${instrumentation.detail})`,
      );
      // DISCRIMINATOR: this is NOT the UNPROVEN arm above it — that one names uninstrumented
      // files off an lcov it successfully read. Here there is no lcov to read at all.
      assert.doesNotMatch(
        instrumentation.detail,
        /UNPROVEN/,
        "an unreadable lcov must not be mistaken for a readable one that merely lacks a record",
      );
      const diffCoverageCalled = calls.some((c) => c.args.some((a) => a.includes("diff-coverage.mjs")));
      assert.equal(diffCoverageCalled, false, "diff-coverage.mjs is never asked for a verdict over an lcov that could not be read");
    } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
      rmSync(emptyRoot, { recursive: true, force: true });
    }
  },
);

// ── acceptance 4: --fast still shells no test suite now that --coverage exists beside it ────

test("FAST_GATE_STEPS: unaffected by --coverage's existence — still exactly the twelve deterministic npm-script gates plus W1-T6435's census-precheck runner, including W1-T2734's source-size signal, the comment-load ratchet, W1-T3702's diff-scoped lint-plan and the plan-shaped self-path-proof ratchet, plus the seven census entries (four from W1-T2478, W1-T2695's authority-census, W1-T2898's ledger-literal-census, and W1-T4422's no-draft-pr-census)", () => {
  const scripts = FAST_GATE_STEPS.map((s) => s.script).sort();
  assert.deepEqual(scripts, [
    "api-client:check",
    "census-precheck",
    "census:authority",
    "census:bound-kind",
    "census:catch-erasure",
    "census:enforcement-data-carveout",
      "census:ledger-literal",
    "census:negative-reachability",
    "census:no-draft-pr",
    "census:no-shallowing",
    "census:self-path-proof",
    "claims",
    "cli-reference:check",
    "comment-load-signal",
    "depcruise",
    "jscpd",
    "learnings-budget-ratchet",
    "lint-plan:fast",
    "no-hand-rolled-fetch:check",
    "prompt-surface-gate",
    "rule-checks:population",
    "source-size-signal",
    "worker-branch-shape:check",
  ]);
  for (const step of FAST_GATE_STEPS) {
    assert.doesNotMatch(step.script, /^test/, "no FAST_GATE_STEPS entry may be a test-suite-shaped script");
    assert.doesNotMatch(step.job, /coverage/, "no FAST_GATE_STEPS entry may be the new coverage job — --fast and --coverage stay disjoint modes");
  }
});

test("runPreflightFast: never invokes node --test, npm run test:ci, or scripts/diff-coverage.mjs/test-with-retry.mjs — no path to the coverage mode's cost exists in --fast", () => {
  const { spawn, calls } = recordingSpawn();
  const packageJsonText = JSON.stringify({ scripts: Object.fromEntries(FAST_GATE_STEPS.map((s) => [s.script, "echo stub"])) });
  runPreflightFast(REPO_ROOT, { spawn, packageJsonText });

  for (const call of calls) {
    const key = [call.file, ...call.args].join(" ");
    assert.doesNotMatch(key, /test:ci/, `runPreflightFast must never shell test:ci, saw: ${key}`);
    assert.doesNotMatch(key, /\bnode\b.*--test\b/, `runPreflightFast must never spawn node --test directly, saw: ${key}`);
    assert.doesNotMatch(key, /test-with-retry\.mjs/, `runPreflightFast must never spawn the coverage mode's suite runner, saw: ${key}`);
    assert.doesNotMatch(key, /diff-coverage\.mjs/, `runPreflightFast must never spawn diff-coverage.mjs, saw: ${key}`);
  }
});

test("preflightCommand: --coverage ADDS the coverage-mode steps after the three hand-route steps and folds a refusal into the exit code", async () => {
  const spawn: PreflightSpawn = (file, args) => {
    const key = [file, ...args].join(" ");
    if (key.includes("commitlint")) return { status: 0, stdout: "", stderr: "" };
    if (key.includes("tsc")) return { status: 0, stdout: "", stderr: "" };
    if (key.includes("git log")) return { status: 0, stdout: "\0feat(x): fine\n", stderr: "" };
    if (key.includes("fetch origin main")) return { status: 0, stdout: "", stderr: "" };
    if (key.includes("rev-parse origin/main")) return { status: 0, stdout: `${PINNED_BASE_SHA}\n`, stderr: "" };
    if (key.includes(`diff --name-only ${PINNED_RANGE}`)) return { status: 0, stdout: "", stderr: "" }; // empty diff -> refused
    return { status: 0, stdout: "", stderr: "" };
  };
  const originalLog = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(args.join(" "));
  };
  let code: number;
  try {
    code = await preflightCommand(["--coverage"], { spawn, coverageFreeBytes: () => Number.MAX_SAFE_INTEGER, coverageLockDiscriminator: randomUUID() });
  } finally {
    console.log = originalLog;
  }
  assert.equal(code, 1, "an empty-diff refusal under --coverage must fail the overall command even when the three hand-route steps are clean");
  assert.ok(lines.some((l) => l.includes("typecheck: PASS")), "the hand-route steps still print");
  assert.ok(lines.some((l) => l.includes("coverage-mode:diff-scope") && l.includes("REFUSED")), "the coverage-mode steps print too, under --coverage");
  assert.equal(lines.some((l) => l.startsWith("ci-parity:")), false, "no --ci-parity step output when only --coverage was passed");
});

test("preflightCommand: WITHOUT --coverage, no coverage-mode step runs or prints — the shipped hand route (and --ci-parity/--fast) is untouched", async () => {
  // The judged census children (W1-T8379) pass only on a tally: this fake stands for finished runs.
  const spawn: PreflightSpawn = (_file, args, opts) => ({ ...finishJudgedRun(args, opts), stdout: "\0feat(x): fine\n", stderr: "" });
  const originalLog = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(args.join(" "));
  };
  let code: number;
  try {
    code = await preflightCommand([], { spawn });
  } finally {
    console.log = originalLog;
  }
  assert.equal(code, 0);
  assert.equal(lines.some((l) => l.includes("coverage-mode")), false, "no coverage-mode output at all without the flag");
  assert.deepEqual(
    lines.filter((l) => /^(commitlint|typecheck|emitter-checks):/.test(l)).length,
    3,
    "exactly the three shipped hand-route steps",
  );
});

test("preflightCommand: --coverage is a recognised flag — passing it never trips the unknown-argument refusal", async () => {
  const spawn: PreflightSpawn = () => ({ status: 0, stdout: "\0feat(x): fine\n", stderr: "" });
  const originalError = console.error;
  const errLines: string[] = [];
  console.error = (...args: unknown[]) => {
    errLines.push(args.join(" "));
  };
  let code: number;
  try {
    code = await preflightCommand(["--coverage"], { spawn, coverageFreeBytes: () => Number.MAX_SAFE_INTEGER, coverageLockDiscriminator: randomUUID() });
  } finally {
    console.error = originalError;
  }
  assert.notEqual(code, 2, "an unknown-argument refusal exits 2 — --coverage must never trip it");
  assert.equal(errLines.some((l) => l.includes("unexpected argument")), false);
});
