import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { FAST_GATE_CENSUS_REMEASURE_MARGIN } from "#src/lib/ci-parity.js";
import { gitRepo } from "#test/helpers/git-repo.js";
// @ts-ignore executable gate module.
import { CENSUS_SNAPSHOT_ENV, censusReaderBudget, censusSnapshotListedPaths, censusSnapshotReaderContext, listAdmittedCensusMembers, main as censusMain, readCensusSnapshot, runCensusSuitesViaChild } from "#scripts/census-precheck.mjs";
import { discoverSourceTextReaders, SOURCE_TEXT_READER_PROBE_ARGV, snapshotReaderGit, translateProbePattern } from "#src/lib/source-text-readers.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { writeFixCensusSnapshot } from "#test/helpers/run-task-test.js";

// @not-a-rule-suite: exercises source-reader runtime calibration without walking a CI rule-suite population
// @census-reads: none — runtime contexts belong to isolated fixture repositories.
const POLICY = { floorMs: 1000, multiple: 4, remeasureMargin: FAST_GATE_CENSUS_REMEASURE_MARGIN };
const FILE = "test/reader.test.ts";
const PASS = "TAP version 13\nok 1 - reader works\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n";
const FAIL = `TAP version 13\nnot ok 1 - reader fails\n  ---\n  location: '${FILE}:1:1'\n  ...\n1..1\n# tests 1\n# pass 0\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n`;
// Niced fixture readers starve behind a loaded runner (flake screen, #12600); the wrap is not under test here.
const priority = { wrap: (file: string, args: string[]) => ({ file, args }) };

function fixture(t: TestContext, body = 'test("reader works", () => assert.equal(1, 1));') {
  const repo = gitRepo({ kind: "reader-runtime" });
  t.after(() => repo.cleanup());
  mkdirSync(join(repo.dir, "test"));
  writeFileSync(join(repo.dir, FILE), `import { test } from "node:test";\nimport assert from "node:assert/strict";\n${body}\n`);
  repo.git("add", "."); repo.git("commit", "--quiet", "-m", "reader input");
  return repo;
}

test("source-reader calibration prices that reader including startup, not seven unrelated durations", (t) => {
  const repo = fixture(t), time = [0, 9000, 9001, 9002, 18002], bounds: number[] = [];
  assert.deepEqual(runCensusSuitesViaChild({ root: repo.dir, files: [FILE], readerRuntimePolicy: POLICY, priority,
    now: () => time.shift()!, readContext: () => "same-runtime-input",
    run: (_f: string, _a: string[], options: { timeout: number }) => {
      bounds.push(options.timeout); return { status: 0, stdout: PASS };
    } }), []);
  assert.deepEqual(bounds, [120000, 36000]);
  assert.equal(time.length, 0);
});

test("source-reader runtime refuses absent stale malformed and other-context calibration", () => {
  const good = { context: "head-A", complete: true, passed: true, tests: 1, elapsedMs: 9000, finishedMs: 10000 };
  assert.equal(censusReaderBudget(good, "head-A", POLICY, 10001), 36000);
  for (const bad of [null, {}, { ...good, context: "head-B" }, { ...good, complete: false }, { ...good, passed: false },
    { ...good, tests: 0 }, { ...good, elapsedMs: NaN }, { ...good, elapsedMs: 0 }, { ...good, finishedMs: 10002 },
    { ...good, finishedMs: -120000 }]) assert.throws(() => censusReaderBudget(bad, "head-A", POLICY, 10001), /UNKNOWN/);
  for (const policy of [null, {}, { floorMs: 0, multiple: 4 }, { floorMs: 1000, multiple: NaN }]) {
    assert.throws(() => censusReaderBudget(good, "head-A", policy, 10001), /UNKNOWN/);
  }
  assert.equal(censusReaderBudget(good, "head-A", POLICY, 10001, 1.1), 39600);
  for (const margin of [0.9, NaN, Infinity]) assert.throws(() => censusReaderBudget(good, "head-A", POLICY, 10001, margin), /UNKNOWN/);
  assert.equal(censusReaderBudget({ ...good, elapsedMs: 31000 }, "head-A", POLICY, 10001), 120000);
  assert.throws(() => censusReaderBudget({ ...good, elapsedMs: 120001 }, "head-A", POLICY, 10001), /exceeded.*backstop/);
  assert.throws(() => censusReaderBudget(good, "head-A", { floorMs: Number.MAX_VALUE, multiple: 4 }, 10001), /UNKNOWN/);
});

test("source-reader calibration caps its budget rather than rejecting a healthy reader", (t) => {
  const repo = fixture(t), time = [0, 36000, 36001, 36002, 72002], bounds: number[] = [];
  assert.deepEqual(runCensusSuitesViaChild({ root: repo.dir, files: [FILE], readerRuntimePolicy: POLICY, priority,
    now: () => time.shift()!, readContext: () => "same-runtime-input", run: (_f: string, _a: string[], options: { timeout: number }) => {
      bounds.push(options.timeout); return { status: 0, stdout: PASS };
    } }), []);
  assert.deepEqual(bounds, [120000, 120000]);
  const overrun = [0, 36000, 36001, 36002, 157003, 157004, 278005];
  assert.throws(() => runCensusSuitesViaChild({ root: repo.dir, files: [FILE], readerRuntimePolicy: POLICY, priority,
    now: () => overrun.shift()!, readContext: () => "same-runtime-input", run: () => ({ status: 0, stdout: PASS }) }), /exceeded.*120000ms/);
});

