/**
 * A CI shard runs its pure test files in one shared process. When that run fails, the files are run again one
 * process each, to tell a test's own failure from a leak between files. That second run used to take every file:
 * on 2026-12-27 two failures in 1 of 476 files (#24748) repeated 2,977 tests and held the shard 6 more minutes.
 * These tests run the real tier runner over real fixture files.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
// @ts-ignore the executable .mjs module has no declaration file.
import { main } from "#scripts/test-tier-manifest.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import { judgeRun } from "#scripts/pure-test-pool.mjs";

const TEST = `import test from "node:test";\nimport assert from "node:assert/strict";\n`;
const PASSES = `${TEST}test("passes", () => assert.ok(true));\n`;
const FAILS = `${TEST}test("fails", () => assert.ok(false));\n`;
/** Fails on its first run and passes on its second, like the test that cost #24748's shard its minutes. */
const FAILS_ONCE = `${TEST}import { existsSync, writeFileSync } from "node:fs";
test("fails once", () => {
  const ran = existsSync("ran-once");
  writeFileSync("ran-once", "");
  assert.ok(ran);
});
`;
/** Its test passes; the error comes from a timer after the test has ended, and Node only prints a diagnostic. */
const STRAY = `${TEST}test("leaves a timer", () => { setTimeout(() => { throw new Error("late"); }, 20); });
test("waits for it", () => new Promise((resolve) => setTimeout(resolve, 200)));
`;

/** Runs a fast shard over `files`, and returns its status, its log and the files that each child was given. */
function runShard(t: TestContext, files: Record<string, string>): { status: number; log: string; runs: Array<{ pool: boolean; files: string[] }> } {
  const root = ownedFixtureDir(t, "pool-rerun").dir;
  const all = { ...files, "test/setup/tmp-hygiene.ts": "", "package.json": `{"type":"module","imports":{"#lib/*":"./lib/*"}}`, "scripts/test-tier-manifest.json": `{"thresholdMs":5000,"files":{}}` };
  for (const [path, body] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  const runs: Array<{ pool: boolean; files: string[] }> = [];
  const log: string[] = [];
  const spawn = (cmd: string, args: string[], opts: SpawnSyncOptions) => {
    runs.push({ pool: args.includes("--experimental-test-isolation=none"), files: args.filter((arg) => arg.endsWith(".test.ts")) });
    const env = { ...opts.env, NODE_V8_COVERAGE: "" };
    delete (env as NodeJS.ProcessEnv).NODE_TEST_CONTEXT; // set, it makes the nested runner run nothing
    return spawnSync(cmd, args.map((arg) => (arg === "tsx" ? import.meta.resolve("tsx") : arg)), { ...opts, env, stdio: "pipe" });
  };
  const status = main(["--root", root, "--run", "fast"], { spawn, env: { PATH: process.env.PATH }, log: (line: string) => log.push(line) });
  return { status, log: log.join("\n"), runs };
}

const SOUND = { "test/a.test.ts": PASSES, "test/b.test.ts": PASSES, "test/d.test.ts": PASSES };

test("a failed pool re-runs only the file that failed, and a flake there still passes the shard", (t) => {
  const { status, log, runs } = runShard(t, { ...SOUND, "test/c.test.ts": FAILS_ONCE });
  assert.equal(status, 0, log);
  assert.deepEqual(runs[0], { pool: true, files: ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts", "test/d.test.ts"] }, "the pool ran every file");
  assert.deepEqual(runs[1], { pool: false, files: ["test/c.test.ts"] }, log);
  assert.match(log, /the pool of 4 file\(s\) failed \(status 1\); re-running the 1 that failed isolated once: test\/c\.test\.ts/);
});

test("a failed pool re-runs only the file that failed, and a real failure there fails the shard", (t) => {
  const { status, log, runs } = runShard(t, { ...SOUND, "test/c.test.ts": FAILS });
  assert.notEqual(status, 0, log);
  assert.deepEqual(runs.map((run) => run.files.length), [4, 1], "one re-run, of the failed file");
  assert.match(log, /pure-test-pool: the pooled files also fail isolated/);
});

test("a failed pool re-runs every file when an error arrived after its test had ended", (t) => {
  const { status, log, runs } = runShard(t, { ...SOUND, "test/c.test.ts": FAILS_ONCE, "test/e.test.ts": STRAY });
  assert.equal(runs[1]!.files.length, 5, log);
  assert.notEqual(status, 0, "the file that threw late fails on its own");
});

test("a failed pool re-runs every file when a shared helper defines the failing test", (t) => {
  const { log, runs } = runShard(t, {
    ...SOUND,
    "lib/check.ts": `${TEST}export const check = (): void => { test("from a helper", () => assert.ok(false)); };\n`,
    "test/c.test.ts": `import { check } from "#lib/check.ts";\ncheck();\n`,
    "test/e.test.ts": FAILS,
  });
  assert.equal(runs[1]!.files.length, 5, log);
});

test("a judged run names its failed files only when it finished", () => {
  const files = ["test/a.test.ts", "test/b.test.ts"];
  const paths = files.map((file) => `/r/${file}`);
  const failedFiles = (tally: object): string[] => {
    const text = JSON.stringify({ version: 1, summary: { tests: 2, failed: 1 }, testFiles: paths, fileSummaries: [], failedFiles: [paths[1]], strayError: false, ...tally });
    return judgeRun(files, { status: 1, pool: true, root: "/r", tallyText: text }).failedFiles;
  };
  assert.deepEqual(failedFiles({}), ["test/b.test.ts"]);
  assert.deepEqual(failedFiles({ testFiles: [paths[1]] }), [], "a file never reported");
  assert.deepEqual(failedFiles({ summary: { tests: 2, failed: 1, cancelled: 1 } }), [], "a test was cut short");
  assert.deepEqual(failedFiles({ summary: { tests: 2, failed: 0 }, failedFiles: [] }), [], "a non-zero exit with no failed test");
  assert.deepEqual(failedFiles({ failedFiles: ["", paths[1]] }), [], "a failure names no file");
  assert.deepEqual(failedFiles({ strayError: undefined }), [], "a tally from an older runner");
});
