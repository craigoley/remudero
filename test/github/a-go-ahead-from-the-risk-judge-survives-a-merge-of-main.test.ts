/**
 * W1-T19072 made each new head wait for its own ruling. #24340 was let go three times on 2026-12-26 with one unchanged diff:
 * main moved during every wait, the refresh made a new head, and the wait began again. A go-ahead now holds for a later
 * head whose own diff and task contract are the same. These drive the real arm and the real sweep over ledger rows.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { armAutoMergeDetailed, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import { ownDiffDigestFromCompareFiles } from "#src/lib/open-prs-rest.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { handedOffHeadAwaitingJudgment, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

type Row = Record<string, unknown>;
const N = 24340;
const URL = `https://github.com/craigoley/remudero/pull/${N}`;
const TASK = "W1-T16683";
const [FIRST, SECOND, THIRD] = ["a1", "b2", "c3"].map((byte) => byte.repeat(20)) as [string, string, string];

/** The digest the reviewer records, from the compare GitHub returns: `at` is where main's edits moved the hunk to. */
const digest = (at: number, added: string): string => ownDiffDigestFromCompareFiles([{ filename: "src/lib/check-proof.ts",
  status: "modified", sha: `blob-${at}`, patch: `@@ -${at},2 +${at},3 @@ function check() {\n const a = 1;\n+${added}\n return a;` }]);
const SAME = digest(10, "const b = 2;");
const MOVED = digest(90, "const b = 2;");
const EDITED = digest(10, "const b = 3;");
const CONTRACT = `contract-v1:${"d".repeat(64)}`;

const handedOff: Row = { step: "verdict", verdict: "handed_off", reason: "pr_open_yield", pr_url: URL, task_id: TASK };
const passed = (head: string, extra: Row = {}): Row => ({ step: "review.posted", task_id: TASK, pr_url: URL, head_sha: head, state: "success",
  capped: false, plan_only: false, own_diff_digest: SAME, review_contract_digest: CONTRACT, ...extra });
const ruled = (head: string, action: string, extra: Row = {}): Row =>
  ({ step: "risk_judge.decision", pr_number: N, head_sha: head, action, ...extra });
const stopped = (head: string): Row[] =>
  [ruled(head, "escalate"), { step: "risk_judge.escalated", pr_number: N, head_sha: head, issue_url: "https://github.com/o/r/issues/1" }];

function arm(rows: Row[], head: string) {
  const merged: string[] = [];
  const deps: ArmDeps = {
    ledgerLines: () => rows, headSha: () => head, isMerged: () => false, disableAuto: () => {}, say: () => {},
    armAuto: () => { merged.push(head); }, mergeDirect: () => { merged.push(head); }, readPlanTouch: () => "untouched",
  };
  return { outcome: armAutoMergeDetailed(URL, TASK, deps).outcome, merged };
}

/** The gate holds this head, and the sweep asks the judge about it: one without the other would strand the pull request. */
function assertAsked(rows: Row[], head: string, why: string): void {
  assert.deepEqual(arm(rows, head), { outcome: "risk-refused", merged: [] }, why);
  assert.ok(handedOffHeadAwaitingJudgment({ prNumber: N, prUrl: URL, headSha: head }, rows), why);
}

test("a go-ahead holds for a later head that only took main in", () => {
  assert.equal(MOVED, SAME, "main's edits elsewhere in the file leave the digest alone");
  const once = [handedOff, passed(FIRST), ruled(FIRST, "proceed"), passed(SECOND, { own_diff_digest: MOVED })];
  assert.deepEqual(arm(once, SECOND).merged, [SECOND]);
  assert.equal(handedOffHeadAwaitingJudgment({ prNumber: N, prUrl: URL, headSha: SECOND }, once), undefined);
  // The second refresh is compared with the head the judge read, not with the head the ruling was carried to.
  assert.deepEqual(arm([...once, passed(THIRD)], THIRD).merged, [THIRD]);
  // A stop the judge itself lifted at a later head carries that later answer.
  assert.deepEqual(arm([handedOff, ...stopped(FIRST), passed(SECOND), ruled(SECOND, "proceed"), passed(THIRD)], THIRD).merged, [THIRD]);
});