test("source-reader calibration never retries a failed assertion or learns incomplete output", (t) => {
  const repo = fixture(t); let calls = 0;
  assert.deepEqual(runCensusSuitesViaChild({ root: repo.dir, files: [FILE], readerRuntimePolicy: POLICY, priority,
    readContext: () => "same", run: () => { calls++; return { status: 1, stdout: FAIL }; } }), [FILE]);
  assert.equal(calls, 1);
  for (const result of [
    { status: 0, stdout: PASS.replace("# skipped 0", "# skipped 1") },
    { status: 0, stdout: PASS.replace("# cancelled 0\n", "") },
    { status: 0, stdout: PASS.replace("# tests 1", "# tests 0") },
    { status: 0, stdout: "no summary" }, { status: 2, stdout: PASS },
    { status: null, signal: "SIGTERM", stdout: PASS }, { status: null, error: new Error("ETIMEDOUT") },
    { status: 0, stdout: PASS, outputComplete: false }, { status: 0, stdout: PASS + "# tests 1\n" },
  ]) assert.throws(() => runCensusSuitesViaChild({ root: repo.dir, files: [FILE], readerRuntimePolicy: POLICY,
    priority, readContext: () => "same", run: () => result }), /UNKNOWN|0 tests|summary|exited 2|SIGTERM|ETIMEDOUT|incomplete/);
});

test("source-reader calibration accepts only skips declared for this platform", (t) => {
  const repo = fixture(t, 'test("works here", () => assert.equal(1, 1));\ntest("Linux-only probe", { skip: process.platform !== "linux" }, () => assert.fail("not on this platform"));');
  const skipped = "TAP version 13\nok 1 - works here\nok 2 - Linux-only probe # SKIP\n1..2\n# tests 2\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n";
  const time = [0, 1000, 1001, 1002, 2002];
  assert.deepEqual(runCensusSuitesViaChild({ root: repo.dir, files: [FILE], platform: "darwin", readerRuntimePolicy: POLICY, priority,
    now: () => time.shift()!, readContext: () => "same", run: () => ({ status: 0, stdout: skipped }) }), []);
});

test("source-reader calibration still refuses unguarded or nonmatching platform skips", (t) => {
  const skipped = "TAP version 13\nok 1 - works here\nok 2 - Linux-only probe # SKIP\n1..2\n# tests 2\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n";
  for (const guard of ["", ', { skip: process.platform === "linux" }']) {
    const repo = fixture(t, `test("works here", () => assert.equal(1, 1));\ntest("Linux-only probe"${guard}, () => assert.fail("not on this platform"));`);
    assert.throws(() => runCensusSuitesViaChild({ root: repo.dir, files: [FILE], platform: "darwin", readerRuntimePolicy: POLICY, priority,
      readContext: () => "same", run: () => ({ status: 0, stdout: skipped }) }), /UNKNOWN: calibration has no complete unskipped pass/);
  }
});

test("source-reader qualification rejects source drift without another try", (t) => {
  const repo = fixture(t); let calls = 0;
  assert.throws(() => runCensusSuitesViaChild({ root: repo.dir, files: [FILE], readerRuntimePolicy: POLICY, priority,
    readContext: () => calls ? "changed" : "original", run: () => { calls++; return { status: 0, stdout: PASS }; } }), /inputs changed/);
  assert.equal(calls, 1);
  assert.throws(() => runCensusSuitesViaChild({ root: repo.dir, files: [FILE], priority,
    readerRuntimePolicy: { floorMs: 1000, multiple: 4 }, run: () => assert.fail("no child without a re-measure margin") }), /invalid calibration policy/);
});

// The fast gate refuses a RUNAWAY only after the run plus one re-measure within FAST_GATE_CENSUS_REMEASURE_MARGIN
// (ci-parity.ts); a loaded author host overran a 4000ms reader budget once on 2026-10-19 and the push was refused (PR 13042).
const OVERRAN = { status: null, error: Object.assign(new Error("native step exceeded 4000 ms"), { code: "ERR_AUTHOR_STEP_TIMEOUT" }) };

test("source-reader qualification re-measures one overrun and passes a re-measure within the fast gate's margin", (t) => {
  const repo = fixture(t), lines: string[] = [];
  t.mock.method(console, "log", (...parts: unknown[]) => { lines.push(parts.join(" ")); });
  for (const first of ["late", "stopped"]) {
    const time = first === "late" ? [0, 1000, 1001, 1002, 6002, 6003, 10303] : [0, 1000, 1001, 1002, 5002, 6003, 10303],
      bounds: number[] = [];
    assert.deepEqual(runCensusSuitesViaChild({ root: repo.dir, files: [FILE], readerRuntimePolicy: POLICY, priority,
      now: () => time.shift()!, readContext: () => "same", run: (_f: string, _a: string[], options: { timeout: number }) => {
        bounds.push(options.timeout);
        return bounds.length === 2 && first === "stopped" ? OVERRAN : { status: 0, stdout: PASS };
      } }), []);
    assert.deepEqual(bounds, [120000, 4000, 4400]);
    const runtime = JSON.parse(lines.filter((line) => line.startsWith("census-reader-runtime: ")).at(-1)!.slice(23));
    assert.equal(runtime.budgetMs, 4400);
    assert.equal(runtime.measuredMs, 4300);
    assert.match(runtime.remeasuredAfter, first === "late" ? /took 5000ms against 4000ms/ : /stopped at its 4000ms bound/);
  }
});

