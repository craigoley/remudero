/**
 * test/ci/a-force-exited-local-run-carries-the-exit-freeze-flags.test.ts — W1-T17264.
 *
 * CI's coverage runs exit through `--test-force-exit` with NODE_EXIT_DEADLOCK_WORKAROUND_ARGS, so that
 * process.exit cannot deadlock against a concurrent compile job (nodejs/node#64274). The author preflight
 * and a Node review proof also force-exit, through boundedNodeTestArgs in src/lib/test-run-timeout.ts, and
 * carried neither flag. Each flag is a V8 option the runner hands on to every test file's own child.
 *
 * INVARIANT bounded-argv-otherwise-unchanged: only the two flags are added.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { execWhitelistedProof, parseWhitelistedProof, type ProofSpawner } from "#src/lib/review.js";
import { authorTestRunnerArgs, boundedNodeTestArgs, proofTestRunnerArgs } from "#src/lib/test-run-timeout.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error — plain .mjs, no declaration file.
import * as tier from "#scripts/test-tier-manifest.mjs";

const FLAGS = tier.NODE_EXIT_DEADLOCK_WORKAROUND_ARGS as readonly string[];
const PROBE = "test/probe.test.mjs";
const REPORT_ENV = "RMD_W1_T17264_EXEC_ARGV_REPORT";

/** A checkout holding one test file that writes its own process.execArgv where REPORT_ENV names. */
function probeCheckout(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "exit-freeze-flags");
  mkdirSync(join(dir, "test/setup"), { recursive: true });
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(dir, "test/setup/tmp-hygiene.ts"), "export {};\n");
  writeFileSync(join(dir, PROBE), [
    "import { writeFileSync } from 'node:fs';",
    "import { test } from 'node:test';",
    `test('reports its execArgv', () => writeFileSync(process.env.${REPORT_ENV}, JSON.stringify(process.execArgv)));`,
  ].join("\n") + "\n");
  return dir;
}

/** Runs `args` as node's argv in `cwd`, as a fresh top-level runner, and returns the probe child's execArgv. */
function childExecArgv(args: readonly string[], cwd: string): { stdout: string; execArgv: string[] } {
  const report = join(cwd, "exec-argv.json");
  const stdout = execFileSync(process.execPath, [...args], {
    cwd, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: "", [REPORT_ENV]: report },
  });
  return { stdout, execArgv: JSON.parse(readFileSync(report, "utf8")) as string[] };
}

function assertFlagsOnce(argv: readonly string[], where: string): void {
  for (const flag of FLAGS) assert.equal(argv.filter((arg) => arg === flag).length, 1, `${where} carries ${flag} once: ${argv.join(" ")}`);
}

test("W1-T17264 criterion 1: the author preflight's and a Node review proof's argv carry both exit-freeze flags once, and the test file's own child reports both in its execArgv", (t) => {
  assert.deepEqual(FLAGS, ["--no-concurrent-sparkplug", "--no-concurrent-recompilation"], "the coverage runs' own flags");
  const dir = probeCheckout(t);

  // The author preflight's shape (scripts/preflight-author.mjs runs its suites through authorTestRunnerArgs).
  const author = authorTestRunnerArgs(["--test", "--test-reporter=tap", "--import", "tsx",
    "--import", "./test/setup/tmp-hygiene.ts", PROBE], [PROBE], {});
  assertFlagsOnce(author, "the author preflight's argv");
  const authorRun = childExecArgv(author, dir);
  assert.match(authorRun.stdout, /# pass 1/);
  assertFlagsOnce(authorRun.execArgv, "the author run's test-file child");

  // A review proof through the real proof executor, spawning node for real in the probe checkout.
  const seen: string[][] = [];
  let reviewExecArgv: string[] = [];
  const spawn: ProofSpawner = (_command, args, cwd) => {
    seen.push([...args]);
    const run = childExecArgv(args, cwd);
    reviewExecArgv = run.execArgv;
    return run.stdout;
  };
  assert.equal(execWhitelistedProof(parseWhitelistedProof(`unit test: ${PROBE}`)!, dir, 120_000, spawn), "pass");
  assert.equal(seen.length, 1, "the proof spawned node once");
  assertFlagsOnce(seen[0]!, "the review proof's argv");
  assertFlagsOnce(reviewExecArgv, "the review proof's test-file child");
  assert.deepEqual(proofTestRunnerArgs(seen[0]!, dir, [PROBE]), seen[0], "the proof's argv is already complete");
});

test("W1-T17264 criterion 2: the timeout, reporter pair, explicit timeout and test files are unchanged, a second pass adds nothing, and an argv without --test comes back as it came", () => {
  const manifest = { thresholdMs: 7_000, files: { "test/slow.test.ts": 20_000 } };
  const flagless = (argv: readonly string[]) => argv.filter((arg) => !FLAGS.includes(arg));

  // Split reporter pair, derived timeout, test file: only the flags differ from origin/main's shape.
  const split = boundedNodeTestArgs(["--test", "--test-reporter", "tap", "test/slow.test.ts"], ["test/slow.test.ts"], manifest);
  assert.deepEqual(split.slice(0, 3), ["--test", "--test-reporter", "tap"], "the reporter pair stays whole and first");
  assert.equal(split.at(-1), "test/slow.test.ts", "the test file stays last");
  assert.deepEqual(flagless(split).filter((arg) => arg.startsWith("--test-timeout")), ["--test-timeout=480000"]);
  assert.equal(split.length, flagless(split).length + FLAGS.length, "exactly the two flags are added");
  const forceExit = split.indexOf("--test-force-exit");
  assert.ok(forceExit > 0 && FLAGS.every((flag) => split.indexOf(flag) > forceExit && split.indexOf(flag) < split.length - 1),
    "the flags sit beside --test-force-exit, before the test file");

  // An explicit caller timeout is kept as written, and is the only one.
  const explicit = boundedNodeTestArgs(["--test", "--test-reporter=tap", "--test-timeout=1234", "test/slow.test.ts"],
    ["test/slow.test.ts"], manifest);
  assert.deepEqual(explicit.filter((arg) => arg.startsWith("--test-timeout")), ["--test-timeout=1234"]);
  assert.equal(explicit[1], "--test-reporter=tap");
  assertFlagsOnce(explicit, "an explicit-timeout argv");

  // A second pass, and an argv that already names one flag, add nothing twice.
  assert.deepEqual(boundedNodeTestArgs(split, ["test/slow.test.ts"], manifest), split);
  assert.deepEqual(authorTestRunnerArgs(split, ["test/slow.test.ts"], manifest), split);
  assertFlagsOnce(boundedNodeTestArgs(["--test", FLAGS[0]!, "test/slow.test.ts"], ["test/slow.test.ts"], manifest),
    "an argv that already carried one flag");

  // No --test: returned as it came, with no flag added.
  for (const argv of [["-e", "0"], ["grep", "pattern", "file"]]) {
    assert.deepEqual(boundedNodeTestArgs(argv, [], manifest), argv);
    assert.deepEqual(proofTestRunnerArgs(argv, REPO_ROOT, []), argv);
  }
});
