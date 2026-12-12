import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test, type TestContext } from "node:test";
import { FAST_GATE_CENSUS_REMEASURE_MARGIN } from "#src/lib/ci-parity.js";
import { gitRepo } from "#test/helpers/git-repo.js";
// @ts-ignore executable gate module.
import { censusReaderBudget, main as censusMain, runCensusSuitesViaChild, runSnapshotReaders, snapshotReaderContext } from "#scripts/census-precheck.mjs";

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
const SNAPSHOT_ENV = "RMD_CENSUS_SNAPSHOT";
const READER_SOURCE = (body: string) => `import { test } from "node:test";\nimport assert from "node:assert/strict";\n${body}\n`;
const STUB = "test/rules/every-applies-to-skill-is-selectable-and-bounded.test.ts";
const MEMBERS = () => [{ testFile: FILE, script: "", walks: ["test/"], structural: true, readerRuntimePolicy: POLICY }];

function snapshotRound(t: TestContext, body = 'test("reader works", () => assert.equal(1, 1));', base: string | null = null) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-snapshot-reader-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "test")); mkdirSync(join(dir, "node_modules"));
  writeFileSync(join(dir, FILE), READER_SOURCE(body));
  // Any diff joins this git-free rule suite (its trigger reads no file); a passing stub keeps it out of the verdict.
  mkdirSync(join(dir, "test", "rules"));
  const stub = READER_SOURCE('test("stub", () => assert.equal(1, 1));');
  writeFileSync(join(dir, STUB), stub);
  const path = join(dir, "snapshot.json");
  writeFileSync(path, JSON.stringify({ version: 1, root: dir, mergeBase: "base", headPaths: [FILE, STUB],
    basePaths: [STUB, ...(base === null ? [] : [FILE])],
    baseBlobs: { [STUB]: stub, ...(base === null ? {} : { [FILE]: READER_SOURCE(base) }) }, mainBlobs: {},
    instrumentSurface: [], instrumentExclusions: {} }));
  const lines: string[] = [], errors: string[] = [];
  t.mock.method(console, "log", (...parts: unknown[]) => { lines.push(parts.join(" ")); });
  t.mock.method(console, "error", (...parts: unknown[]) => { errors.push(parts.join(" ")); });
  const run = () => {
    // The reader history lives under HOME; a fixture round keeps it inside its own tree.
    const prior = [process.env[SNAPSHOT_ENV], process.env.HOME]; process.env[SNAPSHOT_ENV] = path; process.env.HOME = dir;
    try {
      return censusMain(["--root", dir], { admitted: MEMBERS, runSuites: () => { assert.fail("a snapshot round starts no git-derived child"); } });
    } finally {
      if (prior[0] === undefined) delete process.env[SNAPSHOT_ENV]; else process.env[SNAPSHOT_ENV] = prior[0];
      if (prior[1] === undefined) delete process.env.HOME; else process.env.HOME = prior[1];
    }
  };
  const record = (prefix: string) => JSON.parse(lines.filter((line) => line.startsWith(prefix)).at(-1)!.slice(prefix.length));
  return { dir, path, lines, errors, run, record };
}

test("a git-free snapshot calibrates a source-reader suite and reports its verdict measured", (t) => {
  const round = snapshotRound(t);
  assert.equal(round.run(), 0, round.errors.join("\n"));
  const calibration = round.record("census-reader-calibration: "), runtime = round.record("census-reader-runtime: ");
  assert.equal(calibration.file, FILE);
  assert.equal(runtime.file, FILE);
  assert.deepEqual(runtime.cases, ["0:reader works"]);
  assert.equal(runtime.context, calibration.context);
  assert.equal(existsSync(join(round.dir, ".git")), false);
  assert.equal(round.errors.some((line) => /NOT MEASURED|NOT STARTED/.test(line)), false);
});