test("source-reader qualification refuses a reader that overruns both samples", (t) => {
  const repo = fixture(t);
  const late = [0, 1000, 1001, 1002, 6002, 6003, 11003];
  assert.throws(() => runCensusSuitesViaChild({ root: repo.dir, files: [FILE], readerRuntimePolicy: POLICY, priority,
    now: () => late.shift()!, readContext: () => "same", run: () => ({ status: 0, stdout: PASS }) }), /exceeded its 4000ms measured budget/);
  let calls = 0;
  assert.throws(() => runCensusSuitesViaChild({ root: repo.dir, files: [FILE], readerRuntimePolicy: POLICY, priority,
    readContext: () => "same", run: () => (calls++ === 0 ? { status: 0, stdout: PASS } : OVERRAN) }), /could not run to completion/);
});

test("source-reader calibration exercises real native context and children without a synthetic pass", (t) => {
  const repo = fixture(t);
  assert.deepEqual(runCensusSuitesViaChild({ root: repo.dir, files: [FILE], readerRuntimePolicy: POLICY, priority }), []);
  assert.throws(() => runCensusSuitesViaChild({ root: repo.dir, files: ["test/ghost.test.ts"], readerRuntimePolicy: POLICY, priority }), /ENOENT/);
  assert.throws(() => runCensusSuitesViaChild({ root: repo.dir, files: [FILE], readerRuntimePolicy: POLICY, timeoutMs: 4000 }), /no timeout override/);
  assert.throws(() => runCensusSuitesViaChild({ root: repo.dir, files: [FILE, FILE], readerRuntimePolicy: POLICY }), /one reader/);
});

test("source-reader calibration rejects a changed count or case identity even if both runs pass", (t) => {
  const repo = fixture(t);
  for (const changed of [PASS.replace("# tests 1", "# tests 2").replace("# pass 1", "# pass 2"), PASS.replace("reader works", "different reader")]) {
    let calls = 0;
    assert.throws(() => runCensusSuitesViaChild({ root: repo.dir, files: [FILE], readerRuntimePolicy: POLICY, priority,
      readContext: () => "same", run: () => ({ status: 0, stdout: calls++ === 0 ? PASS : changed }) }), /case inventory differs/);
    assert.equal(calls, 2);
  }
});

test("source-reader native context refuses a regular file disguised as the dependency donor", (t) => {
  const repo = fixture(t); writeFileSync(join(repo.dir, "node_modules"), "not a donor"); let calls = 0;
  assert.throws(() => runCensusSuitesViaChild({ root: repo.dir, files: [FILE], readerRuntimePolicy: POLICY, priority,
    run: () => { calls++; return { status: 0, stdout: PASS }; } }), /not a directory donor/);
  assert.equal(calls, 0);
});

// W1-T15909: a git-free snapshot round (no .git anywhere) admits a source reader and measures it over its own tree.
const READER_SOURCE = (body: string) => `import { test } from "node:test";\nimport assert from "node:assert/strict";\n${body}\n`;
const STUB = "test/rules/every-applies-to-skill-is-selectable-and-bounded.test.ts";
const MEMBERS = () => [{ testFile: FILE, script: "", walks: ["test/"], structural: true, readerRuntimePolicy: POLICY }];

function snapshotRound(t: TestContext, body = 'test("reader works", () => assert.equal(1, 1));', base: string | null = null,
  extra: Record<string, { head: string; base: string }> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-snapshot-reader-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "test")); mkdirSync(join(dir, "node_modules"));
  writeFileSync(join(dir, FILE), READER_SOURCE(body));
  // Any diff joins this git-free rule suite (its trigger reads no file); a passing stub keeps it out of the verdict.
  mkdirSync(join(dir, "test", "rules"));
  const stub = READER_SOURCE('test("stub", () => assert.equal(1, 1));');
  writeFileSync(join(dir, STUB), stub);
  const path = join(dir, "snapshot.json"), history = join(dir, "history.json");
  for (const [file, texts] of Object.entries(extra)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), texts.head);
  }
  const baseBlobs = { [STUB]: stub, ...(base === null ? {} : { [FILE]: READER_SOURCE(base) }),
    ...Object.fromEntries(Object.entries(extra).map(([file, texts]) => [file, texts.base])) };
  writeFileSync(path, JSON.stringify({ version: 1, root: dir, mergeBase: "base", headPaths: [...new Set([FILE, STUB, ...Object.keys(extra)])],
    basePaths: Object.keys(baseBlobs), baseBlobs, mainBlobs: {},
    instrumentSurface: [], instrumentExclusions: {} }));
  const lines: string[] = [], errors: string[] = [];
  t.mock.method(console, "log", (...parts: unknown[]) => { lines.push(parts.join(" ")); });
  t.mock.method(console, "error", (...parts: unknown[]) => { errors.push(parts.join(" ")); });
  const run = (admitted: typeof listAdmittedCensusMembers = MEMBERS) => {
    const prior = process.env[CENSUS_SNAPSHOT_ENV]; process.env[CENSUS_SNAPSHOT_ENV] = path;
    try {
      return censusMain(["--root", dir], { admitted, suiteHistoryPath: history,
        runSuites: () => { assert.fail("a snapshot round starts no git-derived child"); } });
    } finally {
      if (prior === undefined) delete process.env[CENSUS_SNAPSHOT_ENV]; else process.env[CENSUS_SNAPSHOT_ENV] = prior;
    }
  };
  const record = (prefix: string) => JSON.parse(lines.filter((line) => line.startsWith(prefix)).at(-1)!.slice(prefix.length));
  return { dir, path, history, lines, errors, run, record };
}

