import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { conflictRoundProgressVerdict } from "#src/lib/fix-progress-judge.js";
import { fixSeedRead, runSweep, type OpenPrView } from "#src/lib/sweep.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const RUN = "fixture-sweep";
const HEAD = "c24de7dbe36087ac949ace2a867e014f6b3e6d18";
const TASK = "W1-T17210";
const FILE = "src/cli/commands/run-task-verb.ts";
const AT = "2026-12-27T18:12:50.856Z";

// The rows of core #24821: a conflict round that blamed main for a red, was refuted, and pushed nothing.
const pr: OpenPrView = {
  prNumber: 24821, headSha: HEAD, prUrl: "https://github.com/craigoley/remudero/pull/24821", taskId: TASK,
  headRefName: `run-${TASK}-1798390628633`, reviewState: "success", checksState: "green", unmetCriteria: [],
  priorStrikes: 0, lastActivityAt: AT, autoMergeArmed: false, mergeState: "dirty",
  mergeConflict: { files: [{ path: FILE, oursDeleted: 7, theirsDeleted: 35 }],
    oursLog: "branch changes", theirsLog: "main changes" },
};
const child = `work-fix-dispatch-${TASK}-1798394926763-4c9b`;
const row = { task_id: TASK, pr_number: pr.prNumber, head_sha: HEAD, run_id: child };
const seed = { step: "sweep.disposed", task_id: TASK, run_id: "DAEMON-1", ts: AT, pr_number: pr.prNumber, head_sha: HEAD,
  acted: true, disposition: "conflicted" };
const dispatch = { ...row, step: "fix.dispatch", mode: "merge-conflict" };
const done = { ...row, step: "fix.done", subtype: "success" };
const refuted = { ...done, fix_outcome: "BASE_RED", base_red_claim: "refuted" };

async function sweep(t: TestContext, rows: Record<string, unknown>[]) {
  const ledger = writeLedger(rows, { scope: t });
  const dispatched: string[] = [];
  await runSweep([pr], {
    runId: RUN, ledgerPath: ledger.path, now: () => Date.parse(AT) + 30 * 60_000,
    dispatchFix: view => { dispatched.push(view.headSha); },
    arm: () => assert.fail("a conflicted PR cannot arm"), close: () => assert.fail("a conflicted PR cannot close"),
    escalate: (_view, reason) => assert.fail(`no escalation expected: ${reason}`),
  });
  // ledger-read-intent: live
  const disposition = readLedgerLines(ledger.path).findLast(line => line.step === "sweep.disposed" && line.run_id === RUN);
  assert.ok(disposition, "the pass records a disposition");
  return { dispatched, reason: String(disposition.stand_down_reason) };
}

test("W1-T19465 criterion 1: a conflict repair that ended without a push is decided again at the same head", async t => {
  for (const end of [refuted, done, { ...done, pushed_head_sha: HEAD }]) {
    assert.equal(fixSeedRead([seed, dispatch, end], pr, RUN)?.kind, "ended");
    const { dispatched, reason } = await sweep(t, [seed, dispatch, end]);
    assert.deepEqual(dispatched, [HEAD], reason);
  }
});

test("W1-T19465 criterion 2: a refuted claim that main is red ends a review repair as well", () => {
  const review = { ...dispatch, mode: "review" };
  assert.equal(fixSeedRead([seed, review, refuted], pr, RUN)?.kind, "ended");
  assert.equal(fixSeedRead([seed, review, done], pr, RUN)?.kind, "live", "its review may still follow");
});

test("W1-T19465 criterion 3: a repair that is running, pushed, or waiting for a scope amendment still holds its head", async t => {
  for (const [name, rows] of [
    ["still running", [dispatch]],
    ["pushed a new head", [dispatch, { ...done, pushed_head_sha: "5".repeat(40) }]],
    ["waits for its scope amendment", [dispatch, { ...done, subtype: "scope_amendment_pending" }]],
    ["asked a design question", [dispatch, { ...done, fix_outcome: "NEEDS_DESIGN" }]],
    ["asked for more files", [dispatch, { ...done, fix_outcome: "NEEDS_SCOPE" }]],
    ["a later repair is running", [dispatch, refuted, { ...dispatch, run_id: `work-fix-dispatch-${TASK}-2-beef` }]],
  ] as const) {
    assert.equal(fixSeedRead([seed, ...rows], pr, RUN)?.kind, "live", name);
    const { dispatched, reason } = await sweep(t, [seed, ...rows]);
    assert.deepEqual(dispatched, [], name);
    assert.match(reason, /fix already dispatched for this head/, name);
  }
});

/** One conflict round of #24821's kind against `base`, ending as `end` says. */
const round = (id: string, base: string, end: Record<string, unknown> = refuted) => [
  { ...dispatch, round_id: id, base_sha: base, conflicted_files: [FILE] }, { ...end, round_id: id }];
const decide = (base: string, rows: Record<string, unknown>[], headSha = HEAD) =>
  conflictRoundProgressVerdict({ taskId: TASK, prNumber: pr.prNumber, headSha, baseSha: base, conflictedFiles: [FILE] }, rows);

test("W1-T19465 criterion 4: two repairs that pushed nothing against the same main still go to a person, not to a third repair", () => {
  assert.equal(decide("main-1", round("one", "main-1")).verdict, "continue");
  assert.equal(decide("main-1", [...round("one", "main-1"), ...round("two", "main-1")]).verdict, "escalate");
});

test("W1-T19465 criterion 5: three repairs that pushed nothing stop the pull request although main moved between them", () => {
  const two = [...round("one", "main-1"), ...round("two", "main-2")];
  assert.equal(decide("main-3", two).verdict, "continue");
  const three = [...two, ...round("three", "main-3")];
  const stopped = decide("main-4", three);
  assert.equal(stopped.verdict, "escalate");
  assert.match(stopped.reason, /3 merge-conflict rounds \(one, two, three\)/);
  assert.equal(decide("main-4", three, "a-new-head").verdict, "continue", "a new head starts again");
  for (const end of [{ ...done, subtype: "admission_abandoned" }, { ...done, subtype: "spawn_withheld" },
    { ...done, fix_outcome: "NEEDS_DESIGN" }, { ...done, fix_outcome: "NEEDS_SCOPE" }])
    assert.equal(decide("main-4", [...two, ...round("three", "main-3", end)]).verdict, "continue", "no failed repair");
});
