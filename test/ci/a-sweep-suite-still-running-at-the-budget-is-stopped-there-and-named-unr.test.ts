import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error untyped executable script
import { main, runSuite, SWEEP_BUDGET_MS, SWEEP_SHIFT_DAYS } from "#scripts/clock-sweep.mjs";

type ShardResults = {
  ran: string[];
  unreached: string[];
  results: { suite: string; failed: boolean; ms: number }[];
  drift: { suite: string; fuse: number; titles: string[]; detail: string }[];
  complete: boolean;
};

function sweepOptions(suites: string[], lines: string[]) {
  return {
    derive: () => suites,
    allSuites: () => suites,
    touchedAt: () => new Map(),
    readSuite: () => "",
    ceiling: 0,
    recorded: [],
    log: (line: string) => lines.push(line),
    write: (line: string) => lines.push(line),
  };
}

test("W1-T17337 criterion 1: a suite still running when the sweep budget ends is stopped at the budget", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-sweep-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const started = join(dir, "started");
  const finished = join(dir, "finished");
  writeFileSync(join(dir, "pending.test.ts"), `
    import { writeFileSync } from "node:fs";
    import { test } from "node:test";
    import { setTimeout } from "node:timers/promises";
    test("pending", async () => {
      writeFileSync(${JSON.stringify(started)}, "");
      await setTimeout(4500);
      writeFileSync(${JSON.stringify(finished)}, "");
    });
  `);
  const suite = relative(join(REPO_ROOT, "test"), join(dir, "pending"));
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { main, SWEEP_BUDGET_MS } from "#scripts/clock-sweep.mjs";
    const suite = process.argv[1];
    let first = true;
    process.exitCode = main({
      argv: ["--only", suite],
      allSuites: () => [suite],
      touchedAt: () => new Map(),
      now: () => {
        if (!first) return SWEEP_BUDGET_MS - 4000;
        first = false;
        return 0;
      },
    });
  `, suite], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: { ...process.env, NODE_V8_COVERAGE: "", NODE_TEST_CONTEXT: undefined },
    timeout: 15_000,
  });
  assert.ifError(child.error);
  assert.ok(existsSync(started), child.stdout + child.stderr);
  assert.equal(existsSync(finished), false, "the pending test must stop before it completes");
  assert.equal(child.status, 1, child.stdout + child.stderr);
});

test("W1-T17337 criterion 2: a stopped suite is named unreached and recorded neither as passed nor as failed", () => {
  const suites = ["alpha", "bravo", "charlie"];
  for (const argv of [[], ["--shard", "1/1", "--results-out", "results.json"]]) {
    const lines: string[] = [];
    const attempts: string[] = [];
    const snapshots: ShardResults[] = [];
    const code = main({
      ...sweepOptions(suites, lines),
      argv,
      now: () => 0,
      run: (suite: string) => {
        attempts.push(suite);
        return suite === "bravo"
          ? { failed: false, stopped: true, output: "not ok 1 - partial TAP\n" }
          : { failed: false, output: "" };
      },
      writeJson: (_path: string, value: ShardResults) => snapshots.push(value),
    });
    assert.equal(code, 1);
    assert.deepEqual(attempts, ["alpha", "bravo"]);
    const report = lines.join("\n");
    assert.match(report, /UNREACHED — 2 suite\(s\)[^\n]*: bravo, charlie/);
    assert.match(report, /\[\s*1\/3\] ok\s+alpha/);
    assert.doesNotMatch(report, /\[\s*[23]\/3\]|PASS —|WALL-CLOCK DRIFT/);
    if (argv.length > 0) {
      assert.equal(snapshots.length, 2, "only alpha earns a checkpoint before the final document");
      const final = snapshots.at(-1)!;
      assert.deepEqual(final.ran, ["alpha"]);
      assert.deepEqual(final.results, [{ suite: "alpha", failed: false, ms: 0 }]);
      assert.deepEqual(final.unreached, ["bravo", "charlie"]);
      assert.deepEqual(final.drift, []);
      assert.equal(final.complete, true);
    }
  }
});

test("W1-T17337 criterion 3: runSuite gives its child process the remaining budget as a timeout and reports a timed-out child as stopped", () => {
  let timeout: number | undefined;
  const result = runSuite("bravo", SWEEP_SHIFT_DAYS, (_file: string, _args: string[], options: { timeout?: number }) => {
    timeout = options.timeout;
    throw Object.assign(new Error("child exceeded its budget"), {
      code: "ETIMEDOUT",
      stdout: "partial TAP\n",
      stderr: "diagnostic\n",
    });
  }, 123);
  assert.equal(timeout, 123);
  assert.deepEqual(result, { failed: false, stopped: true, output: "partial TAP\ndiagnostic\n" });
});

test("W1-T17337 criterion 4: a suite that finishes inside the remaining budget is classified as before and receives that budget", () => {
  const lines: string[] = [];
  const calls: unknown[][] = [];
  const snapshots: ShardResults[] = [];
  let clock = 1000;
  const code = main({
    ...sweepOptions(["alpha", "bravo"], lines),
    argv: ["--shard", "1/1", "--results-out", "results.json"],
    now: () => clock,
    run: (...args: [string, number, undefined?, number?]) => {
      calls.push(args);
      const [suite, days] = args;
      if (days === SWEEP_SHIFT_DAYS) clock += suite === "alpha" ? 23 : 17;
      return { failed: suite === "bravo" && days >= 7, output: "" };
    },
    writeJson: (_path: string, value: ShardResults) => snapshots.push(value),
  });
  assert.equal(code, 0);
  assert.deepEqual(calls, [
    ["alpha", SWEEP_SHIFT_DAYS, undefined, SWEEP_BUDGET_MS],
    ["bravo", SWEEP_SHIFT_DAYS, undefined, SWEEP_BUDGET_MS - 23],
    ["bravo", 0],
    ["bravo", 1],
    ["bravo", 7],
  ]);
  const final = snapshots.at(-1)!;
  assert.deepEqual(final.ran, ["alpha", "bravo"]);
  assert.deepEqual(final.unreached, []);
  assert.deepEqual(final.results, [
    { suite: "alpha", failed: false, ms: 23 },
    { suite: "bravo", failed: true, ms: 17 },
  ]);
  assert.deepEqual(final.drift, [{ suite: "bravo", fuse: 7, titles: [], detail: "", cause: undefined, dateLiteral: undefined }]);
});