test("a source reader runs once in a git-free snapshot round", (t) => {
  const countsLog = "RMD_CENSUS_COUNTS_LOG";
  const body = `// @census-reads: test/ — fixture
    import { appendFileSync, readFileSync } from "node:fs";
    test("reader works", () => {
      assert.equal(readFileSync("test/reader-input.ts", "utf8"), 'export const tree = "head";');
      const count = JSON.parse(readFileSync(process.env.${countsLog}, "utf8").split("\\n")[0]);
      assert.equal(count.job, "census-precheck:counts");
      assert.equal(count.ok, true);
      appendFileSync("reader-runs", "head\\n");
    });`;
  const table = `export const CENSUS_ADMITTED_MEMBERS = [{testFile: ${JSON.stringify(STUB)}, script: "", walks: ["unused/"]}];
    export const FAST_GATE_CENSUS_REFERENCE_FLOOR_MS = ${POLICY.floorMs};
    export const FAST_GATE_CENSUS_RUNAWAY_MULTIPLE = ${POLICY.multiple};
    export const FAST_GATE_CENSUS_REMEASURE_MARGIN = ${POLICY.remeasureMargin};`;
  const discovery = `export * from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src/lib/source-text-readers.ts")).href)};`;
  const bodyOnBase = 'import { appendFileSync } from "node:fs"; test("base", () => appendFileSync(process.env.RMD_CENSUS_COUNTS_LOG + ".base", "base"));';
  const round = snapshotRound(t, body, bodyOnBase, {
    "test/reader-input.ts": { head: 'export const tree = "head";', base: 'export const tree = "base";' },
    "src/lib/ci-parity.ts": { head: table, base: table },
    "src/lib/source-text-readers.ts": { head: discovery, base: discovery },
    "package.json": { head: '{"type":"module"}', base: '{"type":"module"}' },
  });
  const log = join(round.dir, "counts.ndjson");
  const prior = process.env[countsLog];
  process.env[countsLog] = log;
  t.after(() => { if (prior === undefined) delete process.env[countsLog]; else process.env[countsLog] = prior; });
  assert.equal(round.run(listAdmittedCensusMembers), 0, round.errors.join("\n"));
  const single = round.record("census-reader-single-run: ");
  assert.equal(single.file, FILE);
  assert.deepEqual(single.cases, ["0:reader works"]);
  assert.equal(readFileSync(join(round.dir, "reader-runs"), "utf8"), "head\n", "a second run could only judge the reader's runtime");
  assert.equal(existsSync(round.history), false, "no runtime verdict is made, so none is recorded");
  assert.equal(existsSync(log + ".base"), false);
  assert.equal(round.lines.filter((line) => line.startsWith("census-reader-single-run: ")).length, 1);
  assert.equal(existsSync(join(round.dir, ".git")), false);
  assert.equal(round.errors.some((line) => /NOT MEASURED|NOT STARTED/.test(line)), false);
});

test("a git-free snapshot refuses a source-reader red on the round's tree by name", (t) => {
  const round = snapshotRound(t, 'test("reader fails", () => assert.equal(1, 2));', 'test("reader works", () => assert.equal(1, 1));');
  assert.equal(round.run(), 1, round.errors.join("\n"));
  assert(round.errors.some((line) => line.includes(`census-suite: ${FILE} fails`)), round.errors.join("\n"));
  assert.equal(round.errors.some((line) => /NOT MEASURED/.test(line)), false);
  assert.deepEqual(round.record("census-reader-single-run: ").cases, ["0:reader works"], "only the frozen base passes");
});

test("the reach ratchet and the gitFree joined suites run in snapshot mode as before", (t) => {
  const reach = "test/the-affected-suite-reach-ratchet.test.ts";
  const fail = `import { appendFileSync, readFileSync } from "node:fs";
    test("reader is red", () => {
      appendFileSync(process.env.RMD_TEST_SNAPSHOT_RUNS, "reader " + readFileSync("input.txt", "utf8") + "\\n");
      assert.fail("shared failure");
    });`;
  const recordRun = (label: string) => `import { appendFileSync } from "node:fs";
    test(${JSON.stringify(label)}, () => appendFileSync(process.env.RMD_TEST_SNAPSHOT_RUNS, ${JSON.stringify(label + "\n")}));`;
  const round = snapshotRound(t, fail, fail, {
    "input.txt": { head: "head", base: "base" },
    "src/lib/affected-suites.ts": { head: 'export const tree = "head";', base: 'export const tree = "base";' },
    [reach]: { head: READER_SOURCE(recordRun("reach")), base: READER_SOURCE(recordRun("reach")) },
    [STUB]: { head: READER_SOURCE(recordRun("gitFree")), base: READER_SOURCE(recordRun("gitFree")) },
  });
  // Keep the reader's suite unchanged and join it through a change to its read population.
  const admitted = () => MEMBERS().map((member) => ({ ...member, walks: ["input.txt"] }));
  const path = join(round.dir, "suite-runs");
  const prior = process.env.RMD_TEST_SNAPSHOT_RUNS;
  process.env.RMD_TEST_SNAPSHOT_RUNS = path;
  t.after(() => {
    if (prior === undefined) delete process.env.RMD_TEST_SNAPSHOT_RUNS; else process.env.RMD_TEST_SNAPSHOT_RUNS = prior;
  });
  assert.equal(round.run(admitted), 0, round.errors.join("\n"));
  assert.deepEqual(readFileSync(path, "utf8").trim().split("\n").sort(), ["gitFree", "reach", "reader base", "reader head"]);
});

