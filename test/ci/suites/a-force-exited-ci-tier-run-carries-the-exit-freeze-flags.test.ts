/**
 * test/ci/suites/a-force-exited-ci-tier-run-carries-the-exit-freeze-flags.test.ts — W1-T17702.
 *
 * ci-shard and test-slow-shard end each test file through `--test-force-exit`. On 2026-12-21 (main run
 * 50809123244, ci-shard 3/8) a file child printed the results of all 21 of its tests and then never exited,
 * and the shard waited for its 35-minute cancel. Node's process.exit can deadlock against a concurrent compile
 * job (nodejs/node#64274). The coverage shards (W1-T12415) and local runs (W1-T17264) already carry
 * NODE_EXIT_DEADLOCK_WORKAROUND_ARGS for it; both CI tiers force-exited without them.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error — plain .mjs, no declaration file.
import * as tier from "#scripts/test-tier-manifest.mjs";

const FLAGS = tier.NODE_EXIT_DEADLOCK_WORKAROUND_ARGS as readonly string[];
const REPORT_ENV = "RMD_EXIT_FREEZE_EXEC_ARGV_REPORT";
type Spawn = (cmd: string, args: string[], options?: SpawnSyncOptions) => { status: number | null };
const main = tier.main as (argv: string[], opts: { spawn: Spawn; env: NodeJS.ProcessEnv; log: (line: string) => void }) => number;

/** A tree with one probe file per tier; each probe appends its own process.execArgv where REPORT_ENV names. */
function tierFixture(t: TestContext): string {
  const { dir } = ownedFixtureDir(t, "ci-tier-exit-freeze");
  mkdirSync(join(dir, "test", "setup"), { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(dir, "test/setup/tmp-hygiene.ts"), "export {};\n");
  for (const name of ["fast", "slow"]) {
    writeFileSync(join(dir, `test/${name}.test.ts`), [
      "import { writeFileSync } from 'node:fs';",
      "import { test } from 'node:test';",
      `test('reports its execArgv', () => writeFileSync(process.env.${REPORT_ENV} ?? '', JSON.stringify(process.execArgv)));`,
      "",
    ].join("\n"));
  }
  writeFileSync(join(dir, "scripts/test-tier-manifest.json"),
    JSON.stringify({ version: 1, thresholdMs: 5000, files: { "test/fast.test.ts": 10, "test/slow.test.ts": 9000 } }));
  return dir;
}

/** Runs one tier for real and returns the runner's argv and the test-file child's own execArgv. */
function runTier(dir: string, name: "fast" | "slow"): { runner: string[]; child: string[] } {
  const report = join(dir, `${name}.json`);
  const runs: string[][] = [];
  const lines: string[] = [];
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: "", [REPORT_ENV]: report };
  delete env.NODE_TEST_CONTEXT;
  delete env.RMD_TEST_DURATION_OUTPUT;
  delete env.GITHUB_ACTIONS;
  const status = main(["--root", dir, "--run", name], {
    env,
    log: (line) => lines.push(line),
    spawn: (cmd, args, options) => {
      runs.push(args);
      const run = spawnSync(cmd, args, { ...options, cwd: dir, stdio: "pipe", encoding: "utf8", env: { ...options?.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: "", [REPORT_ENV]: report } });
      lines.push(String(run.stdout), String(run.stderr));
      return run;
    },
  });
  assert.equal(status, 0, lines.join("\n"));
  assert.equal(runs.length, 1, "one runner spawned");
  return { runner: runs[0]!, child: JSON.parse(readFileSync(report, "utf8")) as string[] };
}

/** Both the runner and the test-file child carry each flag exactly once. */
function assertFlagsOnce(t: TestContext, name: "fast" | "slow"): void {
  assert.deepEqual([...FLAGS], ["--no-concurrent-sparkplug", "--no-concurrent-recompilation"], "the coverage shards' own flags");
  const { runner, child } = runTier(tierFixture(t), name);
  assert.ok(runner.includes("--test-force-exit"), "the run force-exits, which is what can freeze");
  for (const flag of FLAGS) {
    assert.equal(runner.filter((arg) => arg === flag).length, 1, `the runner carries ${flag} once: ${runner.join(" ")}`);
    assert.equal(child.filter((arg) => arg === flag).length, 1, `the file child carries ${flag} once: ${child.join(" ")}`);
  }
}

// Each title is a literal: the reviewer finds a proof's file by its title, and runs the whole suite when a template built it.
test("W1-T17702 criterion 1: a fast-tier run and its test file's own child carry both exit-freeze flags once", (t) => {
  assertFlagsOnce(t, "fast");
});

test("W1-T17702 criterion 2: a slow-tier run and its test file's own child carry both exit-freeze flags once", (t) => {
  assertFlagsOnce(t, "slow");
});