test("a git-free snapshot refuses a source-reader red on the round's tree by name", (t) => {
  // The base blob passes: a merge-base rerun would clear the red, so a refusal proves there was none.
  const round = snapshotRound(t, 'test("reader fails", () => assert.equal(1, 2));', 'test("reader works", () => assert.equal(1, 1));');
  assert.equal(round.run(), 1, round.errors.join("\n"));
  assert(round.errors.some((line) => line.includes(`census-suite: ${FILE} fails`)), round.errors.join("\n"));
  assert.equal(round.errors.some((line) => /NOT MEASURED/.test(line)), false);
  assert.equal(round.lines.some((line) => line.startsWith("census-reader-runtime: ")), false, "a red reader is never qualified");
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
  assert.match(round.record("census-reader-calibration: ").context, /^[0-9a-f]{64}$/);
  // The context the adapter hands the child runner follows the tree: it holds while nothing moves and changes with a file.
  const contexts: string[] = [];
  const options = { env: { PATH: "/none" } };
  runSnapshotReaders({ files: [FILE], root: round.dir, readerRuntimePolicy: POLICY, snapshotPath: round.path,
    run: (input: { readContext: (root: string, child: string[], options: object) => string }) => {
      contexts.push(input.readContext(round.dir, ["node"], options), input.readContext(round.dir, ["node"], options));
      writeFileSync(join(round.dir, "test", "added.test.ts"), "export {};\n");
      contexts.push(input.readContext(round.dir, ["node"], options));
      return [];
    } });
  assert.equal(contexts[0], contexts[1]);
  assert.notEqual(contexts[2], contexts[0]);
});

test("a git-spawning source-reader in a snapshot round is named NOT MEASURED by its file", (t) => {
  for (const body of [
    'import { execFileSync } from "node:child_process"; test("reads git", () => { execFileSync("git", ["--version"]); });',
    'import { spawnSync } from "node:child_process"; test("reads git", () => assert.equal(spawnSync("git", ["--version"]).status, 0));',
  ]) {
    const round = snapshotRound(t, body);
    assert.equal(round.run(), 2, round.errors.join("\n"));
    assert(round.errors.some((line) => line.includes("census suites NOT MEASURED") && line.includes(`${FILE}: git-free snapshot cannot tell its red from git's absence`)),
      round.errors.join("\n"));
    assert.equal(round.errors.some((line) => line.includes(`census-suite: ${FILE} fails`)), false);
  }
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

test("a snapshot reader whose calibration cannot complete is NOT MEASURED with its reason and never passes", (t) => {
  const skipped = snapshotRound(t, 'test("reader skipped", { skip: true }, () => {});');
  assert.equal(skipped.run(), 2, skipped.errors.join("\n"));
  assert(skipped.errors.some((line) => line.includes("census suites NOT MEASURED") && line.includes(`${FILE}: `) && line.includes("UNKNOWN")),
    skipped.errors.join("\n"));
  assert.equal(skipped.lines.some((line) => line.startsWith("census-reader-runtime: ")), false);
  assert.equal(skipped.lines.some((line) => line.includes("census-precheck: OK")), false);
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
  const context = () => snapshotReaderContext(snapshot, dir, ["node", "--test", FILE], { env: { PATH: process.env.PATH ?? "" } });
  return { dir, snapshot, context };
}

test("W1-T15588 criterion 1: the snapshot reader context is computed with git absent from PATH", (t) => {
  const { dir, context } = snapshotTree(t);
  const shims = join(dir, "shims"), marker = join(dir, "git-was-spawned");
  mkdirSync(shims);
  writeFileSync(join(shims, "git"), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`, { mode: 0o755 });
  const prior = process.env.PATH; process.env.PATH = shims;
  try {
    assert.match(context(), /^[0-9a-f]{64}$/);
  } finally {
    if (prior === undefined) delete process.env.PATH; else process.env.PATH = prior;
  }
  assert.throws(() => lstatSync(marker), { code: "ENOENT" }, "a git process was spawned");
});

test("W1-T15588 criterion 2: the snapshot reader context changes when a census file changes and holds when nothing does", (t) => {
  const { dir, context } = snapshotTree(t);
  const first = context();
  assert.equal(context(), first);
  writeFileSync(join(dir, FILE), "export const changed = 1;\n");
  const second = context();
  assert.notEqual(second, first);
  assert.equal(context(), second);
  writeFileSync(join(dir, "test", "added.test.ts"), "export {};\n");
  assert.notEqual(context(), second);
});

test("W1-T15588 criterion 3: the snapshot reader context refuses a regular file as the dependency donor", (t) => {
  const { dir, context } = snapshotTree(t);
  writeFileSync(join(dir, "node_modules"), "not a donor");
  assert.throws(context, /not a directory donor/);
});
