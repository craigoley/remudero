import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
// @ts-expect-error The executable pool runner has no TypeScript declaration.
import { POOL_ISOLATION_FLAG, prepareJudgedRun } from "#scripts/pure-test-pool.mjs";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const DIAGNOSTIC_PREFIX = "RMD-TEST-FILE-DIAGNOSTIC ";

type Diagnostic = {
  phase: string;
  sequence: number;
  activeResources?: Record<string, number>;
  children?: Array<{ pid: number; command: string }>;
};

function runFixture(t: TestContext, holdChild: boolean) {
  const { dir } = ownedFixtureDir(t, "tally-after-stream-end");
  const file = "fixture.test.mjs";
  writeFileSync(join(dir, file), `
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import { test } from "node:test";

test("fixture passes", () => {
  if (${holdChild}) {
    // Node also finalizes the pooled reporter on beforeExit.
    process.once("beforeExit", () => {
      const child = spawn("sleep", ["1"], { stdio: "ignore" });
      writeSync(2, "held-child=" + child.pid + "\\n");
    });
  }
});
`);
  // Keep the real timer and its ref/unref semantics. Speed up only the lingering run.
  const timerProbe = `
import { writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers";

const schedule = timers.setTimeout;
timers.setTimeout = (callback, delay, ...args) => {
  if (delay === 60_000) {
    writeSync(2, "observation-delay=" + delay + "\\n");
    if (${holdChild}) delay = 25;
  }
  return schedule(callback, delay, ...args);
};
syncBuiltinESMExports();
`;
  const judged = prepareJudgedRun({ files: [file], root: dir, makeDir: () => dir });
  const env: NodeJS.ProcessEnv = { ...process.env, ...judged.env, NODE_V8_COVERAGE: undefined };
  delete env.NODE_TEST_CONTEXT;
  const preload = `data:text/javascript,${encodeURIComponent(timerProbe)}`;
  const result = spawnSync(process.execPath, ["--import", preload, "--test", POOL_ISOLATION_FLAG,
    ...judged.args, file], { cwd: dir, env, encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });

  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(judged.read().tallyText).summary.passed, 1);
  const lines = result.stderr.split("\n");
  const rows = lines.filter(line => line.startsWith(DIAGNOSTIC_PREFIX))
    .map((line): Diagnostic => JSON.parse(line.slice(DIAGNOSTIC_PREFIX.length)));
  const streamEnd = rows.find(row => row.phase === "stream-ended");
  assert.ok(streamEnd, result.stderr);
  return { lines, streamEnd, alive: rows.filter(row => row.phase === "alive-after-stream-end") };
}

test("W1-T14112 criterion 1: a run alive after stream end reports its held child once", {
  skip: process.platform !== "linux",
}, t => {
  const { lines, streamEnd, alive } = runFixture(t, true);
  const held = lines.find(line => line.startsWith("held-child="));
  assert.ok(held);
  const pid = Number(held.slice("held-child=".length));
  assert.equal(alive.length, 1, lines.join("\n"));
  assert.equal(alive[0].sequence, streamEnd.sequence + 1);
  assert.equal(alive[0].activeResources?.ProcessWrap, 1);
  assert.deepEqual(alive[0].children, [{ pid, command: "sleep" }]);
});

test("W1-T14112 criterion 2: a normal run exits before the armed observation can fire", t => {
  const { lines, alive } = runFixture(t, false);
  assert.deepEqual(lines.filter(line => line.startsWith("observation-delay=")), ["observation-delay=60000"]);
  assert.deepEqual(alive, []);
});
