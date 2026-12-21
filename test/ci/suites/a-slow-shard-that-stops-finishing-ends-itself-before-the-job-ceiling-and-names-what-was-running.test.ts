import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

// @ts-expect-error — plain .mjs, no declaration file.
import * as pool from "#scripts/pure-test-pool.mjs";
// @ts-expect-error — plain .mjs, no declaration file.
import { main, NODE_EXIT_DEADLOCK_WORKAROUND_ARGS, SLOW_TIER_JOB_CEILING_MS } from "#scripts/test-tier-manifest.mjs";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const ENTRY = join(REPO_ROOT, "scripts/test-tier-manifest.mjs");
const DONE = 'test("finished verdict", () => { if (process.env.FIXTURE_FAIL) throw Error("ordinary red"); });';
const wait = (ms: number) => `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});`;

function fixture(t: TestContext, files: Record<string, string>) {
  const { dir } = ownedFixtureDir(t, "slow-deadline");
  const temp = join(dir, "tmp");
  mkdirSync(temp);
  mkdirSync(join(dir, "test/setup"), { recursive: true });
  writeFileSync(join(dir, "test/setup/tmp-hygiene.ts"), "export {};\n");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"), "junction");
  symlinkSync(join(REPO_ROOT, "src"), join(dir, "src"), "junction");
  mkdirSync(join(dir, "scripts"));
  copyFileSync(join(REPO_ROOT, "scripts/test-with-retry.mjs"), join(dir, "scripts/test-with-retry.mjs"));
  for (const file of ["lib", "coverage-merge-ratchet.mjs", "pure-test-pool.mjs", "test-tier-manifest.mjs"]) {
    symlinkSync(join(REPO_ROOT, "scripts", file), join(dir, "scripts", file), file === "lib" ? "junction" : "file");
  }
  for (const [file, body] of Object.entries(files)) {
    writeFileSync(join(dir, file), `import { test } from "node:test";\n${body}\n`);
  }
  const manifest = join(dir, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ thresholdMs: 1, files: Object.fromEntries(Object.keys(files).map((file) => [file, 2])) }));
  const eventPath = join(dir, "event.json");
  writeFileSync(eventPath, "{}");
  const args = ["--run", "slow", "--manifest", manifest];
  return {
    dir, args, eventPath,
    run({ budget, retry = false, env: extra }: { budget: number; retry?: boolean; env?: NodeJS.ProcessEnv }) {
      const start = (Date.now() - (SLOW_TIER_JOB_CEILING_MS - budget) / 2) / 1000;
      utimesSync(eventPath, start, start);
      const env: NodeJS.ProcessEnv = {
        ...process.env, NODE_V8_COVERAGE: "", TMPDIR: temp, GITHUB_ACTIONS: "true", GITHUB_EVENT_PATH: eventPath,
        RMD_TEST_DURATION_OUTPUT: "", TEST_RETRY: "1", TEST_RETRY_BUDGET_SECONDS: "", ...extra,
      };
      delete env.NODE_TEST_CONTEXT;
      const run = spawnSync(process.execPath, [ENTRY, ...args, ...(retry ? ["--retry"] : [])], {
        cwd: dir, env, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL",
      });
      const evidence = run.stdout + run.stderr;
      assert.ifError(run.error);
      assert.equal(run.signal, null, evidence);
      return { ...run, evidence };
    },
  };
}

test("W1-T17034 criterion 1: a slow shard ends inside the job ceiling and lists each unreported file", (t) => {
  const run = fixture(t, {
    "test/a-done.test.ts": DONE,
    "test/b-stalled.test.ts": `test("stalled", () => { ${wait(7000)} });`,
    "test/c-stalled.test.ts": `test("also stalled", () => { ${wait(7000)} });`,
  }).run({ budget: 5000 });
  assert.equal(run.status, 1, run.evidence);
  const deadline = /^test-tier-manifest: slow shard ended at its (\d+) ms deadline$/m.exec(run.stderr);
  assert.ok(deadline, run.evidence);
  assert.ok(Number(deadline[1]) > 0 && Number(deadline[1]) <= 5000, run.evidence);
  assert.match(run.stdout, /ok \d+ - finished verdict/);
  assert.deepEqual(run.stderr.trimEnd().split("\n").slice(-2), [
    "test-judge: UNREPORTED FILE test/b-stalled.test.ts",
    "test-judge: UNREPORTED FILE test/c-stalled.test.ts",
  ]);
});

