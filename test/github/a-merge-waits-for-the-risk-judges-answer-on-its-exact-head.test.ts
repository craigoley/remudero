/**
 * W1-T19072 — the arm that follows a review's pass never asked the risk judge, so #24197, stopped at one head, merged at
 * the next one unasked. These drive the real arm, the real sweep and the real withdrawal over ledger rows.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { withdrawArmIfVerdictRefusesAsync } from "#src/cli/commands/review.js";
import { armAutoMergeDetailed, armOutcomeReason, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import { handedOffHeadAwaitingJudgment, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const N = 24197;
const URL = `https://github.com/craigoley/remudero/pull/${N}`;
const TASK = "W1-T19043";
const STOPPED = "a1".repeat(20);
const NEXT = "b2".repeat(20);
const ISSUE = "https://github.com/craigoley/remudero-ops/issues/7871";

const handedOff: Row = { step: "verdict", verdict: "handed_off", reason: "pr_open_yield", pr_url: URL, task_id: TASK };
const passed = (head: string): Row =>
  ({ step: "review.posted", task_id: TASK, pr_url: URL, head_sha: head, state: "success", capped: false, plan_only: false });
const ruled = (head: string, action: string, extra: Row = {}): Row =>
  ({ step: "risk_judge.decision", pr_number: N, head_sha: head, action, ...extra });
const stopped = (head: string): Row[] =>
  [ruled(head, "escalate"), { step: "risk_judge.escalated", pr_number: N, head_sha: head, issue_url: ISSUE }];

function arm(rows: Row[], head: string) {
  const merged: string[] = [];
  const said: string[] = [];
  const deps: ArmDeps = {
    ledgerLines: () => rows, headSha: () => head, isMerged: () => false, disableAuto: () => {}, say: (line) => { said.push(line); },
    armAuto: () => { merged.push(head); }, mergeDirect: () => { merged.push(head); }, readPlanTouch: () => "untouched",
  };
  const result = armAutoMergeDetailed(URL, TASK, deps);
  return { outcome: result.outcome, error: result.error ?? "", merged, said: said.join("\n") };
}

test("W1-T19072 criterion 1: a head the risk judge stopped does not merge when its review passes", () => {
  const held = arm([handedOff, ...stopped(STOPPED), passed(STOPPED)], STOPPED);
  assert.deepEqual(held.merged, []);
  assert.equal(held.outcome, "risk-refused");
  assert.ok(held.error.includes(ISSUE), "the refusal links the judge's issue");
  assert.match(held.said, /automerge\.risk_refused/);
  assert.match(armOutcomeReason("risk-refused", "passed"), /risk judge stopped this head/);
});

test("W1-T19072 criterion 2: a new head that only took main in after a stop waits for its own judgment", () => {
  for (const rows of [[handedOff, ...stopped(STOPPED), passed(NEXT)], [...stopped(STOPPED), passed(NEXT)]]) {
    const held = arm(rows, NEXT);
    assert.deepEqual(held.merged, []);
    assert.equal(held.outcome, "risk-refused");
    // What the gate holds, the sweep must ask about, or the pull request would wait for good.
    assert.ok(handedOffHeadAwaitingJudgment({ prNumber: N, prUrl: URL, headSha: NEXT }, rows));
  }
});

test("W1-T19072 criterion 3: a review that passes before the risk judge answers does not merge its head", () => {
  for (const unanswered of [[], [ruled(NEXT, "proceed", { availability: "unavailable" })]]) {
    const held = arm([handedOff, passed(NEXT), ...unanswered], NEXT);
    assert.deepEqual(held.merged, []);
    assert.equal(held.outcome, "risk-refused");
  }
  assert.deepEqual(arm([], NEXT).merged, [], "a ledger that reads empty merges nothing either");
});

test("W1-T19072 criterion 4: a stop whose issue was never filed is judged again and holds until then", () => {
  const rows = [handedOff, ruled(NEXT, "escalate"), passed(NEXT)];
  assert.deepEqual(arm(rows, NEXT).merged, []);
  assert.equal(handedOffHeadAwaitingJudgment({ prNumber: N, prUrl: URL, headSha: NEXT }, rows), "stop_not_filed");
});

test("W1-T19072 criterion 5: an arm GitHub kept from an earlier head is withdrawn before a pass is posted on an unjudged head", async (t: TestContext) => {
  const armed: Row = { step: "automerge.armed", outcome: "armed", pr_url: URL, pr_number: N, head_sha: STOPPED };
  const withdraw = async (rows: Row[] | Error, state: "success" | "pending" = "success") => {
    const disarmed: string[] = [];
    await withdrawArmIfVerdictRefusesAsync({ state, capped: false, planOnly: false },
      { prUrl: URL, taskId: TASK, headSha: NEXT, ledgerPath: "/unused/ledger.ndjson", log: () => {} },
      { ledgerLines: () => { if (rows instanceof Error) throw rows; return rows; }, disarm: (url) => { disarmed.push(url); } });
    return disarmed;
  };
  assert.deepEqual(await withdraw([handedOff, ruled(STOPPED, "proceed"), armed]), [URL]);
  assert.deepEqual(await withdraw(new Error("ledger unreadable")), [URL], "a ledger that cannot be read withdraws");
  assert.deepEqual(await withdraw([handedOff, armed, ruled(NEXT, "proceed")]), [], "a judged head keeps its arm");
  assert.deepEqual(await withdraw([handedOff]), [], "no earlier arm, so no call to GitHub");

  // The production read, over a ledger file that holds other pull requests' rows too.
  const ledgerPath = join(ownedFixtureDir(t, "risk-gate-withdraw").dir, "ledger.ndjson");
  const other: Row = { ...armed, pr_url: `${URL}0`, pr_number: Number(`${N}0`) };
  const ts = "2026-12-26T03:28:58.000Z";
  writeFileSync(ledgerPath, [handedOff, armed, other].map((row) => `${JSON.stringify({ ts, run_id: "RUN-19072", ...row })}\n`).join(""));
  const disarmed: string[] = [];
  const logged: string[] = [];
  const outcome = await withdrawArmIfVerdictRefusesAsync({ state: "success", capped: false, planOnly: false },
    { prUrl: URL, taskId: TASK, headSha: NEXT, ledgerPath, log: (_step, extra) => { logged.push(String(extra?.reason)); } },
    { disarm: (url) => { disarmed.push(url); } });
  assert.deepEqual([outcome.withdrawn, disarmed], [true, [URL]]);
  assert.match(logged.join("\n"), /has not ruled on this head/);
});

test("W1-T19072 criterion 6: the sweep judges a new head after a stop and merges it once the judge lets it go", async (t: TestContext) => {
  const root = ownedFixtureDir(t, "risk-gate-sweep").dir;
  const rows: Row[] = [...stopped(STOPPED), passed(NEXT)];
  const pr = { prNumber: N, prUrl: URL, taskId: TASK, reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: "2026-12-26T04:12:00Z", headSha: NEXT, autoMergeArmed: false } as unknown as OpenPrView;
  const merged: string[] = [];
  let asked = 0;
  const deps = {
    arm: () => { const tried = arm(rows, NEXT); merged.push(...tried.merged); return { outcome: tried.outcome }; },
    close: () => {}, dispatchFix: () => {}, escalate: () => {}, ledgerPath: join(root, "ledger.ndjson"), runId: "SWEEP-19072",
    now: () => Date.parse("2026-12-26T04:14:00Z"), readLedger: () => rows, log: () => {},
    judgeHandedOffHead: async () => { asked += 1; rows.push(ruled(NEXT, "proceed")); return { action: "proceed", reason: "narrow" }; },
  } as unknown as SweepDeps;
  await runSweep([pr], deps);
  if (merged.length === 0) await runSweep([pr], deps);
  assert.equal(asked, 1);
  assert.deepEqual(merged, [NEXT]);
});

test("W1-T19072 criterion 7: invariant:released-heads-still-merge — a judged, released or never covered head merges as before", () => {
  const releases: Row[][] = [
    [handedOff, ruled(NEXT, "proceed"), passed(NEXT)],
    [handedOff, ...stopped(NEXT), ruled(NEXT, "proceed"), passed(NEXT)],
    [handedOff, ...stopped(NEXT), { step: "automerge.risk_override_observed", pr_number: N, head_sha: NEXT, by: "a person" }, passed(NEXT)],
    [handedOff, ...stopped(NEXT), passed(NEXT), { step: "automerge.capped_override_granted", task_id: TASK, pr_url: URL, head_sha: NEXT,
      by: "a person", reason: "read it" }],
    [passed(NEXT)],
  ];
  for (const rows of releases) assert.deepEqual(arm(rows, NEXT).merged, [NEXT]);
});
