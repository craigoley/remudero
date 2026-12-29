/**
 * W1-T6108 — a child process a test spawns writes its coverage under that test's own directory, and
 * the impact map credits the child's executed blocks to the suite that spawned it.
 *
 * The first test runs CI's coverage invocation (`--experimental-test-coverage --test --import tsx
 * --import ./test/setup/tmp-hygiene.ts`) over a fixture tree, so what is proved is the runner's own
 * temp-directory copy as well as the setup's redirect: the child's report must survive that copy,
 * carry its spawning suite, and still count in the merged lcov.
 *
 * NODE_V8_COVERAGE: the fixture runner is given a coverage directory of its OWN on purpose — that
 * directory is the thing under test. The merger children inherit this process's (so their coverage
 * is credited here); none of them is a nested test runner.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Namespace imports, so the file LOADS where these exports do not exist yet and each test fails on
// its own assertion there, rather than the whole file failing to link.
import * as impactMap from "#src/lib/test-impact-map.js";
import type { ImpactArmContext, ImpactMap } from "#src/lib/test-impact-map.js";
import * as hygiene from "#test/setup/tmp-hygiene.js";
// @ts-expect-error -- plain .mjs script, no type declarations
import * as ratchet from "#scripts/coverage-merge-ratchet.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TSX = import.meta.resolve("tsx");
const SETUP = join(REPO_ROOT, "test", "setup", "tmp-hygiene.ts");
const MERGER = join(REPO_ROOT, "scripts", "coverage-merge-ratchet.mjs");

const SPAWNER = "test/spawner.test.ts";
const GIT_ONLY = "test/git-only.test.ts";
const BLANKS = "test/blanks.test.ts";

/** src/child.mjs — run ONLY by the spawner's child, never loaded by a suite itself. */
const CHILD_MJS = [
  'import { writeFileSync } from "node:fs";', //            1
  "export function childOnly(n) {", //                       2
  "  return n + 1;", //                                      3
  "}", //                                                    4
  "export function neverRun(n) {", //                        5
  "  return n - 1;", //                                      6
  "}", //                                                    7
  'if (process.argv[2] === "run") {', //                    8
  "  childOnly(1);", //                                      9
  '  writeFileSync(process.argv[3], process.env.NODE_V8_COVERAGE ?? "");', // 10
  "}", //                                                    11
  "",
].join("\n");

const SUITES = new Map([
  [SPAWNER, [
    'import { execFileSync, spawnSync } from "node:child_process";',
    'const r = spawnSync(process.execPath, ["src/child.mjs", "run", "observed.txt"], { encoding: "utf8" });',
    "if (r.status !== 0) throw new Error(r.stderr);",
    'execFileSync("git", ["--version"]);',
    "",
  ].join("\n")],
  [GIT_ONLY, 'import { execFileSync } from "node:child_process";\nexecFileSync("git", ["--version"]);\n'],
  [BLANKS, [
    'import { spawnSync } from "node:child_process";',
    'spawnSync(process.execPath, ["src/child.mjs"], { env: { ...process.env, NODE_V8_COVERAGE: "" } });',
    "",
  ].join("\n")],
]);

function buildFixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rmd-t6108-child-coverage-")));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "test"));
  mkdirSync(join(dir, "raw"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
  copyFileSync(join(REPO_ROOT, ".nvmrc"), join(dir, ".nvmrc"));
  writeFileSync(join(dir, "src/child.mjs"), CHILD_MJS);
  for (const [path, text] of SUITES) writeFileSync(join(dir, path), text);
  // CI's own coverage flags, over the fixture's three suites, with a raw directory of their own.
  const run = spawnSync(process.execPath, [
    "--enable-source-maps", "--experimental-test-coverage", "--test-coverage-exclude=test/**",
    "--test-reporter=lcov", "--test-reporter-destination=runner.lcov",
    "--test", "--import", TSX, "--import", SETUP, ...SUITES.keys(),
  ], { cwd: dir, encoding: "utf8", env: { ...process.env, NODE_V8_COVERAGE: join(dir, "raw"), NODE_TEST_CONTEXT: undefined } });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.doesNotMatch(run.stderr, /Could not clean up code coverage/, "the runner copied its whole coverage directory");
  return { dir, raw: join(dir, "raw") };
}

const fixture = buildFixture();
test.after(() => rmSync(fixture.dir, { recursive: true, force: true }));

/** The merger, as CI runs it, in the fixture tree. Its own coverage is inherited, so it counts. */
function merger(args: string[], node: string[] = ["--expose-internals"]) {
  const r = spawnSync(process.execPath, [...node, MERGER, ...args], { cwd: fixture.dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

function readMap(name: string): ImpactMap {
  return JSON.parse(readFileSync(join(fixture.dir, name), "utf8")) as ImpactMap;
}

test("W1-T6108: the child writes under its suite's directory, and its report lands beside a record naming that suite", () => {
  const observed = readFileSync(join(fixture.dir, "observed.txt"), "utf8");
  assert.match(observed, new RegExp(`${hygiene.CHILD_COVERAGE_DIR_PREFIX}[^/]+/active/test/spawner\\.test\\.ts$`), `the child inherited ${observed}`);
  const names = readdirSync(fixture.raw);
  const records = names.filter((n) => n.startsWith("rmd-v8-children-"));
  assert.equal(records.length, 1, `exactly the spawner moved child reports: ${names.join(", ")}`);
  const record = JSON.parse(readFileSync(join(fixture.raw, records[0]!), "utf8")) as { format: string; suite: string; reports: string[] };
  assert.equal(record.format, hygiene.CHILD_COVERAGE_RECORD_FORMAT);
  assert.equal(record.suite, SPAWNER);
  assert.ok(record.reports.length >= 1);
  for (const report of record.reports) {
    assert.ok(names.includes(report), `${report} moved back into the flat directory`);
    const text = readFileSync(join(fixture.raw, report), "utf8");
    assert.match(text, /src\/child\.mjs/, `${report} is the child's own report`);
  }
  assert.deepEqual(names.filter((n) => !/^coverage-\d+-\d{13}-\d+\.json$/.test(n) && !records.includes(n)), [], "nothing else is left in it");
  // Every suite's own report is still in the flat directory, where it always was.
  for (const suite of SUITES.keys()) {
    assert.ok(names.some((n) => n.startsWith("coverage-") && readFileSync(join(fixture.raw, n), "utf8").includes(suite)), `${suite}'s own report`);
  }
});

test("W1-T6108: the impact map credits the child's executed blocks to the spawning suite, from compact and raw coverage alike", async () => {
  merger(["--compact-output", "compact", "raw"]);
  merger(["--impact-map", "map.json", "--sha", "f".repeat(40), "--source-root", fixture.dir, "compact"], ["--import", TSX]);
  const map = readMap("map.json");
  const spawner = map.suites.indexOf(SPAWNER);
  assert.ok(spawner >= 0);
  const child = map.files["src/child.mjs"];
  assert.ok(child, `src/child.mjs is in the map: ${Object.keys(map.files).join(", ")}`);
  assert.deepEqual(child.loadedBy, [spawner], "the child's load is the spawner's");
  assert.deepEqual(child.functions.find((r) => r[0] === 2 && r[1] === 4)?.slice(2), [spawner], "childOnly() is credited to the spawner");
  assert.deepEqual(child.functions.find((r) => r[0] === 5 && r[1] === 7)?.slice(2), [], "neverRun() to nobody");
  assert.deepEqual(map.spawnCredited, [spawner], "only the spawner is credited with a child's report");
  // The raw directory, read without compaction, credits the same.
  const cwd = process.cwd();
  process.chdir(fixture.dir);
  try {
    const r = await ratchet.writeImpactMap([fixture.raw], "map-raw.json", { sha: "s", sourceRoot: fixture.dir });
    assert.equal(r.spawnCredited, 1);
  } finally {
    process.chdir(cwd);
  }
  assert.deepEqual(readMap("map-raw.json").files["src/child.mjs"], child);
});

test("W1-T6108: the merged lcov still counts the child's coverage, as the runner's own lcov does", () => {
  merger(["--output", "merged.lcov", "raw"]);
  for (const lcov of ["merged.lcov", "runner.lcov"]) {
    const text = readFileSync(join(fixture.dir, lcov), "utf8");
    const record = text.split("end_of_record").find((r) => r.includes("SF:src/child.mjs"));
    assert.ok(record, `${lcov} has src/child.mjs`);
    assert.match(record, /^FNDA:1,childOnly$/m, `${lcov} counts the child's call`);
    assert.match(record, /^DA:3,1$/m, `${lcov} counts the child's line`);
  }
});

test("W1-T6108: a suite that only spawns git is not a spawner, and a credited spawner is selected by what its child executed", () => {
  const files = new Map([...SUITES, ["src/child.mjs", CHILD_MJS], ["src/never.mjs", "export const n = 1;\n"]]);
  assert.deepEqual([...impactMap.spawningSuites(files)].sort(), [BLANKS, SPAWNER], "git-only spawns no repo code");
  assert.deepEqual([...impactMap.uncreditableSpawners(files)], [BLANKS]);
  const map = readMap("map.json");
  const diffOf = (path: string, hunk: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${hunk}\n`;
  const arm = (diffText: string, over: Partial<ImpactMap> = {}, ctx: Partial<ImpactArmContext> = {}) => impactMap.impactArmSelection(
    { map: { ...map, ...over }, diffText, drift: { distance: 0, changedSinceMap: [] }, baseText: (p) => files.get(p) },
    { changed: ["src/child.mjs"], files, floor: [...SUITES.keys()], pathReaders: [], pathNamers: [], recent: [], fallback: [], ...ctx },
  );
  const reasons = (a: ReturnType<typeof arm>) => a.reasons.join("\n");
  // An edit inside childOnly(): the spawner is selected because its child executed it.
  const executed = arm(diffOf("src/child.mjs", "@@ -3 +3 @@\n-  return n + 1;\n+  return n + 2;"));
  assert.deepEqual(executed.suites, [BLANKS, SPAWNER]);
  assert.match(reasons(executed), /test\/spawner\.test\.ts: executed src\/child\.mjs:2-4/);
  assert.match(reasons(executed), /test\/blanks\.test\.ts: sets NODE_V8_COVERAGE for its children/);
  // An edit inside neverRun(): nobody executed it; only the suite whose children blank coverage rides.
  const unexecuted = arm(diffOf("src/child.mjs", "@@ -6 +6 @@\n-  return n - 1;\n+  return n - 2;"));
  assert.deepEqual(unexecuted.suites, [BLANKS], "neither the credited spawner nor the git-only suite is force-selected");
  // A map from before attribution, or one that credits the spawner nothing, still selects it.
  const { spawnCredited: _drop, ...old } = map;
  const legacy = impactMap.impactArmSelection(
    { map: old as ImpactMap, diffText: diffOf("src/child.mjs", "@@ -6 +6 @@\n-a\n+b"), drift: { distance: 0, changedSinceMap: [] }, baseText: (p) => files.get(p) },
    { changed: ["src/child.mjs"], files, floor: [...SUITES.keys()], pathReaders: [], pathNamers: [], recent: [], fallback: [] },
  );
  assert.match(reasons(legacy), /spawner\.test\.ts: spawns children the map cannot credit \(it predates child attribution\)/);
  assert.doesNotMatch(reasons(legacy), /git-only/);
  assert.match(reasons(arm(diffOf("src/child.mjs", "@@ -6 +6 @@\n-a\n+b"), { spawnCredited: [] })), /spawner\.test\.ts: spawns repo code but the map credits it no child report/);
  // A file no process loaded on the map's sha: the floor's code spawners cover it.
  const unloaded = arm(diffOf("src/never.mjs", "@@ -1 +1 @@\n-export const n = 1;\n+export const n = 2;"), {}, { changed: ["src/never.mjs"] });
  assert.match(reasons(unloaded), /spawner\.test\.ts: spawns repo code and src\/never\.mjs is loaded by no process/);
  assert.doesNotMatch(reasons(unloaded), /git-only/);
});

test("W1-T6108: the redirect applies only to a suite's main thread under coverage, and a bad record is refused by name", () => {
  const cwd = REPO_ROOT;
  const script = join(REPO_ROOT, "test", "x.test.ts");
  assert.equal(hygiene.redirectChildCoverage({}, { script, cwd }), undefined, "no coverage, no redirect");
  assert.equal(hygiene.redirectChildCoverage({ NODE_V8_COVERAGE: "/c" }, { script, cwd, mainThread: false }), undefined, "a worker keeps its parent's");
  assert.equal(hygiene.redirectChildCoverage({ NODE_V8_COVERAGE: `/t/${hygiene.CHILD_COVERAGE_DIR_PREFIX}1-0-a/test/y.test.ts` }, { script, cwd }), undefined, "a suite's child keeps its suite's");
  assert.equal(hygiene.redirectChildCoverage({ NODE_V8_COVERAGE: "/c" }, { script: join(REPO_ROOT, "src", "cli.ts"), cwd }), undefined, "not a suite");
  const out = mkdtempSync(join(tmpdir(), "rmd-t6108-flat-"));
  try {
    const env: NodeJS.ProcessEnv = { NODE_V8_COVERAGE: out };
    const redirect = hygiene.redirectChildCoverage(env, { script, cwd });
    assert.ok(redirect);
    assert.equal(env.NODE_V8_COVERAGE, redirect.childDir);
    assert.ok(redirect.childDir.endsWith(join("test", "x.test.ts")));
    writeFileSync(join(redirect.childDir, "coverage-1-0000000000000-0.json"), "{}");
    writeFileSync(join(redirect.childDir, "unrelated.txt"), "");
    assert.deepEqual(hygiene.flattenChildCoverage(redirect, () => 1234567890123), ["coverage-1-0000000000000-0.json"]);
    assert.deepEqual(readdirSync(out).sort(), ["coverage-1-0000000000000-0.json", `rmd-v8-children-${process.pid}-1234567890123.json`]);
    // A late writer (a thread holding the redirected value) lands flat, through the link.
    assert.equal(lstatSync(redirect.childDir).isSymbolicLink(), true);
    writeFileSync(join(redirect.childDir, "coverage-2-0000000000000-1.json"), "{}");
    assert.ok(readdirSync(out).includes("coverage-2-0000000000000-1.json"));
    const empty = hygiene.redirectChildCoverage({ NODE_V8_COVERAGE: out }, { script, cwd });
    assert.ok(empty);
    assert.deepEqual(hygiene.flattenChildCoverage(empty), [], "no child, no record");
    assert.equal(readdirSync(out).filter((n) => n.startsWith("rmd-v8-children-")).length, 1);
    assert.equal(ratchet.childSuitesIn(out).get(join(out, "coverage-1-0000000000000-0.json")), "test/x.test.ts");
    writeFileSync(join(out, `rmd-v8-children-${process.pid}-1234567890124.json`), JSON.stringify({ format: hygiene.CHILD_COVERAGE_RECORD_FORMAT, suite: "src/x.ts", reports: [] }));
    assert.throws(() => ratchet.childSuitesIn(out), /is not a valid rmd-v8-child-suites-v1 record/);
    assert.throws(() => ratchet.childSuitesIn(join(out, "missing")), /cannot read raw coverage directory/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("W1-T6108: child reports can land immediately before and after the coverage handoff", (t) => {
  const out = mkdtempSync(join(tmpdir(), "rmd-t6108-late-child-coverage-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const redirect = hygiene.redirectChildCoverage({ NODE_V8_COVERAGE: out }, {
    script: join(REPO_ROOT, "test", "x.test.ts"), cwd: REPO_ROOT,
  });
  assert.ok(redirect);
  t.after(() => rmSync(redirect.root, { recursive: true, force: true }));

  const before = "coverage-3-0000000000000-2.json";
  const after = "coverage-4-0000000000000-3.json";
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    const handoff = to === join(redirect.root, "active");
    if (handoff) writeFileSync(join(redirect.childDir, before), "{}");
    rename(from, to);
    if (handoff) writeFileSync(join(redirect.childDir, after), "{}");
  });

  assert.deepEqual(hygiene.flattenChildCoverage(redirect, () => 1234567890125), [before]);
  assert.deepEqual(readdirSync(out).sort(), [before, after, `rmd-v8-children-${process.pid}-1234567890125.json`]);
  assert.equal(ratchet.childSuitesIn(out).get(join(out, before)), "test/x.test.ts");
});

/** A suite redirect over a fresh flat coverage folder, plus a hook that fires after each scan of the old collection folder. */
function lateWriterRedirect(t: import("node:test").TestContext, afterScan: (pass: number, dir: string) => void) {
  const out = mkdtempSync(join(tmpdir(), "rmd-t13375-late-coverage-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const redirect = hygiene.redirectChildCoverage({ NODE_V8_COVERAGE: out }, {
    script: join(REPO_ROOT, "test", "x.test.ts"), cwd: REPO_ROOT,
  });
  assert.ok(redirect);
  t.after(() => rmSync(redirect.root, { recursive: true, force: true }));
  const readdir = fs.readdirSync;
  let pass = 0;
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof fs.readdirSync>) => {
    const listed = readdir(...args);
    if (args[0] === redirect.collectionDir) afterScan(pass++, redirect.collectionDir);
    return listed;
  });
  return { out, redirect };
}

test("W1-T13375 criterion 1: a coverage report written after the first scan is moved too and the flatten finishes", (t) => {
  const first = "coverage-5-0000000000000-4.json";
  const late = "coverage-6-0000000000000-5.json";
  const { out, redirect } = lateWriterRedirect(t, (pass, dir) => {
    if (pass === 0) writeFileSync(join(dir, late), "{}");
  });
  writeFileSync(join(redirect.collectionDir, first), "{}");

  assert.deepEqual(hygiene.flattenChildCoverage(redirect, () => 1234567890126), [first, late]);
  assert.deepEqual(readdirSync(out).sort(), [first, late, `rmd-v8-children-${process.pid}-1234567890126.json`]);
  assert.deepEqual(readdirSync(redirect.collectionDir), [], "nothing is left behind in the old folder");
});

test("W1-T13375 criterion 2: every report is kept, and a folder that keeps refilling past the retry bound still fails loudly", (t) => {
  let written = 0;
  const { out, redirect } = lateWriterRedirect(t, (_pass, dir) => {
    writeFileSync(join(dir, `coverage-7-0000000000000-${written++}.json`), "{}");
  });
  writeFileSync(join(redirect.collectionDir, "coverage-7-0000000000000-900.json"), "{}");
  written++;

  assert.throws(() => hygiene.flattenChildCoverage(redirect), /was still receiving coverage reports after \d+ drain passes/);
  t.mock.restoreAll(); // the scan hook must not fire on this test's own reads
  const kept = readdirSync(out).filter((name) => name.startsWith("coverage-"));
  const left = readdirSync(redirect.collectionDir);
  assert.ok(kept.length >= 2, "reports from earlier passes were moved, not dropped");
  assert.equal(kept.length + left.length, written, "every report written is either in the suite's folder or still on disk, none deleted");
});

test("W1-T19927: a thread its suite never ends is credited to that suite, though its report comes after the handoff", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rmd-t19927-late-thread-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["src", "test", "raw"]) mkdirSync(join(dir, name));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
  writeFileSync(join(dir, "src/thread.mjs"), [
    'import { parentPort } from "node:worker_threads";', // 1
    "function threadOnly(n) {", //                          2
    "  return n + 1;", //                                   3
    "}", //                                                 4
    "parentPort.postMessage(threadOnly(1));", //            5
    "setInterval(() => {}, 1000);", //                      6
    "",
  ].join("\n"));
  const suite = "test/leaves-a-thread.test.ts";
  writeFileSync(join(dir, suite), [
    'import { once } from "node:events";',
    'import { Worker } from "node:worker_threads";',
    'const thread = new Worker(new URL("../src/thread.mjs", import.meta.url));',
    'await once(thread, "message");',
    "thread.unref();",
    "",
  ].join("\n"));
  const run = spawnSync(process.execPath, ["--import", TSX, "--import", SETUP, suite],
    { cwd: dir, encoding: "utf8", env: { ...process.env, NODE_V8_COVERAGE: join(dir, "raw"), NODE_TEST_CONTEXT: undefined } });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);

  const raw = join(dir, "raw");
  const report = readdirSync(raw).find((name) => name.startsWith("coverage-") && readFileSync(join(raw, name), "utf8").includes('"threadOnly"'));
  assert.ok(report, "the thread wrote its report");
  assert.equal(ratchet.childSuitesIn(raw).has(join(raw, report)), false, "no record names it, so only its process can");
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    await ratchet.writeImpactMap([raw], "map.json", { sha: "s", sourceRoot: dir });
  } finally {
    process.chdir(cwd);
  }
  const map = JSON.parse(readFileSync(join(dir, "map.json"), "utf8")) as ImpactMap;
  assert.deepEqual(map.suites, [suite]);
  assert.equal(map.orphanReports, 0);
  assert.deepEqual(map.files["src/thread.mjs"]?.functions.find((row) => row[0] === 2 && row[1] === 4)?.slice(2), [0], "threadOnly() is the suite's");
});

test("W1-T19927: a thread's report asks the main report of its own process, the nearest in time, and a main report asks none", (t) => {
  const out = mkdtempSync(join(tmpdir(), "rmd-t19927-main-reports-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const names = ["coverage-7-1000000000000-0.json", "coverage-7-1000000900000-0.json", "coverage-77-1000000500001-0.json", "coverage-7-1000000500000-1.json"];
  for (const name of names) writeFileSync(join(out, name), "{}");
  const mainReportOf = ratchet.mainReportsIn(out);
  assert.equal(mainReportOf(join(out, "coverage-7-1000000000100-2.json")), join(out, names[0]!));
  assert.equal(mainReportOf(join(out, "coverage-7-1000000899000-2.json")), join(out, names[1]!), "the pid was used again later");
  assert.equal(mainReportOf(join(out, names[0]!)), undefined, "a main report that names no suite stays without one");
  assert.equal(mainReportOf(join(out, "coverage-8-1000000000000-1.json")), undefined, "its process left no main report");
});