test("the snapshot reader context hashes the working tree and spawns no git", (t) => {
  const round = snapshotRound(t);
  const outside = mkdtempSync(join(tmpdir(), "rmd-snapshot-reader-git-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const log = join(outside, "git-spawns");
  writeFileSync(join(outside, "git"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nexit 1\n`, { mode: 0o755 });
  const prior = process.env.PATH; process.env.PATH = `${outside}:${prior ?? ""}`;
  try {
    assert.equal(round.run(), 0, round.errors.join("\n"));
  } finally {
    if (prior === undefined) delete process.env.PATH; else process.env.PATH = prior;
  }
  assert.equal(existsSync(log), false, "a git process was spawned");
  // A snapshot run's context follows the tree: it holds while nothing moves and changes with a file.
  const context = () => censusSnapshotReaderContext(round.dir, ["node"], { env: { PATH: "/none", [CENSUS_SNAPSHOT_ENV]: round.path } });
  const first = context();
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(context(), first);
  writeFileSync(join(round.dir, "test", "added.test.ts"), "export {};\n");
  assert.notEqual(context(), first);
});

test("a snapshot reader child runs with git absent and a git spawn is never a pass", (t) => {
  for (const body of [
    'import { execFileSync } from "node:child_process"; test("reads git", () => { execFileSync("git", ["--version"]); });',
    'import { spawnSync } from "node:child_process"; test("reads git", () => assert.equal(spawnSync("git", ["--version"]).status, 0));',
    `import { spawnSync } from "node:child_process"; const start = spawnSync;
      test("would pass after catching git absence", () => assert.equal(start("git", ["--version"]).error?.code, "ENOENT"));`,
  ]) {
    const round = snapshotRound(t, body);
    assert.equal(round.run(), 2, round.errors.join("\n"));
    assert(round.errors.some((line) => line.includes("census suites NOT MEASURED") && line.includes(`${FILE}: git-free snapshot cannot tell its red from git's absence`)),
      round.errors.join("\n"));
    assert.equal(round.errors.some((line) => line.includes(`census-suite: ${FILE} fails`)), false);
    assert.equal(round.lines.some((line) => line.startsWith("census-reader-single-run: ")), false);
  }
});

test("a snapshot reader ends at its first git attempt and stays NOT MEASURED", (t) => {
  const round = snapshotRound(t, `import { spawnSync } from "node:child_process"; import { writeFileSync } from "node:fs";
    const start = spawnSync;
    test("asks git, then works on", () => {
      writeFileSync("before-git", "");
      start("git", ["--version"]);
      writeFileSync("after-git", "");
    });`);
  assert.equal(round.run(), 2, round.errors.join("\n"));
  assert.equal(existsSync(join(round.dir, "before-git")), true, "the reader ran up to its git attempt");
  assert.equal(existsSync(join(round.dir, "after-git")), false, "nothing after the attempt can give the round an answer");
  assert(round.errors.some((line) => line.includes("census suites NOT MEASURED") && line.includes(`${FILE}: `) &&
    line.includes("its child attempted to spawn git")), round.errors.join("\n"));
});

test("a snapshot reader whose own source spawns git is not started and stays NOT MEASURED", (t) => {
  const round = snapshotRound(t, `import { spawnSync } from "node:child_process"; import { writeFileSync } from "node:fs";
    writeFileSync("started", "");
    test("spawns git", () => assert.equal(spawnSync("git", ["--version"]).status, 0));`);
  assert.equal(round.run(), 2, round.errors.join("\n"));
  assert.equal(existsSync(join(round.dir, "started")), false);
  assert(round.errors.some((line) => line.includes("census suites NOT MEASURED") && line.includes(`${FILE}: `) &&
    line.includes("its source spawns git")), round.errors.join("\n"));

  // Only the round's own copy is settled by its source: a green base run still makes the round's red a refusal.
  const gitOnBase = 'const example = "spawnSync(\'git\')"; test("reader works", () => assert.ok(example));';
  const refused = snapshotRound(t, 'test("reader fails", () => assert.fail());', gitOnBase);
  assert.equal(refused.run(), 1, refused.errors.join("\n"));
  assert(refused.errors.some((line) => line.includes(`census-suite: ${FILE} fails`)), refused.errors.join("\n"));
});

test("without a snapshot the reader calibration keeps its git-derived context and refusal wording", (t) => {
  const repo = fixture(t), lines: string[] = [];
  t.mock.method(console, "log", (...parts: unknown[]) => { lines.push(parts.join(" ")); });
  const contexts = () => lines.filter((line) => line.startsWith("census-reader-calibration: ")).map((line) => JSON.parse(line.slice(27)).context);
  const calibrate = () => runCensusSuitesViaChild({ root: repo.dir, files: [FILE], readerRuntimePolicy: POLICY, priority,
    history: null, run: () => ({ status: 0, stdout: PASS }) });
  assert.deepEqual(calibrate(), []);
  assert.deepEqual(calibrate(), []);
  // An untracked file outside every census root moves only a context that reads git's untracked listing.
  writeFileSync(join(repo.dir, "scratch.txt"), "untracked\n");
  assert.deepEqual(calibrate(), []);
  const [first, second, third] = contexts();
  assert.equal(first, second);
  assert.notEqual(third, first);
  // The refusal still names the file in the existing wording, from the merge-base-caused run.
  writeFileSync(join(repo.dir, FILE), READER_SOURCE('test("reader fails", () => assert.equal(1, 2));'));
  const errors: string[] = [];
  t.mock.method(console, "error", (...parts: unknown[]) => { errors.push(parts.join(" ")); });
  assert.equal(censusMain(["--root", repo.dir, "--base", "HEAD"], { admitted: MEMBERS,
    runSuites: ({ root }: { root: string }) => (root === repo.dir ? [FILE] : []) }), 1, errors.join("\n"));
  assert(errors.some((line) => line.includes(`census-suite: ${FILE} fails — run node --test --import tsx ${FILE}`)), errors.join("\n"));
  assert.equal(errors.some((line) => /snapshot/.test(line)), false);
});

test("a snapshot reader whose one run is incomplete is NOT MEASURED and names the reader", (t) => {
  const skip = 'test("reader skipped", { skip: true }, () => {});';
  for (const [head, base] of [[skip, null], ['test("reader red", () => assert.fail());', skip]] as const) {
    const round = snapshotRound(t, head, base);
    assert.equal(round.run(), 2, round.errors.join("\n"));
    assert(round.errors.some((line) => line.includes("census suites NOT MEASURED") && line.includes(`${FILE}: `) && line.includes("UNKNOWN")),
      round.errors.join("\n"));
    assert.equal(round.lines.some((line) => line.startsWith("census-reader-single-run: ") && line.includes('"tests":0')), false);
    assert.equal(round.lines.some((line) => line.includes("census-precheck: OK")), false);
  }
  // A tree with no dependency donor cannot run its reader at all: the reason is the round's, never a pass.
  const bare = snapshotRound(t);
  rmSync(join(bare.dir, "node_modules"), { recursive: true });
  assert.equal(bare.run(), 2, bare.errors.join("\n"));
  assert(bare.errors.some((line) => line.includes("census suites NOT MEASURED") && line.includes("has no node_modules")), bare.errors.join("\n"));
  assert.equal(bare.lines.some((line) => line.includes("census-precheck: OK")), false);
});

test("source-reader calibration admits a healthy real nested proof beyond the unrelated four-second limit", (t) => {
  const repo = fixture(t, 'import { spawnSync } from "node:child_process"; test("nested proof", () => { const r = spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 4200)"]); assert.equal(r.status, 0); });');
  assert.deepEqual(runCensusSuitesViaChild({ root: repo.dir, files: [FILE], readerRuntimePolicy: POLICY, priority }), []);
});

test("source-reader native timeout preserves its started runaway and closed capture rather than reporting a pass", (t) => {
  // The timer counts startup, so the runaway gets the budget this host's measured healthy startup earns.
  const healthy = fixture(t), startedMs = performance.now();
  assert.deepEqual(runCensusSuitesViaChild({ root: healthy.dir, files: [FILE], priority }), []);
  const finishedMs = performance.now();
  const timeoutMs = censusReaderBudget({ context: "startup", complete: true, passed: true, tests: 1,
    elapsedMs: finishedMs - startedMs, finishedMs }, "startup", POLICY, finishedMs);
  const marker = "OWN_READER_RUNAWAY_STARTED";
  const repo = fixture(t, `import { writeFileSync } from "node:fs"; process.on("SIGTERM", () => {}); writeFileSync("started-control", ${JSON.stringify(marker)} + " " + process.pid); test("owned runaway", async () => new Promise(() => { setInterval(() => {}, 100); }));`);
  assert.throws(() => runCensusSuitesViaChild({ root: repo.dir, files: [FILE], timeoutMs, priority }), (error: Error) => {
    assert.match(error.message, new RegExp(`exceeded ${timeoutMs} ms.*capture retained at`));
    const dir = error.message.match(/capture retained at (.+)$/)![1];
    const native = JSON.parse(readFileSync(join(dir, "native.json"), "utf8"));
    assert.equal(native.error.code, "ERR_AUTHOR_STEP_TIMEOUT");
    assert.equal(native.outputComplete, false);
    assert.ok(native.finishedAt);
    const [started, pid] = readFileSync(join(repo.dir, "started-control"), "utf8").split(" ");
    assert.equal(started, marker);
    assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" }, "the SIGTERM-ignoring runaway outlived its capture");
    assert.equal(native.parentTracking.ownerPid, process.pid);
    assert.ok(Number.isSafeInteger(native.parentTracking.childPid) && native.parentTracking.childPid > 0);
    assert.throws(() => process.kill(native.parentTracking.childPid, 0), { code: "ESRCH" }, "the owned test runner must close as well as its runaway test-file child");
    const retained = lstatSync(dir);
    assert.ok(retained.isDirectory() && !retained.isSymbolicLink() && retained.uid === process.getuid!());
    rmSync(dir, { recursive: true }); // Only this closed, verified expected timeout fixture; failed assertions retain it.
    return true;
  });
});

// W1-T15588: a git-free snapshot tree (no .git anywhere) is the whole input of its calibration context.
function snapshotTree(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-snapshot-context-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, FILE), "export {};\n");
  const snapshot = { version: 1, root: dir, mergeBase: "base", headPaths: [FILE], basePaths: [], baseBlobs: {}, mainBlobs: {} };
  const file = join(dir, "snapshot.json");
  writeFileSync(file, JSON.stringify(snapshot));
  const env = { PATH: process.env.PATH ?? "", [CENSUS_SNAPSHOT_ENV]: file };
  const context = () => censusSnapshotReaderContext(dir, ["node", "--test", FILE], { env });
  return { dir, snapshot, file, env, context };
}

