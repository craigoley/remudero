// 283 of the 294 source diffs the push precheck judged from 2026-12-22 to 26 read `unavailable`: one changed hub file has
// more direct importers than the ceiling, so not even the test the diff brought ran. That test alone covered every added
// line of 10 of 14 merged pull requests.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { narrowListing, scopedCoverageBoundMs, type CoverageRun, type SuiteRerun } from "#src/lib/coverage-narrow.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { coveragePrecheck } from "#test/helpers/run-task-test.js";

const OWN = "test/own.test.ts";
const HUB = "src/hub.ts";
const suites = (n: number) => Array.from({ length: n }, (_, i) => `test/s${i}.test.ts`);
const run = (status: number | null, output = "", over: Partial<CoverageRun> = {}): CoverageRun => ({ status, output, timedOut: false, ...over });
const covered = run(0);
const gap = run(1, "diff-coverage: BLOCKED -- this diff adds source line(s) with zero covering tests:\n  - src/hub.ts:5");
const cut = run(null, "", { timedOut: true });
const TAP = `not ok 1 - adds two numbers\n  ---\n  location: '/w/${OWN}:3:1'\n  ...`;
const testFailed = run(1, `${TAP}\ndiff-coverage-local: the instrumented suite exited 1 -- this is a real test failure`);

/** The build's push of a diff of one file with `importers` other direct importers and its own test. Its reach is too wide unless one is given. */
async function precheck(t: TestContext, importers: number, results: CoverageRun[], rerun?: (at: string) => SuiteRerun, reach = suites(2000)) {
  const { dir } = ownedFixtureDir(t, "own-suites");
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, OWN), "");
  const did: string[] = [];
  const ran: string[][] = [];
  const verdict = await coveragePrecheck(dir, {
    changedFiles: () => [HUB, OWN, "test/removed.test.ts"],
    narrow: () => { did.push("listed"); return narrowListing({ own: [OWN], importers: new Map([[HUB, [OWN, ...suites(importers)]]]) }); },
    select: () => { did.push("selected"); return { suites: reach, fullRun: false, reasons: [], recentOnly: { floor: [] } }; },
    manifest: () => ({ thresholdMs: 5000, files: {} }),
    head: () => "abc123",
    run: (_wt, asked) => { did.push("ran"); ran.push(asked); return results.shift() ?? assert.fail("no more runs expected"); },
    rerun: async (_wt, _failing, at) => { did.push(at); return rerun?.(at) ?? assert.fail("no rerun expected"); },
  }, "fallback_push");
  return { did, ran, verdict, reason: "reason" in verdict ? verdict.reason : "" };
}

test("a diff whose own test covers its added lines is covered before any other suite is listed or run", async (t) => {
  const { did, ran, verdict } = await precheck(t, 900, [covered]);
  assert.deepEqual(did, ["ran"]);
  assert.deepEqual(ran, [[OWN]], "a removed test is not asked for");
  assert.deepEqual(verdict, { outcome: "covered", reason: "the diff's 1 own suite(s) cover every added src line", suites: 1 });
});

test("a gap the diff's own test leaves is no verdict: the importers still decide", async (t) => {
  const wider = await precheck(t, 3, [gap, covered]);
  assert.deepEqual(wider.ran, [[OWN], [OWN, ...suites(3)]]);
  assert.equal(wider.verdict.outcome, "covered");
  assert.equal((await precheck(t, 3, [gap, gap])).verdict.outcome, "uncovered-narrow");
  const hub = await precheck(t, 900, [gap]);
  assert.deepEqual(hub.ran, [[OWN]], "too many importers: nothing else runs");
  assert.equal(hub.verdict.outcome, "unavailable", "an older suite may cover the line, so the gap is not reported as one");
  const alone = await precheck(t, 0, [gap]);
  assert.deepEqual(alone.ran, [[OWN]], "a narrow run of the same suites is not made twice");
  assert.equal(alone.verdict.outcome, "uncovered-narrow", "and its gap still counts");
});

test("the diff's own test failing at its head is found although its file has too many importers", async (t) => {
  const failsAtHead = (at: string): SuiteRerun => (at === "head" ? { boundMs: 5000, r: testFailed } : { absent: true });
  const { did, verdict } = await precheck(t, 900, [testFailed], failsAtHead);
  assert.equal(verdict.outcome, "tests-failed");
  assert.deepEqual(did, ["ran", "head", "merge-base"]);
  const mainToo = await precheck(t, 3, [testFailed, testFailed], () => ({ boundMs: 5000, r: testFailed }));
  assert.equal(mainToo.verdict.outcome, "unavailable");
  assert.match(mainToo.reason, /main already fails test\/own\.test\.ts at the merge base/);
  assert.deepEqual(mainToo.did.filter((what) => what === "head" || what === "merge-base"), ["head", "merge-base"], "one answer serves both runs");
});

