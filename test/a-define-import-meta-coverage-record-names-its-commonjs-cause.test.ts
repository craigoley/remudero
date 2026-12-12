import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// @ts-expect-error The production coverage merger is an executable .mjs module outside tsconfig.
import { mergeShardLineHits } from "#scripts/coverage-merge-ratchet.mjs";
import { makeTempDir } from "#src/lib/tmp.js";

/**
 * `SF:src/lib/<define:import.meta>` IS A COMMONJS COMPILE OF THE REAL src GRAPH, AND ITS REFUSAL SAYS SO.
 *
 * #11757 (W1-T9300) went red in coverage-ratchet on a diff that could not have caused it: coverage shard 3's
 * lcov carried `SF:src/lib/<define:import.meta>` with `DA:1,1`, a record the raw range merge never has, and
 * the shard-union step refused with nothing but that key. The record came from
 * test/the-pre-push-gate-runs-the-branch-s-own-checks-in-the-proof-sandbox.test.ts, whose harness wrote a
 * `.ts` wrapper of the real src/lib/git-push.ts into a tmp dir with no package.json.
 *
 * FIXTURES ONLY: every file this suite writes is under its own temp dir.
 */

const REPO = fileURLToPath(new URL("..", import.meta.url));

/** The `source-map-cache` sources of every report a `node --import tsx` run of `probe.ts` in `dir` wrote. */
function probeSources(dir: string): string[] {
  const coverage = join(dir, "coverage");
  writeFileSync(join(dir, "probe.ts"),
    `import { withFleetCashAllowanceLock } from ${JSON.stringify(join(REPO, "src", "lib", "cash-allowance-lock.ts"))};\n` +
    "console.log(typeof withFleetCashAllowanceLock);\n");
  // NODE_V8_COVERAGE is set ON PURPOSE: the record under test exists only in a coverage report.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const out = execFileSync(process.execPath, ["--enable-source-maps", "--import", "tsx", join(dir, "probe.ts")],
    { cwd: REPO, env: { ...env, NODE_V8_COVERAGE: coverage }, encoding: "utf8", timeout: 60_000 });
  assert.equal(out.trim(), "function", "the probe really imported the src module");
  const sources: string[] = [];
  for (const name of readdirSync(coverage)) {
    const report = JSON.parse(readFileSync(join(coverage, name), "utf8")) as
      { "source-map-cache"?: Record<string, { data?: { sources?: string[] } }> };
    for (const [url, entry] of Object.entries(report["source-map-cache"] ?? {})) {
      if (url.includes("cash-allowance-lock")) sources.push(...(entry.data?.sources ?? []));
    }
  }
  assert.ok(sources.length > 0, "the report mapped the imported src module, or this comparison saw nothing");
  return sources;
}

test("a .ts module outside an ESM package scope compiles the real src graph as CommonJS and plants <define:import.meta>; {\"type\":\"module\"} removes it", () => {
  const cjs = makeTempDir("define-meta-cjs");
  const esm = makeTempDir("define-meta-esm");
  try {
    writeFileSync(join(esm, "package.json"), JSON.stringify({ type: "module" }));
    assert.ok(probeSources(cjs).some((source) => source.endsWith("src/lib/%3Cdefine:import.meta%3E")),
      "a CommonJS-scope importer must produce the synthetic source, or the fix below proves nothing");
    assert.deepEqual(probeSources(esm).filter((source) => source.includes("define:")), [],
      "the same importer in an ESM scope must not");
  } finally {
    rmSync(cjs, { recursive: true, force: true });
    rmSync(esm, { recursive: true, force: true });
  }
});

test("the shard-union refusal of a <define:import.meta> record names its shard, its functions and the W1-T421 CommonJS cause", () => {
  const summary = {
    workingDirectory: "/repo",
    files: [{ path: "/repo/src/lib/review.ts", lines: [{ line: 1, count: 1 }], coveredLineCount: 1, totalLineCount: 1, coveredLinePercent: 100 }],
    totals: { coveredLineCount: 1, totalLineCount: 1, coveredLinePercent: 100 },
  };
  const clean = "SF:src/lib/review.ts\nDA:1,1\nend_of_record\n";
  // Shard 3's record from #11757's run 38637609131, verbatim but for its branch lines.
  const define = "SF:src/lib/<define:import.meta>\nFN:1,suiteRootFor\nFN:1,anonymous_1\nFNDA:7,suiteRootFor\n" +
    "FNDA:7,anonymous_1\nFNF:2\nFNH:2\nDA:1,1\nLH:1\nLF:1\nend_of_record\n";
  assert.throws(() => mergeShardLineHits(summary, [clean, clean, `${clean}${define}`]), (error: Error) => {
    assert.match(error.message, /positive line hits missing from the raw range merge: src\/lib\/<define:import\.meta>/);
    assert.match(error.message, /coverage shard 3; its functions: suiteRootFor, anonymous_1/);
    assert.match(error.message, /COMMONJS/);
    assert.match(error.message, /W1-T421/);
    assert.match(error.message, /"type":"module"/);
    return true;
  });
  // A real missing source keeps the plain refusal, now with its shard, and no W1-T421 diagnosis it does not earn.
  assert.throws(() => mergeShardLineHits(summary, [clean, "SF:src/missing.mjs\nDA:1,1\nend_of_record\n"]), (error: Error) => {
    assert.match(error.message, /missing from the raw range merge: src\/missing\.mjs \(coverage shard 2\)$/);
    return true;
  });
});

