/**
 * W1-T17605 — A RULE SUITE THAT FAILS NAMING A FILE ONLY THE PR ADDS IS THE PR'S OWN RED: NO PROBE OF MAIN COMES FIRST.
 *
 * The failure text below is what node 24's spec and TAP reporters printed for a real run of the host-capability census
 * over a new undeclared fixture. It goes through the reducer that cuts every hosted job log, and the file list through
 * the fold of GitHub's `pulls/{n}/files` pages, so both inputs have the shape the sweep reads in production.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { BASE_PROBE_RUNNING_REASON, DEFAULT_SWEEP_POLICY, drainDetachedSweepActions, prFileStatusesFromPullFiles, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { ciFailureRegionReducer } from "#src/lib/tick-read-worker.js";

type Row = Record<string, unknown>;
type BaseProbeResult = Awaited<ReturnType<NonNullable<SweepDeps["reproduceFailingTestsOnMain"]>>>;
type Failures = NonNullable<OpenPrView["ciFailures"]>;
const NOW = Date.now();
const RUNNER = "/home/runner/work/remudero/remudero";
const SUITE = "test/host-capability-fixtures.test.ts";
const OTHER_SUITE = "test/fixture-copy-census.test.ts";
const PLAIN_TEST = "test/sweep/some-behaviour.test.ts";
const ADDED = "test/learning/a-new-read-only-folder-fixture.test.ts";
const EXISTING = "test/learning/an-old-read-only-folder-fixture.test.ts";

const message = (named: string) => [
  "", `UNDECLARED host-capability fixture: chmod 0o500 in ${named}`,
  "  Prefer a uid-independent denial: a DIRECTORY at a file path (EISDIR, test/worker-credential-preflight.test.ts).",
  `  If it is genuinely needed, ADD AN ENTRY to DECLARED in ${SUITE}:`,
  "  The reason is the point — an entry without one is refused.", "+ actual - expected", "", "+ [", "+   {", "+     key: '0o500',", "+   }", "+ ]", "- []", ""];

/** One failing test as the spec reporter's closing `failing tests:` block prints it. */
const specBlock = (suite: string, named: string, title = "today's population is exactly what DECLARED says it is") => [
  `test at ${suite}:1:25976`, `✖ ${title} (1414.964875ms)`, "  AssertionError [ERR_ASSERTION]: ", ...message(named).slice(1).map((line) => `  ${line}`),
  `      at TestContext.<anonymous> (${RUNNER}/${suite}:760:10) {`,
  "    code: 'ERR_ASSERTION',", "    operator: 'deepStrictEqual',", "  }", ""];

/** The same failure as a test shard's TAP reporter prints it. */
const tapBlock = (suite: string, named: string) => [
  "not ok 1 - today's population is exactly what DECLARED says it is", "  ---", "  duration_ms: 1414.964875", "  type: 'test'",
  `  location: '${RUNNER}/${suite}:1:25976'`, "  failureType: 'testCodeFailure'", "  error: |-", ...message(named).map((line) => `    ${line}`),
  "  code: 'ERR_ASSERTION'", "  stack: |-", `    TestContext.<anonymous> (${RUNNER}/${suite}:760:10)`, "  ..."];

const region = (lines: readonly string[]) => {
  const reducer = ciFailureRegionReducer(60);
  for (const line of lines) reducer.push(`2026-12-21T01:18:45.0000000Z ${line}`);
  return reducer.finish();
};
/** The rule-checks job's log: one failing-tests block per failed suite, then the line that names every failed suite. */
const ruleChecks = (...suites: Array<{ suite: string; blocks: string[][] }>): Failures[number] => ({
  name: "rule-checks", conclusion: "FAILURE", logTail: region(["##[group]Run set -o pipefail", "##[endgroup]",
    ...suites.flatMap(({ suite, blocks }) => [`rule-checks: ${suite}`, "✔ another census rule (0.2ms)", "ℹ tests 2", "ℹ fail 1", "ℹ duration_ms 812.4",
      "", "✖ failing tests:", "", ...blocks.flat(), `rule-checks: ${suite}: 2100 ms`, `rule-checks: ${suite}: failed (1)`]),
    `rule-checks: failed suites: ${suites.map(({ suite }) => suite).join(" ")}`, "##[error]Process completed with exit code 1."]),
});
const shard = (suite: string, named: string): Failures[number] => ({
  name: "test-slow-shard (2/4)", conclusion: "FAILURE",
  logTail: region(["TAP version 13", "# Subtest: a census", ...tapBlock(suite, named), "1..1", "# tests 1", "# fail 1", "##[error]Process completed with exit code 1."]),
});

const files = (...rows: Array<[filename: string, status: string]>) => () =>
  prFileStatusesFromPullFiles([rows.map(([filename, status]) => ({ sha: "a".repeat(40), filename, status, additions: 9, deletions: 0, changes: 9 }))]);
