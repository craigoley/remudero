import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { testSlotProcessFacts } from "#src/lib/test-slot.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error Plain repository CLI exports are exercised through their real implementation.
import { runCoverageBatches } from "#scripts/coverage-batches.mjs";
// @ts-expect-error Plain repository CLI exports are exercised through their real implementation.
import { runInstrumentedTests } from "#scripts/diff-coverage-local.mjs";

// W1-T17156: tsx compiles with esbuild's keepNames, which opens every class with a static block that sets its name
// and maps that block to line 1. Node read the class's static code as one range from line 1 to the class and wrote
// "ran once" over the zero of every uncalled function above it, so diff coverage passed untested code in 121 files.

const SHAPES = [
  "export function neverCalled(n: number): number {", //   1
  "  const doubled = n * 2;", //                            2
  "  return doubled + 1;", //                               3
  "}", //                                                   4
  "export function called(): number {", //                  5
  "  return 1;", //                                         6
  "}", //                                                   7
  "export class Boom extends Error {", //                   8
  "  constructor(message: string) { super(message); }", //  9
  "}", //                                                  10
  "export class Own {", //                                 11
  "  static ready = false;", //                            12
  "  static {", //                                         13
  "    Own.ready = called() === 1;", //                    14
  "    if (!Own.ready) {", //                              15
  "      Own.ready = neverCalled(1) > 1;", //              16
  "    }", //                                              17
  "  }", //                                                18
  "}", //                                                  19
  "export class Last {}", //                               20
  "",
].join("\n");
const SUITE = [
  'import { test } from "node:test";',
  'import { Boom, Last, Own, called } from "#fixture/shapes.ts";',
  'test("shapes", () => { if (called() !== 1 || !Own.ready || new Boom("x").message !== "x" || !new Last()) throw new Error("shapes"); });',
  "",
].join("\n");

const FLAGS = (lcov: string) => ["--enable-source-maps", "--experimental-test-coverage", "--test-coverage-exclude=test/**",
  "--test-reporter=tap", "--test-reporter-destination=stderr", "--test-reporter=lcov", `--test-reporter-destination=${lcov}`,
  "--test", "--import", import.meta.resolve("tsx")];

function fixture(t: Parameters<typeof ownedFixtureDir>[0]): string {
  const repo = gitRepo({ scope: t, seedCommit: false });
  for (const folder of ["src", "test", "coverage/raw"]) mkdirSync(join(repo.dir, folder), { recursive: true });
  writeFileSync(join(repo.dir, ".gitignore"), "coverage\n");
  writeFileSync(join(repo.dir, ".nvmrc"), `${process.versions.node}\n`);
  writeFileSync(join(repo.dir, "package.json"), '{ "name": "fixture", "type": "module", "imports": { "#fixture/*": "./src/*" } }\n');
  writeFileSync(join(repo.dir, "src", "shapes.ts"), SHAPES);
  writeFileSync(join(repo.dir, "test", "shapes.test.ts"), SUITE);
  repo.git("add", ".");
  repo.git("commit", "-m", "test: coverage fixture");
  return repo.dir;
}

/** A coverage slot this process holds, so the batch runner starts without waiting for the host's real one. */
function leasedSlot(dir: string) {
  const path = join(dir, "slot-1.json");
  const start = testSlotProcessFacts(process.pid)!.start;
  writeFileSync(path, JSON.stringify({ pid: process.pid, processStart: start, ownerNonce: "fixture", concurrency: 1 }));
  return { outcome: "acquired", concurrency: 1,
    childEnvironment: { RMD_TEST_SLOT_PARENT: JSON.stringify({ path, pid: process.pid, start, nonce: "fixture", concurrency: 1 }) },
    refresh() {}, release() { rmSync(path, { force: true }); } };
}

/** The covered line numbers of src/shapes.ts in an lcov file. */
function covered(path: string): number[] {
  const record = readFileSync(path, "utf8").split("end_of_record").find((text) => text.includes("SF:src/shapes.ts\n"));
  assert.ok(record, `${path} reports src/shapes.ts`);
  return [...record.matchAll(/^DA:(\d+),(\d+)$/gm)].filter(([, , hits]) => Number(hits) > 0).map(([, line]) => Number(line));
}

