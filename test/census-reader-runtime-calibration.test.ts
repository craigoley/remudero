import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test, type TestContext } from "node:test";
import { FAST_GATE_CENSUS_REMEASURE_MARGIN } from "#src/lib/ci-parity.js";
import { gitRepo } from "#test/helpers/git-repo.js";
// @ts-ignore executable gate module.
import { CENSUS_SNAPSHOT_ENV, censusReaderBudget, censusSnapshotListedPaths, listAdmittedCensusMembers, main as censusMain, readCensusSnapshot, runCensusSuitesViaChild, snapshotReaderContext } from "#scripts/census-precheck.mjs";
import { discoverSourceTextReaders, SOURCE_TEXT_READER_PROBE_ARGV, snapshotReaderGit, translateProbePattern } from "#src/lib/source-text-readers.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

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

test("source-reader snapshot dispatch reports unavailable calibration instead of dropping the policy", (t) => {
  const repo = fixture(t), path = join(repo.dir, "snapshot.json"), messages: string[] = [];
  writeFileSync(path, JSON.stringify({ version: 1, root: repo.dir, mergeBase: repo.git("rev-parse", "HEAD"),
    headPaths: [FILE], basePaths: [FILE], baseBlobs: { [FILE]: "old source" }, mainBlobs: {},
    instrumentSurface: [], instrumentExclusions: {} }));
  const prior = process.env.RMD_CENSUS_SNAPSHOT; process.env.RMD_CENSUS_SNAPSHOT = path;
  t.mock.method(console, "error", (...parts: unknown[]) => { messages.push(parts.join(" ")); });
  try {
    assert.equal(censusMain(["--root", repo.dir], {
      admitted: () => [{ testFile: FILE, script: "", walks: ["test/"], structural: true, readerRuntimePolicy: POLICY }],
      runSuites: () => { assert.fail("an unqualified snapshot adapter must not start a child"); },
    }), 2);
    assert(messages.some(line => line.includes("source-reader runtime calibration is unavailable in git-free snapshot mode")));
  } finally {
    if (prior === undefined) delete process.env.RMD_CENSUS_SNAPSHOT; else process.env.RMD_CENSUS_SNAPSHOT = prior;
  }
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
  const harness = await import("#src/run-task.js");
  const written = harness.writeFixCensusSnapshot(dir, () => {});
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

function snapshotWithFile(t: TestContext) {
  const tree = snapshotTree(t), file = join(tree.dir, "snapshot.json");
  writeFileSync(file, JSON.stringify(tree.snapshot));
  const env = { PATH: process.env.PATH ?? "", [CENSUS_SNAPSHOT_ENV]: file };
  const context = () => snapshotReaderContext(tree.snapshot, tree.dir, ["node", "--test", FILE], { env });
  return { ...tree, file, env, context };
}

test("W1-T15795 criterion 3: snapshot reader context digest is stable across reruns", (t) => {
  const { context, dir, snapshot } = snapshotWithFile(t);
  const first = context();
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(context(), first);
  // The snapshot file is an input of the digest, so a context without it is another context.
  assert.notEqual(snapshotReaderContext(snapshot, dir, ["node", "--test", FILE], { env: { PATH: process.env.PATH ?? "" } }), first);
});

test("W1-T15795 criterion 4: snapshot reader context digest changes when a snapshot input changes", (t) => {
  const { context, dir, file, snapshot } = snapshotWithFile(t);
  const first = context();
  writeFileSync(file, JSON.stringify({ ...snapshot, mergeBase: "moved" }));
  const afterSnapshot = context();
  assert.notEqual(afterSnapshot, first);
  writeFileSync(join(dir, FILE), "export const changed = 2;\n");
  assert.notEqual(context(), afterSnapshot);
});

test("W1-T15795 criterion 5: snapshot reader context digest spawns no git", (t) => {
  const { context, dir } = snapshotWithFile(t);
  const { shims, marker } = gitShim(dir);
  assert.match(withPath(shims, context), /^[0-9a-f]{64}$/);
  assert.throws(() => lstatSync(marker), { code: "ENOENT" }, "a git process was spawned");
});
