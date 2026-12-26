import assert from "node:assert/strict";
import { spawn as spawnChild, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { parse } from "yaml";

// @ts-expect-error — plain .mjs, no declaration file.
import * as pool from "#scripts/pure-test-pool.mjs";
// @ts-expect-error — plain .mjs, no declaration file.
import * as tier from "#scripts/test-tier-manifest.mjs";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const ENTRY = join(REPO_ROOT, "scripts/test-tier-manifest.mjs");
const CEILING = 35 * 60_000;
const UNREPORTED = "test-judge: UNREPORTED FILE ";
const PASS = 'test("finished verdict", () => {});';
const FAIL = 'test("ordinary red", () => { throw Error("red"); });';
const STALL = 'test("stalled", async () => { setInterval(() => {}, 1000); await new Promise(() => {}); });';
/** Text the pool census refuses, so the file runs in its own child. */
const OWN = "// spawnSync(";

type Extra = { budget?: number; env?: NodeJS.ProcessEnv; tier?: "fast" | "slow" };

function fixture(t: TestContext, files: Record<string, string>) {
  const { dir } = ownedFixtureDir(t, "fast-deadline");
  const temp = join(dir, "tmp");
  mkdirSync(temp);
  mkdirSync(join(dir, "test/setup"), { recursive: true });
  writeFileSync(join(dir, "test/setup/tmp-hygiene.ts"), "export {};\n");
  for (const name of ["node_modules", "src", "scripts"]) symlinkSync(join(REPO_ROOT, name), join(dir, name), "junction");
  for (const [file, body] of Object.entries(files)) writeFileSync(join(dir, file), `import { test } from "node:test";\n${body}\n`);
  const manifest = join(dir, "manifest.json");
  const eventPath = join(dir, "event.json");
  writeFileSync(eventPath, "{}");
  const setup = ({ budget = 60_000, env: extra, tier: name = "fast" }: Extra) => {
    writeFileSync(manifest, JSON.stringify({ thresholdMs: 5000, files: Object.fromEntries(Object.keys(files).map((file) => [file, name === "fast" ? 1 : 9000])) }));
    const start = (Date.now() - (CEILING - budget) / 2) / 1000;
    utimesSync(eventPath, start, start);
    const env: NodeJS.ProcessEnv = {
      ...process.env, NODE_V8_COVERAGE: "", TMPDIR: temp, GITHUB_ACTIONS: "true", GITHUB_EVENT_PATH: eventPath,
      RMD_TEST_DURATION_OUTPUT: "", RMD_TEST_POOL: "", RMD_JOB_STARTED_MS: "", ...extra,
    };
    delete env.NODE_TEST_CONTEXT;
    return { env, argv: ["--run", name, "--manifest", manifest] };
  };
  return {
    dir, eventPath, setup,
    /** The shard as CI starts it: its own process. */
    shard(extra: Extra = {}) {
      const { env, argv } = setup(extra);
      const run = spawnSync(process.execPath, [ENTRY, ...argv], { cwd: dir, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
      assert.ifError(run.error);
      return { status: run.status, stdout: run.stdout, log: run.stderr.trimEnd().split("\n") };
    },
    /** The same run in this process, with real test children. */
    main(extra: Extra = {}, options: object = { ownsJob: true }) {
      const { env, argv } = setup(extra);
      const log: string[] = [];
      const spawned: string[][] = [];
      let stdout = "";
      const spawn = (command: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
        spawned.push(args);
        const nested = { ...opts.env, ...env, NODE_TEST_CONTEXT: undefined };
        const run = spawnSync(command, args, { timeout: 60_000, killSignal: "SIGKILL", ...opts, env: nested, stdio: "pipe", encoding: "utf8" });
        if (command === process.execPath) stdout += run.stdout;
        return run;
      };
      const status = tier.main([...argv, "--root", dir], { spawn, env, log: (line: string) => log.push(...line.split("\n")), ...options });
      return { status, stdout, log, spawned };
    },
  };
}

const unreported = (log: string[]) => log.filter((line) => line.startsWith(UNREPORTED)).map((line) => line.slice(UNREPORTED.length)).sort();
const totals = (stdout: string) => stdout.match(/^# (?:tests|pass|fail|cancelled) \d+$/gm);
const deadlineOf = (log: string[]) => /fast shard ended at its (\d+) ms deadline/.exec(log.join("\n"))?.[1];

test("W1-T18318 criterion 1: a fast-tier shard past its job ceiling names each unreported file and exits red", (t) => {
  const run = fixture(t, {
    "test/a-done.test.ts": PASS,
    "test/b-red.test.ts": FAIL,
    "test/c-stalled.test.ts": STALL,
    "test/d-behind.test.ts": PASS,
    "test/e-own-process.test.ts": `${PASS} ${OWN}`,
  }).shard({ budget: 10_000 });
  const evidence = run.stdout + run.log.join("\n");
  assert.equal(run.status, 1, evidence);
  assert.ok(Number(deadlineOf(run.log)) > 0 && Number(deadlineOf(run.log)) <= 10_000, evidence);
  // A pooled red has no verdict until its isolated re-run, which the deadline prevented.
  assert.deepEqual(unreported(run.log), ["test/b-red.test.ts", "test/c-stalled.test.ts", "test/d-behind.test.ts", "test/e-own-process.test.ts"], evidence);
  assert.ok(run.log.at(-1)?.startsWith(UNREPORTED), "the names are the last thing the shard prints");
  assert.match(run.stdout, /^not ok \d+ - ordinary red$/m);
  assert.ok(run.log.includes("  test/b-red.test.ts > ordinary red"), evidence);
});

test("W1-T18318 criterion 1: without the pool the shard also ends, and a failure held behind a stalled file is still named", (t) => {
  const repo = fixture(t, { "test/a-done.test.ts": PASS, "test/b-stalled.test.ts": STALL, "test/c-red.test.ts": FAIL });
  const cut = repo.main({ budget: 10_000, env: { RMD_TEST_POOL: "0" } });
  const evidence = cut.stdout + cut.log.join("\n");
  assert.equal(cut.status, 1, evidence);
  assert.ok(deadlineOf(cut.log), evidence);
  assert.deepEqual(unreported(cut.log), ["test/b-stalled.test.ts", "test/c-red.test.ts"], evidence);
  assert.doesNotMatch(cut.stdout, /ordinary red/, "control: node held this result back behind the stalled file");
  assert.ok(cut.log.includes("  test/c-red.test.ts > ordinary red"), evidence);

  const spent = repo.main({ budget: -1000 });
  assert.equal(spent.status, 1);
  assert.deepEqual(spent.spawned, []);
  assert.match(spent.log[0] ?? "", /fast shard could not start before its deadline/);
  assert.equal(unreported(spent.log).length, 3);
});

test("W1-T18318 criterion 1: one deadline covers every run of a pooled shard, and none starts after it", () => {
  const pure = 'import test from "node:test";\n';
  const files = ["test/a.test.ts", "test/b.test.ts", "test/own.test.ts"];
  type Step = { takes: number; status?: number; cut?: string[] };
  const shard = (steps: Record<string, Step>) => {
    let clock = 1000;
    const runs: Array<[string, number]> = [];
    const log: string[] = [];
    const result = pool.runShardWithPool(files, {
      fast: files, deadlineMs: 100, env: {}, now: () => clock, log: (line: string) => log.push(line),
      readFile: (path: string) => (path.endsWith("own.test.ts") ? `${pure}${OWN}` : pure),
      run: (_files: string[], opts: { role: string; deadlineMs: number; onCut?: (names: string[]) => void }) => {
        runs.push([opts.role, opts.deadlineMs]);
        const step = steps[opts.role] ?? { takes: 1 };
        clock += step.takes;
        if (step.cut) opts.onCut?.(step.cut);
        return step.cut ? pool.RUN_PAST_DEADLINE : step.status ?? 0;
      },
    });
    return { ...result, runs, log: log.join("\n") };
  };
  const cutPool = shard({ pool: { takes: 100, cut: ["test/b.test.ts"] } });
  assert.deepEqual([cutPool.status, cutPool.unreported, cutPool.runs], [1, ["test/b.test.ts", "test/own.test.ts"], [["pool", 100]]]);
  const cutRerun = shard({ pool: { takes: 60, status: 1 }, rerun: { takes: 40, cut: ["test/a.test.ts"] } });
  assert.deepEqual([cutRerun.status, cutRerun.unreported, cutRerun.runs], [1, ["test/a.test.ts", "test/own.test.ts"], [["pool", 100], ["rerun", 40]]]);
  const spent = shard({ pool: { takes: 100 } });
  assert.deepEqual([spent.status, spent.unreported, spent.runs.length], [1, ["test/own.test.ts"], 1]);
  const redThenCut = shard({ pool: { takes: 30, status: 1 }, rerun: { takes: 30, status: 7 }, rest: { takes: 40, cut: ["test/own.test.ts"] } });
  assert.deepEqual([redThenCut.status, redThenCut.unreported], [7, ["test/own.test.ts"]], "the failure already seen keeps its status");
  const leak = shard({ pool: { takes: 30, status: 1 }, rest: { takes: 69, cut: ["test/own.test.ts"] } });
  assert.deepEqual([leak.status, leak.poolDefect.stopped, leak.runs.length], [1, true, 3]);
  assert.match(leak.log, /locate probe 1 NOT STARTED/, "the leak search never outlives the shard's deadline");
  const inTime = shard({ pool: { takes: 50 }, rest: { takes: 50, status: 3 } });
  assert.deepEqual([inTime.status, inTime.unreported], [3, undefined]);
});

test("W1-T18318 criterion 1: a pooled file counts as reported only when each of its tests has passed", async (t) => {
  const { dir } = ownedFixtureDir(t, "fast-deadline-progress");
  const path = join(dir, "progress.ndjson");
  const names = ["a", "b", "c", "d", "e"].map((name) => `test/${name}.test.ts`);
  const at = (file: string) => join(dir, file);
  const tests: Array<[string, boolean | undefined]> = [
    [at("test/a.test.ts"), true], [at("test/a.test.ts"), true],
    [at("test/b.test.ts"), true], [at("test/helper.ts"), true],
    [at("test/c.test.ts"), true], [at("test/helper.ts"), false],
    [at("test/d.test.ts"), true], [at("test/e.test.ts"), undefined],
  ];
  async function* events() {
    for (const [id, [file]] of tests.entries()) yield { type: "test:enqueue", data: { nesting: 0, testId: id, file } };
    for (const [id, [file, passed]] of tests.entries()) {
      yield { type: "test:complete", data: { nesting: 1, testId: 0, file, details: { passed: false } } };
      if (passed !== undefined) yield { type: "test:complete", data: { nesting: 0, testId: id, file, details: { passed } } };
    }
  }
  const { argv, execArgv } = process;
  t.after(() => Object.assign(process, { argv, execArgv }));
  Object.assign(process, { argv: [process.execPath, ...names], execArgv: [pool.POOL_ISOLATION_FLAG] });
  for await (const event of pool.recordTestFileSummaries(events(), path)) assert.ok(event);
  // The helper's failed test may belong to c or to d, so neither is vouched for; e never finished.
  assert.deepEqual(pool.unfinishedTestFiles(names, path, dir), names.slice(2));
});

test("W1-T18318 criterion 1: the deadline ends the run's own processes, detached ones too, and no other", { skip: process.platform !== "linux" }, async (t) => {
  const repo = fixture(t, {
    "test/a-parent.test.ts": `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
test("leaves a detached child", async () => {
  const child = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
  writeFileSync("pids", process.pid + " " + child.pid);
  await new Promise(() => { setInterval(() => {}, 1000); });
});`,
  });
  const bystander = spawnChild("sleep", ["300"], { detached: true, stdio: "ignore" });
  t.after(() => { bystander.kill("SIGKILL"); });
  const cut = repo.main({ budget: 10_000 });
  assert.equal(cut.status, 1, cut.log.join("\n"));
  const state = (pid: string) => spawnSync("ps", ["-p", pid, "-o", "stat="], { encoding: "utf8" }).stdout.trim();
  for (const pid of readFileSync(join(repo.dir, "pids"), "utf8").split(" ")) {
    assert.ok(cut.log.some((line) => line.startsWith(`test-judge: ending descendant ${pid}: `)), cut.log.join("\n"));
    for (let tries = 0; tries < 50 && !/^(?:Z\S*)?$/.test(state(pid)); tries += 1) await delay(30);
    assert.match(state(pid), /^(?:Z\S*)?$/);
  }
  assert.match(state(String(bystander.pid)), /^S/, "a process outside the run is never signalled");
  assert.ok(!cut.log.some((line) => line.includes(`descendant ${bystander.pid}:`)));
});

test("W1-T18318 criterion 1: a descendant that cannot be ended is named and does not hide the unreported files", (t) => {
  const kills: number[] = [];
  t.mock.method(process, "kill", (pid: number) => {
    kills.push(pid);
    throw Object.assign(new Error("kill"), { code: pid === 71 ? "EPERM" : "ESRCH" });
  });
  const table = ["  70  70   1 Zs   node", "  70  72   1 S    file child", "  71  71  72 S    moved", "  9   9   1 S    other"].join("\n");
  const log: string[] = [];
  const spawn = (command: string) => (command === "ps" ? { stdout: table } : { pid: 70, status: null, error: { code: "ETIMEDOUT" } });
  pool.spawnWithinTestDeadline(spawn, [], {}, { deadlineMs: 5, log: (line: string) => log.push(line) });
  assert.deepEqual(kills, [-70, 71]);
  assert.deepEqual(log, [
    "test-judge: ending descendant 72: file child", "test-judge: ending descendant 71: moved", "test-judge: could not end 71: EPERM",
  ]);
});

test("W1-T18318 criterion 2: the fast-tier job-ceiling constant mirrors the ci job's timeout-minutes", () => {
  const { jobs } = parse(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, { name?: string; "timeout-minutes"?: number }> };
  assert.match(jobs.ci?.name ?? "", /^ci-shard /);
  assert.equal(tier.FAST_TIER_JOB_CEILING_MS, (jobs.ci?.["timeout-minutes"] ?? 0) * 60_000);
});

test("W1-T18318 criterion 3: a fast-tier run that finishes inside its deadline keeps its totals and exit status", (t) => {
  const files = { "test/a.test.ts": PASS, "test/b.test.ts": PASS, "test/own.test.ts": `${PASS} ${OWN}` };
  const green = fixture(t, files);
  const red = fixture(t, { ...files, "test/c-red.test.ts": FAIL });
  for (const RMD_TEST_POOL of ["", "0"]) {
    for (const [repo, status] of [[green, 0], [red, 1]] as const) {
      const bounded = repo.shard({ env: { RMD_TEST_POOL } });
      const local = repo.shard({ env: { RMD_TEST_POOL, GITHUB_ACTIONS: undefined } });
      assert.equal(bounded.status, status, bounded.stdout + bounded.log.join("\n"));
      assert.equal(local.status, status);
      assert.ok(totals(bounded.stdout)?.length);
      assert.deepEqual(totals(bounded.stdout), totals(local.stdout));
      assert.doesNotMatch(bounded.log.join("\n"), /deadline|FAILING TESTS|UNREPORTED/);
    }
  }
});

test("W1-T18318 criterion 4: a local fast-tier run outside GitHub Actions is never deadline-bounded", (t) => {
  const repo = fixture(t, { "test/a.test.ts": PASS });
  const local = repo.shard({ budget: -1000, env: { GITHUB_ACTIONS: undefined } });
  assert.equal(local.status, 0, local.log.join("\n"));
  assert.doesNotMatch(local.log.join("\n"), /deadline/);
});

test("W1-T18318 criterion 4: a start time that cannot be the job's own leaves the shard unbounded, not red", (t) => {
  const repo = fixture(t, { "test/a.test.ts": PASS });
  const healthy = (run: { status: number; log: string[] }, reason?: RegExp) => {
    assert.equal(run.status, 0, run.log.join("\n"));
    assert.equal(run.log.filter((line) => line.includes("deadline")).length, reason ? 1 : 0, run.log.join("\n"));
    if (reason) assert.match(run.log.join("\n"), reason);
  };
  healthy(repo.main({ env: { GITHUB_EVENT_PATH: undefined } }), /fast-tier deadline unavailable \(cannot stat GITHUB_EVENT_PATH: ERR_INVALID_ARG_TYPE\)/);
  healthy(repo.main({ env: { GITHUB_EVENT_PATH: join(repo.dir, "missing.json") } }), /unavailable .*ENOENT/);
  healthy(repo.main({ budget: -CEILING - 1000 }), /fast-tier deadline unavailable \(GITHUB_EVENT_PATH is older than the job ceiling\)/);
  healthy(repo.main({ budget: 3 * CEILING }));
  const idle = fixture(t, {}).shard({ budget: -1000, env: { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } });
  assert.equal(idle.status, 0, "a late shard with no files has nothing to cut");
  // A test that calls main inside an old CI job is not that job's shard.
  healthy(repo.main({ budget: -1000 }, {}));
});

test("W1-T18318 criterion 5: the slow tier still names its deadline and each unreported file", (t) => {
  const repo = fixture(t, { "test/a-done.test.ts": PASS, "test/b-stalled.test.ts": STALL });
  const cut = repo.shard({ tier: "slow", budget: 10_000 });
  assert.equal(cut.status, 1, cut.log.join("\n"));
  assert.match(cut.log.at(-2) ?? "", /^test-tier-manifest: slow shard ended at its \d+ ms deadline$/);
  assert.equal(cut.log.at(-1), `${UNREPORTED}test/b-stalled.test.ts`);
});

test("W1-T18318 criterion 6: the fast tier keeps its per-test timeout and force-exit flags", (t) => {
  const repo = fixture(t, { "test/a.test.ts": PASS, "test/b.test.ts": PASS, "test/own.test.ts": `${PASS} ${OWN}` });
  for (const RMD_TEST_POOL of ["", "0"]) {
    const { status, spawned } = repo.main({ env: { RMD_TEST_POOL } });
    assert.equal(status, 0);
    assert.equal(spawned.length, RMD_TEST_POOL === "0" ? 1 : 2);
    for (const args of spawned) {
      assert.ok(args.includes(`--test-timeout=${5000 * 24}`), args.join(" "));
      assert.ok(args.includes("--test-force-exit"));
    }
  }
});

test("W1-T18318 criterion 7: the retry wrapper keeps a shard cut at its deadline red", (t) => {
  const stallsOnce = (marker: string) => `import { existsSync, writeFileSync } from "node:fs";
test("stalls once", async () => {
  if (existsSync(${JSON.stringify(marker)})) return;
  writeFileSync(${JSON.stringify(marker)}, "");
  setInterval(() => {}, 1000);
  await new Promise(() => {});
});`;
  const { dir: seen } = ownedFixtureDir(t, "fast-deadline-seen");
  const marker = join(seen, "stalled");
  const repo = fixture(t, { "test/a-done.test.ts": PASS, "test/b-stalls-once.test.ts": stallsOnce(marker) });
  const { env, argv } = repo.setup({ budget: 10_000, env: { TEST_RETRY: "1", TEST_RETRY_BUDGET_SECONDS: "", GITHUB_STEP_SUMMARY: "", RUNNER_TEMP: join(repo.dir, "tmp") } });
  const wrapped = () => {
    const run = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/test-with-retry.mjs"), process.execPath, ENTRY, ...argv],
      { cwd: repo.dir, env, encoding: "utf8", timeout: 90_000, killSignal: "SIGKILL" });
    assert.ifError(run.error);
    return { status: run.status, output: run.stdout + run.stderr };
  };
  const cut = wrapped();
  assert.ok(existsSync(marker), "control: the first pass reached the stall, so a second pass would go green");
  assert.equal(cut.status, 1, cut.output);
  assert.match(cut.output, /^FLAKE-RETRY: declined retry — the shard reached its own deadline/m);
  assert.match(cut.output, /UNREPORTED FILE test\/b-stalls-once\.test\.ts/);
});