/**
 * W1-T16378: the refusal also names the suite whose process planted the record. Only the shard that ran that process can say,
 * so each case runs the shipped CLI both ways: `--premap-output` on a raw directory (the shard), then the aggregator on
 * the premapped directory plus a shard LCOV carrying the record (the merge).
 */
const SUITE = "test/the-pre-push-gate-runs-the-branch-s-own-checks-in-the-proof-sandbox.test.ts";

function rawReport(scripts: string[], defineSource: boolean): string {
  const fn = (url: string) => ({
    scriptId: "1", url,
    functions: [{ functionName: "f", isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: 40, count: 1 }] }],
  });
  return JSON.stringify({
    result: scripts.map(fn),
    "source-map-cache": defineSource
      ? { "file:///elsewhere/gen.ts": { data: { sources: ["file:///repo/src/lib/%3Cdefine:import.meta%3E"] } } }
      : {},
  });
}

/** Run the merge CLI over one shard whose single raw report lists `scripts`; returns its refusal message. */
function refusal(scripts: string[], defineSource = true): string {
  const root = makeTempDir("define-planter");
  try {
    const raw = join(root, "raw");
    mkdirSync(raw);
    writeFileSync(join(raw, "coverage-1-1700000000000-0.json"), rawReport(scripts, defineSource));
    const run = (...args: string[]) => spawnSync(process.execPath, ["--expose-internals", join(REPO, "scripts", "coverage-merge-ratchet.mjs"), ...args],
      { cwd: REPO, encoding: "utf8" });
    const premapped = join(root, "premapped");
    const premap = run("--premap-output", premapped, raw);
    assert.equal(premap.status, 0, premap.stderr);
    const lcov = join(root, "lcov.info");
    writeFileSync(lcov, "SF:src/lib/<define:import.meta>\nFN:1,suiteRootFor\nFNDA:1,suiteRootFor\nDA:1,1\nend_of_record\n");
    const merge = run("--output", join(root, "out.lcov"), "--line-lcov", lcov, premapped);
    assert.equal(merge.status, 1, "the merge still refuses");
    return merge.stderr;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const own = (path: string) => pathToFileURL(join(REPO, path)).href;

test("W1-T16378 criterion 1: a refusal of a <define:import.meta> record names the suite whose report planted it", () => {
  const message = refusal([own(SUITE), own("src/lib/tmp.ts")]);
  assert.match(message, /missing from the raw range merge: src\/lib\/<define:import\.meta> \(coverage shard 1; its functions: suiteRootFor; planted by test\/the-pre-push-gate-runs-the-branch-s-own-checks-in-the-proof-sandbox\.test\.ts\)/);
  assert.match(message, /W1-T421/, "the CommonJS diagnosis is kept");
});

test("W1-T16378 criterion 2: a define record planted by a report that names no suite says so and still refuses", () => {
  const message = refusal([own("src/lib/tmp.ts")]);
  assert.match(message, /\(coverage shard 1; its functions: suiteRootFor; planted by an unidentified child process\)/);
  assert.match(message, /W1-T421/);
});

test("W1-T16378 criterion 3: invariant same-verdicts, a shard that planted no define source still refuses with no planter text and a real source still passes", () => {
  const unplanted = refusal([own(SUITE), own("src/lib/tmp.ts")], false);
  assert.doesNotMatch(unplanted, /planted by/);
  assert.match(unplanted, /W1-T421/);
  const summary = {
    workingDirectory: "/repo",
    files: [{ path: "/repo/src/lib/review.ts", lines: [{ line: 1, count: 1 }], coveredLineCount: 1, totalLineCount: 1, coveredLinePercent: 100 }],
    totals: { coveredLineCount: 1, totalLineCount: 1, coveredLinePercent: 100 },
  };
  const clean = "SF:src/lib/review.ts\nDA:1,1\nend_of_record\n";
  const define = "SF:src/lib/<define:import.meta>\nFN:1,f\nDA:1,1\nend_of_record\n";
  assert.throws(() => mergeShardLineHits(summary, [clean, define], [new Set(), new Set([SUITE])]), /planted by test\//);
  assert.throws(() => mergeShardLineHits(summary, [clean, define]), /\(coverage shard 2; its functions: f\)\. This is not a source file/);
  assert.deepEqual(mergeShardLineHits(summary, [clean, clean], [new Set([SUITE]), new Set()]), { shardCount: 2, rescuedLines: 0, rescuedHits: 0 });
});
