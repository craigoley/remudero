// @census-reads: .github/workflows/ci.yml .github/workflows/pool-leak-search.yml .github/workflows/ci-gate.yml scripts/pool-leak-search.mjs scripts/pure-test-pool.mjs scripts/test-tier-manifest.mjs — the handoff's two workflows, the gate that must not require it, and the runner on both sides.
/**
 * W1-T17701: a ci-shard whose pool failed while every pooled file passes isolated has passed. Naming the
 * leaking file held that result for up to ~20 minutes (2026-12-21, main run 50893292809, shards 3/8 and
 * 4/8). The shard now hands the search to pool-leak-search.yml and reports at once.
 *
 * Pinned here: a passed shard runs no locate probe and leaves the record; the handed-off search names the
 * same leak with the shard's own node arguments; a search that cannot be handed off, or belongs to a
 * failed shard, still runs in place; a search that cannot run is a red, never silence.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

// @ts-ignore the executable .mjs module has no declaration file.
import * as leakSearch from "#scripts/pool-leak-search.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import * as pool from "#scripts/pure-test-pool.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import { main as tierMain } from "#scripts/test-tier-manifest.mjs";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { finishJudgedRun } from "#test/helpers/judged-pool-run.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Spawn = (cmd: string, args: string[], options?: unknown) => { status: number | null };
type Main = (argv: string[], opts: { root?: string; spawn: Spawn; env: NodeJS.ProcessEnv; log: (line: string) => void }) => number;
const HANDOFF = pool.LEAK_HANDOFF_ENV as string;
const ISOLATION = pool.POOL_ISOLATION_FLAG as string;
const runShard = tierMain as Main;
const search = leakSearch.main as Main;
const parseLeakRecord = leakSearch.parseLeakRecord as (text: string) => { poolMs: number; pooled: string[] };
const describeFinding = leakSearch.describeFinding as (label: string, finding: object) => string;

const PURE = 'import test from "node:test";\ntest("x", () => {});\n';
const LEAKER = "test/b.test.ts";
const VICTIM = "test/d.test.ts";

/** A four-file shard whose pool fails exactly when LEAKER and VICTIM share a process. */
function withShard(body: (at: { root: string; spawn: Spawn; calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }>; log: string[] }) => void, failIsolated = false): void {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}leak-handoff-`));
  try {
    mkdirSync(join(root, "test"));
    mkdirSync(join(root, "scripts"));
    for (const name of ["a", "b", "c", "d"]) writeFileSync(join(root, "test", `${name}.test.ts`), PURE);
    writeFileSync(join(root, "scripts", "test-tier-manifest.json"), JSON.stringify({ thresholdMs: 40, files: {} }));
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const spawn: Spawn = (_cmd, args, options) => {
      calls.push({ args, env: (options as { env: NodeJS.ProcessEnv }).env });
      const pooled = args.includes(ISOLATION);
      const failed = pooled ? args.includes(LEAKER) && args.includes(VICTIM) : failIsolated;
      return finishJudgedRun(args, options, failed ? 1 : 0);
    };
    body({ root, spawn, calls, log: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const probes = (log: string[]) => log.filter((line) => line.includes("locate probe"));
const runnerArgs = (args: string[]) => args.slice(0, args.findIndex((arg) => arg.includes("pool-run-tally.mjs")));

test("W1-T17701 a passed shard reports before its leak search and hands the search off", () => {
  withShard(({ root, spawn, calls, log }) => {
    const record = join(root, "handoff", "record.json");
    const status = runShard(["--root", root, "--run", "fast"], { spawn, env: { [HANDOFF]: record }, log: (line) => log.push(line) });
    assert.equal(status, 0);
    assert.deepEqual(probes(log), [], "no probe may hold a passed shard's result");
    assert.equal(calls.length, 2, "the pool and its isolated re-run, nothing after them");
    assert.match(log.join("\n"), /the leak search among 4 file\(s\) is handed to .*record\.json/);
    assert.ok(calls.every(({ env }) => env[HANDOFF] === undefined), "a test file never inherits the shard's handoff path");
    const written = parseLeakRecord(readFileSync(record, "utf8"));
    assert.deepEqual([...written.pooled].sort(), ["test/a.test.ts", LEAKER, "test/c.test.ts", VICTIM]);

    // The handed-off search names the leak, under the node arguments the shard's own pool ran with.
    const shardPool = runnerArgs(calls[0]!.args);
    calls.length = 0;
    const found: string[] = [];
    const summary = join(root, "summary.md");
    const args = ["--record", record, "--label", "ci-shard 3/8", "--output", join(root, "out", "finding.json")];
    // The fixture's pool returns in ~0 ms; a real one takes minutes, and a probe's deadline is its time.
    writeFileSync(record, JSON.stringify({ version: 1, poolMs: 60_000, pooled: written.pooled }));
    assert.equal(search(args, { root, spawn, env: { GITHUB_STEP_SUMMARY: summary }, log: (line) => found.push(line) }), 0);
    assert.ok(calls.length > 0);
    // Order aside, a probe carries every argument of the shard's pool and adds nothing but the exit-freeze flags.
    const freeze = ["--no-concurrent-sparkplug", "--no-concurrent-recompilation"];
    const expected = [...new Set([...shardPool, ...freeze])].sort();
    for (const call of calls) assert.deepEqual([...new Set(runnerArgs(call.args))].sort(), expected);
    assert.match(found.join("\n"), /pure-test-pool: POOL DEFECT .*leaking file: test\/b\.test\.ts \(first failing alongside it: test\/d\.test\.ts\)/);
    assert.match(found.join("\n"), /^::warning title=Test pool leak::ci-shard 3\/8: test\/b\.test\.ts leaks into test\/d\.test\.ts/m);
    assert.match(readFileSync(summary, "utf8"), /test\/b\.test\.ts leaks into test\/d\.test\.ts/);
    assert.deepEqual(JSON.parse(readFileSync(join(root, "out", "finding.json"), "utf8")), { label: "ci-shard 3/8", leaker: LEAKER, victim: VICTIM });
  });
});

test("W1-T17701 a search that cannot be handed off, or belongs to a failed shard, still runs in place", () => {
  // Control: with no handoff path, as in every local run, the search runs in place.
  withShard(({ root, spawn, log }) => {
    assert.equal(runShard(["--root", root, "--run", "fast"], { spawn, env: {}, log: (line) => log.push(line) }), 0);
    assert.match(log.join("\n"), /POOL DEFECT/);
  });
  withShard(({ root, spawn, log }) => {
    writeFileSync(join(root, "file"), "");
    const env = { [HANDOFF]: join(root, "file", "record.json") };
    assert.equal(runShard(["--root", root, "--run", "fast"], { spawn, env, log: (line) => log.push(line) }), 0);
    assert.match(log.join("\n"), /could not be handed off/);
    assert.match(log.join("\n"), /POOL DEFECT/);
  });
  const handed: string[] = [];
  const runShardWithPool = pool.runShardWithPool as (files: string[], opts: object) => { status: number };
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}leak-failed-`));
  try {
    const files = ["test/a.test.ts", LEAKER, "test/env.test.ts"];
    const { status } = runShardWithPool(files, {
      fast: files,
      readFile: (path: string) => (path.endsWith("env.test.ts") ? `${PURE}process.env.X = "1";\n` : PURE),
      env: { [HANDOFF]: join(root, "record.json") },
      log: (line: string) => handed.push(line),
      run: (_files: string[], { role }: { role: string }) => (role === "rerun" ? 0 : 1),
    });
    assert.equal(status, 1);
    assert.match(handed.join("\n"), /shard status 1 is already final/);
    assert.match(handed.join("\n"), /POOL DEFECT/, "a failed shard's log still names its leak for the readers of failed checks");
    assert.ok(!existsSync(join(root, "record.json")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T17701 a handed-off search that cannot run is red and says so", () => {
  // As the workflow runs it: plain node, and the process exits with the refusal.
  const child = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/pool-leak-search.mjs")], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stdout, /^::error::pool-leak-search: --record <record\.json> is required/m);
  withShard(({ root, spawn, calls, log }) => {
    const run = (argv: string[]) => search(argv, { root, spawn, env: {}, log: (line) => log.push(line) });
    const record = join(root, "record.json");
    const write = (value: unknown) => writeFileSync(record, JSON.stringify(value));
    assert.equal(run([]), 1);
    assert.equal(run(["--record", join(root, "absent.json")]), 1);
    for (const bad of [
      { version: 2, poolMs: 1, pooled: [LEAKER] },
      { version: 1, poolMs: 0, pooled: [LEAKER] },
      { version: 1, poolMs: 1, pooled: [] },
      { version: 1, poolMs: 1, pooled: ["--import=./x.ts"] },
      { version: 1, poolMs: 1, pooled: ["test/../src/x.test.ts"] },
      { version: 1, poolMs: 1, pooled: ["test/gone.test.ts"] },
    ]) {
      write(bad);
      assert.equal(run(["--record", record]), 1, JSON.stringify(bad));
    }
    assert.equal(calls.length, 0, "nothing is spawned for a record that is refused");
    assert.equal(log.filter((line) => /^::error::.*(?:is required|NOT located)/.test(line)).length, 8);

    write({ version: 1, poolMs: 60_000, pooled: ["test/a.test.ts", "test/gone.test.ts"] });
    assert.equal(run(["--record", record]), 0);
    assert.match(log.join("\n"), /1 of 2 pooled file\(s\) no longer exist/);
    assert.match(log.at(-1)!, /did not reproduce, so no leaking file is named/);
    assert.match(describeFinding("ci-shard 1/8", { leaker: null, victim: null, stopped: true, narrowed: [LEAKER, VICTIM] }), /stopped early; the leak lies among 2 file\(s\): test\/b\.test\.ts test\/d\.test\.ts/);
  });
});

test("W1-T17701 the workflow runs main's handed-off searches and gates nothing", () => {
  const workflow = (name: string) => readFileSync(join(REPO_ROOT, ".github", "workflows", name), "utf8");
  type Step = { name?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, unknown> };
  const ci = parse(workflow("ci.yml")) as { name: string; jobs: Record<string, { steps: Step[] }> };
  const steps = ci.jobs.ci!.steps;
  const at = steps.findIndex((step) => step.env?.[HANDOFF] !== undefined);
  assert.equal(steps[at]!.env![HANDOFF], "${{ runner.temp }}/pool-leak/record.json");
  const upload = steps.findIndex((step) => step.with?.name === "pool-leak-search-${{ matrix.shard }}");
  assert.ok(upload > at, "the record is uploaded after the test step");
  assert.equal(steps[upload]!.with!.path, "${{ runner.temp }}/pool-leak");

  const leak = parse(workflow("pool-leak-search.yml")) as {
    on: { workflow_run: { workflows: string[]; branches: string[] } };
    jobs: Record<string, { if: string; steps: Step[] }>;
  };
  assert.deepEqual(leak.on.workflow_run.workflows, [ci.name]);
  assert.deepEqual(leak.on.workflow_run.branches, ["main"]);
  assert.equal(leak.jobs.find!.if, "${{ github.event.workflow_run.event == 'push' }}", "no pull request's record runs under this event's token");
  assert.equal(leak.jobs.search!.steps.find((step) => step.uses?.startsWith("actions/checkout@"))!.with!.ref, "main");
  assert.ok(leak.jobs.search!.steps.some((step) => step.run?.includes("scripts/pool-leak-search.mjs --record")));
  assert.ok(!workflow("ci-gate.yml").includes("pool-leak-search"), "the search is no required check");
});

test("W1-T17916 criterion 6: the search job installs the browser its shard had before it runs a probe", () => {
  const stepsOf = (name: string, job: string) =>
    (parse(readFileSync(join(REPO_ROOT, ".github", "workflows", name), "utf8")) as { jobs: Record<string, { steps: Array<{ run?: string }> }> }).jobs[job]!.steps;
  const at = (steps: Array<{ run?: string }>, command: string) => steps.findIndex((step) => step.run?.includes(command));
  const install = "npx playwright install chromium";
  assert.ok(at(stepsOf("ci.yml", "ci"), install) > 0, "control: the shard installs a browser");
  const search = stepsOf("pool-leak-search.yml", "search");
  const browser = at(search, install);
  assert.ok(browser > at(search, "npm ci") && browser < at(search, "scripts/pool-leak-search.mjs --record"), "one browser suite's failed set-up fails every test of the pool");
});
