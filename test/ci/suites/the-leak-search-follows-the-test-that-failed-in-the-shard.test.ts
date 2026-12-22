/**
 * 2026-12-22: the leak search a passed ci-shard hands off (W1-T17701) named test/console-write-state.test.ts for
 * shard 7 in 24 of 24 runs. That file never failed in the shard. It drives a browser the search job did not have, and
 * the search took any failure in a probe for the leak. Other searches ended early: a probe over most of the pool took
 * as long as the shard's own run had, on a slower machine, and was killed as hung.
 *
 * Pinned here: the search follows a file that failed in the shard, wherever its leaker sits in the pool, and names
 * nobody when that file does not fail again or when no single file breaks it.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import * as leakSearch from "#scripts/pool-leak-search.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import * as pool from "#scripts/pure-test-pool.mjs";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

type Verdict = { failedFiles: string[]; tests: number | null };
type RunOpts = { role: string; deadlineMs?: number; onVerdict?: (verdict: Verdict) => void };
type Run = (files: string[], opts: RunOpts) => number | string;
type Finding = { leaker: string | null; victim: string | null; stopped?: true; narrowed?: string[] };
const searchLeak = pool.searchLeak as (files: string[], opts: { poolMs: number; failed?: string[]; run: Run; log: (line: string) => void; now?: () => number; cancelAtMs?: number }) => Finding;
const runShardWithPool = pool.runShardWithPool as (files: string[], opts: object) => { status: number };
const { parseLeakRecord, describeFinding } = leakSearch as {
  parseLeakRecord: (text: string) => { failed: string[] };
  describeFinding: (label: string, finding: Finding, failed?: string[]) => string;
};

const POOLED = Array.from({ length: 200 }, (_, i) => `test/f${String(i).padStart(3, "0")}.test.ts`);
const at = (i: number) => POOLED[i]!;
/** Fails here whatever it shares a process with, and never failed in the shard: the browser suite of 2026-12-22. */
const BROKEN_HERE = at(10);

/** A probe runner in which each `[leaker, victim]` pair fails its victim, and BROKEN_HERE always fails. */
function runner(pairs: ReadonlyArray<readonly [string, string]>, runs: string[][] = []): Run {
  return (files, { onVerdict }) => {
    runs.push(files);
    const failing = new Set(pairs.filter((pair) => pair.every((file) => files.includes(file))).map(([, victim]) => victim));
    if (files.includes(BROKEN_HERE)) failing.add(BROKEN_HERE);
    onVerdict?.({ failedFiles: files.filter((file) => failing.has(file)), tests: files.length });
    return failing.size > 0 ? 1 : 0;
  };
}
const quiet = () => {};

test("W1-T17916 criterion 1: the search names the file that breaks the shard's failing test, not a file that fails only in the search job", () => {
  const runs: string[][] = [];
  const found = searchLeak(POOLED, { poolMs: 60_000, failed: [at(150)], log: quiet, run: runner([[at(37), at(150)]], runs) });
  assert.deepEqual(found, { leaker: at(37), victim: at(150) });
  assert.ok(runs.length <= Math.ceil(Math.log2(POOLED.length)) + 3, `${runs.length} probes`);
  for (const files of runs) assert.deepEqual(files, POOLED.filter((file) => files.includes(file)), "a probe keeps the pool's order");

  // A pooled run loads every file before its first test, so a later file can break an earlier one.
  assert.deepEqual(searchLeak(POOLED, { poolMs: 60_000, failed: [at(37)], log: quiet, run: runner([[at(150), at(37)]]) }), { leaker: at(150), victim: at(37) });
  // The first failing file did not fail again; the second did.
  assert.deepEqual(searchLeak(POOLED, { poolMs: 60_000, failed: [at(20), at(150)], log: quiet, run: runner([[at(37), at(150)]]) }), { leaker: at(37), victim: at(150) });
  const alone = searchLeak(POOLED, { poolMs: 60_000, failed: [at(150)], log: quiet, run: runner([[at(150), at(150)]]) });
  assert.deepEqual(alone, { leaker: at(150), victim: at(150) });
  assert.equal(describeFinding("ci-shard 7/8", alone), `ci-shard 7/8: ${at(150)} fails without process isolation even alone`);
});

test("W1-T17916 criterion 2: a shard's failing test that does not fail again names nobody and is listed", () => {
  const runs: string[][] = [];
  const found = searchLeak(POOLED, { poolMs: 60_000, failed: [at(150)], log: quiet, run: runner([], runs) });
  assert.deepEqual(found, { leaker: null, victim: null }, `${BROKEN_HERE} fails here and is not blamed`);
  assert.equal(runs.length, 1, "one run of the whole pool settles it");
  assert.match(describeFinding("ci-shard 7/8", found, [at(150)]), /did not reproduce, so no leaking file is named \(failed in the shard: test\/f150\.test\.ts\)/);
});

