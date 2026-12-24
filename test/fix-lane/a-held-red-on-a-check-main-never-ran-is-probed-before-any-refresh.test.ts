import assert from "node:assert/strict";
import test from "node:test";

import { BASE_REPRODUCTION_MAX_FILES, type BaseProbeFile, type BaseProbeResult } from "#src/lib/base-reproduction.js";
import {
  BASE_RED_REFRESH_STEP, BASE_RED_STOOD_DOWN_STEP, DEFAULT_SWEEP_POLICY, LIGHT_REFRESH_HANDOFF_FIELD, baseRedHistoryFromLedger,
  decideBaseRed, mainLatestRunFromLedger, runSweep, type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

// W1-T9375: `rule-checks` runs only on pull_request and merge_group, so a green main says nothing about it. A head held on
// that red was refreshed onto the new tip before any probe ran there: one CI run and one voided review per held PR per tip.

type Row = Record<string, unknown>;
type Probe = (files: readonly string[]) => BaseProbeResult | Promise<BaseProbeResult>;
const NOW = Date.now();
const [M0, M1, M2, M3] = ["0", "1", "2", "3"].map((c) => c.repeat(40)) as [string, string, string, string];
const SUITE = "test/clock-signature-census.test.ts";
const OTHER_SUITE = "test/fixture-copy-census.test.ts";
const SHARD_FILE = "test/daemon-tick.test.ts";
const MAIN_CHECKS = ["ci", "ci-shard (1/8)", "coverage-ratchet", "ci-gate"];

const mainRow = (sha: string, over: Row = {}): Row => ({
  step: "main.health.observed", sha, state: "green", failing_checks: [], observed_checks: MAIN_CHECKS, decided_by_sha: sha, ...over,
});
const ruleRed = (...suites: string[]) => ({ name: "rule-checks", logTail: `rule-checks: failed suites: ${suites.join(" ")}` });

/** #9724: its red was reproduced at M1. */
const reproducedPr = (over: Partial<OpenPrView> = {}): OpenPrView => ({
  prNumber: 9724, prUrl: "https://github.com/craigoley/remudero/pull/9724", taskId: "W1-T9724",
  reviewState: "pending", checksState: "red", unmetCriteria: [], priorStrikes: 0,
  createdAt: new Date(NOW - 90 * 60_000).toISOString(), lastActivityAt: new Date(NOW - 60_000).toISOString(),
  headSha: "f".repeat(40), headRefName: "run-W1-T9724-1", autoMergeArmed: false, ciFailures: [ruleRed(SUITE)], ...over,
});
/** #9800: it was stood down at M1 on the red another PR's probe recorded, and never probed itself. */
const stoodDownPr = (over: Partial<OpenPrView> = {}): OpenPrView => reproducedPr({
  prNumber: 9800, prUrl: "https://github.com/craigoley/remudero/pull/9800", taskId: "W1-T9800", headSha: "c".repeat(40),
  headRefName: "run-W1-T9800-1", ...over,
});
const green = (): OpenPrView => reproducedPr({ prNumber: 6000, taskId: "W1-T6000", headSha: "e".repeat(40), checksState: "green",
  reviewState: "success", ciFailures: [] });

const answer = (outcome: BaseProbeFile["outcome"], reason?: string): Probe => (files) =>
  files.map((file) => ({ file, outcome, duration_ms: 1, cached: false, ...(reason === undefined ? {} : { reason }) }));

function harness(over: Partial<SweepDeps> = {}) {
  // W1-T8533: unrelated PR history covers these PRs' entire lifetime for every refresh reader.
  const rows: Row[] = ["fix.base_refreshed", "sweep.base_red.refresh", "sweep.base_fixed.refresh", "refresh.clearance"]
    .map((step) => ({ step, ts: new Date(NOW - 120 * 60_000).toISOString(), pr_number: 1, outcome: "skipped" }));
  const fixed: number[] = [];
  const refreshed: number[] = [];
  const probed: string[] = [];
  let tip = M1;
  let probe = answer("fails");
  const deps: SweepDeps = {
    arm: () => {}, close: () => {}, escalate: () => {}, postReview: async () => {},
    dispatchFix: (pr) => {
      fixed.push(pr.prNumber);
      rows.push({ step: "fix.dispatch", task_id: pr.taskId, head_sha: pr.headSha, strike: 1 });
    },
    updateBranch: (pr) => { refreshed.push(pr.prNumber); return "updated"; },
    ledgerPath: "/dev/null/w1-t9375.ndjson", runId: "W1-T9375-test", now: () => NOW,
    readLedger: () => [...rows], appendLine: (_path, row) => { rows.push(row); }, readMainTip: () => tip,
    reproduceFailingTestsOnMain: async (_pr, files, sha) => { probed.push(...files.map((file) => `${file}@${sha}`)); return probe(files); },
    ...over,
  };
  return {
    rows, fixed, refreshed, probed,
    at(sha: string, next: Probe) { tip = sha; probe = next; rows.push(mainRow(sha)); probed.length = 0; },
    sweep: (...prs: OpenPrView[]) => runSweep([...prs, green()], deps, DEFAULT_SWEEP_POLICY),
    disposed: (pr: OpenPrView) => rows.findLast((row) => row.step === "sweep.disposed" && row.pr_number === pr.prNumber),
    reason(pr: OpenPrView) { return String(this.disposed(pr)?.stand_down_reason); },
  };
}

/** #9724's rule red reproduced at M1, whose own CI run had no verdict yet. */
async function heldAtM1(over: Partial<SweepDeps> = {}) {
  const h = harness(over);
  h.rows.push(mainRow(M1, { decided_by_sha: M0 }));
  await h.sweep(reproducedPr());
  assert.deepEqual([h.probed, h.fixed, h.refreshed], [[`${SUITE}@${M1}`], [], []], "held at M1");
  return h;
}

/** The ledger of a head stood down on `check` while main was red, with no probe of its own. */
function stoodDown(pr: OpenPrView, check: string, over: Partial<SweepDeps> = {}) {
  const h = harness(over);
  h.rows.push({ step: BASE_RED_STOOD_DOWN_STEP, pr_number: pr.prNumber, head_sha: pr.headSha, check_name: check, main_sha: M1 });
  return h;
}

test("W1-T9375: a reproduced rule red is probed at the next green main tip, never refreshed blind", async () => {
  const h = await heldAtM1();
  const pr = reproducedPr();
  h.at(M2, answer("fails"));
  await h.sweep(pr);
  assert.deepEqual(h.refreshed, [], "no refresh onto a main that still fails the suite");
  assert.deepEqual(h.probed, [`${SUITE}@${M2}`], "the probe ran at the new tip, on the failing suite alone");
  assert.deepEqual(h.fixed, [], "main's red sends no fix worker");
  assert.match(h.reason(pr), new RegExp(`^base red: rule-checks was held, and a probe at main ${M2} still fails ${SUITE} — .*the next main tip is probed again$`));
  assert.ok(h.rows.some((row) => row.step === "main.rule_checks.observed" && row.main_sha === M2 && row.state === "red"));

  await h.sweep(pr);
  await h.sweep(pr);
  assert.deepEqual([h.probed, h.refreshed, h.fixed], [[`${SUITE}@${M2}`], [], []], "one probe per tip, however many passes");

  // The hold's exit: the first tip that passes the suite refreshes the branch.
  h.at(M3, answer("passes"));
  await h.sweep(pr);
  assert.deepEqual([h.probed, h.refreshed, h.fixed], [[`${SUITE}@${M3}`], [9724], []]);
});

test("W1-T9375: a rule red stood down on a recorded main rule red is probed at the next green tip", async () => {
  const h = await heldAtM1();
  const pr = stoodDownPr();
  h.probed.length = 0;
  await h.sweep(pr);
  assert.deepEqual([...baseRedHistoryFromLedger(h.rows).stoodDown], [[`9800@${pr.headSha}`, "rule-checks"]]);
  assert.deepEqual(h.probed, [], "stood down on the recorded red, with no probe of its own");

  h.at(M2, answer("fails"));
  await h.sweep(pr);
  assert.deepEqual([h.probed, h.refreshed, h.fixed], [[`${SUITE}@${M2}`], [], []]);
});

test("W1-T9375: a clear probe at the new green tip refreshes the branch once", async () => {
  const h = await heldAtM1();
  h.at(M2, answer("passes"));
  await h.sweep(reproducedPr());
  assert.deepEqual([h.probed, h.refreshed, h.fixed], [[`${SUITE}@${M2}`], [9724], []]);
  assert.equal(h.rows.filter((row) => row.step === BASE_RED_REFRESH_STEP && row.pr_number === 9724).length, 1);
  await h.sweep(reproducedPr());
  assert.deepEqual(h.refreshed, [9724], "the same head is never refreshed twice");
});

test("W1-T9375: a check the main census observed is refreshed at the green tip without a probe", async () => {
  const pr = stoodDownPr({ ciFailures: [{ name: "coverage-ratchet", logTail: `not ok 1 - ${SHARD_FILE}` }] });
  const h = stoodDown(pr, "coverage-ratchet");
  h.at(M2, answer("fails"));
  await h.sweep(pr);
  assert.deepEqual([h.probed, h.refreshed, h.fixed], [[], [9800], []], "main's own green run is the observation");

  // A red reproduced at M1 on that same check, which main's run at M2 observed.
  const shardRed = reproducedPr({ ciFailures: [{ name: "coverage-ratchet", logTail: `not ok 1 - ${SHARD_FILE}` }] });
  // The same head with an unobserved red beside it: the check the refresh names is still the observed one.
  const both = reproducedPr({ ciFailures: [...shardRed.ciFailures!, ruleRed(SUITE)] });
  for (const held of [shardRed, both]) {
    const other = harness();
    other.rows.push({ step: "sweep.base_reproduction", pr_number: 9724, head_sha: held.headSha, main_sha: M1, verdict: "reproduced", files: [] });
    other.at(M2, answer("fails"));
    await other.sweep(held);
    assert.deepEqual([other.probed, other.refreshed, other.fixed], [[], [9724], []], held.ciFailures!.map((failure) => failure.name).join(" and "));
  }

  // rule-checks itself, once a probe at M2 put it in main's census.
  const ruled = stoodDown(stoodDownPr(), "rule-checks");
  ruled.rows.push({ step: "main.rule_checks.observed", main_sha: M2, state: "green", suites: [SUITE] });
  ruled.at(M2, answer("fails"));
  await ruled.sweep(stoodDownPr());
  assert.deepEqual([ruled.probed, ruled.refreshed, ruled.fixed], [[], [9800], []], "rule-checks observed at this tip");
});

test("W1-T9375: with no probe wired a held rule red still refreshes once main is green", async () => {
  const h = stoodDown(stoodDownPr(), "rule-checks", { reproduceFailingTestsOnMain: undefined });
  h.at(M2, answer("fails"));
  await h.sweep(stoodDownPr());
  assert.deepEqual([h.refreshed, h.fixed], [[9800], []]);
});

test("W1-T9375: a probe that cannot answer keeps the refresh, and never runs twice at one head and tip", async () => {
  const many = Array.from({ length: BASE_REPRODUCTION_MAX_FILES + 1 }, (_, i) => `test/rule-${i}-census.test.ts`);
  const cases: Array<[string, Probe, string[], number]> = [
    ["an unrunnable or timed-out file", answer("unrunnable", "timed out"), [SUITE], 1],
    ["a probe that throws", () => { throw new Error("worktree add failed"); }, [SUITE], 1],
    ["more files than one probe takes", answer("fails"), many, 0],
  ];
  for (const [what, probe, suites, ran] of cases) {
    const pr = stoodDownPr({ ciFailures: [ruleRed(...suites)] });
    const h = stoodDown(pr, "rule-checks");
    h.at(M2, probe);
    await h.sweep(pr);
    assert.deepEqual([h.probed.length, h.refreshed, h.fixed], [ran, [9800], []], what);

    // The refresh cannot be pressed on this surface, so the head stays through later passes at the same tip.
    const waiting = stoodDown(pr, "rule-checks", { updateBranch: undefined });
    waiting.at(M2, probe);
    for (let pass = 0; pass < 3; pass++) await waiting.sweep(pr);
    assert.equal(waiting.probed.length, ran, `${what}: no second probe`);
    assert.equal(waiting.rows.filter((row) => row.step === "sweep.base_reproduction").length, 1, what);
    assert.match(waiting.reason(pr), /main is green, but the branch refresh is unwired on this surface \(no updateBranch\)/, what);
  }
});

test("W1-T9375: an answer already cached for this tip decides without another probe", async () => {
  for (const [outcome, refreshed] of [["fails", []], ["passes", [9800]], ["unrunnable", [9800]]] as const) {
    const h = stoodDown(stoodDownPr(), "rule-checks");
    h.rows.push({ step: "sweep.base_reproduction", pr_number: 9918, head_sha: "9".repeat(40), main_sha: M2,
      verdict: outcome === "fails" ? "reproduced" : outcome === "passes" ? "clear" : "unrunnable",
      files: [{ file: SUITE, outcome, duration_ms: 1, cached: false }] });
    h.at(M2, answer("fails"));
    await h.sweep(stoodDownPr());
    assert.deepEqual([h.probed, h.refreshed, h.fixed], [[], refreshed, []], outcome);
  }
});

test("W1-T9375: a suite that still fails beside one that passes holds the head at that tip", async () => {
  const pr = stoodDownPr({ ciFailures: [ruleRed(SUITE, OTHER_SUITE)] });
  const h = stoodDown(pr, "rule-checks");
  h.at(M2, (files) => files.map((file) => ({ file, outcome: file === SUITE ? "passes" : "fails", duration_ms: 1, cached: false })));
  await h.sweep(pr);
  await h.sweep(pr);
  assert.deepEqual([h.probed, h.refreshed, h.fixed], [[`${SUITE}@${M2}`, `${OTHER_SUITE}@${M2}`], [], []]);
  assert.match(h.reason(pr), new RegExp(`still fails ${OTHER_SUITE} — `));
});

test("W1-T9375: a clear probe whose trial merge stays red sends the head to its own fix round", async () => {
  const merged: string[] = [];
  const h = stoodDown(stoodDownPr(), "rule-checks", {
    reproduceFailingTestsOnMerge: async (_pr, files) => { merged.push(...files); return answer("fails")(files); },
  });
  h.at(M2, answer("passes"));
  for (let pass = 0; pass < 2; pass++) {
    await h.sweep(stoodDownPr());
    assert.deepEqual([h.probed, h.refreshed], [[`${SUITE}@${M2}`], []], "the recorded clear reading never presses the refused refresh");
  }
  assert.equal(h.fixed[0], 9800);
  assert.deepEqual(merged, [SUITE], "one trial merge for this head and tip");
});

test("W1-T9375: a head whose own clear probe put rule-checks in the census is still judged on that answer", async () => {
  // The pass that probed ended before a fix round could start. Its rows are all the next pass has.
  const pr = stoodDownPr();
  const h = stoodDown(pr, "rule-checks", { reproduceFailingTestsOnMerge: async (_pr, files) => answer("fails")(files) });
  h.rows.push({ step: "sweep.base_reproduction", pr_number: 9800, head_sha: pr.headSha, main_sha: M2, verdict: "clear",
    files: [{ file: SUITE, outcome: "passes", duration_ms: 1, cached: false }] },
  { step: "main.rule_checks.observed", main_sha: M2, state: "green", suites: [SUITE] });
  h.at(M2, answer("fails"));
  await h.sweep(pr);
  assert.deepEqual([h.probed, h.refreshed, h.fixed], [[], [], [9800]], "the merge stays red, so the red is this diff's");
});

test("W1-T9375: a probe main's own green run overrules keeps the refresh for any check but rule-checks", async () => {
  const pr = stoodDownPr({ ciFailures: [{ name: "coverage-shard (3/8)", logTail: `not ok 1 - ${SHARD_FILE}` }] });
  const h = stoodDown(pr, "coverage-shard (3/8)");
  h.at(M2, answer("fails"));
  await h.sweep(pr);
  assert.deepEqual([h.probed, h.refreshed, h.fixed], [[`${SHARD_FILE}@${M2}`], [9800], []]);
});

test("W1-T9375: a light pass names the running probe, then hands the answered head to its admission", async () => {
  let finish!: (result: BaseProbeResult) => void;
  const h = stoodDown(stoodDownPr(), "rule-checks", { updateBranch: undefined, detachBaseProbe: true, repairAdmissionSurface: "light" });
  h.at(M2, () => new Promise((resolve) => { finish = resolve; }));
  await h.sweep(stoodDownPr());
  await h.sweep(stoodDownPr());
  assert.match(h.reason(stoodDownPr()), new RegExp(`^base reproduction running at main ${M2}: ${SUITE} — rule-checks was held`));
  assert.equal(h.disposed(stoodDownPr())?.[LIGHT_REFRESH_HANDOFF_FIELD], undefined);
  finish(await answer("passes")([SUITE]));
  await new Promise((resolve) => setImmediate(resolve));
  await h.sweep(stoodDownPr());
  assert.deepEqual([h.probed, h.fixed], [[`${SUITE}@${M2}`], []], "one probe across the passes");
  const handed = h.disposed(stoodDownPr())?.[LIGHT_REFRESH_HANDOFF_FIELD] as Row | undefined;
  assert.equal(handed?.cause, "base-red-main-green");
});

test("W1-T9375: the probe option asks only for a check main's run never observed and a probe can run", () => {
  const history = baseRedHistoryFromLedger([{ step: BASE_RED_STOOD_DOWN_STEP, pr_number: 9800, head_sha: "c".repeat(40), check_name: "rule-checks" }]);
  const reproduced = baseRedHistoryFromLedger([{ step: "sweep.base_reproduction", pr_number: 9800, head_sha: "c".repeat(40), verdict: "reproduced" }, mainRow(M2)]);
  const refresh = { kind: "refresh", check: "rule-checks" };
  const main = mainLatestRunFromLedger([mainRow(M2)]);
  for (const past of [history, reproduced]) {
    assert.deepEqual(decideBaseRed(stoodDownPr(), main, past, { probe: true }), { kind: "own" });
    assert.deepEqual(decideBaseRed(stoodDownPr(), main, past), refresh, "a caller that cannot probe keeps the refresh");
    assert.deepEqual(decideBaseRed(stoodDownPr(), mainLatestRunFromLedger([mainRow(M2, { observed_checks: undefined })]), past, { probe: true }), refresh,
      "a reading with no census says nothing about absence");
    assert.deepEqual(decideBaseRed(stoodDownPr({ ciFailures: [{ name: "rule-checks", logTail: "" }] }), main, past, { probe: true }), refresh,
      "a red that names no test file has no probe");
  }
  const observed = mainLatestRunFromLedger([mainRow(M2), { step: "main.rule_checks.observed", main_sha: M2, state: "green", suites: [SUITE] }]);
  for (const past of [history, reproduced]) assert.deepEqual(decideBaseRed(stoodDownPr(), observed, past, { probe: true }), refresh, "the census holds rule-checks");
  const red = mainLatestRunFromLedger([mainRow(M2, { state: "undetermined" })]);
  assert.deepEqual(decideBaseRed(stoodDownPr(), red, history, { probe: true }), { kind: "wait", check: "rule-checks" }, "main is not green yet");
});