test("the sweep merges such a head without asking the judge again", async (t: TestContext) => {
  const rows: Row[] = [handedOff, passed(FIRST), ruled(FIRST, "proceed"), passed(SECOND)];
  const pr = { prNumber: N, prUrl: URL, taskId: TASK, reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: "2026-12-26T12:53:00Z", headSha: SECOND, autoMergeArmed: false } as unknown as OpenPrView;
  const merged: string[] = [];
  let asked = 0;
  await runSweep([pr], {
    arm: () => { const tried = arm(rows, SECOND); merged.push(...tried.merged); return { outcome: tried.outcome }; },
    close: () => {}, dispatchFix: () => {}, escalate: () => {}, ledgerPath: join(ownedFixtureDir(t, "risk-carry").dir, "ledger.ndjson"),
    runId: "SWEEP-CARRY", now: () => Date.parse("2026-12-26T12:54:00Z"), readLedger: () => rows, log: () => {},
    judgeHandedOffHead: async () => { asked += 1; return { action: "proceed", reason: "narrow" }; },
  } as unknown as SweepDeps);
  assert.deepEqual([asked, merged], [0, [SECOND]]);
});

test("a stop never holds or releases a later head: the judge is asked", () => {
  assertAsked([handedOff, passed(FIRST), ...stopped(FIRST), passed(SECOND)], SECOND, "a stop");
  assertAsked([handedOff, passed(FIRST), ruled(FIRST, "escalate"), passed(SECOND)], SECOND, "a stop whose issue was never filed");
  assertAsked([handedOff, passed(FIRST), ruled(FIRST, "proceed"), passed(SECOND), ...stopped(SECOND), passed(THIRD)], THIRD,
    "a stop newer than the go-ahead");
  assertAsked([handedOff, passed(FIRST), ...stopped(FIRST), { step: "automerge.risk_override_observed", pr_number: N, head_sha: FIRST, by: "a person" },
    passed(SECOND)], SECOND, "a person released one exact head");
  // A stop at the head itself outranks any earlier go-ahead.
  assert.deepEqual(arm([handedOff, passed(FIRST), ruled(FIRST, "proceed"), passed(SECOND), ...stopped(SECOND)], SECOND).merged, []);
});

test("a go-ahead is not carried where the two heads are not shown to be the same change", () => {
  const after = (first: Row, second: Row): Row[] => [handedOff, first, ruled(FIRST, "proceed"), second];
  const cases: Array<[string, Row, Row]> = [
    ["the own diff changed", passed(FIRST), passed(SECOND, { own_diff_digest: EDITED })],
    ["the task contract changed", passed(FIRST), passed(SECOND, { review_contract_digest: `contract-v1:${"e".repeat(64)}` })],
    ["the judged head's diff is unread", passed(FIRST, { own_diff_digest: undefined }), passed(SECOND)],
    ["neither diff is read", passed(FIRST, { own_diff_digest: undefined }), passed(SECOND, { own_diff_digest: undefined })],
    ["neither contract is read", passed(FIRST, { review_contract_digest: undefined }), passed(SECOND, { review_contract_digest: undefined })],
    ["the judged head's row is another pull request's", passed(FIRST, { pr_url: `${URL}0` }), passed(SECOND)],
  ];
  for (const [why, first, second] of cases) assertAsked(after(first, second), SECOND, why);
  assertAsked([handedOff, passed(FIRST), ruled(FIRST, "proceed", { availability: "unavailable" }), passed(SECOND)], SECOND, "the judge never answered");
  assertAsked([handedOff, passed(FIRST), ruled(FIRST, "proceed", { pr_number: N + 1 }), passed(SECOND)], SECOND, "another pull request's ruling");
});