test("W1-T17916 criterion 3: a probe slower than the shard's own pool run is not killed as hung", () => {
  let clock = 0;
  const deadlines: number[] = [];
  const slower = (ms: number): Run => {
    const inner = runner([[at(37), at(150)]]);
    return (files, opts) => {
      deadlines.push(opts.deadlineMs!);
      if (ms > opts.deadlineMs!) return pool.RUN_PAST_DEADLINE as string;
      clock += ms;
      return inner(files, opts);
    };
  };
  const search = (ms: number, log: string[] = []) =>
    searchLeak(POOLED, { poolMs: 100_000, failed: [at(150)], run: slower(ms), log: (line) => log.push(line), now: () => clock });
  assert.deepEqual(search(130_000), { leaker: at(37), victim: at(150) });
  assert.equal(deadlines[0], 200_000);
  assert.equal(deadlines[1], 260_000, "the bound follows the longest full run seen on this machine");
  const log: string[] = [];
  const hung = search(900_000, log);
  assert.equal(hung.stopped, true, "a probe that never ends is still stopped");
  assert.match(log.join("\n"), /locate probe 1 HUNG \(200 file\(s\)/);
});

test("W1-T17916 criterion 4: a probe that ends before its summary stops the search instead of blaming a file", () => {
  const cutShort = (from: number): Run => {
    let probes = 0;
    const inner = runner([[at(37), at(150)]]);
    return (files, opts) => {
      if (++probes < from) return inner(files, opts);
      opts.onVerdict?.({ failedFiles: [], tests: null });
      return 1;
    };
  };
  for (const from of [1, 2, 3]) {
    const found = searchLeak(POOLED, { poolMs: 60_000, failed: [at(150)], log: quiet, run: cutShort(from) });
    assert.equal(found.leaker, null, `cut short at probe ${from}`);
    assert.equal(found.stopped, true);
    assert.ok(found.narrowed!.includes(at(37)) && found.narrowed!.includes(at(150)));
  }
});

test("W1-T17916 criterion 5: a real pooled run names its failing files, and the shard hands them to the search", () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}leak-follows-`));
  try {
    mkdirSync(join(root, "test"));
    const write = (name: string, body: string) => writeFileSync(join(root, "test", `${name}.test.ts`), `import test from "node:test";\n${body}\n`);
    write("a", 'test("ok", () => {});');
    write("b", '(globalThis as any).leaked = true;\ntest("leaks", () => {});');
    write("c", 'test("reads the global", () => { if ((globalThis as any).leaked) throw new Error("leaked"); });');
    write("d", 'test("known gap", { todo: true }, () => { throw new Error("todo"); });');
    const files = ["a", "b", "c", "d"].map((name) => `test/${name}.test.ts`);
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: "" };
    delete env.NODE_TEST_CONTEXT;
    const run = (subset: string[], opts: { pool: boolean; quiet?: boolean; role: string; deadlineMs?: number }) =>
      (pool.spawnJudgedRun as (files: string[], opts: object) => number)(subset, {
        ...opts, cwd: root, env, quiet: true, log: quiet,
        spawn: (cmd: string, args: string[], options: object) => spawnSync(cmd, args, options),
        args: ["--test", "--import", import.meta.resolve("tsx"), ...(opts.pool ? [pool.POOL_ISOLATION_FLAG as string] : [])],
      });
    const record = join(root, "record.json");
    const readFile = () => 'import test from "node:test";\n';
    const { status } = runShardWithPool(files, { fast: files, root, readFile, run, log: quiet, env: { [pool.LEAK_HANDOFF_ENV as string]: record } });
    assert.equal(status, 0);
    const handed = parseLeakRecord(readFileSync(record, "utf8"));
    assert.deepEqual(handed.failed, ["test/c.test.ts"], "a todo test's failure fails no run and names no file");
    assert.deepEqual(searchLeak(files, { poolMs: 60_000, failed: handed.failed, run: run as Run, log: quiet }), { leaker: "test/b.test.ts", victim: "test/c.test.ts" });

    assert.deepEqual(parseLeakRecord('{"version":1,"poolMs":1,"pooled":["test/a.test.ts"]}').failed, [], "a record from before this change still runs");
    for (const failed of ['"test/a.test.ts"', '["--import=./x.ts"]']) {
      assert.throws(() => parseLeakRecord(`{"version":1,"poolMs":1,"pooled":["test/a.test.ts"],"failed":${failed}}`), /not a list|not a test file path/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T17916 criterion 7: a test that fails only in a long run is reported on its own, and no other file is blamed", () => {
  // The case on main: a grant that expires 60 s after its file loads, in a pool that reaches its test minutes later.
  const late = at(150);
  const longRun: Run = (files, { onVerdict }) => {
    const failedFiles = files.length > 80 && files.includes(late) ? [late] : [];
    onVerdict?.({ failedFiles, tests: files.length });
    return failedFiles.length;
  };
  const found = searchLeak(POOLED, { poolMs: 60_000, failed: [late], log: quiet, run: longRun });
  assert.deepEqual(found, { leaker: null, victim: late });
  assert.match(describeFinding("ci-shard 4/8", found), /f150\.test\.ts fails in the shared pool and no single file breaks it/);
});