test("the census-precheck module exports one git-free snapshot calibration context and no snapshotReaderContext", async () => {
  // @ts-ignore executable gate module.
  const censusPrecheck = await import("#scripts/census-precheck.mjs");
  assert.equal(typeof censusPrecheck.censusSnapshotReaderContext, "function");
  assert.equal(Object.hasOwn(censusPrecheck, "snapshotReaderContext"), false);
});

test("W1-T15588 criterion 1: censusSnapshotReaderContext is computed with git absent from PATH", (t) => {
  const { dir, context, env } = snapshotTree(t);
  const { shims, marker } = gitShim(dir);
  env.PATH = shims;
  assert.match(withPath(shims, context), /^[0-9a-f]{64}$/);
  assert.throws(() => lstatSync(marker), { code: "ENOENT" }, "a git process was spawned");
  assert.equal(withPath(shims, () => spawnSync("git", ["--version"]).status), 1);
  assert.ok(lstatSync(marker).isFile(), "the control never reached the git shim");
});

test("W1-T15588 criterion 2: censusSnapshotReaderContext changes when a census file changes and holds when nothing does", (t) => {
  const { dir, context } = snapshotTree(t);
  const first = context();
  assert.equal(context(), first);
  writeFileSync(join(dir, "notes.md"), "outside the census roots\n");
  assert.equal(context(), first);
  writeFileSync(join(dir, FILE), "export const changed = 1;\n");
  const second = context();
  assert.notEqual(second, first);
  assert.equal(context(), second);
  writeFileSync(join(dir, "test", "added.test.ts"), "export {};\n");
  assert.notEqual(context(), second);
});