const ADDS_IT = files(["src/lib/sweep.ts", "modified"], [ADDED, "added"]);

let passes = 0;
async function sweepOnce(ciFailures: Failures, readPrFileStatuses: SweepDeps["readPrFileStatuses"], history: (main: string) => Row[] = () => [], over: Partial<OpenPrView> = {}) {
  // A probe still running is shared by every later pass at the same main or over the same head, so each pass gets its own of both.
  const MAIN = (passes += 1).toString(16).padStart(40, "c");
  const HEAD = passes.toString(16).padStart(40, "f");
  const ts = new Date(NOW - 120 * 60_000).toISOString();
  const rows: Row[] = [
    ...["fix.base_refreshed", "sweep.base_red.refresh", "sweep.base_fixed.refresh", "refresh.clearance"].map((step) => ({ step, ts, pr_number: 1, outcome: "skipped" })),
    { step: "main.health.observed", ts, sha: MAIN, state: "green", failing_checks: [], decided_by_sha: "0".repeat(40) }, ...history(MAIN)];
  const dispatched: number[] = [];
  const probed: string[][] = [];
  const unanswered: Array<(result: BaseProbeResult) => void> = [];
  const view = (over: Partial<OpenPrView>): OpenPrView => ({
    prNumber: 9724, prUrl: "https://github.com/o/r/pull/9724", taskId: "W1-T9724", reviewState: "pending", checksState: "red", unmetCriteria: [],
    priorStrikes: 0, createdAt: new Date(NOW - 90 * 60_000).toISOString(), lastActivityAt: new Date(NOW - 60_000).toISOString(), headSha: HEAD,
    headRefName: "run-W1-T9724-1", autoMergeArmed: false, ...over });
  const deps: SweepDeps = {
    arm: () => {}, close: () => {}, escalate: () => {}, postReview: async () => {},
    dispatchFix: (pr) => { dispatched.push(pr.prNumber); },
    ledgerPath: "/dev/null/w1-t17605.ndjson", runId: "W1-T17605-test", now: () => NOW,
    readLedger: () => [...rows], appendLine: (_path, row) => { rows.push(row); }, readMainTip: () => MAIN,
    // The light pass's own setting, over a probe that is still building its tree when the pass ends.
    detachBaseProbe: true,
    reproduceFailingTestsOnMain: (_pr, suites) => { probed.push([...suites]); return new Promise<BaseProbeResult>((resolve) => { unanswered.push(resolve); }); },
    ...(readPrFileStatuses === undefined ? {} : { readPrFileStatuses }),
  };
  await runSweep([view({ ciFailures, ...over }), view({ prNumber: 6000, taskId: "W1-T6000", headSha: "e".repeat(40), checksState: "green", reviewState: "success" })],
    deps, DEFAULT_SWEEP_POLICY);
  const disposed = rows.findLast((row) => row.step === "sweep.disposed" && row.pr_number === 9724)!;
  // Answered once the pass is read: a daemon that restarts waits for every running probe, and the daemon tests share this process.
  for (const answer of unanswered) answer([]);
  await new Promise((resolve) => { setImmediate(resolve); });
  return { main: MAIN, dispatched, probed, disposed, standDown: String(disposed.stand_down_reason ?? "") };
}

const OWN_RED = () => ruleChecks({ suite: SUITE, blocks: [specBlock(SUITE, ADDED)] });

test("W1-T17605 criterion 1: a rule-suite red that names a path the PR adds dispatches its fix round and starts no main probe", async () => {
  for (const [shape, failures] of [["rule-checks", [OWN_RED()]], ["test shard", [shard(SUITE, ADDED)]], ["both", [OWN_RED(), shard(SUITE, ADDED)]]] as const) {
    const pass = await sweepOnce([...failures], ADDS_IT);
    assert.equal(pass.standDown, "", shape);
    assert.deepEqual(pass.dispatched, [9724], `${shape}: the fix round starts in this pass`);
    assert.deepEqual(pass.probed, [], `${shape}: no probe of main starts`);
    assert.deepEqual(pass.disposed.main_probe_skipped, [SUITE], `${shape}: the pass's row says why no probe ran`);
  }
});

test("W1-T17605 criterion 1: two failed rule suites that each name an added path start no probe either", async () => {
  const pass = await sweepOnce([ruleChecks({ suite: SUITE, blocks: [specBlock(SUITE, ADDED)] }), shard(OTHER_SUITE, ADDED)], ADDS_IT);
  assert.deepEqual([pass.dispatched, pass.probed], [[9724], []]);
});