const CALLED = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
const assertHonest = (lines: number[], where: string) => {
  assert.deepEqual([2, 3].filter((line) => lines.includes(line)), [], `${where}: the uncalled function above the classes is uncovered`);
  assert.deepEqual(CALLED.filter((line) => !lines.includes(line)), [], `${where}: every line the test ran is covered`);
};

/** One CI shard: the shipped wrapper, packing as ci.yml does, then the final merge over its pack and report. */
function ciMerge(dir: string): number[] {
  const shard = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/test-with-retry.mjs"), "--coverage-first-pass", "coverage/raw",
    process.execPath, ...FLAGS("coverage/lcov.info"), "test/shapes.test.ts"],
  { cwd: dir, encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined, GITHUB_STEP_SUMMARY: "", RMD_COVERAGE_PACKED: "coverage/packed" } });
  assert.equal(shard.status, 0, `${shard.stdout}\n${shard.stderr}`);
  return merged(dir, "coverage/final.info", "--line-lcov", "coverage/lcov.info", "coverage/packed");
}

/** The shipped merger's covered lines for src/shapes.ts. */
function merged(dir: string, output: string, ...args: string[]): number[] {
  const merge = spawnSync(process.execPath, ["--expose-internals", join(REPO_ROOT, "scripts/coverage-merge-ratchet.mjs"), "--output", output, ...args],
    { cwd: dir, encoding: "utf8" });
  assert.equal(merge.status, 0, merge.stderr);
  return covered(join(dir, output));
}

test("W1-T17156 criterion 1: a function above a class that no process called is reported uncovered", (t) => {
  const dir = fixture(t);
  assertHonest(ciMerge(dir), "the final merge");
  assertHonest(merged(dir, "coverage/unpacked.info", "--process-lines", "coverage/raw"), "a merge of raw reports");
  // Node's own report of the same suite shows the error. If this goes red, Node or esbuild has fixed it.
  const own = spawnSync(process.execPath, [...FLAGS("coverage/node.info"), "test/shapes.test.ts"],
    { cwd: dir, encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: join(dir, "coverage", "own") } });
  assert.equal(own.status, 0, own.stderr);
  assert.ok(covered(join(dir, "coverage/node.info")).includes(2), "control: Node's report calls the uncalled function covered");
});

test("W1-T17156 criterion 2: every line a process ran stays covered, and a static block written in the source keeps its own counts", (t) => {
  const lines = ciMerge(fixture(t));
  assert.deepEqual([12, 13, 14, 15].filter((line) => !lines.includes(line)), [], "the class's own static code ran");
  assert.ok(!lines.includes(16), "the branch of the static block that did not run is uncovered");
});

test("W1-T17156 criterion 3: local diff coverage, which the author preflight runs, follows the same rule, in one run and in batches", async (t) => {
  const dir = fixture(t);
  const lcov = join(dir, "coverage", "local.info");
  const env = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => { if (env !== undefined) process.env.NODE_TEST_CONTEXT = env; });
  const run = runInstrumentedTests([...FLAGS(lcov), "test/shapes.test.ts"], lcov, { cwd: dir }) as { status: number };
  assert.equal(run.status, 0);
  assertHonest(covered(lcov), "one local run");

  writeFileSync(join(dir, "coverage", "head.diff"), ["diff --git a/src/shapes.ts b/src/shapes.ts", "--- a/src/shapes.ts", "+++ b/src/shapes.ts",
    "@@ -1,0 +2,1 @@", "+  const doubled = n * 2;", ""].join("\n"));
  const gate = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/diff-coverage.mjs"), "--lcov", lcov, "--diff", join(dir, "coverage", "head.diff")],
    { cwd: dir, encoding: "utf8" });
  assert.notEqual(gate.status, 0, "an added line in the uncalled function blocks before the push");
  assert.match(`${gate.stdout}${gate.stderr}`, /src\/shapes\.ts:2\b/);

  const batchLcov = join(dir, "coverage", "batched.info");
  const { dir: leaseDir } = ownedFixtureDir(t, "class-coverage-lease");
  const slot = leasedSlot(leaseDir);
  const batched = await runCoverageBatches({ cwd: dir, flags: FLAGS("coverage/lcov.info"), files: ["test/shapes.test.ts"], batchSize: 1, lcov: batchLcov, base: "HEAD" },
    { acquire: async () => slot, log() {} }) as { status: number; receiptPath: string };
  assert.equal(batched.status, 0, readFileSync(batched.receiptPath, "utf8"));
  assertHonest(covered(batchLcov), "a batched local run");
});