test("W1-T15588 criterion 3: censusSnapshotReaderContext refuses a regular file as the dependency donor", (t) => {
  const { dir, context } = snapshotTree(t);
  writeFileSync(join(dir, "node_modules"), "not a donor");
  assert.throws(context, /not a directory donor/);
});

test("the git-free snapshot calibration context digests with git absent and refuses a regular-file donor", (t) => {
  const { dir, context, env } = snapshotTree(t);
  const absentPath = join(dir, "absent-bin");
  env.PATH = absentPath;
  withPath(absentPath, () => {
    const error = spawnSync("git", ["--version"]).error;
    assert.ok(error && "code" in error);
    assert.equal(error.code, "ENOENT");
    assert.match(context(), /^[0-9a-f]{64}$/);
    writeFileSync(join(dir, "node_modules"), "not a donor");
    assert.throws(context, /not a directory donor/);
  });
});

// W1-T15795: the reader census's membership and the calibration context, served from the snapshot with no git.
function membershipTree(t: TestContext) {
  const repo = gitRepo({ kind: "snapshot-membership" });
  t.after(() => repo.cleanup());
  const put = (path: string, body: string) => {
    mkdirSync(join(repo.dir, path, ".."), { recursive: true });
    writeFileSync(join(repo.dir, path), body);
  };
  put("package.json", '{ "type": "module" }\n');
  put("src/x.ts", "export const x = 1;\n");
  put("src/lib/ci-parity.ts", "export const CENSUS_ADMITTED_MEMBERS = [{ testFile: 'test/a.test.ts', script: 'x', walks: ['src/'] }];\n" +
    "export const FAST_GATE_CENSUS_REFERENCE_FLOOR_MS = 1000;\nexport const FAST_GATE_CENSUS_RUNAWAY_MULTIPLE = 4;\n" +
    "export const FAST_GATE_CENSUS_REMEASURE_MARGIN = 1.1;\n");
  put("src/lib/source-text-readers.ts", `export * from ${JSON.stringify(new URL(`file://${REPO_ROOT}/src/lib/source-text-readers.ts`).href)};\n`);
  // Fixture suites read the fixture's own src/, spelled through `reading` so this file holds no src read of its own.
  const reading = (spacing: string, path: string) => `readFileSync${spacing}(${JSON.stringify(path)});\n`;
  put("test/a.test.ts", `import { readFileSync } from "node:fs";\n${reading("", "src/x.ts")}`);
  put("test/sub/b.test.ts", `// @census-reads: src/lib/ — fixture\n${reading("\t", "src/lib/ci-parity.ts")}`);
  put("test/split.test.ts", reading("\n", "src/x.ts"));
  put("test/plain.test.ts", "export {};\n");
  repo.git("add", ".");
  repo.git("commit", "--quiet", "-m", "membership input");
  put("test/untracked.test.ts", reading("", "src/lib/ci-parity.ts"));
  const paths = repo.git("ls-files", "--cached", "--others", "--exclude-standard").split("\n").filter(Boolean);
  const readFile = (path: string) => readFileSync(join(repo.dir, path), "utf8");
  return { dir: repo.dir, paths, readFile, put, git: repo.git };
}

function withPath<T>(path: string, body: () => T): T {
  const prior = process.env.PATH; process.env.PATH = path;
  try { return body(); } finally { if (prior === undefined) delete process.env.PATH; else process.env.PATH = prior; }
}

function gitShim(dir: string) {
  const shims = join(dir, "shims"), marker = join(dir, "git-was-spawned");
  mkdirSync(shims);
  writeFileSync(join(shims, "git"), `#!/bin/sh\n: > ${JSON.stringify(marker)}\nexit 1\n`, { mode: 0o755 });
  return { shims, marker };
}

test("W1-T15795 criterion 1: snapshot census membership matches the git-backed membership on the same fixture tree", async (t) => {
  const { dir, paths, readFile, put, git } = membershipTree(t);
  const viaGit = discoverSourceTextReaders(dir);
  assert.deepEqual(discoverSourceTextReaders(dir, snapshotReaderGit(paths, readFile)), viaGit);
  assert.deepEqual(viaGit.map((r) => r.testFile), ["test/a.test.ts", "test/sub/b.test.ts", "test/untracked.test.ts"]);
  const gitMembers = listAdmittedCensusMembers(dir);
  const snapshotMembers = listAdmittedCensusMembers(dir, spawnSync, { snapshotPaths: paths });
  assert.deepEqual(snapshotMembers, gitMembers);
  assert.ok(snapshotMembers.some((m: { testFile: string; structural?: boolean }) => m.testFile === "test/sub/b.test.ts" && m.structural));

  // The production path: the fix harness's real snapshot writer, read back through census-precheck's real reader.
  // Its census-root filter must not narrow the reader census's ls-files answer: suites that read docs/ and
  // tsconfig.json (outside every census root) stay members, as they do under git.
  const reading = (path: string) => `import { readFileSync } from "node:fs";\nreadFileSync(${JSON.stringify(path)});\n`;
  put(".gitignore", "state/\n");
  put("docs/guide.md", "# guide\n");
  put("tsconfig.json", "{}\n");
  put("test/docs.test.ts", `// @census-reads: docs/ — fixture\n${reading("docs/guide.md")}`);
  put("test/config.test.ts", `// @census-reads: tsconfig.json — fixture\n${reading("tsconfig.json")}`);
  git("add", "."); git("commit", "--quiet", "-m", "readers outside the census roots");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const written = writeFixCensusSnapshot(dir, () => {});
  assert.ok(written, "the production writer must produce a snapshot for this tree");
  const servedMembers = listAdmittedCensusMembers(dir, spawnSync,
    { snapshotPaths: censusSnapshotListedPaths(readCensusSnapshot(written)) });
  const liveMembers = listAdmittedCensusMembers(dir);
  for (const outside of ["test/docs.test.ts", "test/config.test.ts"]) {
    assert.ok(liveMembers.some((m: { testFile: string }) => m.testFile === outside), `git-backed membership admits ${outside}`);
  }
  assert.deepEqual(servedMembers, liveMembers);
});

test("W1-T15795 criterion 2: snapshot census membership runs with git absent from PATH", (t) => {
  const { dir, paths } = membershipTree(t);
  const { shims, marker } = gitShim(dir);
  const members = withPath(shims, () => listAdmittedCensusMembers(dir, spawnSync, { snapshotPaths: paths }));
  assert.ok(members.some((m: { testFile: string }) => m.testFile === "test/sub/b.test.ts"));
  assert.throws(() => lstatSync(marker), { code: "ENOENT" }, "a git process was spawned");
  // Positive control: the shim does stand in for git, so the git-backed read is the one that fails here.
  assert.throws(() => withPath(shims, () => listAdmittedCensusMembers(dir)), /exited 1|git/);
  assert.ok(lstatSync(marker).isFile(), "the control never reached the git shim");
});

test("W1-T15795 criterion 6: snapshot membership refuses an untranslatable probe construct by name", (t) => {
  const { paths, readFile } = membershipTree(t);
  const seam = snapshotReaderGit(paths, readFile);
  const probe = (pattern: string) => [...SOURCE_TEXT_READER_PROBE_ARGV.slice(0, 3), pattern, ...SOURCE_TEXT_READER_PROBE_ARGV.slice(4)];
  assert.doesNotThrow(() => translateProbePattern(SOURCE_TEXT_READER_PROBE_ARGV[3]));
  for (const [pattern, name] of [["a[[:alpha:]]b", "[[:alpha:]]"], ["[^[:space:]]x", "[:space:]"], ["\\<word", "\\<"], ["(a)\\1", "\\1"]]) {
    assert.throws(() => seam(probe(pattern)), (e: Error) => e.message.includes(`cannot translate the probe construct ${name}`), pattern);
    // Never a silent "no readers": discovery over the refusing seam throws instead of returning [].
    assert.throws(() => discoverSourceTextReaders("/unused", (args) => (args[0] === "grep" ? seam(probe(pattern)) : seam(args)), readFile),
      /cannot translate the probe construct/);
  }
  assert.throws(() => seam(["status", "--short"]), /cannot serve git status --short/);
  // An ls-files form the snapshot cannot answer refuses by name rather than listing the file set.
  assert.throws(() => seam(["ls-files", "--stage"]), /snapshot git cannot serve ls-files --stage/);
  assert.equal(seam(["ls-files", "--cached", "--others", "--exclude-standard"]), paths.join("\n"));
  assert.throws(() => seam(["grep", "--untracked", "-lE", "x", "--", "test/[ab].test.ts"]), /cannot translate the pathspec/);
});

test("W1-T15795 criterion 3: censusSnapshotReaderContext digest is stable across reruns", (t) => {
  const { context, dir } = snapshotTree(t);
  const first = context();
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(context(), first);
  assert.throws(() => censusSnapshotReaderContext(dir, ["node", "--test", FILE], { env: { PATH: process.env.PATH ?? "" } }), /no census snapshot file/);
});

test("W1-T15795 criterion 4: censusSnapshotReaderContext digest changes when a snapshot input changes", (t) => {
  const { context, dir, file, snapshot } = snapshotTree(t);
  const first = context();
  writeFileSync(file, JSON.stringify({ ...snapshot, mergeBase: "moved" }));
  const afterSnapshot = context();
  assert.notEqual(afterSnapshot, first);
  writeFileSync(join(dir, FILE), "export const changed = 2;\n");
  assert.notEqual(context(), afterSnapshot);
});

test("W1-T15795 criterion 5: censusSnapshotReaderContext digest spawns no git", (t) => {
  const { context, dir, env } = snapshotTree(t);
  const { shims, marker } = gitShim(dir);
  env.PATH = shims;
  assert.match(withPath(shims, context), /^[0-9a-f]{64}$/);
  assert.throws(() => lstatSync(marker), { code: "ENOENT" }, "a git process was spawned");
});