test("W1-T17605 criterion 2: every other red is probed at main before any fix round, as before", async () => {
  const cases: Array<[why: string, failures: Failures, read: SweepDeps["readPrFileStatuses"], probed?: string[]]> = [
    ["the output names only a file main also has", [ruleChecks({ suite: SUITE, blocks: [specBlock(SUITE, EXISTING)] })], ADDS_IT],
    ["the named file is edited, not added", [OWN_RED()], files([ADDED, "modified"])],
    ["the named file is renamed, so main may hold its content", [OWN_RED()], files([ADDED, "renamed"])],
    ["the added file's name only begins the named one", [ruleChecks({ suite: SUITE, blocks: [specBlock(SUITE, `${ADDED}x`)] })], ADDS_IT],
    ["the named file sits under another folder", [ruleChecks({ suite: SUITE, blocks: [specBlock(SUITE, `packages/${ADDED}`)] })], ADDS_IT],
    ["a second failing test of the suite names no added file", [ruleChecks({ suite: SUITE, blocks: [specBlock(SUITE, ADDED), specBlock(SUITE, EXISTING, "a second rule")] })], ADDS_IT],
    ["the log names the added file outside the failing test", [{ name: "rule-checks", conclusion: "FAILURE",
      logTail: `${ruleChecks({ suite: SUITE, blocks: [specBlock(SUITE, EXISTING)] }).logTail}\nrule-checks: ${ADDED}` }], ADDS_IT],
    ["the failure text holds no failing-test block", [{ name: "rule-checks", conclusion: "FAILURE", logTail: `UNDECLARED ${ADDED}\nrule-checks: failed suites: ${SUITE}` }], ADDS_IT],
    ["the failing test is not a rule suite", [shard(PLAIN_TEST, ADDED)], ADDS_IT, [PLAIN_TEST]],
    ["one of two suites has no visible failing test", [ruleChecks({ suite: SUITE, blocks: [specBlock(SUITE, ADDED)] }, { suite: OTHER_SUITE, blocks: [] })], ADDS_IT, [SUITE, OTHER_SUITE]],
    ["one of two suites is main's to answer for", [OWN_RED(), shard(OTHER_SUITE, EXISTING)], ADDS_IT, [SUITE, OTHER_SUITE]],
    ["a plain test failed beside the suite", [OWN_RED(), shard(PLAIN_TEST, ADDED)], ADDS_IT, [SUITE, PLAIN_TEST]],
    ["the file list is empty", [OWN_RED()], files()],
    ["no file list can be read here", [OWN_RED()], undefined],
    ["the file list read fails", [OWN_RED()], () => { throw new Error("HTTP 502"); }],
    ["the file list payload is not a list", [OWN_RED()], () => prFileStatusesFromPullFiles({ message: "Not Found" })],
  ];
  for (const [why, failures, read, suites = [SUITE]] of cases) {
    const pass = await sweepOnce(failures, read);
    assert.deepEqual(pass.probed, [suites], `${why}: main is probed for the whole set`);
    assert.deepEqual(pass.dispatched, [], why);
    assert.ok(pass.standDown.includes(`${BASE_PROBE_RUNNING_REASON} at main ${pass.main}`), `${why}: ${pass.standDown}`);
    assert.equal(pass.disposed.main_probe_skipped, undefined, why);
  }
});

test("W1-T17605 criterion 2: a verdict main already has for the suite still decides the pass", async () => {
  const pass = await sweepOnce([OWN_RED()], ADDS_IT, (MAIN) => [{ step: "sweep.base_reproduction", pr_number: 1, head_sha: "9".repeat(40), main_sha: MAIN,
    verdict: "reproduced", files: [{ file: SUITE, outcome: "fails", duration_ms: 5, cached: false }] }]
    .map((row) => ({ ts: new Date(NOW - 60_000).toISOString(), ...row })));
  assert.deepEqual([pass.dispatched, pass.probed], [[], []]);
  assert.ok(pass.standDown.startsWith(`base red reproduced: ${SUITE} fail at main ${pass.main}`), pass.standDown);
});

test("W1-T17605: a head whose changed paths are known and hold none the output names reads no file list", async () => {
  let reads = 0;
  const read = () => { reads += 1; return ADDS_IT(); };
  const other = await sweepOnce([OWN_RED()], read, undefined, { changedFiles: ["src/lib/sweep.ts"] });
  assert.deepEqual([reads, other.probed, other.dispatched], [0, [[SUITE]], []]);
  const own = await sweepOnce([OWN_RED()], read, undefined, { changedFiles: ["src/lib/sweep.ts", ADDED] });
  assert.deepEqual([reads, own.probed, own.dispatched], [1, [], [9724]]);
});

test("W1-T17605: a file list that cannot be read is named on the pass's row", async () => {
  const pass = await sweepOnce([OWN_RED()], () => { throw new Error("HTTP 502"); });
  assert.deepEqual(pass.disposed.read_errors, ["file statuses: HTTP 502"]);
});

test("W1-T19083: no made-up probe of main is left running for a later test's daemon to wait on", async () => {
  const pass = await sweepOnce([OWN_RED()], undefined);
  assert.deepEqual(pass.probed, [[SUITE]], "the pass did start a probe");
  assert.deepEqual(await drainDetachedSweepActions({ boundMs: 0 }), []);
});
