import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { PreflightSpawn } from "#src/lib/commit-message.js";
import { CI_COVERAGE_SHARD_COUNT, coverageGateLockDir, coverageScratchDir, coverageShardConcurrency, runCiParity, testWithCoverageLeaf } from "#src/lib/ci-parity.js";
import { unwrapLowPriority } from "#src/lib/test-slot.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { finishJudgedRun } from "#test/helpers/judged-pool-run.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PINNED_BASE_SHA = "0123456789abcdef0123456789abcdef01234567";

interface Call {
  file: string;
  args: string[];
  opts?: { cwd?: string; input?: string; stream?: boolean; env?: NodeJS.ProcessEnv };
}

function selectorShardNumber(args: readonly string[]): number | undefined {
  if (!args.some((arg) => arg.endsWith("scripts/test-tier-manifest.mjs")) || !args.includes("--select-all")) return undefined;
  const shard = args[args.indexOf("--shard") + 1];
  const match = shard?.match(new RegExp(`^(\\d+)/${CI_COVERAGE_SHARD_COUNT}$`));
  return match ? Number(match[1]) : undefined;
}

function shardNumber(args: readonly string[]): number | undefined {
  const selected = args.find((arg) => /^test\/coverage-shard-\d+\.test\.ts$/.test(arg));
  const match = selected?.match(/^test\/coverage-shard-(\d+)\.test\.ts$/);
  return match ? Number(match[1]) : undefined;
}

function coverageFixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}coverage-entry-parity-`));
  const workflowDirectory = join(root, ".github", "workflows");
  mkdirSync(workflowDirectory, { recursive: true });
  copyFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), join(workflowDirectory, "ci.yml"));
  return root;
}

function coverageSpawn(repoRoot: string, options: { emptySelectionShard?: number; missingArtifactShard?: number; missingSummaryShard?: number; missingCompactShard?: number; vanishingCompactShard?: number; cutShortShard?: number } = {}) {
  const calls: Call[] = [];
  const spawn: PreflightSpawn = (file, args, opts) => {
    calls.push({ file, args, opts });
    const selectorShard = selectorShardNumber(args);
    if (selectorShard !== undefined) {
      return { status: 0, stdout: selectorShard === options.emptySelectionShard ? "" : `test/coverage-shard-${selectorShard}.test.ts\n`, stderr: "" };
    }
    const shard = shardNumber(args);
    if (shard !== undefined) {
      const rawDir = opts?.env?.NODE_V8_COVERAGE;
      assert.ok(rawDir, "each shard must set NODE_V8_COVERAGE to its own raw directory");
      if (shard !== options.missingArtifactShard) {
        mkdirSync(rawDir, { recursive: true });
        writeFileSync(join(rawDir, `coverage-${shard}-0000000000000-0.json`), "{}\n");
      } else {
        rmSync(rawDir, { recursive: true, force: true });
      }
      const stdout = shard === options.missingSummaryShard ? "ok 1 - shard without totals\n" : "# tests 1\n# pass 1\n# fail 0\n";
      // A finished shard leaves the judge's tally (scripts/pure-test-pool.mjs); a cut-short one does not.
      if (shard !== options.cutShortShard) finishJudgedRun(args, opts);
      return { status: 0, stdout, stderr: "" };
    }
    if (args.some((a) => a.endsWith("coverage-merge-ratchet.mjs"))) {
      if (args.includes("--compact-output")) {
        const compactDir = args[args.indexOf("--compact-output") + 1]!;
        const shard = Number(compactDir.match(/shard-(\d+)/)?.[1]);
        if (shard !== options.missingCompactShard) {
          mkdirSync(compactDir, { recursive: true });
          writeFileSync(join(compactDir, `coverage-bundle-${shard}-0000000000000-0.json`), "{}\n");
        }
        if (shard === CI_COVERAGE_SHARD_COUNT && options.vanishingCompactShard !== undefined) {
          rmSync(join(dirname(dirname(compactDir)), `shard-${options.vanishingCompactShard}`, "compact"), { recursive: true, force: true });
        }
        return { status: 0, stdout: "coverage-merge-ratchet: rawBytes=10 compactBytes=5 peakBytes=15\n", stderr: "" };
      }
      const output = args[args.indexOf("--output") + 1]!;
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, "SF:src/lib/ci-parity.ts\nDA:1,1\nend_of_record\n");
      return { status: 0, stdout: "coverage-merge-ratchet: inputBytes=20 stagingBytes=10 peakBytes=30\n", stderr: "" };
    }
    if (file === "git" && args[0] === "rev-parse") return { status: 0, stdout: `${PINNED_BASE_SHA}\n`, stderr: "" };
    if (file === "git" && args[0] === "diff") return { status: 0, stdout: "diff --git a/src/lib/ci-parity.ts b/src/lib/ci-parity.ts\n+covered\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  return {
    calls,
    spawn,
    cleanup: () => {
      // ONLY this suite's own artifact tree. `coverage/lcov.info` is deliberately NOT removed:
      // when this test runs inside CI's coverage-shard job, that path is the file the shard's own
      // `--test-reporter-destination` is writing, and deleting it made the job fail its
      // `[ ! -s coverage/lcov.info ]` check with "no lcov produced" — a green suite and a red job,
      // with no failing test to point at. The merge here is stubbed and never creates that file,
      // so there was nothing to clean up in the first place.
      rmSync(coverageScratchDir(repoRoot), { recursive: true, force: true });
    },
  };
}

test("coverage entry runs CI's shard selectors, then merges the shard raw coverage into the lcov consumed by both gates", () => {
  const fixtureRoot = coverageFixtureRoot();
  const { calls, spawn, cleanup } = coverageSpawn(fixtureRoot);
  try {
    const result = runCiParity(fixtureRoot, { spawn, coverageFreeBytes: () => Number.MAX_SAFE_INTEGER });

    const selectorCalls = calls.filter((c) => selectorShardNumber(c.args) !== undefined);
    assert.deepEqual(
      selectorCalls.map((c) => c.args[c.args.indexOf("--shard") + 1]).sort(),
      Array.from({ length: CI_COVERAGE_SHARD_COUNT }, (_, i) => `${i + 1}/${CI_COVERAGE_SHARD_COUNT}`).sort(),
    );
    const shardCalls = calls.filter((c) => shardNumber(c.args) !== undefined);
    assert.deepEqual(shardCalls.map((c) => c.args.find((a) => a.startsWith("test/coverage-shard-"))).sort(),
      Array.from({ length: CI_COVERAGE_SHARD_COUNT }, (_, i) => `test/coverage-shard-${i + 1}.test.ts`).sort());
    for (const call of shardCalls) {
      assert.equal(unwrapLowPriority(call.file, call.args).file, process.execPath, "each coverage shard shells node (under nice), as ci.yml does");
      assert.equal(call.args.includes(join(REPO_ROOT, "scripts", "test-with-retry.mjs")), false, "coverage shards do not use ci's retry wrapper");
      assert.equal(call.args.some((arg) => arg.startsWith("--test-shard=")), false, "coverage shards receive duration-balanced file lists, not Node's opaque shard assignment");
      assert.ok(call.opts?.env?.NODE_V8_COVERAGE?.includes("raw-shards/shard-"), "each shard writes raw coverage to its own artifact directory");
    }

    const mergeIndex = calls.findIndex((c) => c.args.some((a) => a.endsWith("coverage-merge-ratchet.mjs")) && c.args.includes("--output"));
    assert.ok(mergeIndex >= 0, "the coverage entry must invoke the existing merge script");
    const merge = calls[mergeIndex]!;
    assert.equal(merge.args[0], "--expose-internals");
    assert.deepEqual(merge.args.slice(2, 4), ["--output", join(fixtureRoot, "coverage", "lcov.info")]);
    assert.deepEqual(
      merge.args.slice(4),
      Array.from({ length: CI_COVERAGE_SHARD_COUNT }, (_, index) => join(coverageScratchDir(fixtureRoot), "raw-shards", `shard-${index + 1}`, "compact")),
      "all eight compact shard directories must be merge inputs",
    );

    const ratchetIndex = calls.findIndex((c) => c.args.some((a) => a.endsWith("coverage-ratchet.mjs")));
    const diffIndex = calls.findIndex((c) => c.args.some((a) => a.endsWith("diff-coverage.mjs")));
    assert.ok(ratchetIndex > mergeIndex, "coverage-ratchet must consume the merged lcov, not a per-shard lcov");
    assert.ok(diffIndex > mergeIndex, "diff-coverage must consume the merged lcov, not a per-shard lcov");
    const coverage = result.steps.find((s) => s.name === "coverage-ratchet:test-with-coverage")!;
    assert.ok(coverage.ok);
    assert.match(coverage.detail, new RegExp(`${CI_COVERAGE_SHARD_COUNT} shard\\(s\\)`));
  } finally {
    cleanup();
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("nested parity cannot erase an outer run's raw coverage shards", () => {
  const fixtureRoot = coverageFixtureRoot();
  const scratch = coverageScratchDir(fixtureRoot);
  const outerRaw = join(scratch, "raw-shards", "shard-1", "raw");
  const sentinel = join(outerRaw, "coverage-outer-0000000000000-0.json");
  const priorTmp = process.env.TMPDIR;
  const { calls, spawn, cleanup } = coverageSpawn(fixtureRoot);
  mkdirSync(outerRaw, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  writeFileSync(sentinel, "{}\n");
  process.env.TMPDIR = scratch;
  try {
    const result = runCiParity(fixtureRoot, { spawn, coverageFreeBytes: () => Number.MAX_SAFE_INTEGER });
    assert.equal(result.steps.find((s) => s.name === "coverage-ratchet:test-with-coverage")?.ok, true);
    assert.equal(existsSync(sentinel), true, "a nested run must not clear already-produced outer coverage");
    for (const call of calls.filter((c) => shardNumber(c.args) !== undefined)) {
      assert.ok(call.opts?.env?.NODE_V8_COVERAGE?.startsWith(realpathSync(scratch)), "nested shards use owned scratch, not outer raw-shards");
    }
  } finally {
    if (priorTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = priorTmp;
    cleanup();
    rmSync(scratch, { recursive: true, force: true });
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("coverage entry refuses a partial shard artifact set before merge or coverage gates can report a number", () => {
  const fixtureRoot = coverageFixtureRoot();
  const { calls, spawn, cleanup } = coverageSpawn(fixtureRoot, { missingArtifactShard: 8 });
  try {
    const result = runCiParity(fixtureRoot, { spawn, coverageFreeBytes: () => Number.MAX_SAFE_INTEGER });
    const coverage = result.steps.find((s) => s.name === "coverage-ratchet:test-with-coverage")!;

    assert.equal(coverage.ok, false);
    assert.match(coverage.detail, /expected raw V8 coverage for shard 8/);
    assert.equal(calls.some((c) => c.args.includes("--output")), false);
    assert.equal(calls.some((c) => c.args.some((a) => a.endsWith("coverage-ratchet.mjs"))), false);
    assert.equal(calls.some((c) => c.args.some((a) => a.endsWith("diff-coverage.mjs"))), false);
  } finally {
    cleanup();
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("coverage entry refuses an empty duration-balanced selector before spawning an argument-less coverage run", () => {
  const fixtureRoot = coverageFixtureRoot();
  const { calls, spawn, cleanup } = coverageSpawn(fixtureRoot, { emptySelectionShard: 8 });
  try {
    const result = runCiParity(fixtureRoot, { spawn, coverageFreeBytes: () => Number.MAX_SAFE_INTEGER });
    const coverage = result.steps.find((s) => s.name === "coverage-ratchet:test-with-coverage")!;

    assert.equal(coverage.ok, false);
    assert.match(coverage.detail, new RegExp(`shard 8/${CI_COVERAGE_SHARD_COUNT} duration-balanced test selection returned no files`));
    assert.equal(calls.some((c) => shardNumber(c.args) === 8), false);
  } finally {
    cleanup();
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("coverage entry refuses a shard with no # tests summary as unverified", () => {
  const fixtureRoot = coverageFixtureRoot();
  const { calls, spawn, cleanup } = coverageSpawn(fixtureRoot, { missingSummaryShard: 8 });
  try {
    const result = runCiParity(fixtureRoot, { spawn, coverageFreeBytes: () => Number.MAX_SAFE_INTEGER });
    const coverage = result.steps.find((s) => s.name === "coverage-ratchet:test-with-coverage")!;

    assert.equal(coverage.ok, false);
    assert.match(coverage.detail, new RegExp(`shard 8/${CI_COVERAGE_SHARD_COUNT} produced no # tests summary`));
    assert.equal(calls.some((c) => c.args.includes("--output")), false);
  } finally {
    cleanup();
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("coverage entry refuses a shard whose file process exited 0 before its own summary", () => {
  const fixtureRoot = coverageFixtureRoot();
  // Shard 5 exits 0 and prints a whole `# tests` summary, as node does when a file's own child ends
  // part-way — but its file never reached its own summary, so the judge's tally never names it.
  const { calls, spawn, cleanup } = coverageSpawn(fixtureRoot, { cutShortShard: 5 });
  try {
    const result = runCiParity(fixtureRoot, { spawn, coverageFreeBytes: () => Number.MAX_SAFE_INTEGER });
    const coverage = result.steps.find((s) => s.name === "coverage-ratchet:test-with-coverage")!;

    assert.equal(coverage.ok, false);
    assert.match(coverage.detail, new RegExp(`COVERAGE SHARD 5/${CI_COVERAGE_SHARD_COUNT} RUN INCOMPLETE — its exit 0 is counted as FAILED`));
    assert.match(coverage.detail, /UNREPORTED FILE test\/coverage-shard-5\.test\.ts/);
    assert.equal(calls.some((c) => shardNumber(c.args) === 6), false, "no later shard runs");
    assert.equal(calls.some((c) => c.args.includes("--output")), false, "nothing is merged");
  } finally {
    cleanup();
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("coverage shard scheduling is CPU-bounded while the shard count stays CI's twenty-four (W1-T13270, W1-T17887)", () => {
  assert.equal(CI_COVERAGE_SHARD_COUNT, 24);
  assert.equal(coverageShardConcurrency(32), 24);
  assert.equal(coverageShardConcurrency(16), 16);
  assert.equal(coverageShardConcurrency(12), 12);
  assert.equal(coverageShardConcurrency(8), 8);
  assert.equal(coverageShardConcurrency(4), 4);
  assert.equal(coverageShardConcurrency(2), 2);
  assert.equal(coverageShardConcurrency(1), 1);
  assert.equal(coverageShardConcurrency(0), 1);
});

test("W1-T4951: low disk refuses before creating a coverage shard", () => {
  const root = coverageFixtureRoot();
  const { calls, spawn, cleanup } = coverageSpawn(root);
  try {
    const result = testWithCoverageLeaf(root, spawn, join(root, "coverage", "lcov.info"), () => 1);
    assert.equal(result.ok, false);
    assert.match(result.detail, /need \d+ before starting coverage shards/);
    assert.equal(calls.length, 0);
    assert.equal(existsSync(coverageScratchDir(root)), false);
  } finally {
    cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T4951: a second parity gate cannot reuse the active scratch", () => {
  const root = coverageFixtureRoot();
  const { calls, spawn, cleanup } = coverageSpawn(root);
  const lock = coverageGateLockDir(root);
  mkdirSync(lock);
  try {
    const result = testWithCoverageLeaf(root, spawn, join(root, "coverage", "lcov.info"), () => Number.MAX_SAFE_INTEGER);
    assert.equal(result.ok, false);
    assert.match(result.detail, /another local gate owns/);
    assert.equal(calls.length, 0);
    assert.equal(existsSync(lock), true);
  } finally {
    rmSync(lock, { recursive: true, force: true });
    cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a fake nested parity fixture keeps the outer coverage lock while using its own lock", () => {
  const root = mkdtempSync(join("/tmp", "rmd-coverage-lock-fixture-"));
  const { calls, spawn, cleanup } = coverageSpawn(root);
  const outerLock = coverageGateLockDir(root);
  const fixtureLock = coverageGateLockDir(root, "fixture");
  assert.notEqual(fixtureLock, outerLock);
  mkdirSync(outerLock);
  try {
    const result = testWithCoverageLeaf(root, spawn, join(root, "coverage", "lcov.info"), () => Number.MAX_SAFE_INTEGER, "fixture");
    assert.equal(result.ok, true, result.detail);
    assert.ok(calls.some((call) => call.args.includes("--experimental-test-coverage")));
    assert.equal(existsSync(outerLock), true, "nested cleanup must not remove the outer gate's lock");
    assert.equal(existsSync(fixtureLock), false, "the fixture releases only its own lock");
  } finally {
    rmSync(outerLock, { recursive: true, force: true });
    cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T4951: missing compact shard refuses the merged coverage gate", () => {
  const root = coverageFixtureRoot();
  const { calls, spawn, cleanup } = coverageSpawn(root, { missingCompactShard: 8 });
  try {
    const result = testWithCoverageLeaf(root, spawn, join(root, "coverage", "lcov.info"), () => Number.MAX_SAFE_INTEGER);
    assert.equal(result.ok, false);
    assert.match(result.detail, /expected compact V8 coverage for shard 8/);
    assert.equal(calls.some((call) => call.args.includes("--output")), false);
  } finally {
    cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T4951: a compact shard that disappears after compaction refuses the final merge", () => {
  const root = coverageFixtureRoot();
  const { calls, spawn, cleanup } = coverageSpawn(root, { vanishingCompactShard: 1 });
  try {
    const result = testWithCoverageLeaf(root, spawn, join(root, "coverage", "lcov.info"), () => Number.MAX_SAFE_INTEGER);
    assert.equal(result.ok, false);
    assert.match(result.detail, /expected compact V8 coverage for shard 1/);
    assert.equal(calls.some((call) => call.args.includes("--output")), false);
  } finally {
    cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T4951: coverage scratch is outside the checkout and socket-safe", () => {
  const root = coverageFixtureRoot();
  try {
    const scratch = coverageScratchDir(root);
    assert.equal(scratch.startsWith(`${root}/`), false);
    assert.ok(scratch.length <= 60, `socket-safe scratch path: ${scratch}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T4951: merger staging uses the reserved scratch volume", () => {
  const root = coverageFixtureRoot();
  const { calls, spawn, cleanup } = coverageSpawn(root);
  const measured: string[] = [];
  try {
    const result = testWithCoverageLeaf(root, spawn, join(root, "coverage", "lcov.info"), (path) => {
      measured.push(path);
      return 100 * 1024 ** 3;
    });
    assert.equal(result.ok, true);
    const merge = calls.find((call) => call.args.includes("--output"));
    assert.ok(merge);
    assert.equal(merge.opts?.env?.TMPDIR, coverageScratchDir(root));
    assert.equal(measured[0], dirname(coverageScratchDir(root)));
    assert.ok(merge.args.slice(4).every((path) => path.startsWith(coverageScratchDir(root))));
  } finally {
    cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});