test("W1-T17034 criterion 2: the retry shares the first attempt's budget and its file child is killed", { skip: process.platform !== "linux" }, async (t) => {
  const repo = fixture(t, {
    "test/a-done.test.ts": DONE,
    "test/retried.test.ts": `import { existsSync, writeFileSync } from "node:fs";
test("first failure, then a slow retry", () => {
  if (!existsSync("retry-pid")) {
    writeFileSync("retry-pid", "");
    ${wait(1800)}
    throw Error("trigger a scoped retry");
  }
  writeFileSync("retry-pid", String(process.pid));
  ${wait(10_000)}
});`,
  });
  const run = repo.run({ retry: true, budget: 11_000 });
  assert.equal(run.status, 1, run.evidence);
  assert.match(run.stdout, /FLAKE-RETRY-FILES: retrying 1 failed file\(s\).*test\/retried\.test\.ts/, run.evidence);
  const pid = readFileSync(join(repo.dir, "retry-pid"), "utf8");
  assert.match(pid, /^\d+$/, run.evidence);
  assert.match(run.stderr, new RegExp(`ending descendant ${pid}: .*test/retried\\.test\\.ts`));
  assert.match(run.stderr.trimEnd(), /slow shard ended at its \d+ ms deadline\ntest-judge: UNREPORTED FILE test\/retried\.test\.ts$/);
  // SIGKILL delivery and the child's next scheduling turn are distinct on a busy runner.
  const stopped = /^(?:Z\S*)?$/;
  const observeUntil = performance.now() + 1000;
  let state;
  do {
    const child = spawnSync("ps", ["-p", pid, "-o", "stat="], { encoding: "utf8" });
    assert.equal(child.stderr, "");
    state = child.stdout.trim();
    if (stopped.test(state)) break;
    await delay(30);
  } while (performance.now() < observeUntil);
  assert.match(state, stopped, "the file child must have stopped running");
});

test("W1-T17034 criterion 2: an interrupted retry selection keeps the last complete progress record", (t) => {
  const { dir } = ownedFixtureDir(t, "slow-deadline-progress");
  const path = join(dir, "summaries.ndjson");
  const files = ["test/passed.test.ts", "test/failed.test.ts", "test/unreported.test.ts"];
  const first = [files, ...files.slice(0, 2)].map((record) => JSON.stringify(record)).join("\n") + "\n";
  const retry = JSON.stringify(files.slice(1));

  writeFileSync(path, first + retry.slice(0, -1));
  assert.deepEqual(pool.unfinishedTestFiles(files, path, dir), files.slice(2));

  writeFileSync(path, `${first}${retry}\n`);
  assert.deepEqual(pool.unfinishedTestFiles(files, path, dir), files.slice(1));
});

test("W1-T17034 criterion 3: a run that finishes keeps its verdict and output and local runs are unbounded", (t) => {
  const repo = fixture(t, { "test/done.test.ts": DONE });
  const green = repo.run({ budget: 4000 });
  assert.equal(green.status, 0, green.evidence);
  assert.match(green.stdout, /^# tests 1\n/m);
  assert.match(green.stdout, /^# pass 1\n/m);
  assert.match(green.stderr, /FAILING TESTS \(0\)$/m);
  const red = repo.run({ budget: 4000, env: { FIXTURE_FAIL: "1" } });
  assert.equal(red.status, 1, red.evidence);
  assert.match(red.stdout, /^# fail 1\n/m);
  assert.match(red.stderr, /test\/done\.test\.ts > finished verdict$/m);

  const exhausted = repo.run({ budget: -1000 });
  assert.equal(exhausted.status, 1, exhausted.evidence);
  assert.match(exhausted.stderr.trimEnd(), /could not start before its deadline\ntest-judge: UNREPORTED FILE test\/done\.test\.ts$/);
  const local = repo.run({ budget: -1000, env: { GITHUB_ACTIONS: undefined } });
  assert.equal(local.status, 0, local.evidence);
  assert.match(local.stdout, /^# tests 1\n/m);
  const unknown = repo.run({ budget: -1000, env: { GITHUB_EVENT_PATH: join(repo.dir, "missing.json") } });
  assert.equal(unknown.status, 0, unknown.evidence);
  assert.equal(unknown.stderr.match(/slow-tier deadline unavailable/g)?.length, 1, unknown.evidence);
});

test("the slow push shard disables concurrent compilation in its force-exited test children", (t) => {
  const repo = fixture(t, {
    "test/child.test.ts": `import { writeFileSync } from "node:fs";
test("records the child's Node flags", () => writeFileSync("child-argv.json", JSON.stringify(process.execArgv)));`,
  });
  const run = repo.run({ budget: 20_000, retry: true });
  assert.equal(run.status, 0, run.evidence);
  assert.match(run.stdout, /^# tests 1$/m);
  const argv = JSON.parse(readFileSync(join(repo.dir, "child-argv.json"), "utf8")) as string[];
  assert.ok(argv.includes("--test-force-exit"));
  assert.deepEqual(argv.filter(arg => NODE_EXIT_DEADLOCK_WORKAROUND_ARGS.includes(arg)), NODE_EXIT_DEADLOCK_WORKAROUND_ARGS);
});

test("W1-T17034 criterion 3: rewriting the event payload cannot reset the job's start", { skip: process.platform !== "linux" }, (t) => {
  const repo = fixture(t, { "test/done.test.ts": DONE });
  const birthtime = statSync(repo.eventPath).birthtimeMs;
  const now = Math.ceil(birthtime + SLOW_TIER_JOB_CEILING_MS / 2 + 1000);
  utimesSync(repo.eventPath, now / 1000, now / 1000);
  t.mock.method(Date, "now", () => now);
  const log: string[] = [];
  const status = main([...repo.args, "--root", repo.dir], {
    env: { GITHUB_ACTIONS: "true", GITHUB_EVENT_PATH: repo.eventPath },
    spawn: () => { throw Error("the original job budget is already spent"); },
    log: (line: string) => log.push(line),
  });
  assert.equal(status, 1, log.join("\n"));
  assert.match(log.at(-1) ?? "", /UNREPORTED FILE test\/done\.test\.ts$/);
});