test("a narrow run that was cut off says so", async (t) => {
  assert.match((await precheck(t, 3, [gap, cut])).reason, /too wide to precheck quickly.*; the 4 own and direct-importer suite\(s\) timed out over its 200000ms bound$/);
  const refused = run(null, "", { spawnError: "no sandbox" });
  assert.match((await precheck(t, 3, [refused, refused])).reason, /own and direct-importer suite\(s\) spawn failed: no sandbox$/);
});

test("a scoped run may take the time its suite ceiling admits, and longer only when its suites measured longer", () => {
  assert.equal(scopedCoverageBoundMs(36_596, 2, 5000), 200_000, "24 suites were killed at 73,192 ms while they wrote their report");
  assert.equal(scopedCoverageBoundMs(0, 2, 5000), 200_000, "a new suite has no measured time");
  assert.equal(scopedCoverageBoundMs(150_000, 2, 5000), 300_000);
});

test("a build's wider run leaves out the importers of a file that its own tests already covered", async (t) => {
  const { dir } = ownedFixtureDir(t, "only-gaps");
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, OWN), "");
  const DONE = "src/done.ts";
  const precheckAt = async (site: string, reach: number, results: CoverageRun[]) => {
    const ran: string[][] = [];
    const verdict = await coveragePrecheck(dir, {
      changedFiles: () => [HUB, DONE, OWN],
      narrow: () => narrowListing({ own: [OWN], importers: new Map([[HUB, ["test/hub.test.ts"]], [DONE, ["test/done.test.ts"]]]),
        readers: new Map([[HUB, ["test/reads-hub.test.ts"]], [DONE, ["test/reads-done.test.ts"]]]) }),
      select: () => ({ suites: suites(reach), fullRun: false, reasons: [], recentOnly: { floor: [] } }),
      manifest: () => ({ thresholdMs: 5000, files: {} }),
      head: () => "abc123",
      run: (_wt, asked) => { ran.push(asked); return results.shift() ?? assert.fail("no more runs expected"); },
    }, site);
    return { verdict, wider: ran[1], runs: ran.length };
  };
  const all = ["test/done.test.ts", "test/hub.test.ts", OWN, "test/reads-done.test.ts", "test/reads-hub.test.ts"];
  const build = await precheckAt("fallback_push", 2000, [gap, gap]);
  assert.deepEqual(build.wider, ["test/hub.test.ts", OWN, "test/reads-hub.test.ts"]);
  assert.equal(build.verdict.outcome, "uncovered-narrow", "the gap is still reported");
  assert.deepEqual((await precheckAt("fallback_push", 3, [gap, covered])).wider, all, "a reach that fits decides, so nothing is left out");
  assert.deepEqual((await precheckAt("rung.fix_push", 2000, [gap, gap])).wider, all, "a fix round's push refuses on a failing importer, so it runs them all");
  assert.deepEqual((await precheckAt("fallback_push", 2000, [run(1, "no report"), covered])).wider, all, "a run that names no gap settles nothing");
});

test("a diff's own tests that ran out of time are not run again inside a wider run", async (t) => {
  const why = /; the diff's 1 own suite\(s\) timed out over its 200000ms bound: test\/own\.test\.ts$/;
  const tooWide = await precheck(t, 3, [cut]);
  assert.deepEqual(tooWide.ran, [[OWN]]);
  assert.equal(tooWide.verdict.outcome, "unavailable");
  assert.match(tooWide.reason, why);

  const fits = [OWN, ...suites(3)];
  const others = await precheck(t, 3, [cut, covered], undefined, fits);
  assert.deepEqual(others.ran, [[OWN], suites(3)], "a reach that fits runs without them");
  assert.equal(others.verdict.outcome, "covered");
  assert.match(others.reason, why, "and a pass still names them");
  const left = await precheck(t, 3, [cut, gap], undefined, fits);
  assert.equal(left.verdict.outcome, "unavailable", "they may cover the lines that the others leave");
  assert.match(left.reason, /^3 other scoped suite\(s\) leave added src lines uncovered; /);
  const alone = await precheck(t, 0, [cut], undefined, [OWN]);
  assert.deepEqual(alone.ran, [[OWN]]);
  assert.match(alone.reason, /^no other scoped suite gave an answer; /);

  const control = await precheck(t, 3, [gap, gap, gap], undefined, [...fits, "test/older.test.ts"]);
  assert.ok(control.ran[2]!.includes(OWN), "suites that ended in time stay in the reach");
});
