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
import { MAX_RETAINED_LINES_PER_STEP, rotateLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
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

/** What the live ledger still holds of `rows` after a real rotation, with every step of theirs past its newest-200 cap. */
function rotated(t: TestContext, rows: Row[], sweptPrs: readonly number[] = [N], ceilingBytes = 400_000): Row[] {
  const at = (ms: number) => new Date(Date.parse("2026-12-26T03:00:00Z") + ms).toISOString();
  const others = ["risk_judge.decision", "risk_judge.escalated", "verdict"].flatMap((step) =>
    Array.from({ length: MAX_RETAINED_LINES_PER_STEP + 20 }, (_, i): Row => ({ step, pr_number: 90_000 + i,
      pr_url: `https://github.com/craigoley/remudero/pull/${90_000 + i}`, head_sha: "c3".repeat(20), action: "proceed", verdict: "handed_off" })));
  const swept = sweptPrs.map((prNumber): Row => ({ step: "sweep.disposed", task_id: TASK, pr_number: prNumber, pr_url: URL, head_sha: STOPPED }));
  const noise = Array.from({ length: 2_000 }, (): Row => ({ step: "ci.polling", detail: "x".repeat(200) }));
  const path = join(ownedFixtureDir(t, "risk-gate-rotation").dir, "ledger.ndjson");
  writeFileSync(path, [...rows, ...others, ...swept, ...noise].map((row, i) => `${JSON.stringify({ ts: at(i), run_id: `R${i}`, ...row })}\n`).join(""));
  assert.equal(rotateLedger(path, { ceilingBytes, now: () => new Date(at(60_000)) }).rotated, true);
  return (readLedgerLines(path) as Row[]).filter((row) => row.step !== "sweep.disposed");
}

test("W1-T19072 criterion 1: a head the risk judge stopped does not merge when its review passes", (t: TestContext) => {
  const held = arm([handedOff, ...stopped(STOPPED), passed(STOPPED)], STOPPED);
  assert.deepEqual(held.merged, []);
  // The stop outlives a rotation that carries only each step's newest rows, for as long as the pull request is open.
  for (const ceilingBytes of [400_000, 60_000]) {
    const late = arm([...rotated(t, [handedOff, ...stopped(STOPPED)], [N], ceilingBytes), passed(STOPPED)], STOPPED);
    assert.deepEqual([late.merged, late.outcome], [[], "risk-refused"]);
    assert.ok(late.error.includes(ISSUE));
  }
  assert.equal(rotated(t, stopped(STOPPED), []).some((row) => row.pr_number === N), false, "a pull request that left the queue keeps the cap");
  assert.equal(held.outcome, "risk-refused");
  assert.ok(held.error.includes(ISSUE), "the refusal links the judge's issue");
  assert.match(held.said, /automerge\.risk_refused/);
  assert.match(armOutcomeReason("risk-refused", "passed"), /risk judge stopped this head/);
});

test("W1-T19072 criterion 2: a new head that only took main in after a stop waits for its own judgment", (t: TestContext) => {
  for (const rows of [[handedOff, ...stopped(STOPPED), passed(NEXT)], [...stopped(STOPPED), passed(NEXT)],
    [...rotated(t, stopped(STOPPED)), passed(NEXT)]]) {
    const held = arm(rows, NEXT);
    assert.deepEqual(held.merged, []);
    assert.equal(held.outcome, "risk-refused");
    // What the gate holds, the sweep must ask about, or the pull request would wait for good.
    assert.ok(handedOffHeadAwaitingJudgment({ prNumber: N, prUrl: URL, headSha: NEXT }, rows));
  }
});

test("W1-T19072 criterion 3: a review that passes before the risk judge answers does not merge its head", (t: TestContext) => {
  assert.deepEqual(arm([...rotated(t, [handedOff]), passed(NEXT)], NEXT).merged, [], "the hand-off outlives a rotation too");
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
      { ledgerLines: () => { if (rows instanceof Error) throw rows; return rows; }, disarm: (url) => { disarmed.push(url); },
        outsideRunMode: () => undefined }); // a repository where the judge rules only on the fleet's own runs (W1-T19157)
    return disarmed;
  };
  assert.deepEqual(await withdraw([handedOff, ruled(STOPPED, "proceed"), armed]), [URL]);
  assert.deepEqual(await withdraw(new Error("ledger unreadable")), [URL], "a ledger that cannot be read withdraws");
  assert.deepEqual(await withdraw([handedOff, armed, ruled(NEXT, "proceed")]), [], "a judged head keeps its arm");
  // The run's own arm row names no pull request, so no row is asked for: GitHub answers "not armed" where none stands.
  assert.deepEqual(await withdraw([handedOff, { step: "automerge.armed", at: "verdict", outcome: "armed", task_id: TASK, head_sha: STOPPED }]), [URL]);
  assert.deepEqual(await withdraw([]), [], "a pull request the judge does not cover keeps its arm");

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
  const rows: Row[] = [...rotated(t, stopped(STOPPED)), passed(NEXT)];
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
